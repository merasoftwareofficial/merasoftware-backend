const mongoose = require('mongoose');
const { createHash } = require('node:crypto');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const MonthlyInvoice = require('../models/monthlyInvoiceModel');
const Transaction = require('../models/transactionModel');
const User = require('../models/userModel');
const Product = require('../models/productModel');
const OfferReservation = require('../models/offerReservationModel');
const { readPackages, fail } = require('./salesPackages');
const { requireCategoryForNewProject } = require('./projectCategories');
const { sellableFeatureFilter, featureLines } = require('./featureCatalogue');
const { resolveProjectPricing } = require('./projectPricing');
const { initializeProjectTimeline } = require('./projectNodeService');
const { createProjectInvoice, buildLineItemsFromOrder, markProjectInvoicePaid } = require('./paymentRecording');
const { recordAdminProjectPaymentInSession } = require('./projectPaymentSettlement');
const { ADMIN_PAYMENT_METHODS, preparePaymentEvidence } = require('./paymentEvidence');
const { parseAdminPaymentDate } = require('./paymentDueDate');
const { syncProjectFinalInvoice } = require('./projectFinalInvoice');
const { syncServiceBillingStatement } = require('./serviceBillingStatement');
const { buildPackagePlanOrderData, startPaidPackagePlan, packageIdOf } = require('./packagePlanOrder');
const { resolvePaymentDueDate } = require('./paymentDueDate');
const { buildInstallments, buildAdvanceInstallments, resolveAdvanceSecondThreshold } = require('./projectInstallments');
const { minimumAdvanceAmount, allowsDeferredPayment } = require('./offerPaymentPolicy');
const { setOrderPaidAmount } = require('./orderPaymentTotals');
const { buildRefundBreakdown, buildPayoutLegs, refundExcessBalance } = require('./orderRefundService');
const { markOrderApproved } = require('./orderLifecycle');
const { logSwitched, ACTOR_TYPE } = require('./orderLifecycleLog');
const { getOrderDisplayName } = require('./orderPresentation');

const cents = (value) => Math.round(Number(value || 0) * 100);
const money = (paise) => Math.round(Number(paise || 0)) / 100;

async function assertSwitchableOrder(orderId, session = null) {
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    fail('Valid orderId is required', 400);
  }
  const query = Order.findById(orderId).populate('productId', 'serviceName category');
  if (session) query.session(session);
  const order = await query;
  if (!order) fail('Order not found', 404);

  if (!order.isWebsiteProject && !order.isServicePlan) {
    fail('Only package or project orders can be switched', 400);
  }
  if (['cancelled', 'switched', 'payment-rejected'].includes(order.orderVisibility)) {
    fail(`This order is already ${order.orderVisibility} and cannot be switched`, 409);
  }
  if (order.isServicePlan && ['cancelled', 'switched', 'expired'].includes(order.servicePlanStatus)) {
    fail(`This monthly package is ${order.servicePlanStatus} and cannot be switched`, 409);
  }
  if (!order.isServicePlan && (Number(order.projectProgress || 0) >= 100 || order.currentPhase === 'completed')) {
    fail('Completed orders cannot be switched', 409);
  }

  const pendingQuery = Transaction.exists({ orderId: order._id, status: 'pending' });
  if (session) pendingQuery.session(session);
  if (await pendingQuery) {
    fail('Approve or reject pending payments on this order before switching packages', 409);
  }

  return order;
}

async function buildOrderCreditSummary(order, session = null) {
  const isMonthly = Boolean(order.isServicePlan);
  const breakdown = await buildRefundBreakdown(order._id, {
    session,
    includeRenewals: isMonthly,
    order,
  });
  const maxCredit = Math.max(0, Number(breakdown.refundable || 0));

  let suggestedCredit = maxCredit;
  if (isMonthly && maxCredit > 0) {
    const cyclePaid = Number(order.paidAmount || 0);
    if (cyclePaid > 0 && cyclePaid <= maxCredit) {
      suggestedCredit = cyclePaid;
    }
  }

  const oldTotal = isMonthly
    ? Number(order.serviceCyclePrice || order.totalAmount || order.price || 0)
    : Number(order.totalAmount || order.totalPrice || order.price || 0);

  return {
    orderId: String(order._id),
    packageId: packageIdOf(order),
    packageName: getOrderDisplayName(order, 'Package'),
    billing: isMonthly ? 'monthly' : 'one_time',
    boughtAt: order.createdAt || null,
    oldTotal,
    totalPaid: maxCredit,
    suggestedCredit,
    maxCredit,
    legs: breakdown.legs,
    requiresReference: breakdown.requiresReference,
  };
}

