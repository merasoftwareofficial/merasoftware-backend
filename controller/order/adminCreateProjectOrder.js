const mongoose = require("mongoose");
const userModel = require("../../models/userModel");
const productModel = require("../../models/productModel");
const orderModel = require("../../models/orderProductModel");
const { requireCategoryForNewProject } = require("../../helpers/projectCategories");
const { persistAdminProject } = require('../../helpers/adminProjectCreation');
const { sellableFeatureFilter, featureLines } = require("../../helpers/featureCatalogue");
const { ADMIN_PAYMENT_METHODS, preparePaymentEvidence } = require("../../helpers/paymentEvidence");
const { sendProjectCreatedEmail } = require("../../helpers/emailService");
const { resolveProjectPricing } = require('../../helpers/projectPricing');
const { buildInstallments, buildAdvanceInstallments } = require('../../helpers/projectInstallments');
const { minimumAdvanceAmount, allowsDeferredPayment } = require('../../helpers/offerPaymentPolicy');
const { parseAdminPaymentDate } = require('../../helpers/paymentDueDate');
const { createHash } = require('node:crypto');

const PAYMENT_METHODS = ADMIN_PAYMENT_METHODS;

const DEFAULT_STARTING_NODE_TITLE = "Project Started";

const adminCreateProjectOrderController = async (req, res) => {
  try {
    const adminUser = await userModel.findById(req.userId).select("roles");
    if (req.userRole !== "admin" || !adminUser?.roles?.includes("admin")) {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const { customerId } = req.params;
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        message: "Valid customerId is required",
        error: true,
        success: false,
      });
    }

    const client = await userModel.findById(customerId).select("_id name email");
    if (!client) {
      return res.status(404).json({
        message: "Client not found",
        error: true,
        success: false,
      });
    }

    let creationKey, creationHash;
    if (req.body.creationKey) {
      if (!/^[a-zA-Z0-9-]{16,80}$/.test(req.body.creationKey)) return res.status(400).json({ success: false, message: 'Invalid project request key' });
      creationKey = `${req.userId}:${req.body.creationKey}`;
      creationHash = createHash('sha256').update(JSON.stringify({ customerId, body: req.body })).digest('hex');
      const existing = await orderModel.findOne({ projectCreationKey: creationKey });
      if (existing) {
        if (existing.projectCreationHash !== creationHash || !existing.projectCreationComplete) return res.status(409).json({ success: false, message: 'This creation request already exists. Refresh the client projects before trying again.' });
        return res.status(200).json({ success: true, error: false, message: 'Project was already created', data: existing });
      }
    }

    const {
      projectName,
      startingNodeTitle,
      category,
      totalPages,
      sellingPrice,
      featureIds: requestedFeatureIds = [],
      featureQuantities = {},
      paymentType,
      installmentCount,
      recordPayment,
      offerSlug,
    } = req.body;

    // 0 is a real price (a FREE project / 100% discount), so only a missing value is refused.
    if (!category || sellingPrice === undefined || sellingPrice === null || sellingPrice === "") {
      return res.status(400).json({
        message: "Category and selling price are required",
        error: true,
        success: false,
      });
    }

    // Back-dated start (owner decision 12 Nov 2026): the admin may record work that really began earlier, so the
    // portal, invoice, payment and client mail show that date. Never in the future; a reserved offer runs on
    // today's clock, so it cannot be back-dated. Now (or a moment ago) means not back-dated.
    let startDate = null;
    if (req.body.billingDate) {
      const picked = new Date(req.body.billingDate);
      const now = Date.now();
      if (!Number.isFinite(picked.getTime())) return res.status(400).json({ message: "Enter a valid start date", error: true, success: false });
      if (picked.getTime() > now + 2 * 60 * 1000) return res.status(400).json({ message: "The start date cannot be in the future", error: true, success: false });
      if (picked.getTime() < now - 5 * 365 * 24 * 60 * 60 * 1000) return res.status(400).json({ message: "The start date is more than 5 years ago. Check the year.", error: true, success: false });
      if (picked.getTime() < now - 2 * 60 * 1000) startDate = picked;
      if (startDate && req.body.offerReservationId) return res.status(400).json({ message: "A reserved offer starts today; it cannot be back-dated", error: true, success: false });
    }
    let explicitDueDate = null;
    if (req.body.dueDate) {
      const parsedDue = new Date(req.body.dueDate);
      if (!Number.isFinite(parsedDue.getTime())) return res.status(400).json({ message: "Enter a valid payment due date", error: true, success: false });
      explicitDueDate = parsedDue;
    }

    // Active category from the SSOT (helpers/projectCategories.js); an archived or unknown one is refused.
    const categoryEntry = await requireCategoryForNewProject(category);
    const resolvedStartingNodeTitle = startingNodeTitle?.trim() || categoryEntry.startingNodeTitle || DEFAULT_STARTING_NODE_TITLE;

    let finalPrice = Number(sellingPrice);
    if (!Number.isFinite(finalPrice) || finalPrice < 0 || Math.round(finalPrice * 100) / 100 !== finalPrice) {
      return res.status(400).json({
        message: "Selling price must be zero or more, with at most two decimal places",
        error: true,
        success: false,
      });
    }

    // A FREE project has nothing to collect: no installments and no payment to record.
    const isFree = finalPrice === 0;
    if (isFree && paymentType === "partial") {
      return res.status(400).json({
        message: "A free project cannot be split into installments",
        error: true,
        success: false,
      });
    }

    const shouldRecordPayment = !isFree && Boolean(recordPayment && recordPayment.paymentMethod);
    if (shouldRecordPayment && !PAYMENT_METHODS.includes(recordPayment.paymentMethod)) {
      return res.status(400).json({
        message: "Invalid payment method",
        error: true,
        success: false,
      });
    }
    const paymentDate = shouldRecordPayment
      ? parseAdminPaymentDate(recordPayment.paymentDate, { minDate: startDate })
      : null;

    // Everything that can be refused is checked before anything is written, so a bad payment
    // reference or a stale offer never leaves a half-created project behind.
    const preparedEvidence = shouldRecordPayment
      ? await preparePaymentEvidence({
          paymentMethod: recordPayment.paymentMethod,
          reference: recordPayment.transactionReference,
          details: recordPayment.paymentDetails || {},
          capturedVia: "admin",
        })
      : null;

    let offer = null;

    // Base price and feature prices are never trusted from the request body —
    // both are re-derived server-side from their source collections.
    let basePrice = categoryEntry.basePrice || 0;

    const requestedIds = Array.isArray(requestedFeatureIds)
      ? requestedFeatureIds.filter((id) => mongoose.Types.ObjectId.isValid(id))
      : [];
    // A feature counts only if it is offered for this project's category — the shared
    // helpers/featureCatalogue.js rule, enforced here because the route is reachable
    // directly, not only through the admin form that applies the same filter client-side.
    const featureDocs = requestedIds.length
      ? await productModel
          .find({ _id: { $in: requestedIds }, ...sellableFeatureFilter(category) })
          .select("serviceName sellingPrice price isQuantityBased compatibleWith terms")
          .lean()
      : [];
    if (requestedIds.length !== new Set(requestedIds).size || requestedIds.length !== featureDocs.length || !Array.isArray(requestedFeatureIds) || requestedIds.length !== requestedFeatureIds.length) {
      return res.status(400).json({ success: false, error: true, message: 'An additional feature is unavailable for this category. Refresh the feature list.' });
    }

    // Only a quantity-based feature may be bought more than once — decided by the
    // catalogue flag the admin sets in the Features form, never by the feature's name.
    const clientProjectFeatures = featureLines(featureDocs, featureQuantities);
    const featuresTotal = clientProjectFeatures.reduce((sum, feature) => sum + (feature.price || 0), 0);
    let referenceTotal = basePrice + featuresTotal;
    const commercial = await resolveProjectPricing({ body: req.body, category, basePrice, features: clientProjectFeatures, referenceTotal, userId: client._id, actorId: req.userId });
    if (commercial) {
      finalPrice = commercial.finalPrice;
      basePrice = commercial.basePrice;
      referenceTotal = commercial.referenceTotal;
      offer = commercial.agreement.offer;
    }

    // A monthly package is paid per billing cycle (src/docs/monthlypackage.md), never in full or in 2 / 3
    // installments; only a monthly package is. It is made as a plan (packagePlanOrder.js), as a customer's purchase is.
    const monthlyTerm = commercial?.monthly || null;
    if (Boolean(monthlyTerm) !== (paymentType === "monthly")) {
      return res.status(400).json({
        message: monthlyTerm ? "This is a monthly package: it is paid per billing cycle" : "Only a monthly package is paid per billing cycle",
        error: true,
        success: false,
      });
    }
    if (monthlyTerm) {
      const packageItem = (await require('../../helpers/salesPackages').readPackages()).find(row => row.id === req.body.packageId);
      const { buildPackagePlanOrderData, persistPackagePlanOrder, startPaidPackagePlan } = require('../../helpers/packagePlanOrder');
      const orderData = buildPackagePlanOrderData({ userId: customerId, item: packageItem, commercial, ...(startDate ? { startDate } : {}) });
      if (creationKey) { orderData.projectCreationKey = creationKey; orderData.projectCreationHash = creationHash; }
      // An admin-made package: if it starts later (the admin approves the client's payment), its start message is reviewed.
      orderData.serviceStartReview = true;
      // Agreed pay-later offer terms: the plan works before payment (as customerCreateServicePlanOrder.js).
      if (!shouldRecordPayment && require('../../helpers/offerPaymentPolicy').allowsDeferredPayment(commercial.paymentPolicy)) orderData.orderVisibility = 'approved';
      const { order, invoice, reused } = await persistPackagePlanOrder({
        orderData, actorId: req.userId, sourceOffer: commercial.sourceOffer, sourceReservationId: commercial.sourceReservationId,
        payment: shouldRecordPayment ? { kind: 'admin', recordPayment, preparedEvidence, paidAt: paymentDate } : null, startDate, explicitDueDate,
      });
      const reviewStart = !reused && require('../../helpers/emailController').hasActiveRequestScope();
      let saved = reused ? order : await startPaidPackagePlan({ order, invoice, reviewStart });
      if (!reused && startDate && saved?.servicePlanStatus === 'active') {
        saved = await require('../../cron/servicePlanRenewalCron').syncDueServiceCycles(saved._id, new Date(), { skipNotifications: true });
      }
      if (!reused) {
        await require('../../helpers/actionEvents').projectCreated(order, { isBackdated: Boolean(startDate) }).catch(err => console.error('[action project.created]', err.message));
      }
      // Pay-later terms: the plan is working before payment, so it has started (the paid case is told by the cycle settlement).
      if (!reused && (invoice.status === 'paid' || orderData.orderVisibility === 'approved')) {
        if (reviewStart) await require('../../helpers/servicePlanNotifications').prepareAdminStartReview(order._id, invoice);
        else if (invoice.status !== 'paid') require('../../helpers/servicePlanNotifications').notifyPlanStarted(order._id, invoice);
      }
      return res.status(reused ? 200 : 201).json({ message: "Monthly package started as a plan", success: true, error: false, data: saved });
    }
    const minAdvance = !isFree && commercial?.paymentPolicy
      ? minimumAdvanceAmount({ paymentPolicy: commercial.paymentPolicy }, finalPrice)
      : null;
    let selectedAdvance = null;
    const hasAdvanceInput = req.body.advanceAmount !== undefined && req.body.advanceAmount !== null && req.body.advanceAmount !== "";
    if (hasAdvanceInput) {
      if (minAdvance == null) {
        return res.status(400).json({
          message: "Advance payment is not enabled for this package or offer",
          error: true,
          success: false,
        });
      }
      const rawAdvance = Number(req.body.advanceAmount);
      const rounded = Math.round(rawAdvance * 100) / 100;
      if (!Number.isFinite(rawAdvance) || Math.abs(rawAdvance * 100 - Math.round(rawAdvance * 100)) > 0.00001
        || rounded < minAdvance || rounded > finalPrice) {
        return res.status(400).json({
          message: `Advance payment must be between ₹${minAdvance} and ₹${finalPrice}`,
          error: true,
          success: false,
        });
      }
      selectedAdvance = rounded;
    } else if (minAdvance != null && paymentType === "partial") {
      selectedAdvance = minAdvance;
    }
    const isPartialPayment = !isFree && (paymentType === "partial" || (selectedAdvance != null && selectedAdvance < finalPrice));
    // A project order must never be born `approved` without a real payment recorded. When admin
    // defers payment ("Just Add Project, Let Client Pay the Bill"), the order stays
    // `pending-approval`; the same approveProjectOrder.js "record payment to approve" flow closes it out
    // later. Only when a payment IS recorded at creation time (shouldRecordPayment) is the order
    // born approved, right below where that payment actually gets settled. The one exception is a
    // FREE project: there is nothing to pay, so it is fully settled and approved from birth.
    const startsApproved = shouldRecordPayment || isFree || allowsDeferredPayment(commercial?.paymentPolicy);
    const orderData = {
      paymentPolicy: commercial?.paymentPolicy || null,
      ...(creationKey ? { projectCreationKey: creationKey, projectCreationHash: creationHash } : {}),
      userId: customerId,
      price: finalPrice,
      totalAmount: finalPrice,
      orderVisibility: startsApproved ? "approved" : "pending-approval",
      status: startsApproved ? "in_progress" : "pending",
      isWebsiteProject: true,
      isPartialPayment,
      paidAmount: 0,
      remainingAmount: finalPrice,
      paymentComplete: isFree,
      projectSnapshot: {
        displayName: projectName?.trim() || commercial?.agreement.package?.name || offer?.title || categoryEntry.label,
        categoryLabel: categoryEntry.label,
        category,
        startingNodeTitle: resolvedStartingNodeTitle,
        totalPages: totalPages || undefined,
        basePrice,
        referenceTotal,
        finalPrice,
        features: clientProjectFeatures,
        // Terms of the project's add-ons and, unless a package agreement already holds them, of its category.
        terms: [...new Set([...(commercial ? [] : categoryEntry.terms || []), ...clientProjectFeatures.flatMap((feature) => feature.terms || [])])],
        ...(commercial ? { salesAgreement: commercial.agreement } : {}),
        ...(offer ? { offer: { slug: offer.slug, title: offer.title } } : {}),
      },
      orderItems: [
        { id: `project:${category}`, name: commercial?.agreement.package?.name || offer?.title || `${categoryEntry.label} (Base)`, type: "main", quantity: 1, originalPrice: basePrice, finalPrice: basePrice },
        // originalPrice is the PER-UNIT price: downloadInvoice.js prints originalPrice x quantity,
        // so putting the already-multiplied total here would bill quantity twice over.
        // Same convention as createOrder.js's feature line items.
        ...clientProjectFeatures.map((feature) => ({ id: String(feature.featureId), name: feature.name, type: "feature", quantity: feature.quantity, originalPrice: feature.unitPrice, finalPrice: feature.price })),
      ],
    };

    if (isPartialPayment) {
      if (minAdvance != null && selectedAdvance != null && selectedAdvance < finalPrice) {
        const count = Number(installmentCount) === 3 ? 3 : 2;
        const secondThreshold = commercial?.paymentPolicy?.balanceDueBasis === 'progress'
          ? commercial.paymentPolicy.balanceDueProgress
          : undefined;
        orderData.installments = buildAdvanceInstallments(finalPrice, count, selectedAdvance, { secondThreshold });
      } else {
        orderData.installments = buildInstallments(finalPrice, installmentCount);
      }
    }

    const { order, invoice, reused } = await persistAdminProject({
      orderData, startingNodeTitle: resolvedStartingNodeTitle, actorId: req.userId,
      recordPayment: shouldRecordPayment ? recordPayment : null, preparedEvidence,
      sourceOffer: commercial?.sourceOffer, sourceReservationId: commercial?.sourceReservationId, startDate, explicitDueDate, paymentDate,
    });
    // Keep request-scoped review drafts outside the retryable financial transaction.
    if (!reused) {
      await sendProjectCreatedEmail(client, order, invoice);
      await require('../../helpers/actionEvents').projectCreated(order, { isBackdated: Boolean(startDate) }).catch(err => console.error('[action project.created]', err.message));
      if (order.orderVisibility === 'approved') {
        await require('../../helpers/actionEvents').planStarted(order, { isBackdated: Boolean(startDate) }).catch(err => console.error('[action plan.started]', err.message));
      }
    }
    if (order.offerReservationId) setImmediate(() => require('../../helpers/offerReservationConfirmation').drainReservationConfirmations().catch(error => console.error('[reservation confirmation]', error.message)));
    return res.status(reused ? 200 : 201).json({
      message: "Project created successfully",
      success: true,
      error: false,
      data: order,
    });
  } catch (error) {
    console.error("Error creating project for client:", error);
    return res.status(error.code === 11000 ? 409 : error.statusCode || 500).json({
      message: error.code === 11000 ? 'This request already exists. Refresh client projects before retrying.' : error.message || "Failed to create project for client",
      error: true,
      success: false,
    });
  }
};

module.exports = adminCreateProjectOrderController;
