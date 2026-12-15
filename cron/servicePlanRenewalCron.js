const cron = require('node-cron');
const orderModel = require('../models/orderProductModel');
const invoiceModel = require('../models/invoiceModel');
const { createProjectInvoice } = require('../helpers/paymentRecording');
const { getNextCycleNumber, isFinalCycle, isFixedTenureService, getCycleDates, resolveServiceRenewalPrice } = require('../helpers/serviceBillingSchedule');
const { syncServiceBillingStatement } = require('../helpers/serviceBillingStatement');
const { planExpired, projectDeactivated } = require('../helpers/actionEvents');
const { resolvePaymentDueDate, resolveGraceCutoff, resolveDueDaysFromOrder, resolveGraceEndAction } = require('../helpers/paymentDueDate');
const { hasForceTrailForOrder, hasOneTimeProjectUpload } = require('../helpers/actionRuleWorker');

// Hard system rule: once a service plan's unpaid invoice passes its dueDate, mark it overdue.
// Pause the plan once dueDate + unpaid grace days (graceCutoff) passes.
const pauseOverdueServicePlans = async (now = new Date()) => {
  const nowMs = new Date(now).getTime();
  const overdueInvoices = await invoiceModel.find({
    invoiceType: { $in: ['project', 'plan_renewal'] },
    status: { $in: ['unpaid', 'partially_paid', 'overdue'] },
    dueDate: { $lte: now },
  }).select('_id orderId status amount amountPaid dueDate').lean();
  const unpaidOverdue = overdueInvoices.filter((inv) => Number(inv.amount || 0) > Number(inv.amountPaid || 0));
  if (!unpaidOverdue.length) return 0;

  const orderIds = [...new Set(unpaidOverdue.map((inv) => String(inv.orderId)).filter(Boolean))];
  const activePlans = await orderModel.find({
    _id: { $in: orderIds },
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
  });
  if (!activePlans.length) return 0;

  const activeOrderSet = new Set(activePlans.map((o) => String(o._id)));
  const markOverdueIds = unpaidOverdue
    .filter((inv) => inv.status === 'unpaid' && activeOrderSet.has(String(inv.orderId)))
    .map((inv) => inv._id);
  if (markOverdueIds.length) {
    await invoiceModel.updateMany({ _id: { $in: markOverdueIds }, status: 'unpaid' }, { $set: { status: 'overdue' } });
  }

  const invByOrder = new Map();
  for (const inv of unpaidOverdue) {
    const oid = String(inv.orderId);
    const prev = invByOrder.get(oid);
    if (!prev || new Date(inv.dueDate).getTime() < new Date(prev.dueDate).getTime()) invByOrder.set(oid, inv);
  }

  let pausedCount = 0;
  for (const plan of activePlans) {
    if (await hasForceTrailForOrder(plan)) continue;
    const graceAction = plan.salesPackage?.package?.monthly?.graceEndAction || 'pause_and_expire';
    if (graceAction === 'keep_active') continue;
    const inv = invByOrder.get(String(plan._id));
    const cutoff = resolveGraceCutoff({ order: plan, invoice: inv });
    if (cutoff && cutoff.getTime() > nowMs) continue;
    plan.servicePlanStatus = 'paused';
    await plan.save();
    await syncServiceBillingStatement(plan).catch(() => {});
    await require('../helpers/actionEvents').planExpired(plan).catch((err) => console.error('[action plan.expired]', err.message));
    pausedCount += 1;
  }
  return pausedCount;
};