async function createAllocationPair({
  switchKey,
  suffix,
  userId,
  oldOrderId,
  newOrderId,
  newInvoiceId,
  amount,
  sourceMethod,
  oldPackageName,
  newPackageName,
  session,
}) {
  if (!(amount > 0)) return;
  const common = {
    userId,
    amount,
    status: 'completed',
    paymentStatus: 'approved',
    paymentMethod: 'allocation',
    parentTransactionId: switchKey,
    sourceType: 'invoice',
  };
  await Transaction.create(
    [
      {
        ...common,
        transactionId: `${switchKey}-FROM-${suffix}`,
        type: 'refund',
        orderId: oldOrderId,
        invoiceId: null,
        paymentDetails: { switchAllocation: true, direction: 'out', toOrderId: String(newOrderId), sourceMethod },
        description: `Advance credit transferred from ${oldPackageName} to ${newPackageName}`,
      },
      {
        ...common,
        transactionId: `${switchKey}-TO-${suffix}`,
        type: 'payment',
        orderId: newOrderId,
        invoiceId: newInvoiceId,
        paymentDetails: { switchAllocation: true, direction: 'in', fromOrderId: String(oldOrderId), sourceMethod },
        description: `Advance credit applied from ${oldPackageName}`,
      },
    ],
    { session, ordered: true }
  );
}

async function allocateCreditAcrossLegs({
  switchKey,
  userId,
  oldOrderId,
  newOrderId,
  newInvoiceId,
  amountPaise,
  sourceLegs,
  totalPaidPaise,
  oldPackageName,
  newPackageName,
  legIndexStart = 0,
  session,
}) {
  const amount = money(amountPaise);
  if (!(amount > 0)) return legIndexStart;
  const legs = sourceLegs?.length
    ? buildPayoutLegs({
        legs: sourceLegs,
        refundable: money(totalPaidPaise),
        requested: amount,
        mode: 'source',
      })
    : [{ method: 'upi', amount }];

  let idx = legIndexStart;
  for (const leg of legs) {
    if (!(leg.amount > 0)) continue;
    idx += 1;
    await createAllocationPair({
      switchKey,
      suffix: `${idx}-${leg.method}`,
      userId,
      oldOrderId,
      newOrderId,
      newInvoiceId,
      amount: leg.amount,
      sourceMethod: leg.method,
      oldPackageName,
      newPackageName,
      session,
    });
  }
  return idx;
}

async function closeOldOrderResources(oldOrder, now, session) {
  if (oldOrder.offerReservationId) {
    const reservation = await OfferReservation.findById(oldOrder.offerReservationId).session(session);
    if (reservation) {
      reservation.resolution = {
        ...(reservation.resolution?.toObject?.() || { status: 'unchanged', source: null, at: now }),
        closedAt: now,
        note: 'Closed because order switched to another package',
      };
      if (!reservation.confirmedAt) reservation.projectId = null;
      await reservation.save({ session });
    }
  }

  await Invoice.updateMany(
    { orderId: oldOrder._id, status: { $in: ['unpaid', 'partially_paid', 'overdue'] } },
    { $set: { status: 'cancelled' } },
    { session }
  );

  await MonthlyInvoice.updateMany(
    { orderId: oldOrder._id, status: { $in: ['unpaid', 'partially_paid', 'overdue'] } },
    { $set: { status: 'cancelled' } },
    { session }
  );
}