// Optional one-time package rule: when graceDays > 0 and graceEndAction === 'auto_cancel',
// cancel strictly zero-payment orders with no pending UPI once max(dueDate, createdAt) + graceDays <= now.
// Orders with any payment (paidAmount > 0) are NEVER auto-cancelled.
const expireUnpaidOneTimeProjects = async (now = new Date()) => {
  const nowMs = new Date(now).getTime();
  const overdueInvoices = await invoiceModel.find({
    invoiceType: 'project',
    status: { $in: ['unpaid', 'overdue'] },
    dueDate: { $lte: now },
    amount: { $gt: 0 },
  }).select('_id orderId status amount amountPaid dueDate').lean();
  const zeroPaid = overdueInvoices.filter((inv) => Number(inv.amountPaid || 0) <= 0);
  if (!zeroPaid.length) return 0;

  const orderIds = [...new Set(zeroPaid.map((inv) => String(inv.orderId)).filter(Boolean))];
  const candidates = await orderModel.find({
    _id: { $in: orderIds },
    isServicePlan: { $ne: true },
    orderVisibility: { $in: ['approved', 'visible'] },
    $or: [{ paidAmount: { $lte: 0 } }, { paidAmount: { $exists: false } }],
  });
  if (!candidates.length) return 0;

  const invByOrder = new Map();
  for (const inv of zeroPaid) {
    const oid = String(inv.orderId);
    const prev = invByOrder.get(oid);
    if (!prev || new Date(inv.dueDate).getTime() < new Date(prev.dueDate).getTime()) invByOrder.set(oid, inv);
  }

  const Transaction = require('../models/transactionModel');
  let cancelledCount = 0;
  for (const order of candidates) {
    if (Number(order.paidAmount || 0) > 0) continue;
    if (await hasForceTrailForOrder(order)) continue;
    const graceDays = resolveDueDaysFromOrder(order);
    if (!(graceDays > 0) || resolveGraceEndAction(order) !== 'auto_cancel') continue;
    const inv = invByOrder.get(String(order._id));
    if (!inv) continue;
    const cutoff = resolveGraceCutoff({ order, invoice: inv, graceDays, protectBackdated: true });
    if (!cutoff || cutoff.getTime() > nowMs) continue;
    const hasPendingUpi = await Transaction.exists({ orderId: order._id, status: 'pending', paymentStatus: 'pending-approval' });
    if (hasPendingUpi) continue;
    order.orderVisibility = 'cancelled';
    await order.save();
    await invoiceModel.updateMany(
      { orderId: order._id, invoiceType: 'project', status: { $in: ['unpaid', 'overdue'] }, amountPaid: { $lte: 0 } },
      { $set: { status: 'cancelled' } },
    );
    await require('../helpers/actionEvents').projectCancelled(order).catch((err) => console.error('[action project.cancelled]', err.message));
    cancelledCount += 1;
  }
  return cancelledCount;
};

const syncDueServiceCycles = async (orderId, now = new Date(), { skipNotifications = false } = {}) => {
  const nowMs = new Date(now).getTime();
  let service = await orderModel.findById(orderId);
  if (!service?.isServicePlan) return service;

  let expiredNow = false;
  while (
    service.servicePlanStatus === 'active' &&
    ((service.serviceNextBillingDate && new Date(service.serviceNextBillingDate).getTime() <= nowMs) ||
      (service.servicePlanEndDate && new Date(service.servicePlanEndDate).getTime() <= nowMs))
  ) {
    if (service.servicePlanEndDate && new Date(service.servicePlanEndDate).getTime() <= nowMs) {
      service.servicePlanStatus = 'expired';
      service.serviceNextBillingDate = null;
      await service.save();
      expiredNow = true;
      break;
    }
    if (service.serviceAutoRenewalStoppedAt) {
      service.servicePlanStatus = 'expired';
      service.serviceNextBillingDate = null;
      await service.save();
      expiredNow = true;
      break;
    }
    if (service.paymentPolicy) {
      const beforeCycle = Number(service.serviceCurrentCycleNumber || 1);
      await require('../helpers/offerServiceRenewal').advanceOfferServiceCycle(service._id, now);
      service = await orderModel.findById(orderId);
      if (!service || (Number(service.serviceCurrentCycleNumber || 1) === beforeCycle && service.servicePlanStatus === 'active')) break;
      continue;
    }
    if (isFixedTenureService(service) && isFinalCycle(service, service.serviceCurrentCycleNumber)) {
      service.servicePlanStatus = 'expired';
      service.serviceNextBillingDate = null;
      await service.save();
      expiredNow = true;
      break;
    }
    if (!isFixedTenureService(service) && !service.serviceAutoRenew) {
      service.servicePlanStatus = 'inactive';
      await service.save();
      expiredNow = true;
      break;
    }
    const amount = resolveServiceRenewalPrice(service);
    if (!(amount > 0)) break;
    const cycleNumber = getNextCycleNumber(service);
    const cycle = getCycleDates(service, cycleNumber, now);
    const cycleDate = cycle.start || now;
    const dueDate = resolvePaymentDueDate({ order: service, invoiceDate: cycleDate, cycleNumber });
    const existing = await invoiceModel.findOne({ orderId: service._id, serviceCycleNumber: cycleNumber }).select('_id').lean();
    if (!existing) {
      await createProjectInvoice({
        customerId: service.userId,
        orderId: service._id,
        amount,
        lineItems: [{ name: `Cycle ${cycleNumber}: ${service.orderItems?.[0]?.name || 'Service'}`, price: amount }],
        invoiceDate: cycleDate,
        dueDate,
        invoiceType: 'plan_renewal',
        serviceCycleNumber: cycleNumber,
        isBackdated: new Date(cycleDate).getTime() < nowMs - 2 * 60 * 1000,
      });
    }
    service.serviceCurrentCycleNumber = cycleNumber;
    service.serviceCurrentCycleStart = cycle.start;
    service.serviceCurrentCycleEnd = cycle.end;
    service.serviceAccessUsedInCycle = 0;
    service.serviceNextBillingDate = cycle.end;
    await service.save();
  }

  if (service.servicePlanStatus === 'active') {
    const openInvoices = await invoiceModel.find({
      orderId: service._id,
      invoiceType: { $in: ['project', 'plan_renewal'] },
      status: { $in: ['unpaid', 'partially_paid', 'overdue'] },
    }).lean();
    const pastGrace = openInvoices.some((inv) => {
      if (Number(inv.amount || 0) <= Number(inv.amountPaid || 0)) return false;
      const cutoff = resolveGraceCutoff({ order: service, invoice: inv });
      return !cutoff || cutoff.getTime() <= nowMs;
    });
    if (pastGrace && !(await hasForceTrailForOrder(service))) {
      service.servicePlanStatus = 'paused';
      await service.save();
    }
  }

  await syncServiceBillingStatement(service);
  if (expiredNow && !skipNotifications) await planExpired(service).catch(() => {});
  return service;
};

// Paid one-time package inactivity soft-lock: only applies to new projects with frozen inactivityDeactivateDays > 0.
// Never touches 100% completed projects or projects without payment; preserves all data/nodes/messages.
const deactivateInactiveOneTimeProjects = async (now = new Date()) => {
  const nowMs = new Date(now).getTime();
  const DAY = 86400000;
  const candidates = await orderModel.find({
    isWebsiteProject: true,
    isServicePlan: { $ne: true },
    orderVisibility: { $in: ['approved', 'visible'] },
    projectDeactivated: { $ne: true },
    projectProgress: { $lt: 100 },
    'projectSnapshot.salesAgreement.package.inactivityDeactivateDays': { $gt: 0 },
    $or: [{ paidAmount: { $gt: 0 } }, { paymentComplete: true }],
  });
  const candidateIds = candidates.map((c) => c._id);
  const uploadedOrderIds = candidateIds.length
    ? new Set(
        (await require('../models/updateRequestModel').distinct('updatePlanId', { updatePlanId: { $in: candidateIds } }))
          .map((id) => String(id)),
      )
    : new Set();
  let deactivatedCount = 0;
  for (const order of candidates) {
    if (Number(order.projectProgress || 0) >= 100) continue;
    const pkg = order.projectSnapshot?.salesAgreement?.package;
    const days = Number(pkg?.inactivityDeactivateDays || 0);
    if (!(days > 0)) continue;
    const anchor = new Date(order.approvedAt || order.createdAt || now);
    if (!Number.isFinite(anchor.getTime()) || anchor.getTime() + days * DAY > nowMs) continue;
    const condition = pkg?.inactivityCondition || 'incomplete';
    if (condition === 'upload_pending' && await hasOneTimeProjectUpload(order, uploadedOrderIds)) continue;
    order.projectDeactivated = true;
    order.projectDeactivatedAt = new Date(nowMs);
    await order.save();
    await projectDeactivated(order, { deactivationReason: 'inactivity' }).catch(() => {});
    deactivatedCount += 1;
  }
  return deactivatedCount;
};