async function resolveTargetPricing({ oldOrder, body, actorId }) {
  const {
    packageId,
    featureIds: requestedFeatureIds = [],
    featureQuantities = {},
    sellingPrice,
  } = body;

  if (!packageId) fail('Select a new package to switch to', 400);

  const packages = await readPackages();
  const packageItem = packages.find((row) => row.id === packageId && row.status === 'published');
  if (!packageItem) fail('Selected target package is not published or available', 404);

  const categoryEntry = await requireCategoryForNewProject(packageItem.category);
  const category = packageItem.category;
  const isMonthly = packageItem.billing === 'monthly';

  const requestedIds = Array.isArray(requestedFeatureIds)
    ? requestedFeatureIds.filter((id) => mongoose.Types.ObjectId.isValid(id))
    : [];
  if (isMonthly && requestedIds.length) {
    fail('A monthly package is sold as it is, without extra add-ons', 400);
  }
  const featureDocs = requestedIds.length
    ? await Product.find({ _id: { $in: requestedIds }, ...sellableFeatureFilter(category) })
        .select('serviceName sellingPrice price isQuantityBased compatibleWith terms')
        .lean()
    : [];
  if (
    requestedIds.length !== new Set(requestedIds).size ||
    requestedIds.length !== featureDocs.length ||
    !Array.isArray(requestedFeatureIds) ||
    requestedIds.length !== requestedFeatureIds.length
  ) {
    fail('An additional feature is unavailable for this category. Refresh the feature list.', 400);
  }

  const features = featureLines(featureDocs, featureQuantities);
  const featuresTotal = features.reduce((sum, f) => sum + (f.price || 0), 0);
  const basePrice = categoryEntry.basePrice || 0;
  const referenceTotal = basePrice + featuresTotal;

  const pricingBody = { ...body, category, sellingPrice };
  const commercial = await resolveProjectPricing({
    body: pricingBody,
    category,
    basePrice,
    features,
    referenceTotal,
    userId: oldOrder.userId,
    actorId,
  });

  return { packageItem, categoryEntry, features, commercial, isMonthly };
}

async function executePackageSwitch({ orderId, body, actorId }) {
  const precheckOrder = await assertSwitchableOrder(orderId);
  const oldSummaryPre = await buildOrderCreditSummary(precheckOrder);
  const { packageItem, categoryEntry, features, commercial, isMonthly } = await resolveTargetPricing({
    oldOrder: precheckOrder,
    body,
    actorId,
  });

  const newTotalPaise = cents(commercial.finalPrice);
  const samePkg =
    oldSummaryPre.packageId === packageItem.id &&
    oldSummaryPre.billing === (isMonthly ? 'monthly' : 'one_time') &&
    cents(oldSummaryPre.oldTotal) === newTotalPaise;
  if (samePkg) {
    fail('Order is already on this exact package and price. Choose another package or option.', 409);
  }

  const switchKey = body.switchKey && /^[a-zA-Z0-9-]{16,80}$/.test(body.switchKey)
    ? `SW-${orderId}-${body.switchKey}`
    : `SW-${orderId}-${new mongoose.Types.ObjectId()}`;
  const switchHash = createHash('sha256')
    .update(JSON.stringify({ orderId, packageId: packageItem.id, body }))
    .digest('hex');

  const existingSwitched = await Order.findOne({ projectCreationKey: switchKey }).lean();
  if (existingSwitched) {
    if (existingSwitched.projectCreationHash !== switchHash) {
      fail('This switch request already ran with different options. Refresh and check the order.', 409);
    }
    return { newOrder: existingSwitched, reused: true };
  }

  const reason = String(body.reason || '').trim().slice(0, 300);
  const now = new Date();
  const recordPayment = body.recordPayment && body.recordPayment.paymentMethod ? body.recordPayment : null;
  let preparedEvidence = null;
  let paymentDate = null;
  if (recordPayment) {
    if (!ADMIN_PAYMENT_METHODS.includes(recordPayment.paymentMethod)) {
      fail('Invalid payment method', 400);
    }
    paymentDate = parseAdminPaymentDate(recordPayment.paymentDate, { minDate: now });
    preparedEvidence = await preparePaymentEvidence({
      paymentMethod: recordPayment.paymentMethod,
      reference: recordPayment.transactionReference,
      details: recordPayment.paymentDetails || {},
      capturedVia: 'admin',
    });
  }
  let resultPayload = null;

  await mongoose.connection.transaction(async (session) => {
    const oldOrder = await assertSwitchableOrder(orderId, session);
    const oldSummary = await buildOrderCreditSummary(oldOrder, session);

    let creditPaise = cents(oldSummary.suggestedCredit);
    if (body.creditAmount !== undefined && body.creditAmount !== null && body.creditAmount !== '') {
      const requestedCredit = Number(body.creditAmount);
      if (!Number.isFinite(requestedCredit) || requestedCredit < 0 || Math.abs(requestedCredit * 100 - Math.round(requestedCredit * 100)) > 0.00001) {
        fail('Enter a valid advance credit amount', 400);
      }
      creditPaise = cents(requestedCredit);
    }
    if (creditPaise > cents(oldSummary.maxCredit)) {
      fail(`Advance credit cannot exceed the net amount paid (₹${oldSummary.maxCredit})`, 400);
    }

    const appliedPaise = Math.min(creditPaise, newTotalPaise);
    const remainingDuePaise = Math.max(0, newTotalPaise - creditPaise);
    const excessPaise = Math.max(0, creditPaise - newTotalPaise);
    const newOrderId = new mongoose.Types.ObjectId();

    const client = await User.findById(oldOrder.userId).session(session);
    if (!client || client.isActive === false || client.deletedAt || client.isGuest) {
      fail('Client account is unavailable', 400);
    }

    await closeOldOrderResources(oldOrder, now, session);

    let refunds = [];
    let refundTotal = 0;
    if (excessPaise > 0) {
      const refundResult = await refundExcessBalance({
        order: oldOrder,
        amount: money(excessPaise),
        referenceIds: body.referenceIds || {},
        paymentDetailsByMethod: body.paymentDetailsByMethod || {},
        refundMode: body.refundMode || 'wallet',
        manualLegs: body.manualLegs || null,
        refundReason: body.refundReason || reason || 'Package switch downgrade',
        transactionPrefix: `${switchKey}-EXCESS`,
        description: `Excess balance from switching ${oldSummary.packageName} to ${packageItem.name}`,
        includeRenewals: Boolean(oldOrder.isServicePlan),
        session,
      });
      refunds = refundResult.refunds;
      refundTotal = refundResult.refundTotal;
    }

    const switchInMeta = {
      direction: 'in',
      switchedAt: now,
      switchedBy: actorId,
      fromOrderId: oldOrder._id,
      fromPackageId: oldSummary.packageId,
      fromPackageName: oldSummary.packageName,
      fromBilling: oldSummary.billing,
      fromBoughtAt: oldSummary.boughtAt,
      fromTotalAmount: oldSummary.oldTotal,
      fromPaidAmount: oldSummary.totalPaid,
      creditApplied: money(appliedPaise),
      balanceDue: money(remainingDuePaise),
      refundTotal,
      refunds,
      reason,
    };

    let newOrder;
    let firstInvoice = null;

    if (isMonthly) {
      const orderData = buildPackagePlanOrderData({
        userId: oldOrder.userId,
        item: packageItem,
        commercial,
        startDate: now,
      });
      orderData.projectCreationKey = switchKey;
      orderData.projectCreationHash = switchHash;
      orderData.projectCreationComplete = true;
      orderData.switchedFromOrderId = oldOrder._id;
      orderData.packageSwitchMeta = switchInMeta;

      const minAdvance = commercial.paymentPolicy
        ? minimumAdvanceAmount({ paymentPolicy: commercial.paymentPolicy }, money(newTotalPaise))
        : null;
      const meetsAdvance = minAdvance != null && appliedPaise >= cents(minAdvance);
      const isFullyCovered = remainingDuePaise === 0;
      const deferred = allowsDeferredPayment(commercial.paymentPolicy);
      orderData.orderVisibility = isFullyCovered || deferred || meetsAdvance ? 'approved' : 'pending-approval';

      newOrder = new Order({ ...orderData, _id: newOrderId });
      await newOrder.save({ session });

      firstInvoice = await createProjectInvoice({
        customerId: newOrder.userId,
        orderId: newOrder._id,
        amount: money(newTotalPaise),
        lineItems: [{ name: newOrder.orderItems[0].name, price: money(newTotalPaise) }],
        serviceCycleNumber: 1,
        invoiceDate: now,
        dueDate: resolvePaymentDueDate({ order: newOrder, invoiceDate: now, cycleNumber: 1 }),
        session,
      });

      if (appliedPaise > 0) {
        await allocateCreditAcrossLegs({
          switchKey,
          userId: newOrder.userId,
          oldOrderId: oldOrder._id,
          newOrderId: newOrder._id,
          newInvoiceId: firstInvoice._id,
          amountPaise: appliedPaise,
          sourceLegs: oldSummary.legs,
          totalPaidPaise: oldSummary.totalPaid * 100,
          oldPackageName: oldSummary.packageName,
          newPackageName: packageItem.name,
          session,
        });
        firstInvoice.amountPaid = money(appliedPaise);
        firstInvoice.status = isFullyCovered ? 'paid' : 'partially_paid';
        firstInvoice.paidDate = isFullyCovered ? now : null;
        firstInvoice.paymentMethod = oldSummary.legs?.length > 1 ? 'combined' : (oldSummary.legs?.[0]?.method || 'upi');
        await firstInvoice.save({ session });
      }

      let settledAtSwitch = 0;
      if (recordPayment && remainingDuePaise > 0) {
        const payRes = await markProjectInvoicePaid({
          invoice: firstInvoice,
          customerId: newOrder.userId,
          actorId,
          amount: money(remainingDuePaise),
          paymentMethod: recordPayment.paymentMethod,
          transactionReference: recordPayment.transactionReference,
          paymentDetails: recordPayment.paymentDetails || {},
          notes: recordPayment.notes,
          preparedEvidence,
          session,
          paidAt: paymentDate || now,
        });
        firstInvoice = payRes.invoice;
        settledAtSwitch = money(remainingDuePaise);
        newOrder.paidAmount = money(newTotalPaise);
        newOrder.remainingAmount = 0;
        newOrder.paymentComplete = true;
        markOrderApproved(newOrder, { actorId, actorType: ACTOR_TYPE.ADMIN });
        newOrder.packageSwitchMeta = { ...switchInMeta, balanceDue: 0, recordedAtSwitch: settledAtSwitch };
      } else {
        newOrder.paidAmount = money(appliedPaise);
        newOrder.remainingAmount = money(remainingDuePaise);
        newOrder.paymentComplete = isFullyCovered;
      }
      await newOrder.save({ session });
    } else {
      const paymentType = body.paymentType === 'partial' ? 'partial' : 'full';
      const finalPrice = money(newTotalPaise);
      const isFree = newTotalPaise === 0;
      const minAdvance = !isFree && commercial.paymentPolicy
        ? minimumAdvanceAmount({ paymentPolicy: commercial.paymentPolicy }, finalPrice)
        : null;
      const isPartialPayment = !isFree && paymentType === 'partial';
      const installmentCount = isPartialPayment ? (Number(body.installmentCount) === 3 ? 3 : 2) : 1;

      let installments = [];
      if (isPartialPayment) {
        if (minAdvance != null) {
          const secondThreshold = resolveAdvanceSecondThreshold(commercial.paymentPolicy);
          installments = buildAdvanceInstallments(finalPrice, installmentCount, minAdvance, secondThreshold);
        } else {
          installments = buildInstallments(finalPrice, installmentCount);
        }
        installments[0].dueDate = resolvePaymentDueDate({ order: { paymentPolicy: commercial.paymentPolicy }, invoiceDate: now, cycleNumber: 1 });
      }

      const startsApproved =
        remainingDuePaise === 0 ||
        isFree ||
        allowsDeferredPayment(commercial.paymentPolicy) ||
        (minAdvance != null && appliedPaise >= cents(minAdvance)) ||
        (isPartialPayment && installments[0] && appliedPaise >= cents(installments[0].amount)) ||
        appliedPaise > 0;

      const orderData = {
        _id: newOrderId,
        paymentPolicy: commercial.paymentPolicy || null,
        projectCreationKey: switchKey,
        projectCreationHash: switchHash,
        projectCreationComplete: true,
        userId: oldOrder.userId,
        price: finalPrice,
        totalAmount: finalPrice,
        orderVisibility: startsApproved ? 'approved' : 'pending-approval',
        status: startsApproved ? 'in_progress' : 'pending',
        isWebsiteProject: true,
        isPartialPayment,
        currentInstallment: 1,
        installments,
        paidAmount: 0,
        remainingAmount: finalPrice,
        paymentComplete: isFree,
        switchedFromOrderId: oldOrder._id,
        packageSwitchMeta: switchInMeta,
        projectSnapshot: {
          displayName: String(body.projectName || '').trim() || packageItem.name,
          categoryLabel: categoryEntry.label,
          category: packageItem.category,
          startingNodeTitle: categoryEntry.startingNodeTitle || 'Project Started',
          basePrice: commercial.basePrice,
          referenceTotal: commercial.referenceTotal,
          finalPrice,
          features,
          salesAgreement: commercial.agreement,
          ...(commercial.agreement.offer
            ? { offer: { slug: commercial.agreement.offer.slug, title: commercial.agreement.offer.title } }
            : {}),
        },
        orderItems: [
          {
            id: `project:${packageItem.category}`,
            name: packageItem.name,
            type: 'main',
            quantity: 1,
            originalPrice: commercial.basePrice,
            finalPrice: commercial.basePrice,
          },
          ...features.map((feature) => ({
            id: String(feature.featureId),
            name: feature.name,
            type: 'feature',
            quantity: feature.quantity,
            originalPrice: feature.unitPrice,
            finalPrice: feature.price,
          })),
        ],
      };

      newOrder = new Order(orderData);
      initializeProjectTimeline({ order: newOrder, startingNodeTitle: orderData.projectSnapshot.startingNodeTitle, actorId, now });
      await newOrder.save({ session });

      if (isPartialPayment) {
        let creditLeftPaise = appliedPaise;
        let legCursor = 0;
        for (let i = 0; i < newOrder.installments.length; i += 1) {
          const inst = newOrder.installments[i];
          const instPaise = cents(inst.amount);
          const shouldCreateInvoice = i === 0 || creditLeftPaise > 0;
          if (!shouldCreateInvoice) break;

          const inv = await createProjectInvoice({
            customerId: newOrder.userId,
            orderId: newOrder._id,
            amount: inst.amount,
            lineItems: buildLineItemsFromOrder(newOrder),
            installmentNumber: inst.installmentNumber,
            invoiceDate: now,
            dueDate: inst.dueDate || resolvePaymentDueDate({ order: newOrder, invoiceDate: now, cycleNumber: inst.installmentNumber }),
            session,
          });
          if (i === 0) firstInvoice = inv;

          if (creditLeftPaise > 0) {
            const takePaise = Math.min(creditLeftPaise, instPaise);
            legCursor = await allocateCreditAcrossLegs({
              switchKey,
              userId: newOrder.userId,
              oldOrderId: oldOrder._id,
              newOrderId: newOrder._id,
              newInvoiceId: inv._id,
              amountPaise: takePaise,
              sourceLegs: oldSummary.legs,
              totalPaidPaise: oldSummary.totalPaid * 100,
              oldPackageName: oldSummary.packageName,
              newPackageName: packageItem.name,
              legIndexStart: legCursor,
              session,
            });
            creditLeftPaise -= takePaise;
            inv.amountPaid = money(takePaise);
            inv.status = takePaise >= instPaise ? 'paid' : 'partially_paid';
            inv.paidDate = takePaise >= instPaise ? now : null;
            inv.paymentMethod = oldSummary.legs?.length > 1 ? 'combined' : (oldSummary.legs?.[0]?.method || 'upi');
            await inv.save({ session });

            if (takePaise >= instPaise) {
              inst.paid = true;
              inst.paidDate = now;
              inst.paymentStatus = 'none';
              inst.transactionId = `${switchKey}-TO-${legCursor}`;
            }
          }
        }
        const nextUnpaid = newOrder.installments.find((row) => !row.paid);
        if (nextUnpaid) newOrder.currentInstallment = nextUnpaid.installmentNumber;
      } else {
        firstInvoice = await createProjectInvoice({
          customerId: newOrder.userId,
          orderId: newOrder._id,
          amount: finalPrice,
          lineItems: buildLineItemsFromOrder(newOrder),
          invoiceDate: now,
          dueDate: resolvePaymentDueDate({ order: newOrder, invoiceDate: now, cycleNumber: 1 }),
          session,
        });
        if (appliedPaise > 0) {
          await allocateCreditAcrossLegs({
            switchKey,
            userId: newOrder.userId,
            oldOrderId: oldOrder._id,
            newOrderId: newOrder._id,
            newInvoiceId: firstInvoice._id,
            amountPaise: appliedPaise,
            sourceLegs: oldSummary.legs,
            totalPaidPaise: oldSummary.totalPaid * 100,
            oldPackageName: oldSummary.packageName,
            newPackageName: packageItem.name,
            session,
          });
          firstInvoice.amountPaid = money(appliedPaise);
          firstInvoice.status = remainingDuePaise === 0 ? 'paid' : 'partially_paid';
          firstInvoice.paidDate = remainingDuePaise === 0 ? now : null;
          firstInvoice.paymentMethod = oldSummary.legs?.length > 1 ? 'combined' : (oldSummary.legs?.[0]?.method || 'upi');
          await firstInvoice.save({ session });
        } else if (isFree) {
          firstInvoice.status = 'paid';
          firstInvoice.paidDate = now;
          await firstInvoice.save({ session });
        }
      }

      await setOrderPaidAmount(newOrder, { session });
      newOrder.paymentComplete = cents(newOrder.remainingAmount) === 0;
      if (newOrder.paymentComplete) {
        markOrderApproved(newOrder, { actorId, actorType: ACTOR_TYPE.ADMIN });
      }
      await newOrder.save({ session });
      if (recordPayment && cents(newOrder.remainingAmount) > 0) {
        const beforeRemain = Number(newOrder.remainingAmount || 0);
        const settled = await recordAdminProjectPaymentInSession({
          order: newOrder,
          actorId,
          payment: recordPayment,
          preparedEvidence,
          session,
          paidAt: paymentDate || now,
        });
        newOrder = settled.order;
        firstInvoice = settled.invoice || firstInvoice;
        const afterRemain = Number(newOrder.remainingAmount || 0);
        newOrder.packageSwitchMeta = {
          ...switchInMeta,
          balanceDue: afterRemain,
          recordedAtSwitch: Math.max(0, beforeRemain - afterRemain),
        };
        await newOrder.save({ session });
      } else {
        await syncProjectFinalInvoice(newOrder, { session });
      }
    }

    const oldVisibility = oldOrder.orderVisibility;
    oldOrder.orderVisibility = 'switched';
    if (oldOrder.isServicePlan) {
      oldOrder.servicePlanStatus = 'switched';
      oldOrder.serviceAutoRenew = false;
      oldOrder.serviceNextBillingDate = null;
      oldOrder.paidAmount = Math.max(0, Number(oldOrder.paidAmount || 0) - money(appliedPaise + excessPaise));
    } else {
      await setOrderPaidAmount(oldOrder, { session });
    }
    oldOrder.switchedToOrderId = newOrder._id;
    oldOrder.packageSwitchMeta = {
      direction: 'out',
      switchedAt: now,
      switchedBy: actorId,
      toOrderId: newOrder._id,
      toPackageId: packageItem.id,
      toPackageName: packageItem.name,
      toBilling: packageItem.billing || 'one_time',
      toTotalAmount: money(newTotalPaise),
      oldPackageName: oldSummary.packageName,
      oldTotalAmount: oldSummary.oldTotal,
      oldPaidAmount: oldSummary.totalPaid,
      creditTransferred: money(appliedPaise),
      refundTotal,
      refunds,
      reason,
    };
    logSwitched(oldOrder, {
      actorId,
      actorType: ACTOR_TYPE.ADMIN,
      reason: reason || null,
      fromVisibility: oldVisibility,
      metadata: {
        toOrderId: String(newOrder._id),
        toPackageId: packageItem.id,
        creditTransferred: money(appliedPaise),
        refundTotal,
      },
    });
    await oldOrder.save({ session });

    resultPayload = {
      oldOrder,
      newOrder,
      firstInvoice,
      client,
      summary: {
        oldPackageName: oldSummary.packageName,
        newPackageName: packageItem.name,
        newTotalAmount: money(newTotalPaise),
        creditApplied: money(appliedPaise),
        balanceDue: Number(newOrder.remainingAmount ?? money(remainingDuePaise)),
        recordedAtSwitch: Number(newOrder.packageSwitchMeta?.recordedAtSwitch || 0),
        refundTotal,
        refunds,
        switchedAt: now,
        reason,
      },
    };
  });

  if (resultPayload && isMonthly) {
    if (resultPayload.firstInvoice?.status === 'paid') {
      resultPayload.newOrder = await startPaidPackagePlan({
        order: resultPayload.newOrder,
        invoice: resultPayload.firstInvoice,
      });
    } else {
      await syncServiceBillingStatement(resultPayload.newOrder);
    }
  }

  return { ...resultPayload, reused: false };
}

module.exports = {
  assertSwitchableOrder,
  buildOrderCreditSummary,
  executePackageSwitch,
};