const deactivateOverdueAdvanceProjects = async (now = new Date()) => {
  const nowMs = new Date(now).getTime();
  const DAY = 86400000;
  const candidates = await orderModel.find({
    isWebsiteProject: true,
    isServicePlan: { $ne: true },
    orderVisibility: { $in: ['approved', 'visible'] },
    projectDeactivated: { $ne: true },
    projectProgress: { $lt: 100 },
    isPartialPayment: true,
    remainingAmount: { $gt: 0 },
  });
  if (!candidates.length) return 0;

  const { dueInstallment } = require('../helpers/projectDuePayment');
  const Transaction = require('../models/transactionModel');
  let deactivatedCount = 0;
  for (const order of candidates) {
    if (await hasForceTrailForOrder(order)) continue;
    const rule = order.salesPackage?.package?.paymentRule || order.projectSnapshot?.salesAgreement?.package?.paymentRule || null;
    const overdueDays = Number(rule?.overdueDeactivateDays || 0);
    if (!(overdueDays > 0)) continue;
    const dueInst = dueInstallment(order);
    if (!dueInst?.dueDate || dueInst.paid) continue;
    const dueMs = new Date(dueInst.dueDate).getTime();
    if (!Number.isFinite(dueMs) || (dueMs + overdueDays * DAY) > nowMs) continue;
    const hasPendingUpi = await Transaction.exists({ orderId: order._id, status: 'pending', paymentStatus: 'pending-approval' });
    if (hasPendingUpi) continue;
    order.projectDeactivated = true;
    order.projectDeactivatedAt = now;
    await order.save();
    await projectDeactivated(order, { deactivationReason: 'advance_overdue' }).catch((err) => console.error('[action project.deactivated]', err.message));
    deactivatedCount += 1;
  }
  return deactivatedCount;
};

const processServicePlanRenewals = async (now = new Date()) => {
  await pauseOverdueServicePlans(now);
  await expireUnpaidOneTimeProjects(now);
  await deactivateOverdueAdvanceProjects(now);
  await deactivateInactiveOneTimeProjects(now);
  const dueServices = await orderModel.find({
    isServicePlan: true,
    servicePlanStatus: 'active',
    $or: [{ serviceNextBillingDate: { $lte: now } }, { servicePlanEndDate: { $lte: now } }],
  }).select('_id').lean();
  for (const service of dueServices) {
    await syncDueServiceCycles(service._id, now);
  }
};

const scheduleServicePlanRenewals = () => cron.schedule('5 1 * * *', () => processServicePlanRenewals().catch((error) => console.error('Service renewal cron failed:', error.message)), { timezone: 'Asia/Kolkata' });
module.exports = { processServicePlanRenewals, syncDueServiceCycles, pauseOverdueServicePlans, expireUnpaidOneTimeProjects, deactivateOverdueAdvanceProjects, deactivateInactiveOneTimeProjects, scheduleServicePlanRenewals };
