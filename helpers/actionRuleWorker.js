const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Event = require('../models/communicationActionEventModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const Invoice = require('../models/invoiceModel');
const Order = require('../models/orderProductModel');
const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const { ACTIONS, enabled, expandTriggerAliases } = require('./actionEvents');
const { SELECTABLE_LEAD_STATUSES, WON, OFFER_SUBSCRIPTION, UNSUBSCRIBED, DEAD, NEGATIVE, WRONG } = require('./leadStatuses');
const { teamContacts, teamRecipients } = require('./teamContacts');
const { resolveDueDaysFromOrder, resolveGraceCutoff, resolveGraceMessageValues } = require('./paymentDueDate');
const { render } = require('./emailMarkup');

// Action rules (Reminder.md §4). Every minute (index.js, ACTION_RULES_ENABLED):
// 1. each new action event stops matching scheduled runs, then plans runs for its enabled rules;
// 2. due runs are checked again (is the reason still true?) and sent.
const DAY = 86400000;
const HOUR = 3600000;
const LOCK_MS = 120000;
const OPEN = ['unpaid', 'partially_paid', 'overdue'];
const BILLED = ['project', 'plan_renewal'];
// Fail-closed SSOT filter: only new Automated Message System trails (`trailId != null`) run unless legacy mode is explicitly opted in.
const activeRuleFilter = () => (process.env.ACTION_RULES_LEGACY_ENABLED === 'true' ? {} : { trailId: { $ne: null } });

const COUNTRY_CODE_TZ = [
  ['971', 'Asia/Dubai'],
  ['966', 'Asia/Riyadh'],
  ['974', 'Asia/Qatar'],
  ['965', 'Asia/Kuwait'],
  ['91', 'Asia/Kolkata'],
  ['65', 'Asia/Singapore'],
  ['61', 'Australia/Sydney'],
  ['64', 'Pacific/Auckland'],
  ['44', 'Europe/London'],
  ['49', 'Europe/Berlin'],
  ['33', 'Europe/Paris'],
  ['1', 'America/Toronto'],
];

function resolveTimeZoneForRule(rule, clientPhone = '') {
  if (!rule || rule.audience === 'admin' || rule.repeat?.timezoneMode !== 'client_local') return 'Asia/Kolkata';
  const { normalizePhone } = require('./whatsappQueue');
  const normalized = normalizePhone(clientPhone || '') || '';
  if (!normalized) return 'Asia/Kolkata';
  const hit = COUNTRY_CODE_TZ.find(([prefix]) => normalized.startsWith(prefix));
  return hit ? hit[1] : 'Asia/Kolkata';
}

function parseHHMM(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function getZonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function zonedWallTimeToUtc(year, month, day, hour, minute, timeZone) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = targetUtc;
  for (let i = 0; i < 2; i++) {
    const p = getZonedParts(new Date(utc), timeZone);
    const actualUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    utc -= actualUtc - targetUtc;
  }
  return new Date(utc);
}

function computeWindowSlotsForDay(year, month, day, timeZone, windowStart, windowEnd, perDay) {
  const sMin = parseHHMM(windowStart);
  if (sMin === null) return [];
  const count = Math.max(1, Number(perDay || 1));
  if (count === 1) {
    return [zonedWallTimeToUtc(year, month, day, Math.floor(sMin / 60), sMin % 60, timeZone)];
  }
  const eMin = parseHHMM(windowEnd);
  if (eMin === null || eMin <= sMin) {
    return [zonedWallTimeToUtc(year, month, day, Math.floor(sMin / 60), sMin % 60, timeZone)];
  }
  const out = [];
  for (let slot = 0; slot < count; slot++) {
    const mins = Math.round(sMin + (slot * (eMin - sMin)) / (count - 1));
    out.push(zonedWallTimeToUtc(year, month, day, Math.floor(mins / 60), mins % 60, timeZone));
  }
  return out;
}

function addLocalCalendarDays(year, month, day, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function nextWindowSlotAfter(afterMs, everyDays, perDay, windowStart, windowEnd, timeZone) {
  const base = getZonedParts(new Date(afterMs), timeZone);
  const todaySlots = computeWindowSlotsForDay(base.year, base.month, base.day, timeZone, windowStart, windowEnd, perDay);
  const laterToday = todaySlots.find(d => +d > afterMs);
  if (laterToday) return laterToday;
  const nextCal = addLocalCalendarDays(base.year, base.month, base.day, Math.max(1, everyDays));
  const nextSlots = computeWindowSlotsForDay(nextCal.year, nextCal.month, nextCal.day, timeZone, windowStart, windowEnd, perDay);
  return nextSlots[0] || new Date(afterMs + Math.max(1, everyDays) * DAY);
}

function nextHourlySlotAfter(afterMs, everyHours, windowStart, windowEnd, timeZone) {
  const candMs = afterMs + Math.max(1, Number(everyHours || 1)) * HOUR;
  const sMin = parseHHMM(windowStart);
  const eMin = parseHHMM(windowEnd);
  if (sMin === null || eMin === null || eMin <= sMin) return new Date(candMs);
  const parts = getZonedParts(new Date(candMs), timeZone);
  const candMin = parts.hour * 60 + parts.minute;
  if (candMin < sMin) {
    return zonedWallTimeToUtc(parts.year, parts.month, parts.day, Math.floor(sMin / 60), sMin % 60, timeZone);
  }
  if (candMin > eMin) {
    const nextCal = addLocalCalendarDays(parts.year, parts.month, parts.day, 1);
    return zonedWallTimeToUtc(nextCal.year, nextCal.month, nextCal.day, Math.floor(sMin / 60), sMin % 60, timeZone);
  }
  return new Date(candMs);
}

function orderHasUnpaidFields(order) {
  if (!order) return false;
  if (Array.isArray(order.installments) && order.installments.some(inst => !inst?.paid)) return true;
  if (order.isPartialPayment && Number(order.remainingAmount || 0) > 0) return true;
  if (order.orderVisibility === 'pending-approval') return true;
  return false;
}

async function orderFullyPaid(orderOrId) {
  const orderId = orderOrId?._id || orderOrId;
  if (!orderId) return false;
  const hasOpenInvoice = await Invoice.exists({ orderId, invoiceType: { $in: BILLED }, status: { $in: OPEN } });
  if (hasOpenInvoice) return false;
  const order = (orderOrId && typeof orderOrId === 'object' && 'isPartialPayment' in orderOrId)
    ? orderOrId
    : await Order.findById(orderId).select('isPartialPayment remainingAmount orderVisibility installments').lean();
  if (!order) return false;
  return !orderHasUnpaidFields(order);
}

function packageSlugOf(order) {
  const pkgSlug = String(
    order?.salesPackage?.packageSlug || order?.salesPackage?.slug || order?.salesPackage?.packageId ||
    order?.salesPackage?.package?.id || order?.projectSnapshot?.salesAgreement?.package?.id ||
    order?.servicePlanSnapshot?.packageSlug || '',
  ).trim();
  if (pkgSlug) return pkgSlug;
  if (order?.isServicePlan && order?.productId) return `plan:${String(order.productId)}`;
  return '';
}

// SSOT for whether an order can accept uploads and how many remain.
// Reuses orderStatusEngine, uploadType, serviceAllowance, and projectUploadGate.
function orderUploadStatus(order) {
  const none = { allowsUploads: false, unlimited: false, remaining: 0, hasPendingUploads: false };
  if (!order) return none;
  const { getOrderState, STATUS } = require('./orderStatusEngine');
  const state = getOrderState(order);
  if (
    state.code === STATUS.CANCELLED ||
    state.code === STATUS.SWITCHED ||
    state.code === STATUS.COMPLETED ||
    order.orderVisibility === 'cancelled' ||
    order.orderVisibility === 'switched' ||
    order.orderVisibility === 'payment-rejected' ||
    order.servicePlanStatus === 'cancelled' ||
    order.servicePlanStatus === 'switched' ||
    order.servicePlanStatus === 'expired' ||
    (order.isServicePlan && order.servicePlanEndDate && new Date(order.servicePlanEndDate).getTime() <= Date.now()) ||
    order.planStatus === 'closed' ||
    order.isActive === false
  ) {
    return none;
  }
  if (order.demoMode?.active && typeof order.demoMode.uploadsRemaining === 'number') {
    const rem = Math.max(0, order.demoMode.uploadsRemaining);
    return { allowsUploads: true, unlimited: false, remaining: rem, hasPendingUploads: rem > 0 };
  }
  const { getUploadKind, UPLOAD_KIND } = require('./uploadType');
  const kind = getUploadKind(order);
  if (kind === UPLOAD_KIND.SERVICE) {
    const snap = order.servicePlanSnapshot || {};
    if (snap.capability && snap.capability !== 'upload_data' && snap.serviceBehavior !== 'portal_access_control') {
      return none;
    }
    if (snap.portalAccessCount != null || snap.limitScope) {
      const allowance = require('./serviceAllowance').uploadAllowanceNow(order);
      if (allowance.unlimited) return { allowsUploads: true, unlimited: true, remaining: null, hasPendingUploads: true };
      return { allowsUploads: true, unlimited: false, remaining: allowance.remaining, hasPendingUploads: allowance.remaining > 0 };
    }
    return { allowsUploads: true, unlimited: true, remaining: null, hasPendingUploads: true };
  }
  if (kind === UPLOAD_KIND.PROJECT) {
    const { projectAllowsUploads } = require('./projectUploadGate');
    if (!projectAllowsUploads(order)) return none;
    return { allowsUploads: true, unlimited: true, remaining: null, hasPendingUploads: true };
  }
  if (typeof order.currentMonthUpdatesRemaining === 'number' && Number.isFinite(order.currentMonthUpdatesRemaining)) {
    const rem = Math.max(0, order.currentMonthUpdatesRemaining);
    return { allowsUploads: true, unlimited: false, remaining: rem, hasPendingUploads: rem > 0 };
  }
  return { allowsUploads: true, unlimited: true, remaining: null, hasPendingUploads: true };
}

function orderHasUpload(order) {
  return !orderUploadStatus(order).hasPendingUploads;
}

// SSOT for One-Time project inactivity (`inactivityCondition === 'upload_pending'`):
// checks whether the client has submitted at least one UpdateRequest for this project.
async function hasOneTimeProjectUpload(order, uploadedOrderIds = null) {
  if (!order?._id) return false;
  if (!orderUploadStatus(order).hasPendingUploads) return true;
  if (uploadedOrderIds instanceof Set) return uploadedOrderIds.has(String(order._id));
  if (uploadedOrderIds instanceof Map) return (uploadedOrderIds.get(String(order._id))?.length || 0) > 0;
  const UpdateRequest = require('../models/updateRequestModel');
  return Boolean(await UpdateRequest.exists({ updatePlanId: order._id }));
}

function orderRemainingLimit(order) {
  if (!order) return null;
  if (order.demoMode?.active && typeof order.demoMode.uploadsRemaining === 'number') {
    return order.demoMode.uploadsRemaining;
  }
  if (order.isServicePlan && (order.servicePlanSnapshot?.portalAccessCount != null || order.servicePlanSnapshot?.limitScope)) {
    return require('./serviceAllowance').uploadAllowanceNow(order).remaining;
  }
  if (typeof order.currentMonthUpdatesRemaining === 'number' && Number.isFinite(order.currentMonthUpdatesRemaining)) {
    return order.currentMonthUpdatesRemaining;
  }
  return null;
}

function matchesRemainingLimit(order, remainingLimit, minLimit, maxLimit) {
  const hasMin = minLimit !== null && minLimit !== undefined;
  const hasMax = maxLimit !== null && maxLimit !== undefined;
  if (!hasMin && !hasMax) return true;
  const status = order ? orderUploadStatus(order) : null;
  if (status) {
    if (!status.allowsUploads) return false;
    if (status.unlimited) return !hasMax;
    if (hasMin && status.remaining < Number(minLimit)) return false;
    if (hasMax && status.remaining > Number(maxLimit)) return false;
    return true;
  }
  if (remainingLimit === null || remainingLimit === undefined) return false;
  if (hasMin && remainingLimit < Number(minLimit)) return false;
  if (hasMax && remainingLimit > Number(maxLimit)) return false;
  return true;
}

const ORDER_CONTEXT_SELECT = 'userId productId orderItems servicePlanSnapshot salesPackage projectSnapshot orderVisibility status servicePlanStatus serviceAutoRenew serviceAutoRenewalStoppedAt servicePlanEndDate serviceNextBillingDate serviceBillingCycleMonths serviceCurrentCycleStart serviceCurrentCycleStartDate serviceCurrentCycleNumber serviceTotalCycles serviceBillingTenureMonths serviceCyclePrice serviceStartNotifiedAt serviceAccessUsedInCycle isServicePlan isWebsiteProject isActive planStatus createdAt currentMonthUpdatesRemaining demoMode projectProgress isPartialPayment remainingAmount currentInstallment installments paymentPolicy expectedCompletionDate deactivationCountdown projectDeactivated projectDeactivatedAt automationPause rejectionReason complimentaryUpgrades';

function resolveUpgradeForEvent(order, details = null) {
  const upgradeId = details?.upgradeId ? String(details.upgradeId) : '';
  if (!upgradeId || !Array.isArray(order?.complimentaryUpgrades)) return null;
  return order.complimentaryUpgrades.find(item => String(item?._id) === upgradeId) || null;
}

function isMonthlyOrder(order, invoice = null) {
  if (invoice?.invoiceType === 'plan_renewal') return true;
  if (order?.isServicePlan === true) return true;
  const spBilling = order?.salesPackage?.package?.billing || order?.salesPackage?.billing || '';
  if (spBilling) return spBilling === 'monthly';
  return Boolean(order?.salesPackage);
}

function resolveOneTimePackageConfig(order) {
  return order?.projectSnapshot?.salesAgreement?.package || order?.salesPackage?.package || null;
}

function resolveOneTimeDeactivationDate(order) {
  if (!order || order.projectDeactivated || Number(order.projectProgress || 0) >= 100) return null;
  if (order.isServicePlan && !order.isWebsiteProject) return null;
  const pkg = resolveOneTimePackageConfig(order);
  const overdueDays = Number((pkg?.paymentRule || order?.paymentPolicy)?.overdueDeactivateDays || 0);
  if (order.isPartialPayment && Number(order.remainingAmount || 0) > 0 && overdueDays > 0) {
    const dueInst = require('./projectDuePayment').dueInstallment(order);
    if (dueInst?.dueDate && !dueInst.paid) {
      const dueMs = +new Date(dueInst.dueDate);
      if (Number.isFinite(dueMs)) return new Date(dueMs + overdueDays * DAY);
    }
  }
  const days = Number(pkg?.inactivityDeactivateDays || 0);
  if (!Number.isFinite(days) || days <= 0 || !order.createdAt) return null;
  const createdMs = +new Date(order.createdAt);
  if (!Number.isFinite(createdMs)) return null;
  return new Date(createdMs + days * DAY);
}

function resolveDeactivationReason(eventDetails, order) {
  const explicit = String(eventDetails?.deactivationReason || '').trim();
  if (explicit === 'advance_overdue' || explicit === 'inactivity') return explicit;
  return (order?.isPartialPayment && Number(order?.remainingAmount || 0) > 0) ? 'advance_overdue' : 'inactivity';
}

function matchesDeactivationReason(conds, reason, order) {
  if (!conds.includes('advance_overdue') && !conds.includes('inactivity')) return true;
  const resolved = reason || resolveDeactivationReason(null, order);
  if (conds.includes('advance_overdue') && resolved !== 'advance_overdue') return false;
  if (conds.includes('inactivity') && resolved !== 'inactivity') return false;
  return true;
}

async function orderHasPendingApproval(order) {
  if (!order?._id) return false;
  if (Array.isArray(order.installments) && order.installments.some(inst => inst?.paymentStatus === 'pending-approval')) {
    return true;
  }
  const Transaction = require('../models/transactionModel');
  return !!(await Transaction.exists({ orderId: order._id, status: 'pending', paymentStatus: 'pending-approval' }));
}

async function resolveEventContext(event, { needsPendingCheck = true, needsUploadCheck = true } = {}) {
  const entityType = ACTIONS[event.action]?.entityType || 'none';
  const originSurface = String(event.details?.originSurface || '').trim();
  if (entityType === 'none' || entityType === 'package_start' || entityType === 'final_message') {
    let linkedOrder = null;
    if (entityType === 'none' && event.orderId) {
      linkedOrder = await Order.findById(event.orderId).select(ORDER_CONTEXT_SELECT).lean();
    }
    const detailSlug = entityType === 'package_start' ? String(event.details?.packageId || '').trim() : '';
    const detailMonthly = entityType === 'package_start' ? event.details?.billing === 'monthly' : false;
    return {
      invoice: null, order: linkedOrder, isPaid: false, isPendingApproval: false, isInstallmentDue: false,
      progress: Number(linkedOrder?.projectProgress ?? event.details?.progress ?? 0),
      remainingLimit: orderRemainingLimit(linkedOrder) ?? (event.details?.remainingLimit ?? null),
      isMonthly: detailMonthly || isMonthlyOrder(linkedOrder),
      isOfferPayment: !!linkedOrder?.paymentPolicy,
      offerOffsets: Array.isArray(linkedOrder?.paymentPolicy?.reminderOffsets) ? linkedOrder.paymentPolicy.reminderOffsets : [],
      packageSlug: detailSlug || packageSlugOf(linkedOrder),
      originSurface, dueDate: event.details?.dueDate || null, expiryDate: linkedOrder?.serviceNextBillingDate || null, deadlineDate: linkedOrder?.expectedCompletionDate || null,
    };
  }
  if (entityType === 'reservation') {
    const Reservation = require('../models/offerReservationModel');
    const row = await Reservation.findById(event.entityId).select('expiresAt extendedUntil').lean();
    const dueDate = row ? (row.extendedUntil || row.expiresAt) : (event.details?.dueDate || null);
    return {
      invoice: null, order: null, isPaid: false, isPendingApproval: false, isInstallmentDue: false,
      progress: 0, remainingLimit: null,
      isMonthly: false, isOfferPayment: false, offerOffsets: [], packageSlug: '',
      originSurface, dueDate, expiryDate: dueDate, deadlineDate: dueDate,
    };
  }
  let invoice = null;
  let order = null;
  if (entityType === 'invoice') {
    invoice = await Invoice.findById(event.entityId).select('orderId userId invoiceNumber invoiceType status amount amountPaid dueDate installmentNumber createdAt').lean();
    order = invoice?.orderId ? await Order.findById(invoice.orderId).select(ORDER_CONTEXT_SELECT).lean() : null;
  } else {
    order = await Order.findById(event.entityId).select(ORDER_CONTEXT_SELECT).lean();
    if (order) {
      const invSelect = 'orderId userId invoiceNumber invoiceType status amount amountPaid dueDate installmentNumber createdAt';
      invoice = await Invoice.findOne({ orderId: order._id, invoiceType: { $in: BILLED }, status: { $in: OPEN } })
        .select(invSelect).sort({ createdAt: 1 }).lean();
      if (!invoice) {
        invoice = await Invoice.findOne({ orderId: order._id, invoiceType: { $in: BILLED }, status: { $ne: 'cancelled' } })
          .select(invSelect).sort({ createdAt: -1 }).lean();
      }
    }
  }
  const dueInst = order ? require('./projectDuePayment').dueInstallment(order) : null;
  const isPaid = entityType === 'invoice'
    ? (invoice ? !OPEN.includes(invoice.status) : await orderFullyPaid(order))
    : (order ? await orderFullyPaid(order) : (invoice ? !OPEN.includes(invoice.status) : false));
  const isPendingApproval = (!isPaid && needsPendingCheck && order) ? await orderHasPendingApproval(order) : false;
  const isInstallmentDue = !!dueInst || !!(invoice?.installmentNumber && OPEN.includes(invoice.status));
  const progress = Number(order?.projectProgress ?? event.details?.progress ?? 0);
  const remainingLimit = orderRemainingLimit(order) ?? (event.details?.remainingLimit ?? null);
  const isMonthly = isMonthlyOrder(order, invoice);
  const isOfferPayment = !!order?.paymentPolicy;
  const offerOffsets = Array.isArray(order?.paymentPolicy?.reminderOffsets) ? order.paymentPolicy.reminderOffsets : [];
  const packageSlug = packageSlugOf(order);
  const hasUploaded = (needsUploadCheck && order) ? await orderHasUpload(order) : false;
  const matchedUpgrade = resolveUpgradeForEvent(order, event?.details);
  const upgradeTargetDate = matchedUpgrade?.expectedCompletionDate || event?.details?.expectedCompletionDate || null;
  const openInvoiceDue = (invoice && OPEN.includes(invoice.status)) ? invoice.dueDate : null;
  const dueDate = dueInst
    ? (dueInst.dueDate || null)
    : (openInvoiceDue || order?.serviceNextBillingDate || upgradeTargetDate || event.details?.dueDate || null);
  const graceEndDate = resolveGraceCutoff({ order, invoice, dueDate }) || dueDate;
  const expiryDate = order?.serviceNextBillingDate || dueDate;
  const deadlineDate = upgradeTargetDate || order?.expectedCompletionDate || dueDate;
  const deactivationDate = resolveOneTimeDeactivationDate(order);
  const oneTimePkg = resolveOneTimePackageConfig(order);
  const inactivityCondition = oneTimePkg?.inactivityCondition === 'incomplete' ? 'incomplete' : 'upload_pending';
  const inactivityCountdownDays = oneTimePkg?.inactivityCountdownDays !== undefined && oneTimePkg?.inactivityCountdownDays !== null
    ? Number(oneTimePkg.inactivityCountdownDays)
    : 3;
  const monthlyPkg = order?.salesPackage?.package?.monthly || order?.projectSnapshot?.salesAgreement?.package?.monthly || null;
  const preDueReminderDays = monthlyPkg?.preDueReminderDays !== undefined ? Number(monthlyPkg.preDueReminderDays) : null;
  const graceReminderDays = monthlyPkg?.graceReminderDays !== undefined ? Number(monthlyPkg.graceReminderDays) : null;
  const deactivationReason = resolveDeactivationReason(event?.details, order);
  return { invoice, order, isPaid, isPendingApproval, isInstallmentDue, progress, remainingLimit, isMonthly, isOfferPayment, offerOffsets, packageSlug, hasUploaded, originSurface, dueDate, graceEndDate, expiryDate, deadlineDate, deactivationDate, deactivationReason, inactivityCondition, inactivityCountdownDays, preDueReminderDays, graceReminderDays };
}

function hasActiveGracePeriod({ order, invoice = null, dueDate = null, graceEndDate = null, now = Date.now() }) {
  if (resolveDueDaysFromOrder(order) <= 0) return false;
  const end = graceEndDate || resolveGraceCutoff({ order, invoice, dueDate });
  return Boolean(end && +new Date(end) >= +new Date(now));
}

function ruleConditionsOf(rule) {
  if (Array.isArray(rule?.conditions) && rule.conditions.length) return rule.conditions;
  return [rule?.condition || 'anytime'];
}

function ruleMatchesContext(rule, ctx) {
  if (Array.isArray(rule.originFilter) && rule.originFilter.length) {
    const effectiveOrigin = ctx.originSurface || 'System';
    if (!rule.originFilter.includes(effectiveOrigin)) return false;
  }
  const conds = ruleConditionsOf(rule);
  if (conds.includes('unpaid') && (ctx.isPaid || ctx.isPendingApproval)) return false;
  if (conds.includes('pending_approval') && !ctx.isPendingApproval) return false;
  if (conds.includes('paid') && !ctx.isPaid) return false;
  if (conds.includes('installment_due') && (!ctx.isInstallmentDue || ctx.isPendingApproval)) return false;
  if (conds.includes('upload_pending') && ctx.hasUploaded) return false;
  if (conds.includes('has_grace_period') && resolveDueDaysFromOrder(ctx.order) <= 0) return false;
  if (conds.includes('within_grace_period') && !hasActiveGracePeriod({ order: ctx.order, invoice: ctx.invoice, dueDate: ctx.dueDate, graceEndDate: ctx.graceEndDate })) return false;
  if (!matchesDeactivationReason(conds, ctx.deactivationReason, ctx.order)) return false;
  const isDeactivationRule = rule.baseDate === 'deactivation_date'
    || (rule.timingMode === 'package' && (rule.steps || []).some(st => st.packageStage === 'pre_deactivation' || st.packageStage === 'on_deactivation'));
  if (rule.conditionPolicy !== 'force_trail' && isDeactivationRule && ctx.order) {
    if (ctx.order.projectDeactivated || Number(ctx.progress || 0) >= 100) return false;
    if (ctx.inactivityCondition === 'upload_pending' && ctx.hasUploaded) return false;
  }
  if (Number(rule.minProgress || 0) > 0 && Number(ctx.progress || 0) < Number(rule.minProgress)) return false;
  if (rule.maxProgress !== null && rule.maxProgress !== undefined && Number(ctx.progress || 0) > Number(rule.maxProgress)) return false;
  if (!matchesRemainingLimit(ctx.order, ctx.remainingLimit, rule.minRemainingLimit, rule.maxRemainingLimit)) return false;
  const scopeKind = rule.scope?.kind || 'all';
  if (scopeKind === 'offer_payment' && !ctx.isOfferPayment) return false;
  if (scopeKind === 'monthly' && !ctx.isMonthly) return false;
  if (scopeKind === 'one_time' && ctx.isMonthly) return false;
  if (scopeKind === 'package' && (!rule.scope?.packageSlug || ctx.packageSlug !== rule.scope.packageSlug)) return false;
  if (scopeKind === 'include') {
    const inc = Array.isArray(rule.scope?.includedPackages) ? rule.scope.includedPackages : [];
    if (!inc.length || !ctx.packageSlug || !inc.includes(ctx.packageSlug)) return false;
  }
  if (scopeKind === 'exclude') {
    const exc = Array.isArray(rule.scope?.excludedPackages) ? rule.scope.excludedPackages : [];
    if (ctx.packageSlug && exc.includes(ctx.packageSlug)) return false;
  }
  return true;
}

// 3-Level Package Scope Priority SSOT:
//   3 = Specific package(s) (`include`, `package`)
//   2 = Package bunch (`monthly`, `one_time`)
//   1 = Universal / broadest (`all`, `exclude`, `offer_payment`)
// When a higher-priority matched rule has `overrideUniversal !== false`, lower-priority rules
// in the same execution group (`template` vs `reminder`/`system_action`/`stage_handoff`) are skipped.
function scopePriority(rule) {
  const kind = rule?.scope?.kind || 'all';
  if (kind === 'include' || kind === 'package') return 3;
  if (kind === 'monthly' || kind === 'one_time') return 2;
  return 1;
}

function overrideGroup(rule) {
  return rule?.kind === 'template' ? 'template' : 'reminder';
}

function filterOverriddenRules(matchedRules) {
  if (!Array.isArray(matchedRules) || matchedRules.length <= 1) return matchedRules || [];
  const maxByGroup = new Map();
  for (const rule of matchedRules) {
    const prio = scopePriority(rule);
    if (prio <= 1 || rule?.scope?.overrideUniversal === false) continue;
    const grp = overrideGroup(rule);
    if (prio > (maxByGroup.get(grp) || 0)) maxByGroup.set(grp, prio);
  }
  if (!maxByGroup.size) return matchedRules;
  return matchedRules.filter(rule => {
    const threshold = maxByGroup.get(overrideGroup(rule)) || 0;
    return threshold === 0 || scopePriority(rule) >= threshold;
  });
}

function resolveBaseDate(rule, occurredAt, dueDate, ctx) {
  const mode = rule.baseDate || 'due_date';
  if (mode === 'trigger_date') return occurredAt;
  if (mode === 'grace_end_date') return ctx?.graceEndDate || dueDate;
  if (mode === 'expiry_date') return ctx?.expiryDate || dueDate;
  if (mode === 'deadline_date') return ctx?.deadlineDate || dueDate;
  if (mode === 'deactivation_date') return ctx?.deactivationDate || dueDate;
  return dueDate;
}

function stepDueAt(step, occurredAt, dueDate) {
  const offsetMs = step.unit === 'hours'
    ? (step.hours ?? 0) * HOUR
    : (step.days !== undefined ? step.days : (step.afterDays || 0)) * DAY;
  const ref = step.timingRef || 'after_action';
  if (ref === 'after_action') return new Date(+new Date(occurredAt) + offsetMs);
  if (!dueDate) return null;
  const base = +new Date(dueDate);
  if (ref === 'before_due') return new Date(base - offsetMs);
  if (ref === 'on_due') return new Date(base);
  if (ref === 'after_due') return new Date(base + offsetMs);
  return null;
}

function packageStepDueAt(step, stepBase, ctx) {
  const stage = step.packageStage || (step.timingRef === 'before_due' ? 'pre_due' : step.timingRef === 'after_due' ? 'grace' : 'on_due');
  if (stage === 'pre_deactivation' || stage === 'on_deactivation') {
    if (ctx?.isMonthly || !ctx?.deactivationDate) return null;
    const deactMs = +new Date(ctx.deactivationDate);
    if (!Number.isFinite(deactMs)) return null;
    if (stage === 'on_deactivation') return new Date(deactMs);
    const countdownDays = Number(ctx?.inactivityCountdownDays ?? 3);
    if (!Number.isFinite(countdownDays) || countdownDays <= 0) return null;
    return new Date(deactMs - countdownDays * DAY);
  }
  if (!stepBase) return null;
  const baseMs = +new Date(stepBase);
  if (!Number.isFinite(baseMs)) return null;
  if (stage === 'pre_due') {
    const preDays = Number(ctx?.preDueReminderDays);
    if (!ctx?.isMonthly || !Number.isFinite(preDays) || preDays <= 0) return null;
    return new Date(baseMs - preDays * DAY);
  }
  if (stage === 'grace') {
    if (!ctx?.isMonthly || resolveDueDaysFromOrder(ctx?.order) <= 0 || ctx?.graceReminderDays === null || ctx?.graceReminderDays === undefined) return null;
    const graceDays = Number(ctx.graceReminderDays);
    if (!Number.isFinite(graceDays) || graceDays < 0) return null;
    return new Date(baseMs + graceDays * DAY);
  }
  return new Date(baseMs);
}

// Steps first, then repeats after the last step.
function planRuns(rule, event, dueDate = event.details?.dueDate || null, ctx = null) {
  const effectiveBase = resolveBaseDate(rule, event.occurredAt, dueDate, ctx);
  const isMultiAction = Array.isArray(rule.actions) && rule.actions.length > 1;
  const upgradeOccSuffix = event.details?.upgradeId ? `:upg:${String(event.details.upgradeId)}` : '';
  const occurrenceKey = (rule.trailId && isMultiAction && !String(event.key || '').includes(':st'))
    ? `trail:${String(rule.trailId)}:entity:${String(event.orderId || event.entityId)}${upgradeOccSuffix}`
    : event.key;
  if (rule.kind === 'system_action' || rule.kind === 'stage_handoff') {
    const hasExplicitBase = Boolean(rule.baseDate && rule.baseDate !== 'trigger_date');
    if (hasExplicitBase && !effectiveBase) return [];
    const isDueAnchored = hasExplicitBase && Boolean(effectiveBase);
    const anchorDue = isDueAnchored
      ? new Date(effectiveBase)
      : ((rule.anchorStep ? stepDueAt(rule.anchorStep, event.occurredAt, effectiveBase) : null) || new Date(event.occurredAt));
    const timeoutMs = Math.max(0, Number(rule.timeoutAfterDays || 0)) * DAY;
    const dueAt = new Date(+anchorDue + timeoutMs);
    // Back-date guard: never auto-expire/escalate a back-dated unpaid order immediately on creation.
    if (event.details?.isBackdated === true && +dueAt <= Date.now()) {
      return [];
    }
    return [{
      ruleId: rule._id,
      ruleRevision: rule.revision,
      source: 'action',
      action: event.action,
      audience: rule.audience || 'customer',
      runKind: rule.kind === 'stage_handoff' ? 'stage_handoff' : 'system_action',
      systemActions: Array.isArray(rule.systemActions) ? rule.systemActions : [],
      nextStageId: rule.nextStageId || null,
      occurrenceKey,
      step: 0,
      entityId: event.entityId,
      clientId: event.clientId || null,
      leadId: event.leadId || null,
      dueAt,
      channel: 'system',
      subject: rule.name || ACTIONS[event.action]?.label || 'System Action',
      text: '',
      stopOn: rule.stopOn,
      doAlso: [],
      ...(event?.details ? { eventDetails: event.details } : {}),
      matchKeys: event.matchKeys,
      status: 'scheduled',
    }];
  }
  const repeatMode = rule.repeat?.mode === 'permanent'
    ? 'permanent'
    : rule.repeat?.mode === 'until_due'
      ? 'until_due'
      : ((rule.repeat?.mode === 'limited' || (rule.repeat?.times || 0) > 0) ? 'limited' : 'off');
  const everyDays = Math.max(1, Number(rule.repeat?.everyDays || 1));
  const perDay = Math.max(1, Number(rule.repeat?.perDay || 1));
  const windowStart = parseHHMM(rule.repeat?.windowStart) !== null ? rule.repeat.windowStart : '';
  const windowEnd = rule.repeat?.windowEnd || '';
  const tz = windowStart ? resolveTimeZoneForRule(rule, ctx?.client?.phone || '') : 'Asia/Kolkata';

  const sends = [];
  if (rule.scope?.kind === 'offer_payment' && ctx?.offerOffsets?.length && effectiveBase && rule.steps?.length) {
    const baseStep = rule.steps[0];
    const baseMs = +new Date(effectiveBase);
    const sortedOffsets = [...ctx.offerOffsets].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    for (const offsetDays of sortedOffsets) {
      sends.push({ ...baseStep, dueAt: new Date(baseMs + offsetDays * DAY) });
    }
  } else {
    const isProjected = String(event.key || '').startsWith('projected:');
    const occurredMs = +new Date(event.occurredAt || Date.now());
    const nowMs = Date.now();
    const isBackdated = !isProjected && event.details?.isBackdated === true;
    const stepBase = effectiveBase || ((event.details?.fromSync || isBackdated) ? event.occurredAt : null);
    let latestBackdatedReminderStep = null;
    for (const step of rule.steps) {
      let dueAt = rule.timingMode === 'package'
        ? packageStepDueAt(step, stepBase, ctx)
        : stepDueAt(step, event.occurredAt, stepBase);
      // Skip past before_due steps on real events (e.g. Month-1 unpaid buy when dueDate is today/tomorrow).
      if (!dueAt) continue;
      if (!isProjected && step.timingRef === 'before_due' && +dueAt < occurredMs) {
        const hasFutureBase = stepBase && +new Date(stepBase) > occurredMs;
        if (hasFutureBase && rule.steps.length === 1) {
          dueAt = new Date(occurredMs);
        } else {
          continue;
        }
      }
      if (isBackdated && +dueAt < nowMs) {
        const hasFutureStepBase = Boolean(stepBase && +new Date(stepBase) > nowMs);
        if (rule.kind === 'reminder' && (step.timingRef !== 'before_due' || (hasFutureStepBase && repeatMode !== 'off'))) {
          const snapped = (repeatMode !== 'off' && windowStart && step.unit !== 'hours')
            ? nextWindowSlotAfter(nowMs, everyDays, perDay, windowStart, windowEnd, tz)
            : new Date(nowMs);
          latestBackdatedReminderStep = { ...step, dueAt: snapped };
        }
        continue;
      }
      if (rule.kind === 'reminder' && repeatMode !== 'off' && windowStart && step.unit !== 'hours') {
        if (+dueAt <= nowMs + 60000) {
          dueAt = nextWindowSlotAfter(Math.max(+dueAt, nowMs), everyDays, perDay, windowStart, windowEnd, tz);
        } else if (rule.steps.length === 1) {
          const cal = getZonedParts(dueAt, tz);
          const daySlots = computeWindowSlotsForDay(cal.year, cal.month, cal.day, tz, windowStart, windowEnd, perDay);
          const floorMs = Math.max(nowMs, occurredMs);
          const candidate = (daySlots[0] && +daySlots[0] >= floorMs)
            ? daySlots[0]
            : nextWindowSlotAfter(floorMs, everyDays, perDay, windowStart, windowEnd, tz);
          const baseBoundaryMs = effectiveBase ? +new Date(effectiveBase) : null;
          const withinDeadline = !baseBoundaryMs || rule.baseDate === 'trigger_date' || step.timingRef === 'after_due' || +candidate <= baseBoundaryMs;
          if (candidate && withinDeadline) dueAt = candidate;
        }
      }
      sends.push({ ...step, dueAt });
    }
    if (!sends.length && latestBackdatedReminderStep) sends.push(latestBackdatedReminderStep);
  }
  if (!sends.length) return [];
  const last = sends[sends.length - 1];
  const nowRepeatFloor = Date.now();
  const isBackdatedRepeat = !String(event.key || '').startsWith('projected:') && event.details?.isBackdated === true;
  const repeatAnchorMs = isBackdatedRepeat ? Math.max(+last.dueAt, nowRepeatFloor) : +last.dueAt;
  const isHourlyRepeat = repeatMode !== 'off' && rule.repeat?.unit === 'hours';
  if (isHourlyRepeat) {
    const everyHours = Math.max(1, Number(rule.repeat?.everyHours || 1));
    const repeatEndAt = repeatMode === 'limited'
      ? new Date(repeatAnchorMs + Math.max(1, Number(rule.repeat?.forDays || 1)) * DAY)
      : (repeatMode === 'until_due' && effectiveBase ? new Date(effectiveBase) : null);
    const nextDue = nextHourlySlotAfter(repeatAnchorMs, everyHours, windowStart, windowEnd, tz);
    if (!repeatEndAt || +nextDue <= +repeatEndAt) {
      sends.push({ ...last, dueAt: nextDue, repeatEndAt });
    }
  } else if (repeatMode !== 'off' && windowStart) {
    const lastMs = repeatAnchorMs;
    const baseCal = getZonedParts(new Date(lastMs), tz);
    const todaySlots = (perDay > 1 || everyDays === 1)
      ? computeWindowSlotsForDay(baseCal.year, baseCal.month, baseCal.day, tz, windowStart, windowEnd, perDay).filter(d => +d > lastMs)
      : [];
    if (repeatMode === 'permanent') {
      if (todaySlots.length) {
        todaySlots.forEach(d => sends.push({ ...last, dueAt: d }));
      } else {
        const nextCal = addLocalCalendarDays(baseCal.year, baseCal.month, baseCal.day, everyDays);
        computeWindowSlotsForDay(nextCal.year, nextCal.month, nextCal.day, tz, windowStart, windowEnd, perDay)
          .forEach(d => sends.push({ ...last, dueAt: d }));
      }
    } else if (repeatMode === 'until_due' && effectiveBase) {
      const endMs = +new Date(effectiveBase);
      for (const d of todaySlots) {
        if (+d <= endMs && sends.length < 60) sends.push({ ...last, dueAt: d });
      }
      for (let dayOffset = everyDays; sends.length < 60; dayOffset += everyDays) {
        const cal = addLocalCalendarDays(baseCal.year, baseCal.month, baseCal.day, dayOffset);
        const daySlots = computeWindowSlotsForDay(cal.year, cal.month, cal.day, tz, windowStart, windowEnd, perDay);
        if (!daySlots.length || +daySlots[0] > endMs) break;
        for (const d of daySlots) {
          if (+d <= endMs && sends.length < 60) sends.push({ ...last, dueAt: d });
        }
      }
    } else if (repeatMode === 'limited') {
      const repeatTimes = Number(rule.repeat?.times || 0) || Math.min(60, Math.max(1, Math.floor(Number(rule.repeat?.forDays || 0) / everyDays)));
      for (const d of todaySlots) sends.push({ ...last, dueAt: d });
      for (let n = 1; n <= repeatTimes && sends.length < 60; n++) {
        const cal = addLocalCalendarDays(baseCal.year, baseCal.month, baseCal.day, n * everyDays);
        for (const d of computeWindowSlotsForDay(cal.year, cal.month, cal.day, tz, windowStart, windowEnd, perDay)) {
          if (sends.length < 60) sends.push({ ...last, dueAt: d });
        }
      }
    }
  } else if (repeatMode === 'permanent') {
    // Rolling permanent repeat: schedule only the first repeat cycle; dispatchRun schedules the next one on send.
    const dayBase = repeatAnchorMs + everyDays * DAY;
    for (let slot = 0; slot < perDay; slot++) {
      const offsetMs = Math.round((slot * DAY) / perDay);
      sends.push({ ...last, dueAt: new Date(dayBase + offsetMs) });
    }
  } else if (repeatMode === 'until_due' && effectiveBase) {
    const endMs = +new Date(effectiveBase);
    for (let dayBase = repeatAnchorMs + everyDays * DAY; dayBase <= endMs && sends.length < 60; dayBase += everyDays * DAY) {
      for (let slot = 0; slot < perDay && sends.length < 60; slot++) {
        const offsetMs = Math.round((slot * DAY) / perDay);
        const at = dayBase + offsetMs;
        if (at <= endMs) sends.push({ ...last, dueAt: new Date(at) });
      }
    }
  } else if (repeatMode === 'limited') {
    const repeatTimes = Number(rule.repeat?.times || 0) || Math.min(60, Math.max(1, Math.floor(Number(rule.repeat?.forDays || 0) / everyDays)));
    for (let n = 1; n <= repeatTimes; n++) {
      const dayBase = repeatAnchorMs + n * everyDays * DAY;
      for (let slot = 0; slot < perDay; slot++) {
        const offsetMs = Math.round((slot * DAY) / perDay);
        sends.push({ ...last, dueAt: new Date(dayBase + offsetMs) });
      }
    }
  }
  // Entity-level dedupe for multi-action trail rules so overlapping events never double-send.
  return sends.map((send, step) => ({
    ruleId: rule._id,
    ruleRevision: rule.revision,
    source: 'action',
    action: event.action,
    audience: rule.audience || 'customer',
    runKind: 'message',
    occurrenceKey,
    step,
    entityId: event.entityId,
    clientId: event.clientId || null,
    leadId: event.leadId || null,
    dueAt: send.dueAt,
    ...(send.repeatEndAt ? { repeatEndAt: send.repeatEndAt } : {}),
    channel: send.channel,
    subject: send.subject || ACTIONS[event.action].label,
    text: send.text,
    stopOn: rule.stopOn,
    doAlso: Array.isArray(rule.doAlso) ? rule.doAlso : [],
    ...(event?.details ? { eventDetails: event.details } : {}),
    matchKeys: event.matchKeys,
    status: 'scheduled',
  }));
}

const DIRECT_TEMPLATE_MIGRATED = new Set([
  'template:lead.finalMessage',
  'template:website.subscription.confirm',
  'template:website.subscription.manage',
]);

/**
 * Cancels scheduled runs (and their pending WhatsApp queue rows) for the given rules.
 * When `maxRevision` is provided, only runs from revisions strictly below `maxRevision` are cancelled.
 */
async function cancelRunsForRules(ruleIds, reason, { maxRevision = null } = {}) {
  const ids = (Array.isArray(ruleIds) ? ruleIds : [ruleIds]).filter(Boolean);
  if (!ids.length) return 0;
  const filter = {
    ruleId: { $in: ids },
    source: 'action',
    status: { $in: ['scheduled', 'queued'] },
    ...(Number.isInteger(maxRevision) ? { ruleRevision: { $lt: maxRevision } } : {}),
  };
  const activeRuns = await Run.find(filter).select('_id status').lean();
  if (!activeRuns.length) return 0;
  const schedIds = activeRuns.filter(r => r.status === 'scheduled').map(r => r._id);
  if (schedIds.length) {
    await Run.updateMany({ _id: { $in: schedIds }, status: 'scheduled' }, { $set: { status: 'cancelled', reason } });
  }
  const { Queue, finishedExpiry } = require('../whatsapp/src/models.js');
  await Queue.updateMany(
    { reminderRunId: { $in: activeRuns.map(r => r._id) }, status: 'pending' },
    { $set: { status: 'cancelled', lastError: reason, expiresAt: finishedExpiry(new Date()) } },
  );
  return activeRuns.length;
}

async function handleEvent(event) {
  // Replace projected pre-renewal runs once the real plan_renewal invoice exists so reminders never double-send.
  if (event.action === 'invoice.created' && event.details?.invoiceType === 'plan_renewal' && event.orderId && event.details?.serviceCycleNumber) {
    const oid = String(event.orderId);
    const cyc = Number(event.details.serviceCycleNumber);
    await Run.updateMany(
      { source: 'action', occurrenceKey: { $in: [`projected:${oid}:${cyc}`, `pkg-proj:${oid}:cycle:${cyc}`] }, status: 'scheduled' },
      { $set: { status: 'cancelled', reason: 'Replaced by real renewal invoice.' } },
    );
  }
  let keys = event.matchKeys || [];
  if (event.action === 'payment.received' && await orderFullyPaid(event.orderId)) keys = [...keys, `order:${event.orderId}`];
  if (keys.length) {
    const stopFilter = { source: 'action', status: { $in: ['scheduled', 'queued'] }, stopOn: event.action, matchKeys: { $in: keys } };
    const matchingRuns = await Run.find(stopFilter).select('_id status').lean();
    if (matchingRuns.length) {
      const stopReason = `Stopped: ${ACTIONS[event.action].label}.`;
      const scheduledIds = matchingRuns.filter(r => r.status === 'scheduled').map(r => r._id);
      if (scheduledIds.length) {
        await Run.updateMany({ _id: { $in: scheduledIds }, status: 'scheduled' }, { $set: { status: 'cancelled', reason: stopReason } });
      }
      // Also cancel any pending WhatsApp Queue rows belonging to stopped runs.
      const allStoppedIds = matchingRuns.map(r => r._id);
      const { Queue, finishedExpiry } = require('../whatsapp/src/models.js');
      await Queue.updateMany(
        { reminderRunId: { $in: allStoppedIds }, status: 'pending' },
        { $set: { status: 'cancelled', lastError: stopReason, expiresAt: finishedExpiry(new Date()) } },
      );
    }
    // Auto-recover active deactivation countdowns / automation pauses when a matching stop trigger occurs.
    const orderIds = [
      ...(event.orderId ? [String(event.orderId)] : []),
      ...keys.filter(k => String(k).startsWith('order:')).map(k => String(k).slice(6)),
    ].filter(Boolean);
    const uniqueOrderIds = [...new Set(orderIds)];
    if (uniqueOrderIds.length) {
      await Order.updateMany(
        {
          _id: { $in: uniqueOrderIds },
          'deactivationCountdown.active': true,
          'deactivationCountdown.autoRecoverOnStop': { $ne: false },
          'deactivationCountdown.stopOn': event.action,
        },
        { $set: { 'deactivationCountdown.active': false } },
      );
      await Order.updateMany(
        {
          _id: { $in: uniqueOrderIds },
          servicePlanStatus: 'paused',
          'automationPause.active': true,
          'automationPause.autoRecoverOnStop': { $ne: false },
          'automationPause.stopOn': event.action,
        },
        { $set: { servicePlanStatus: 'active', 'automationPause.active': false } },
      );
    }
  }
  const isBackdatedEvent = event.details?.isBackdated === true;
  const matchActions = expandTriggerAliases([event.action]);
  const rules = await Rule.find({
    ...activeRuleFilter(),
    startMode: { $in: [null, 'event'] },
    $or: [{ action: { $in: matchActions } }, { actions: { $in: matchActions } }],
    enabled: true,
    control: { $in: ['auto', 'review'] },
    ...(isBackdatedEvent ? {} : { activatedAt: { $lte: event.occurredAt } }),
  }).lean();
  if (!rules.length) return;
  const needsPendingCheck = rules.some(r => ruleConditionsOf(r).some(c => ['unpaid', 'pending_approval', 'installment_due'].includes(c)));
  const needsUploadCheck = rules.some(r => ruleConditionsOf(r).includes('upload_pending'));
  const ctx = await resolveEventContext(event, { needsPendingCheck, needsUploadCheck });
  const syncReviewed = Array.isArray(event.details?.syncReviewedTemplates) ? event.details.syncReviewedTemplates : [];
  const syncReviewedTrails = Array.isArray(event.details?.syncReviewedTrails) ? event.details.syncReviewedTrails : [];
  const eligibleRules = [];
  for (const rule of rules) {
    if (isBackdatedEvent && rule.activatedAt && new Date(rule.activatedAt) > new Date(event.occurredAt)) {
      if (rule.kind === 'template') continue;
    }
    if (DIRECT_TEMPLATE_MIGRATED.has(rule.migratedFrom)) continue;
    if (rule.migratedFrom && syncReviewed.includes(rule.migratedFrom)) continue;
    if (rule.trailId && rule.kind === 'template') {
      const trailKey = `${String(rule.trailId)}:${rule.audience || 'customer'}`;
      if (syncReviewedTrails.includes(trailKey) || syncReviewedTrails.includes(String(rule.trailId))) continue;
      // Admin manual actions with Review mode open a live Send popup synchronously during the request —
      // never silently hold them in the background Review & delivery queue.
      if (rule.control === 'review' && (ctx.originSurface === 'Admin' || event.details?.originSurface === 'Admin')) continue;
    }
    if (!event.clientId && !event.leadId && rule.audience !== 'admin') continue;
    if (!ruleMatchesContext(rule, ctx)) continue;
    eligibleRules.push(rule);
  }
  for (const rule of filterOverriddenRules(eligibleRules)) {
    for (const run of planRuns(rule, event, ctx.dueDate, ctx)) {
      const id = { ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: run.occurrenceKey, step: run.step };
      await Run.updateOne(id, { $setOnInsert: run }, { upsert: true });
    }
  }
}

async function processEvents(limit = 200) {
  let handled = 0;
  for (; handled < limit; handled++) {
    const now = new Date();
    const event = await Event.findOneAndUpdate({ $or: [{ status: 'new' }, { status: 'processing', lockUntil: { $lte: now } }] },
      { $set: { status: 'processing', lockUntil: new Date(+now + LOCK_MS) }, $inc: { attempts: 1 } }, { sort: { occurredAt: 1 }, new: true }).lean();
    if (!event) break;
    try {
      await handleEvent(event);
      await Event.updateOne({ _id: event._id }, { $set: { status: 'done', processedAt: new Date(), expiresAt: new Date(Date.now() + DAY) }, $unset: { lockUntil: 1, error: 1 } });
    } catch (error) {
      const failed = event.attempts >= 5;
      await Event.updateOne({ _id: event._id }, { $set: { status: failed ? 'failed' : 'new', error: String(error.message).slice(0, 300) }, $unset: { lockUntil: 1 } });
    }
  }
  return handled;
}

// The check right before sending: the reason for the message must still be true, even if the
// stop action came through a path that records no event.
async function stillValid(run, now = new Date()) {
  const ruleFilter = process.env.ACTION_RULES_LEGACY_ENABLED === 'true'
    ? {}
    : { $or: [{ trailId: { $ne: null } }, { purpose: 'manual_followup' }] };
  const rule = await Rule.findOne({ _id: run.ruleId, ...ruleFilter, enabled: true, control: { $in: ['auto', 'review'] } })
    .select('_id revision trailId purpose kind startMode stageId nextStageId condition conditionPolicy conditions baseDate timingMode steps minProgress maxProgress minRemainingLimit maxRemainingLimit control scope repeat').lean();
  if (!rule) return { ok: false, reason: 'Rule is off.' };
  if (Number.isInteger(run.ruleRevision) && Number.isInteger(rule.revision) && run.ruleRevision !== rule.revision) {
    return { ok: false, reason: 'Rule updated to a newer revision.' };
  }
  let client = null;
  let lead = run.leadId ? await Lead.findById(run.leadId).select('name email phone status convertedToUserId deletedAt').lean() : null;
  if (run.clientId) {
    client = await User.findById(run.clientId).select('name email phone isActive isGuest deletedAt').lean();
    if (!client || (client.isActive === false && run.action !== 'account.updated') || client.isGuest || client.deletedAt) return { ok: false, reason: 'Customer is unavailable.' };
  } else if (lead && !lead.deletedAt && !lead.convertedToUserId) {
    if (run.action === 'broadcast.sent') {
      const blocks = await require('./leadContactBlock').contactBlocks();
      const { normalizePhone } = require('./whatsappQueue');
      const phoneKey = normalizePhone(lead.phone || '');
      const emailKey = String(lead.email || '').trim().toLowerCase();
      if ((phoneKey && blocks.phones?.has(phoneKey)) || (emailKey && blocks.emails?.has(emailKey))) {
        return { ok: false, reason: 'Contact is blocked.' };
      }
    }
    client = { name: lead.name || 'Customer', email: lead.email || '', phone: lead.phone || '' };
  } else if (run.audience === 'admin') {
    client = { name: 'System / Admin', email: '', phone: '' };
  } else {
    return { ok: false, reason: 'Customer or lead is unavailable.' };
  }
  const conds = ruleConditionsOf(rule);
  if (conds.includes('skip_stop_keyword')) {
    const checkLead = lead || (run.clientId ? await Lead.findOne({ convertedToUserId: run.clientId, deletedAt: null }).select('status').lean() : null);
    if (checkLead && ['unsubscribed', UNSUBSCRIBED].includes(checkLead.status)) {
      return { ok: false, reason: 'Skipped because user sent stop keyword.' };
    }
  }
  const waitsForPayment = (run.stopOn || []).includes('payment.received') || conds.includes('unpaid') || conds.includes('installment_due');
  const entityType = ACTIONS[run.action]?.entityType || 'none';
  let invoice = null, order = null, transaction = null, packageStart = null;
  if (entityType === 'none') {
    if (run.action === 'wallet.recharged' && run.entityId) {
      const Transaction = require('../models/transactionModel');
      transaction = await Transaction.findById(run.entityId).select('amount paymentMethod status type').lean();
    }
    const orderMatch = (run.matchKeys || []).find(key => String(key || '').startsWith('order:'));
    let linkedOrderId = orderMatch ? String(orderMatch).slice('order:'.length).trim() : '';
    if (!linkedOrderId && run.action === 'upload.completed' && run.entityId) {
      const UpdateRequest = require('../models/updateRequestModel');
      const reqDoc = await UpdateRequest.findById(run.entityId).select('updatePlanId').lean();
      linkedOrderId = reqDoc?.updatePlanId ? String(reqDoc.updatePlanId) : '';
    }
    if (linkedOrderId && mongoose.Types.ObjectId.isValid(linkedOrderId)) {
      order = await Order.findById(linkedOrderId).select(ORDER_CONTEXT_SELECT).lean();
    }
  } else if (run.action === 'reservation.start_requested') {
    const Reservation = require('../models/offerReservationModel');
    const row = await Reservation.findById(run.entityId).select('projectId confirmedAt startRequestedAt startRequests teamRemindersPaused').lean();
    const lastReq = row?.startRequests?.at(-1);
    if (!row || row.projectId || row.confirmedAt || !row.startRequestedAt || row.teamRemindersPaused || lastReq?.ended) {
      return { ok: false, reason: 'Reservation start request is closed or paused.' };
    }
  } else if (entityType === 'package_start') {
    const StartRequest = require('../models/packageStartRequestModel');
    const row = await StartRequest.findById(run.entityId)
      .select('closedAt remindersPaused expiresAt packageId itemType packageSnapshot resumePath')
      .lean();
    if (!row || row.closedAt || row.remindersPaused) {
      return { ok: false, reason: 'Package start request is closed or paused.' };
    }
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= +now) {
      return { ok: false, reason: 'Checkout link has expired.' };
    }
    packageStart = row;
  } else if (entityType === 'reservation') {
    const Reservation = require('../models/offerReservationModel');
    const row = await Reservation.findById(run.entityId).select('projectId confirmedAt startRequestedAt remindersPaused expiresAt extendedUntil').lean();
    const deadline = row ? new Date(row.extendedUntil || row.expiresAt) : null;
    if (!row || row.projectId || row.confirmedAt || row.startRequestedAt || row.remindersPaused || !deadline || deadline <= new Date()) {
      return { ok: false, reason: 'Reservation countdown is no longer active.' };
    }
  } else if (entityType === 'final_message') {
    const { FinalMessage } = require('../whatsapp/src/models.js');
    const row = await FinalMessage.findById(run.entityId).select('status').lean();
    if (!row || row.status !== 'waiting') {
      return { ok: false, reason: 'Final message is no longer waiting.' };
    }
  } else if (entityType === 'invoice') {
    if (String(run.occurrenceKey || '').startsWith('projected:')) {
      order = await Order.findById(run.entityId).select(ORDER_CONTEXT_SELECT).lean();
    if (!order && run.action === 'upload.completed') {
      const orderMatch = (run.matchKeys || []).find(key => String(key || '').startsWith('order:'));
      let linkedOrderId = orderMatch ? String(orderMatch).slice('order:'.length).trim() : '';
      if (!linkedOrderId && run.entityId) {
        const UpdateRequest = require('../models/updateRequestModel');
        const reqDoc = await UpdateRequest.findById(run.entityId).select('updatePlanId').lean();
        linkedOrderId = reqDoc?.updatePlanId ? String(reqDoc.updatePlanId) : '';
      }
      if (linkedOrderId && mongoose.Types.ObjectId.isValid(linkedOrderId)) {
        order = await Order.findById(linkedOrderId).select(ORDER_CONTEXT_SELECT).lean();
      }
    }
      const { isFinalCycle } = require('./serviceBillingSchedule');
      if (!order || order.orderVisibility === 'cancelled' || order.status === 'cancelled' || order.servicePlanStatus !== 'active' || order.serviceAutoRenewalStoppedAt || isFinalCycle(order, order.serviceCurrentCycleNumber)) {
        return { ok: false, reason: 'Renewal is stopped or paused.' };
      }
      invoice = await Invoice.findOne({ orderId: order._id, invoiceType: 'plan_renewal', status: { $ne: 'cancelled' } }).sort({ createdAt: -1 }).lean();
      if (invoice && waitsForPayment && !OPEN.includes(invoice.status)) return { ok: false, reason: 'Invoice is already paid.' };
    } else {
      invoice = await Invoice.findById(run.entityId)
        .select('orderId userId invoiceNumber invoiceType status amount amountPaid dueDate installmentNumber offerRemindersPaused').lean();
      if (!invoice || invoice.status === 'cancelled') return { ok: false, reason: 'Invoice is unavailable.' };
      if (rule.scope?.kind === 'offer_payment' && invoice.offerRemindersPaused) return { ok: false, reason: 'Offer reminders are paused for this invoice.' };
      if (waitsForPayment && !OPEN.includes(invoice.status)) return { ok: false, reason: 'Invoice is already paid.' };
      order = invoice.orderId ? await Order.findById(invoice.orderId).select(ORDER_CONTEXT_SELECT).lean() : null;
      if (order && (order.orderVisibility === 'cancelled' || order.status === 'cancelled' || order.servicePlanStatus === 'cancelled')) {
        return { ok: false, reason: 'Project or plan is unavailable.' };
      }
    }
  } else {
    order = await Order.findById(run.entityId).select(ORDER_CONTEXT_SELECT).lean();
    if (!order && run.action === 'upload.completed') {
      const orderMatch = (run.matchKeys || []).find(key => String(key || '').startsWith('order:'));
      let linkedOrderId = orderMatch ? String(orderMatch).slice('order:'.length).trim() : '';
      if (!linkedOrderId && run.entityId) {
        const UpdateRequest = require('../models/updateRequestModel');
        const reqDoc = await UpdateRequest.findById(run.entityId).select('updatePlanId').lean();
        linkedOrderId = reqDoc?.updatePlanId ? String(reqDoc.updatePlanId) : '';
      }
      if (linkedOrderId && mongoose.Types.ObjectId.isValid(linkedOrderId)) {
        order = await Order.findById(linkedOrderId).select(ORDER_CONTEXT_SELECT).lean();
      }
    }
    if (!order && run.action === 'plan.payment_rejected') {
      const Transaction = require('../models/transactionModel');
      const rejectedTx = await Transaction.findById(run.entityId).select('status amount rejectionReason').lean();
      if (rejectedTx && rejectedTx.status === 'rejected') {
        if (run.audience === 'admin') {
          const contacts = await teamContacts();
          if (!contacts.length) return { ok: false, reason: 'No admin contact configured.' };
          return { ok: true, trailId: rule.trailId || null, ruleKind: rule.kind, control: rule.control, repeat: rule.repeat, client, lead, invoice: null, order: null, transaction: rejectedTx, contacts };
        }
        return { ok: true, trailId: rule.trailId || null, ruleKind: rule.kind, control: rule.control, repeat: rule.repeat, client, lead, invoice: null, order: null, transaction: rejectedTx };
      }
    }
    if (!order || order.orderVisibility === 'cancelled' || order.status === 'cancelled' || order.servicePlanStatus === 'cancelled') return { ok: false, reason: 'Project or plan is unavailable.' };
    if (run.eventDetails?.upgradeId) {
      const matchedUpgrade = resolveUpgradeForEvent(order, run.eventDetails);
      if (!matchedUpgrade || matchedUpgrade.status === 'completed') {
        return { ok: false, reason: 'Complimentary upgrade is already completed.' };
      }
    }
    if (order.status === 'completed' && (conds.includes('upload_pending') || (run.stopOn || []).includes('project.completed'))) {
      return { ok: false, reason: 'Project is already completed.' };
    }
    if (conds.includes('installment_due')) {
      const dueInst = require('./projectDuePayment').dueInstallment(order);
      if (!dueInst) return { ok: false, reason: 'Installment is already paid or not due.' };
    } else if (waitsForPayment && await orderFullyPaid(order)) {
      return { ok: false, reason: 'Payment is complete.' };
    }
    invoice = await Invoice.findOne({ orderId: order._id, invoiceType: { $in: BILLED }, status: { $ne: 'cancelled' } }).sort({ createdAt: -1 }).lean();
  }
  if (conds.includes('paid') && order && !(await orderFullyPaid(order))) {
    return { ok: false, reason: 'Payment is not yet completed.' };
  }
  if (conds.includes('unpaid') && order && await orderHasPendingApproval(order)) {
    return { ok: false, reason: 'Payment already submitted by client (pending admin approval).' };
  }
  if (conds.includes('pending_approval') && (!order || !(await orderHasPendingApproval(order)))) {
    return { ok: false, reason: 'No client-submitted payment is waiting for admin approval.' };
  }
  if (conds.includes('upload_pending') && order && orderHasUpload(order)) {
    return { ok: false, reason: 'No remaining uploads pending.' };
  }
  const isDeactivationRule = rule.baseDate === 'deactivation_date'
    || (rule.timingMode === 'package' && (rule.steps || []).some(st => st.packageStage === 'pre_deactivation' || st.packageStage === 'on_deactivation'));
  if (rule.conditionPolicy !== 'force_trail' && isDeactivationRule && order) {
    if (order.projectDeactivated || Number(order.projectProgress || 0) >= 100) {
      return { ok: false, reason: 'Project is already completed or deactivated.' };
    }
    const oneTimePkg = resolveOneTimePackageConfig(order);
    const inactCond = oneTimePkg?.inactivityCondition === 'incomplete' ? 'incomplete' : 'upload_pending';
    if (inactCond === 'upload_pending' && await hasOneTimeProjectUpload(order)) {
      return { ok: false, reason: 'Client data already uploaded (package inactivity rule).' };
    }
  }
  if (conds.includes('has_grace_period') && resolveDueDaysFromOrder(order) <= 0) {
    return { ok: false, reason: 'Package does not have a grace period.' };
  }
  if (conds.includes('within_grace_period')) {
    const dueInst = order ? require('./projectDuePayment').dueInstallment(order) : null;
    const dueDate = resolveOpenDueDate({ order, invoice, dueInst }) || invoice?.dueDate || order?.serviceNextBillingDate || null;
    if (!hasActiveGracePeriod({ order, invoice, dueDate, now })) {
      return { ok: false, reason: 'Grace period has ended.' };
    }
  }
  if (!matchesDeactivationReason(conds, resolveDeactivationReason(run.eventDetails, order), order)) {
    return { ok: false, reason: 'Deactivation reason does not match rule condition.' };
  }
  if (Number(rule.minProgress || 0) > 0 && order && Number(order.projectProgress || 0) < Number(rule.minProgress)) {
    return { ok: false, reason: 'Project progress is below rule threshold.' };
  }
  if (rule.maxProgress !== null && rule.maxProgress !== undefined && order && Number(order.projectProgress || 0) > Number(rule.maxProgress)) {
    return { ok: false, reason: 'Project progress is above rule threshold.' };
  }
  if ((rule.minRemainingLimit !== null && rule.minRemainingLimit !== undefined) || (rule.maxRemainingLimit !== null && rule.maxRemainingLimit !== undefined)) {
    if (!order || !matchesRemainingLimit(order, null, rule.minRemainingLimit, rule.maxRemainingLimit)) {
      const rem = orderRemainingLimit(order);
      if (rule.minRemainingLimit !== null && rule.minRemainingLimit !== undefined && rem !== null && rem < Number(rule.minRemainingLimit)) {
        return { ok: false, reason: 'Remaining upload limit is below rule threshold.' };
      }
      if (rule.maxRemainingLimit !== null && rule.maxRemainingLimit !== undefined) {
        return { ok: false, reason: 'Remaining upload limit is above rule threshold.' };
      }
      return { ok: false, reason: 'Remaining upload limit does not match rule threshold.' };
    }
  }
  if (run.audience === 'admin') {
    const contacts = await teamContacts();
    if (!contacts.length) return { ok: false, reason: 'No admin contact configured.' };
    return { ok: true, trailId: rule.trailId || null, purpose: rule.purpose || '', ruleKind: rule.kind, conditionPolicy: rule.conditionPolicy || 'package_default', control: rule.control, repeat: rule.repeat, client, lead, invoice, order, transaction, packageStart, contacts };
  }
  return { ok: true, trailId: rule.trailId || null, purpose: rule.purpose || '', ruleKind: rule.kind, conditionPolicy: rule.conditionPolicy || 'package_default', control: rule.control, repeat: rule.repeat, client, lead, invoice, order, transaction, packageStart };
}

// Same check for the email provider and WhatsApp handoff (communicationReminderEligibility.js),
// plus: the destination must still match the customer or configured admin contacts.
async function actionEligibility(run, target = {}) {
  const check = await stillValid(run);
  if (!check.ok) return { allowed: false, reason: check.reason };
  const digits = value => String(value || '').replace(/\D/g, '');
  if (run.audience === 'admin') {
    const contacts = check.contacts || [];
    const adminEmails = new Set(contacts.map(c => String(c.email || '').toLowerCase()).filter(Boolean));
    const adminPhones = new Set(contacts.flatMap(c => c.numbers || []).map(n => digits(n).slice(-10)).filter(Boolean));
    if (target.phone) {
      const target10 = digits(target.phone).slice(-10);
      if (!adminPhones.has(target10)) {
        // Admins with no saved WhatsApp numbers in Settings keep their account phone (teamContacts.js).
        const { savedPhoneFor } = require('./whatsappQueue');
        for (const c of contacts) {
          if (c.numbers?.length || !c.email) continue;
          const fallback = digits(await savedPhoneFor(c.email)).slice(-10);
          if (fallback) adminPhones.add(fallback);
        }
      }
      if (!adminPhones.has(target10)) return { allowed: false, reason: 'Admin WhatsApp destination changed.' };
    }
    if (target.emails?.length && target.emails.some(e => !adminEmails.has(String(e).toLowerCase()))) return { allowed: false, reason: 'Admin email destination changed.' };
    return { allowed: true, candidate: check };
  }
  const mainPhone = check.client?.phone || check.lead?.phone || '';
  const personEmail = check.client?.email || check.lead?.email || '';
  if (target.phone && digits(target.phone).slice(-10) !== digits(mainPhone).slice(-10)) {
    const { altNumberFor } = require('./contactNumbers');
    const { normalizeStoredPhone } = require('./whatsappQueue');
    const alt = await altNumberFor(
      { event: 'reminder.automated', leadId: run.leadId || null },
      { email: personEmail, mainPhone },
    );
    if (!alt || normalizeStoredPhone(target.phone) !== alt) {
      return { allowed: false, reason: 'WhatsApp destination changed.' };
    }
  }
  if (target.emails?.length && (target.emails.length !== 1 || String(target.emails[0]).toLowerCase() !== String(personEmail).toLowerCase())) return { allowed: false, reason: 'Email destination changed.' };
  return { allowed: true, candidate: check };
}

const day = value => (value ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value)) : '');
function safeUrl(baseUrl, path) {
  try {
    const base = new URL(baseUrl);
    return ['http:', 'https:'].includes(base.protocol) ? new URL(path, base).toString() : '';
  } catch {
    return '';
  }
}
const portalLink = path => safeUrl(process.env.FORNTEND_URL, path);
const websiteLink = path => safeUrl(process.env.WEBSITE_URL || process.env.PORTFOLIO_WEBSITE_URL, path);

const KNOWN_PLACEHOLDERS = new Set([
  'name', 'customerName', 'email', 'customerEmail', 'phone',
  'amount', 'invoiceAmount', 'packageTotal', 'paidAmount', 'remainingAmount', 'paymentType', 'price', 'total', 'totalValue', 'invoiceNumber',
  'dueDate', 'graceDays', 'graceEndDate',
  'invoiceLink', 'projectLink', 'packageLink', 'planLink', 'portalLink', 'checkoutLink', 'link', 'orderLink',
  'project', 'plan', 'planName', 'package', 'packageName', 'duration', 'period',
  'progress', 'remainingLimit', 'workStatus', 'nodeTitle', 'developerComment',
  'rejectionReason', 'reason',
  'deactivationDays', 'deactivationDate',
  'startDate', 'inactiveDays',
  'remainingDays', 'remaining_days', 'elapsedDays', 'elapsed_days',
]);
function normalizePlaceholders(text) {
  return String(text || '')
    .replace(/\\\{\\\{\s*\\?(#if\s+\w+|\/if)\s*\\?\}\\?\}/g, '{{$1}}')
    .replace(/\\\{\\\{\s*(\w+)\s*\\?\}\\?\}/g, '{{$1}}')
    .replace(/\\\{\\\{\s*(\w+)\s*\}\}/g, '{{$1}}')
    .replace(/(?<!\{)\{(\w+)\}(?!\})/g, (m, key) => (KNOWN_PLACEHOLDERS.has(key) ? `{{${key}}}` : m));
}

async function executeDoAlso(run, check, values, render) {
  const steps = Array.isArray(run.doAlso) ? run.doAlso : [];
  if (!steps.length || run.step !== 0) return;
  try {
    let lead = check.lead && !check.lead.deletedAt ? check.lead : null;
    if (!lead && run.clientId) {
      lead = await Lead.findOne({ convertedToUserId: run.clientId, deletedAt: null }).select('_id status convertedToUserId').lean();
    }
    let leadStatus = lead?.status || 'Contacted';
    const now = new Date();
    for (const item of steps) {
      if (item.type === 'change_lead_stage') {
        if (lead && !lead.convertedToUserId && leadStatus !== WON && SELECTABLE_LEAD_STATUSES.includes(item.stage)) {
          await Lead.updateOne(
            { _id: lead._id },
            { $set: { status: item.stage }, $push: { followUps: { note: 'Stage updated automatically by Action rule.', badge: item.stage, date: now, createdAt: now } } },
          );
          leadStatus = item.stage;
        }
      } else if (item.type === 'add_lead_note') {
        const note = render(String(item.note || ''), values, {}, { plain: true }).trim();
        if (lead && note) {
          await Lead.updateOne(
            { _id: lead._id },
            { $push: { followUps: { note, badge: leadStatus, date: now, createdAt: now } } },
          );
        }
      } else if (item.type === 'stop_reminders') {
        const targets = [
          ...(run.clientId ? [{ clientId: run.clientId }] : []),
          ...(run.leadId ? [{ leadId: run.leadId }] : []),
        ];
        if (targets.length) {
          await Run.updateMany(
            { _id: { $ne: run._id }, source: 'action', status: 'scheduled', $or: targets },
            { $set: { status: 'cancelled', reason: 'Stopped automatically by Action rule.' } },
          );
        }
      }
    }
  } catch (error) {
    console.error('[action doAlso]', error.message);
  }
}

const LIFECYCLE_OVERRIDE_ACTIONS = new Set([
  'plan.deactivation_countdown',
  'plan.pause',
  'plan.expire',
  'plan.stop_renewal',
]);

async function hasForceTrailForOrder(order) {
  if (!order) return false;
  const rules = await Rule.find({
    ...activeRuleFilter(),
    enabled: true,
    control: { $in: ['auto', 'review'] },
    conditionPolicy: 'force_trail',
    kind: 'system_action',
    'systemActions.0': { $exists: true },
  })
    .select('scope systemActions')
    .lean();
  if (!rules.length) return false;
  const ctx = {
    order,
    isMonthly: Boolean(order?.isServicePlan || order?.salesPackage),
    packageSlug: packageSlugOf(order),
  };
  return rules.some(rule =>
    ruleMatchesContext(rule, ctx)
    && Array.isArray(rule.systemActions)
    && rule.systemActions.some(a => LIFECYCLE_OVERRIDE_ACTIONS.has(a?.key)),
  );
}

async function executeSystemActions(run, check, values, render, now = new Date()) {
  const actions = Array.isArray(run.systemActions) ? run.systemActions : [];
  if (!actions.length) return [];
  const conditionPolicy = check.conditionPolicy || 'package_default';
  const summary = [];
  const order = check.order || null;
  let lead = check.lead && !check.lead.deletedAt ? check.lead : null;
  if (!lead && run.clientId) {
    lead = await Lead.findOne({ convertedToUserId: run.clientId, deletedAt: null }).select('_id status convertedToUserId').lean();
  }
  let leadStatus = lead?.status || 'Contacted';

  for (const item of actions) {
    const key = item?.key;
    const cfg = item?.config && typeof item.config === 'object' ? item.config : {};
    if (LIFECYCLE_OVERRIDE_ACTIONS.has(key) && conditionPolicy !== 'force_trail') {
      summary.push(`Skipped ${key} (using package default conditions)`);
      continue;
    }
    if (key === 'plan.deactivation_countdown') {
      if (!order?._id || order.orderVisibility === 'cancelled' || order.servicePlanStatus === 'cancelled' || order.servicePlanStatus === 'expired') continue;
      const graceDays = Math.max(1, Math.min(90, Math.round(Number(cfg.graceDays || 3))));
      const finalStatus = cfg.finalStatus === 'paused' ? 'paused' : 'expired';
      const showPortalBanner = cfg.showPortalBanner !== false;
      const autoRecoverOnStop = cfg.autoRecoverOnStop !== false;
      const endsAt = new Date(+now + graceDays * DAY);
      const stopOn = Array.isArray(run.stopOn) ? run.stopOn : [];
      await Order.updateOne(
        { _id: order._id },
        {
          $set: {
            deactivationCountdown: {
              active: true,
              startedAt: now,
              endsAt,
              finalStatus,
              showPortalBanner,
              autoRecoverOnStop,
              stopOn,
              ruleId: run.ruleId,
              occurrenceKey: run.occurrenceKey,
            },
          },
        },
      );
      const endActionKey = finalStatus === 'paused' ? 'plan.pause' : 'plan.expire';
      const endOccurrenceKey = `${run.occurrenceKey}:deact_end`;
      await Run.updateOne(
        { ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: endOccurrenceKey, step: 0 },
        {
          $setOnInsert: {
            ruleId: run.ruleId,
            ruleRevision: run.ruleRevision,
            source: 'action',
            action: run.action,
            audience: 'customer',
            runKind: 'system_action',
            systemActions: [{ key: endActionKey, config: { autoRecoverOnStop } }],
            nextStageId: null,
            occurrenceKey: endOccurrenceKey,
            step: 0,
            entityId: run.entityId,
            clientId: run.clientId || null,
            leadId: run.leadId || null,
            dueAt: endsAt,
            channel: 'system',
            subject: `Deactivation countdown end (${finalStatus})`,
            text: '',
            stopOn,
            doAlso: [],
            matchKeys: run.matchKeys,
            status: 'scheduled',
          },
        },
        { upsert: true },
      );
      summary.push(`Deactivation countdown started (${graceDays}d -> ${finalStatus})`);
    } else if (key === 'plan.pause') {
      if (!order?._id || order.orderVisibility === 'cancelled' || order.servicePlanStatus === 'cancelled' || order.servicePlanStatus === 'expired') continue;
      const autoRecoverOnStop = cfg.autoRecoverOnStop !== false;
      await Order.updateOne(
        { _id: order._id },
        {
          $set: {
            servicePlanStatus: 'paused',
            'deactivationCountdown.active': false,
            automationPause: {
              active: true,
              pausedAt: now,
              autoRecoverOnStop,
              stopOn: Array.isArray(run.stopOn) ? run.stopOn : [],
              ruleId: run.ruleId,
              occurrenceKey: run.occurrenceKey,
            },
          },
        },
      );
      summary.push('Plan paused');
    } else if (key === 'plan.expire') {
      if (!order?._id || order.orderVisibility === 'cancelled' || order.servicePlanStatus === 'cancelled' || order.servicePlanStatus === 'expired') continue;
      const updated = await Order.findOneAndUpdate(
        { _id: order._id, orderVisibility: { $ne: 'cancelled' }, servicePlanStatus: { $nin: ['expired', 'cancelled'] } },
        {
          $set: {
            servicePlanStatus: 'expired',
            'deactivationCountdown.active': false,
            'automationPause.active': false,
          },
        },
        { new: true },
      ).lean();
      if (updated) {
        const { planExpired } = require('./actionEvents');
        await planExpired(updated).catch(() => {});
        summary.push('Plan expired');
      }
    } else if (key === 'plan.stop_renewal') {
      if (!order?._id || !order.isServicePlan || !order.userId) continue;
      try {
        const { stopServiceRenewal } = require('./serviceLifecycle');
        await stopServiceRenewal({ serviceOrderId: order._id, userId: order.userId, now });
        summary.push('Auto-renewal stopped');
      } catch (err) {
        if (!/already stopped|Only active/i.test(String(err?.message || ''))) throw err;
      }
    } else if (key === 'lead.create') {
      const phone = String(check.client?.phone || '').trim();
      const email = String(check.client?.email || '').trim().toLowerCase();
      const orChecks = [
        ...(run.clientId ? [{ convertedToUserId: run.clientId }] : []),
        ...(phone ? [{ phone }] : []),
        ...(email ? [{ email }] : []),
      ];
      const existingLead = lead || (orChecks.length ? await Lead.findOne({ deletedAt: null, $or: orChecks }).select('_id status').lean() : null);
      if (!existingLead) {
        const stage = SELECTABLE_LEAD_STATUSES.includes(cfg.stage) ? cfg.stage : 'Contacted';
        const noteText = render(String(cfg.note || ''), values, {}, { plain: true }).trim();
        const created = await Lead.create({
          name: String(check.client?.name || 'Customer').trim() || 'Customer',
          phone,
          email,
          status: stage,
          source: 'automation',
          followUps: noteText ? [{ note: noteText, badge: stage, date: now, createdAt: now }] : [],
        });
        lead = created.toObject();
        leadStatus = stage;
        summary.push(`Lead created (${stage})`);
      }
    } else if (key === 'lead.change_stage') {
      const stage = String(cfg.stage || '').trim();
      if (lead && !lead.convertedToUserId && leadStatus !== WON && SELECTABLE_LEAD_STATUSES.includes(stage)) {
        await Lead.updateOne(
          { _id: lead._id },
          { $set: { status: stage }, $push: { followUps: { note: 'Stage updated automatically by System Action.', badge: stage, date: now, createdAt: now } } },
        );
        leadStatus = stage;
        summary.push(`Lead stage -> ${stage}`);
      }
    } else if (key === 'lead.add_note') {
      const note = render(String(cfg.note || ''), values, {}, { plain: true }).trim();
      if (lead && note) {
        await Lead.updateOne(
          { _id: lead._id },
          { $push: { followUps: { note, badge: leadStatus, date: now, createdAt: now } } },
        );
        summary.push('Lead note added');
      }
    } else if (key === 'offer.subscribe') {
      let targetLead = null;
      if (run.clientId) {
        targetLead = await Lead.findOne({ deletedAt: null, convertedToUserId: run.clientId }).sort({ updatedAt: -1 }).lean();
        if (!targetLead && check.client) {
          await require('./wonLead').ensureWonLead(check.client).catch(() => null);
          targetLead = await Lead.findOne({ deletedAt: null, convertedToUserId: run.clientId }).sort({ updatedAt: -1 }).lean();
        }
      } else if (lead?._id) {
        targetLead = await Lead.findOne({ _id: lead._id, deletedAt: null }).lean();
      }
      if (!targetLead) {
        summary.push('Offer subscription skipped (no lead record)');
      } else {
        const isClientLead = Boolean(targetLead.convertedToUserId);
        const optedOut = isClientLead
          ? [UNSUBSCRIBED, DEAD, NEGATIVE].includes(targetLead.status)
          : [UNSUBSCRIBED, DEAD, NEGATIVE, WRONG].includes(targetLead.status);
        if (optedOut) {
          summary.push('Offer subscription skipped (opted out)');
        } else if (targetLead.status === OFFER_SUBSCRIPTION) {
          summary.push('Already subscribed to Offer Updates');
        } else {
          const nextStatus = OFFER_SUBSCRIPTION;
          const setFields = {
            offerSubscribedAt: now,
            status: OFFER_SUBSCRIPTION,
          };
          await Lead.updateOne(
            { _id: targetLead._id },
            {
              $set: setFields,
              $push: {
                followUps: {
                  note: 'Subscribed to Offer Updates automatically by System Action.',
                  badge: nextStatus || 'Contacted',
                  date: now,
                  createdAt: now,
                },
              },
            },
          );
          await require('./actionEvents')
            .subscriptionUpdated({ ...targetLead, ...setFields }, { created: false, originSurface: 'System' })
            .catch(() => {});
          summary.push('Subscribed to Offer Updates');
        }
      }
    } else if (key === 'reminders.stop_all') {
      const targets = [
        ...(run.clientId ? [{ clientId: run.clientId }] : []),
        ...(run.leadId ? [{ leadId: run.leadId }] : []),
      ];
      if (targets.length) {
        await Run.updateMany(
          { _id: { $ne: run._id }, source: 'action', status: 'scheduled', $or: targets },
          { $set: { status: 'cancelled', reason: 'Stopped automatically by System Action.' } },
        );
        summary.push('Other reminders stopped');
      }
    }
  }
  return summary;
}

function resolveWorkStatus(order, remLimit) {
  if (!order) return '';
  const rawProg = Number(order.projectProgress || 0);
  const progressNum = Number.isFinite(rawProg) ? Math.max(0, Math.min(100, rawProg)) : 0;
  if (progressNum >= 100) return '100% completed';
  const limitText = n => `${n} update${n === 1 ? '' : 's'} remaining`;
  if (progressNum > 0) {
    if (remLimit !== null) {
      return remLimit > 0
        ? `${progressNum}% completed with ${limitText(remLimit)}`
        : `${progressNum}% completed (0 updates remaining)`;
    }
    return `${progressNum}% completed`;
  }
  if (order.isServicePlan) {
    const planState = order.servicePlanStatus === 'expired' ? 'expired' : order.servicePlanStatus === 'paused' ? 'paused' : 'active';
    if (order.servicePlanSnapshot?.limitScope === 'unlimited') return `${planState} with unlimited updates available`;
    if (remLimit !== null) {
      return remLimit > 0
        ? `${planState} with ${limitText(remLimit)}`
        : (planState === 'active' ? 'all updates used (0 remaining)' : `${planState} (0 updates remaining)`);
    }
  }
  if (remLimit !== null) return remLimit > 0 ? `active with ${limitText(remLimit)}` : 'all updates used (0 remaining)';
  return '0% completed';
}

const formatDayCount = count => {
  const n = Math.max(0, Number(count) || 0);
  return `${n} ${n === 1 ? 'day' : 'days'}`;
};

function resolveOpenDueDate({ order, invoice, dueInst }) {
  if (dueInst?.dueDate) return dueInst.dueDate;
  if (invoice && !['paid', 'cancelled'].includes(invoice.status) && invoice.dueDate) return invoice.dueDate;
  if (order?.isServicePlan && order?.servicePlanStatus === 'active' && order?.serviceNextBillingDate) {
    return order.serviceNextBillingDate;
  }
  return null;
}

function resolveRemainingDaysText({ order, invoice, dueInst, activeDeactEndsAt, matchedUpgrade = null, event = null, action = '', now }) {
  const nowMs = +new Date(now);
  let targetDate = activeDeactEndsAt || null;
  const upgradeTargetDate = matchedUpgrade?.expectedCompletionDate || event?.details?.expectedCompletionDate || null;
  if (!targetDate && matchedUpgrade?.status !== 'completed' && upgradeTargetDate) {
    targetDate = upgradeTargetDate;
  }
  const isPaymentContext = Boolean((invoice && OPEN.includes(invoice.status)) || dueInst || action === 'invoice.created');
  const openDue = resolveOpenDueDate({ order, invoice, dueInst });
  if (!targetDate && isPaymentContext && openDue) {
    const dueMs = +new Date(openDue);
    if (Number.isFinite(dueMs) && dueMs < nowMs) {
      targetDate = resolveGraceCutoff({ order, invoice, dueDate: openDue }) || openDue;
    } else {
      targetDate = openDue;
    }
  }
  if (!targetDate && order?.isServicePlan && order?.servicePlanStatus === 'active') {
    const isFixedTenure = Number(order.serviceTotalCycles || 0) > 0;
    targetDate = order.servicePlanEndDate
      || ((!isFixedTenure && (order.serviceAutoRenew === false || order.serviceAutoRenewalStoppedAt)) ? order.serviceNextBillingDate : null);
  }
  if (!targetDate && openDue) {
    const dueMs = +new Date(openDue);
    if (Number.isFinite(dueMs) && dueMs < nowMs) {
      targetDate = resolveGraceCutoff({ order, invoice, dueDate: openDue }) || openDue;
    } else {
      targetDate = openDue;
    }
  }
  if (!targetDate) return '';
  const targetMs = +new Date(targetDate);
  if (!Number.isFinite(targetMs)) return '';
  return formatDayCount(Math.max(0, Math.ceil((targetMs - nowMs) / DAY)));
}

function resolveOrderStartAnchor(order, invoice, event = null, matchedUpgrade = null) {
  if (matchedUpgrade?.startedAt) return matchedUpgrade.startedAt;
  if (event?.details?.upgradeId && event?.occurredAt) return event.occurredAt;
  return order?.serviceCurrentCycleStartDate || order?.approvedAt || order?.createdAt || invoice?.createdAt || event?.occurredAt || null;
}

function resolveElapsedDaysText({ order, invoice, dueInst, matchedUpgrade = null, event = null, now }) {
  const nowMs = +new Date(now);
  const upgradeTargetDate = matchedUpgrade?.expectedCompletionDate || event?.details?.expectedCompletionDate || null;
  const openDue = upgradeTargetDate || resolveOpenDueDate({ order, invoice, dueInst });
  if (openDue) {
    const dueMs = +new Date(openDue);
    if (Number.isFinite(dueMs) && dueMs < nowMs) {
      return formatDayCount(Math.max(1, Math.ceil((nowMs - dueMs) / DAY)));
    }
  }
  const anchor = resolveOrderStartAnchor(order, invoice, event, matchedUpgrade);
  if (!anchor) return '';
  const anchorMs = +new Date(anchor);
  if (!Number.isFinite(anchorMs)) return '';
  return formatDayCount(Math.max(0, Math.floor((nowMs - anchorMs) / DAY)));
}

function buildActionMessageValues({ client = {}, invoice = null, order = null, transaction = null, packageStart = null, event = null, action = '', clientCredentials = '', now = new Date() } = {}) {
  const upgradeId = event?.details?.upgradeId || null;
  const matchedUpgrade = upgradeId && Array.isArray(order?.complimentaryUpgrades)
    ? order.complimentaryUpgrades.find(item => String(item?._id) === String(upgradeId))
    : null;
  const upgradeTargetDate = matchedUpgrade?.expectedCompletionDate || event?.details?.expectedCompletionDate || null;
  const planName =
    order?.salesPackage?.packageName ||
    order?.salesPackage?.name ||
    order?.salesPackage?.package?.name ||
    order?.projectSnapshot?.displayName ||
    order?.projectSnapshot?.salesAgreement?.package?.name ||
    order?.servicePlanSnapshot?.serviceName ||
    order?.orderItems?.[0]?.name ||
    packageStart?.packageSnapshot?.name ||
    event?.details?.itemName ||
    '';
  const packageSlug = String(
    order?.salesPackage?.packageSlug || order?.salesPackage?.slug || order?.salesPackage?.packageId ||
    order?.servicePlanSnapshot?.packageSlug ||
    (packageStart?.itemType !== 'plan' ? packageStart?.packageId : '') || '',
  ).trim();
  const months = order?.salesPackage?.months || order?.serviceBillingCycleMonths || order?.servicePlanSnapshot?.selectedBillingCycleMonths;
  const duration = months ? `${months} month${months > 1 ? 's' : ''}` : '';
  const dueInst = order ? require('./projectDuePayment').dueInstallment(order) : null;
  const fallbackAmount = event?.details?.amount ?? transaction?.amount ?? packageStart?.packageSnapshot?.quote?.dueNow ?? packageStart?.packageSnapshot?.price ?? null;
  const hasExplicitAmount = Boolean(invoice || dueInst || (fallbackAmount !== null && fallbackAmount !== undefined && Number.isFinite(Number(fallbackAmount))));
  const activeUnpaidInvoice = invoice && !['paid', 'cancelled'].includes(invoice.status) ? invoice : null;
  const invoiceAmount = action === 'payment.received'
    ? (invoice ? Number(invoice.amount || 0) : Number(fallbackAmount || 0))
    : activeUnpaidInvoice
    ? Number(activeUnpaidInvoice.amount - (activeUnpaidInvoice.amountPaid || 0))
    : (dueInst ? Number(dueInst.amount || 0) : Number(fallbackAmount || 0));
  const remLimit = orderRemainingLimit(order);
  const rejectionReason = String(event?.details?.reason || transaction?.rejectionReason || order?.rejectionReason || '').trim();
  const cd = order?.deactivationCountdown;
  const oneTimeDeact = resolveOneTimeDeactivationDate(order);
  const activeDeactEndsAt = (cd?.active && cd?.endsAt) ? cd.endsAt : oneTimeDeact;
  const deactivationDays = activeDeactEndsAt
    ? String(Math.max(0, Math.ceil((+new Date(activeDeactEndsAt) - +now) / DAY)))
    : '';
  const deactivationDate = activeDeactEndsAt ? day(activeDeactEndsAt) : '';
  const startAnchor = resolveOrderStartAnchor(order, invoice, event, matchedUpgrade);
  const startDate = startAnchor ? day(startAnchor) : '';
  const startAnchorMs = startAnchor ? +new Date(startAnchor) : NaN;
  const inactiveDays = Number.isFinite(startAnchorMs)
    ? String(Math.max(0, Math.floor((+new Date(now) - startAnchorMs) / DAY)))
    : '';
  const remainingDays = resolveRemainingDaysText({ order, invoice, dueInst, activeDeactEndsAt, matchedUpgrade, event, action, now });
  const elapsedDays = resolveElapsedDaysText({ order, invoice, dueInst, matchedUpgrade, event, now });
  const formatRupees = value => `₹${Math.max(0, Number(value || 0)).toLocaleString('en-IN')}`;
  const ordinalLabel = (value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) return '';
    const mod100 = n % 100;
    const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
    return `${n}${suffix}`;
  };
  const formattedAmount = hasExplicitAmount ? formatRupees(invoiceAmount) : '';
  const hasOrderTotal = Boolean(order && Number.isFinite(Number(order.totalAmount)));
  const orderTotalNum = hasOrderTotal ? Number(order.totalAmount) : null;
  const orderPaidNum = order && Number.isFinite(Number(order.paidAmount))
    ? Number(order.paidAmount)
    : (invoice && Number.isFinite(Number(invoice.amountPaid)) ? Number(invoice.amountPaid) : null);
  const packageTotal = hasOrderTotal ? formatRupees(orderTotalNum) : formattedAmount;
  const paidAmount = orderPaidNum !== null ? formatRupees(orderPaidNum) : '';
  const isSettledPayment = action === 'payment.received' || invoice?.status === 'paid';
  const remainingAmount = hasOrderTotal
    ? formatRupees(Math.max(0, orderTotalNum - (orderPaidNum ?? 0) - (isSettledPayment ? 0 : invoiceAmount)))
    : invoice
    ? formatRupees(Math.max(0, Number(invoice.amount || 0) - Number(invoice.amountPaid || 0) - (isSettledPayment ? 0 : invoiceAmount)))
    : '';
  const instNum = Number((action === 'payment.received' ? invoice?.installmentNumber : (activeUnpaidInvoice?.installmentNumber || dueInst?.installmentNumber)) || 0);
  const paymentType = instNum > 0
    ? (instNum === 1 && (order?.isPartialPayment || (Array.isArray(order?.installments) && order.installments.length > 1))
      ? 'Advance (1st Installment)'
      : `${ordinalLabel(instNum)} Installment`)
    : (invoice?.serviceCycleNumber || order?.isServicePlan)
    ? (Number(invoice?.serviceCycleNumber) > 1 ? `Cycle ${Number(invoice.serviceCycleNumber)} Renewal` : 'Plan Payment')
    : (order || invoice)
    ? 'Full Payment'
    : '';
  const isPlanOrder = Boolean(order?.isServicePlan || (order?.salesPackage && !order?.isWebsiteProject));
  const upgradeLink = (order?._id && upgradeId)
    ? portalLink(`/project-details/${order._id}/upgrades/${upgradeId}`)
    : '';
  const detailLink = upgradeLink || (order?._id ? portalLink(isPlanOrder ? `/plan-details/${order._id}` : `/project-details/${order._id}`) : '');
  const invoiceLink = invoice ? portalLink(`/invoice-detail/${invoice._id}`) : detailLink;
  const projectLink = detailLink;
  const planLink = detailLink;
  const packageLink = packageSlug ? websiteLink(`/package/${encodeURIComponent(packageSlug)}`) : '';
  const checkoutLink = packageStart?.resumePath
    ? websiteLink(packageStart.resumePath)
    : (event?.details?.resumePath ? websiteLink(event.details.resumePath) : '');
  const rootPortalLink = portalLink('/');
  const primaryLink = upgradeLink || checkoutLink || invoiceLink || detailLink || rootPortalLink;
  const UPGRADE_WORK_LABELS = { ui: 'UI', backend: 'Backend', ui_and_backend: 'UI & Backend' };
  const resolvedWorkType = UPGRADE_WORK_LABELS[matchedUpgrade?.workType || event?.details?.workType] || '';
  const resolvedServicesList = Array.isArray(matchedUpgrade?.services) ? matchedUpgrade.services : (Array.isArray(event?.details?.services) ? event.details.services : []);
  const resolvedServicesText = resolvedServicesList.map(line => `• ${line}`).join('\n');
  const resolvedUpgradeDuration = (matchedUpgrade?.startedAt && matchedUpgrade?.completedAt)
    ? require('./complimentaryUpgrade').formatDuration(matchedUpgrade.startedAt, matchedUpgrade.completedAt)
    : '';
  const resolvedPlan = planName || 'Package';
  const rawNodeTitle = String(event?.details?.nodeTitle || event?.details?.stepTitle || '').trim();
  const rawDeveloperComment = String(event?.details?.developerComment || '').trim();
  const baseValues = {
    name: client?.name || 'Customer',
    customerName: client?.name || 'Customer',
    email: client?.email || '',
    customerEmail: client?.email || '',
    phone: client?.phone || '',
    project: resolvedPlan,
    plan: resolvedPlan,
    planName,
    package: resolvedPlan,
    packageName: resolvedPlan,
    duration,
    period: duration,
    invoiceNumber: invoice?.invoiceNumber || event?.details?.invoiceNumber || '',
    progress: order ? `${Number(order.projectProgress || 0)}%` : '',
    remainingLimit: remLimit !== null ? String(remLimit) : '',
    workStatus: resolveWorkStatus(order, remLimit),
    nodeTitle: rawNodeTitle,
    rejectionReason,
    reason: rejectionReason,
    deactivationDays,
    deactivationDate,
    startDate,
    inactiveDays,
    remainingDays,
    remaining_days: remainingDays,
    elapsedDays,
    elapsed_days: elapsedDays,
    amount: formattedAmount,
    invoiceAmount: formattedAmount,
    packageTotal,
    paidAmount,
    remainingAmount,
    paymentType,
    price: formattedAmount,
    total: formattedAmount,
    totalValue: formattedAmount,
    dueDate: day(dueInst ? dueInst.dueDate : ((invoice && !['paid', 'cancelled'].includes(invoice.status) ? invoice.dueDate : null) || order?.serviceNextBillingDate || upgradeTargetDate || event?.details?.dueDate)),
    ...resolveGraceMessageValues({ order, invoice, dueDate: dueInst ? dueInst.dueDate : ((invoice && !['paid', 'cancelled'].includes(invoice.status) ? invoice.dueDate : null) || order?.serviceNextBillingDate || upgradeTargetDate || event?.details?.dueDate), formatDate: day }),
    invoiceLink,
    projectLink,
    planLink,
    upgradeLink,
    workType: resolvedWorkType,
    services: resolvedServicesText,
    ...(resolvedUpgradeDuration ? { duration: resolvedUpgradeDuration } : {}),
    packageLink,
    checkoutLink,
    orderLink: projectLink || planLink,
    portalLink: rootPortalLink,
    link: primaryLink,
    clientCredentials: String(clientCredentials || ''),
  };
  const resolvedComment = rawDeveloperComment
    ? render(normalizePlaceholders(rawDeveloperComment), { ...baseValues, developerComment: '' }).trim()
    : '';
  const developerComment = resolvedComment
    ? `**Important message from your developer:**\n${resolvedComment}`
    : '';
  return { ...baseValues, developerComment };
}

async function dispatchRun(runId, now = new Date()) {
  const owner = randomUUID();
  const run = await Run.findOneAndUpdate({ _id: runId, source: 'action', dueAt: { $lte: now }, $or: [{ status: 'scheduled' }, { status: 'preparing', lockUntil: { $lte: now } }] },
    { $set: { status: 'preparing', lockOwner: owner, lockUntil: new Date(Date.now() + LOCK_MS) } }, { new: true }).lean();
  if (!run) return 'not-due';
  const finish = (status, fields = {}) => Run.updateOne({ _id: run._id, status: 'preparing', lockOwner: owner }, { $set: { status, ...fields }, $unset: { lockOwner: 1, lockUntil: 1 } });
  try {
    const check = await stillValid(run, now);
    if (!check.ok) { await finish('cancelled', { reason: check.reason }); return 'cancelled'; }
    const { client, invoice, order, transaction, packageStart, contacts } = check;
    const needsCredentials = /clientCredentials/i.test(`${run.subject || ''} ${run.text || ''}`);
    const clientCredentials = needsCredentials
      ? await require('./clientCredentialsFormatter').resolveClientCredentialsText(client)
      : '';
    const baseValues = buildActionMessageValues({
      client,
      invoice,
      order,
      transaction,
      packageStart,
      event: run.eventDetails ? { details: run.eventDetails } : null,
      action: run.action,
      clientCredentials,
      now,
    });
    const customOverrides = run.eventDetails?.customValues && typeof run.eventDetails.customValues === 'object'
      ? run.eventDetails.customValues
      : {};
    const values = { ...baseValues, ...customOverrides };
    if (run.runKind === 'system_action' || run.runKind === 'stage_handoff') {
      const renderPlain = (tmpl, vals, blks, opts) => render(normalizePlaceholders(tmpl), vals, blks, opts);
      const summary = await executeSystemActions(run, check, values, renderPlain, now);
      if (run.runKind === 'stage_handoff' && run.nextStageId && check.trailId) {
        const nextRules = await Rule.find({
          trailId: check.trailId,
          stageId: run.nextStageId,
          startMode: 'timeout_handoff',
          enabled: true,
          control: { $in: ['auto', 'review'] },
        }).lean();
        const dueInst = order ? require('./projectDuePayment').dueInstallment(order) : null;
        const baseDetails = run.eventDetails && typeof run.eventDetails === 'object' ? run.eventDetails : {};
        const handoffDueDate = baseDetails.expectedCompletionDate || baseDetails.dueDate || invoice?.dueDate || dueInst?.dueDate || order?.serviceNextBillingDate || null;
        const handoffEvent = {
          action: run.action,
          key: `${run.occurrenceKey}:st${run.nextStageId}`,
          entityId: run.entityId,
          orderId: order?._id || null,
          clientId: run.clientId || null,
          leadId: run.leadId || null,
          occurredAt: now,
          matchKeys: Array.isArray(run.matchKeys) ? run.matchKeys : [],
          details: { ...baseDetails, dueDate: handoffDueDate },
        };
        const ctx = await resolveEventContext(handoffEvent, { needsPendingCheck: true, needsUploadCheck: true });
        for (const nextRule of nextRules) {
          if (!ruleMatchesContext(nextRule, ctx)) continue;
          for (const nextRun of planRuns(nextRule, handoffEvent, ctx.dueDate, ctx)) {
            const id = { ruleId: nextRun.ruleId, ruleRevision: nextRun.ruleRevision, occurrenceKey: nextRun.occurrenceKey, step: nextRun.step };
            await Run.updateOne(id, { $setOnInsert: nextRun }, { upsert: true });
          }
        }
        summary.push(`Handed off to Stage ${run.nextStageId + 1}`);
      }
      await finish('sent', { sentAt: now, reason: summary.join('; ') || 'System action completed.' });
      return 'sent';
    }
    const key = `action-rule:${run._id}`;
    const isAdmin = run.audience === 'admin';
    const to = isAdmin ? (contacts || []).map(c => c.email).filter(Boolean) : (client.email ? [client.email] : []);
    const phone = isAdmin ? ((contacts || []).flatMap(c => c.numbers)[0] || '') : client.phone;
    let mailText = normalizePlaceholders(run.text);
    if (run.eventDetails?.includeStopFooter === true) {
      const { getOptOutSettings, formatWhatsAppFooter, appendWhatsAppFooter } = require('./offerOptOut');
      const optSettings = await getOptOutSettings();
      mailText = appendWhatsAppFooter(mailText, formatWhatsAppFooter(optSettings));
    }
    const mail = {
      reviewed: true,
      fromActionRule: true,
      to,
      phone,
      subject: render(normalizePlaceholders(run.subject), values, {}, { plain: true }),
      text: mailText,
      values,
      reminderRunId: run._id,
      ...(check.trailId && check.ruleKind === 'template' ? { trailId: check.trailId, trailAudience: isAdmin ? 'admin' : 'client', trailTrigger: run.action || null } : {}),
    };
    const result = await require('./emailController').sendSystemMail('reminder.automated', mail, key, '/action-rules', {
      channel: run.channel,
      reviewOnly: check.control === 'review',
    });
    if (result === 'staged-review') {
      const { EmailDraft } = require('../models/emailControlModel');
      const draft = await EmailDraft.findOne({ dedupeKey: key }).select('_id').lean();
      await finish('queued', { ...(draft?._id ? { emailDraftId: draft._id } : {}), reason: 'Waiting for admin review.' });
      return 'queued';
    }
    if (result === 'sent') {
      await executeDoAlso(run, check, values, (tmpl, vals, blks, opts) => render(normalizePlaceholders(tmpl), vals, blks, opts));
      const { EmailDraft } = require('../models/emailControlModel');
      const draft = await EmailDraft.findOne({ dedupeKey: key }).select('_id delivery sentAt').lean();
      const queued = draft?.delivery?.whatsappStatus === 'queued' || draft?.delivery?.emailStatus === 'queued';
      await finish(queued ? 'queued' : 'sent', { ...(draft?._id ? { emailDraftId: draft._id } : {}), ...(!queued ? { sentAt: draft?.sentAt || new Date() } : {}) });
      // Rolling Repeat: schedule the next run only after this one succeeds (day permanent + manual_followup limited/until_due + all hourly repeat modes).
      const isRollingHourly = check.repeat?.unit === 'hours' && ['permanent', 'limited', 'until_due'].includes(check.repeat?.mode);
      const isManualUntilDate = check.purpose === 'manual_followup' && check.repeat?.mode === 'until_due' && Boolean(run.repeatEndAt);
      const isManualLimited = check.purpose === 'manual_followup' && check.repeat?.mode === 'limited' && (run.step + 1) < Math.max(1, Number(check.repeat?.times || 1));
      if (check.repeat?.mode === 'permanent' || isRollingHourly || isManualLimited || isManualUntilDate) {
        const ruleStillActive = await Rule.exists({ _id: run.ruleId, revision: run.ruleRevision, enabled: true, control: { $in: ['auto', 'review'] } });
        const hasNext = ruleStillActive && await Run.exists({
          ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: run.occurrenceKey,
          step: { $gt: run.step }, status: 'scheduled',
        });
        const anchorMs = Math.max(+new Date(run.dueAt), +now);
        const endMs = run.repeatEndAt ? +new Date(run.repeatEndAt) : null;
        if (ruleStillActive && !hasNext && (!endMs || anchorMs < endMs)) {
          let nextDue;
          if (isRollingHourly) {
            const everyHours = Math.max(1, Number(check.repeat.everyHours || 1));
            const tz = check.repeat.windowStart ? resolveTimeZoneForRule(check, check.client?.phone || '') : 'Asia/Kolkata';
            nextDue = nextHourlySlotAfter(anchorMs, everyHours, check.repeat.windowStart, check.repeat.windowEnd, tz);
          } else {
            const everyDays = Math.max(1, Number(check.repeat.everyDays || 1));
            const perDay = Math.max(1, Number(check.repeat.perDay || 1));
            nextDue = parseHHMM(check.repeat.windowStart) !== null
              ? nextWindowSlotAfter(
                  anchorMs,
                  everyDays,
                  perDay,
                  check.repeat.windowStart,
                  check.repeat.windowEnd,
                  resolveTimeZoneForRule(check, check.client?.phone || ''),
                )
              : new Date(anchorMs + (perDay > 1 ? Math.round(DAY / perDay) : everyDays * DAY));
          }
          if (isManualUntilDate && endMs && +nextDue > endMs) {
            nextDue = new Date(endMs);
          }
          if (!endMs || +nextDue <= endMs) {
            const nextStep = run.step + 1;
            await Run.updateOne(
              { ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: run.occurrenceKey, step: nextStep },
              {
                $setOnInsert: {
                  ruleId: run.ruleId, ruleRevision: run.ruleRevision, source: 'action', action: run.action,
                  audience: run.audience, occurrenceKey: run.occurrenceKey, step: nextStep, entityId: run.entityId,
                  clientId: run.clientId, leadId: run.leadId, dueAt: nextDue,
                  ...(run.repeatEndAt ? { repeatEndAt: run.repeatEndAt } : {}),
                  channel: run.channel,
                  subject: run.subject, text: run.text, stopOn: run.stopOn, doAlso: run.doAlso,
                  ...(run.eventDetails ? { eventDetails: run.eventDetails } : {}),
                  matchKeys: run.matchKeys, status: 'scheduled',
                },
              },
              { upsert: true },
            );
          }
        }
      }
      return queued ? 'queued' : 'sent';
    }
    await finish('skipped', { reason: `Delivery ${result}.` });
    return 'skipped';
  } catch (error) {
    // Never retry blindly: one channel may already have gone. The reminder history shows it.
    await finish('failed', { reason: String(error.message || 'Delivery failed').slice(0, 500) });
    return 'failed';
  }
}

// When the worker was down, several steps of one occurrence can be due at once: send only the
// latest message step and mark older message steps skipped, so a customer never gets a burst.
// Non-message runs (`system_action`, `stage_handoff`) always run in deterministic order after messages.
async function dispatchDue(now = new Date(), limit = 100) {
  const due = await Run.find({ source: 'action', status: 'scheduled', dueAt: { $lte: now } }).sort({ dueAt: 1 }).limit(limit).lean();
  const messageRuns = due.filter(r => !r.runKind || r.runKind === 'message');
  const systemActionRuns = due.filter(r => r.runKind === 'system_action');
  const handoffRuns = due.filter(r => r.runKind === 'stage_handoff');
  const latest = new Map();
  for (const run of messageRuns) latest.set(`${run.ruleId}:${run.occurrenceKey}`, run);
  let sent = 0;
  for (const run of messageRuns) {
    if (latest.get(`${run.ruleId}:${run.occurrenceKey}`)._id.equals(run._id)) continue;
    await Run.updateOne({ _id: run._id, status: 'scheduled' }, { $set: { status: 'skipped', reason: 'A later message of this reminder was due at the same time.' } });
  }
  for (const run of latest.values()) { await dispatchRun(run._id, now); sent++; }
  for (const run of systemActionRuns) { await dispatchRun(run._id, now); sent++; }
  for (const run of handoffRuns) { await dispatchRun(run._id, now); sent++; }
  return sent;
}

// Plans due-date steps for upcoming monthly cycles before the renewal invoice is created.
/**
 * Batch-upserts reminder runs using the unique (ruleId, ruleRevision, occurrenceKey, step) key.
 * Chunks writes to stay well below MongoDB's BSON bulk limit while avoiding per-run round-trips.
 */
async function upsertRunsBulk(runs) {
  if (!Array.isArray(runs) || !runs.length) return;
  const CHUNK_SIZE = 1000;
  for (let i = 0; i < runs.length; i += CHUNK_SIZE) {
    const ops = runs.slice(i, i + CHUNK_SIZE).map(run => ({
      updateOne: {
        filter: { ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: run.occurrenceKey, step: run.step },
        update: { $setOnInsert: run },
        upsert: true,
      },
    }));
    await Run.bulkWrite(ops, { ordered: false });
  }
}

async function planProjectedMonthlyRuns(trailId = null) {
  const projectedActions = Object.keys(ACTIONS).filter(key => ACTIONS[key]?.supportsProjectedBilling);
  const rules = await Rule.find({
    ...activeRuleFilter(),
    startMode: { $in: [null, 'event'] },
    $or: [{ action: { $in: projectedActions } }, { actions: { $in: projectedActions } }],
    kind: 'reminder',
    enabled: true,
    control: { $in: ['auto', 'review'] },
    'scope.kind': { $in: ['all', 'monthly', 'package', 'include', 'exclude'] },
    'steps.timingRef': { $in: ['before_due', 'on_due', 'after_due'] },
    ...(trailId ? { trailId } : {}),
  }).lean();
  if (!rules.length) return 0;
  const { packageReminderCandidate } = require('./packageReminderEligibility');
  const orders = await Order.find({
    isServicePlan: true,
    paymentPolicy: null,
    orderVisibility: { $ne: 'cancelled' },
    servicePlanStatus: 'active',
    serviceAutoRenewalStoppedAt: null,
  }).select(ORDER_CONTEXT_SELECT).lean();
  if (!orders.length) return 0;
  const needsUploadCheck = rules.some(rule => ruleConditionsOf(rule).includes('upload_pending'));
  const needsPendingCheck = rules.some(rule => ruleConditionsOf(rule).some(c => ['unpaid', 'pending_approval', 'installment_due'].includes(c)));
  const needsPaidCheck = rules.some(rule => ruleConditionsOf(rule).includes('paid'));
  const istToday = getZonedParts(new Date(), 'Asia/Kolkata');
  const todayStart = zonedWallTimeToUtc(istToday.year, istToday.month, istToday.day, 0, 0, 'Asia/Kolkata');
  const ruleIds = rules.map(rule => rule._id);
  const orderCandidates = [];
  for (const order of orders) {
    const candidate = packageReminderCandidate(order, null, { includeStandalonePlans: true });
    if (!candidate) continue;
    orderCandidates.push({ order, candidate, occurrenceKey: `projected:${order._id}:${candidate.cycle}` });
  }
  if (!orderCandidates.length) return 0;

  const candidateOrderIds = orderCandidates.map(c => c.order._id);
  const occurrenceKeys = orderCandidates.map(c => c.occurrenceKey);
  const Transaction = require('../models/transactionModel');
  const [openInvs, pendingTxns, existingRows] = await Promise.all([
    needsPaidCheck
      ? Invoice.find({ orderId: { $in: candidateOrderIds }, invoiceType: { $in: BILLED }, status: { $in: OPEN } }).select('orderId').lean()
      : Promise.resolve([]),
    needsPendingCheck
      ? Transaction.find({ orderId: { $in: candidateOrderIds }, status: 'pending', paymentStatus: 'pending-approval' }).select('orderId').lean()
      : Promise.resolve([]),
    Run.find({ ruleId: { $in: ruleIds }, occurrenceKey: { $in: occurrenceKeys } }).select('ruleId ruleRevision occurrenceKey step').lean(),
  ]);
  const openOrderSet = new Set(openInvs.map(i => String(i.orderId)));
  const pendingTxnOrderSet = new Set(pendingTxns.map(t => String(t.orderId)));
  const existingKeysByOcc = new Map();
  for (const row of existingRows) {
    let set = existingKeysByOcc.get(row.occurrenceKey);
    if (!set) {
      set = new Set();
      existingKeysByOcc.set(row.occurrenceKey, set);
    }
    set.add(`${row.ruleId}:${row.ruleRevision}:${row.step}`);
  }

  const pendingRuns = [];
  let planned = 0;
  for (const { order, candidate, occurrenceKey } of orderCandidates) {
    const packageSlug = packageSlugOf(order);
    const hasUploaded = needsUploadCheck ? await orderHasUpload(order) : false;
    const isPendingApproval = needsPendingCheck
      ? ((Array.isArray(order.installments) && order.installments.some(inst => inst?.paymentStatus === 'pending-approval')) || pendingTxnOrderSet.has(String(order._id)))
      : false;
    const isPaid = needsPaidCheck ? (!openOrderSet.has(String(order._id)) && !orderHasUnpaidFields(order)) : false;
    const remainingLimit = orderRemainingLimit(order);
    const progress = Number(order.projectProgress || 0);
    const ctx = {
      invoice: null, order, isPaid, isPendingApproval, isInstallmentDue: false,
      progress, remainingLimit, isMonthly: true, packageSlug, hasUploaded, originSurface: '',
      dueDate: candidate.due, graceEndDate: candidate.graceEndDate || candidate.due,
      expiryDate: candidate.due, deadlineDate: order.expectedCompletionDate || candidate.due,
    };
    const existingKeys = existingKeysByOcc.get(occurrenceKey) || new Set();
    const matchedForOrder = [];
    for (const rule of rules) {
      if (!rule.activatedAt) continue;
      const activatedAt = new Date(rule.activatedAt);
      const cutoff = activatedAt > todayStart ? todayStart : activatedAt;
      const startedAfterActivation = order.serviceStartNotifiedAt && new Date(order.serviceStartNotifiedAt) >= cutoff;
      if (!startedAfterActivation && candidate.due <= cutoff) continue;
      if (!ruleMatchesContext(rule, ctx)) continue;
      matchedForOrder.push({ rule, cutoff, startedAfterActivation });
    }
    const effectiveSet = new Set(filterOverriddenRules(matchedForOrder.map(m => m.rule)));
    for (const { rule, cutoff, startedAfterActivation } of matchedForOrder) {
      if (!effectiveSet.has(rule)) continue;
      const dueSteps = (rule.steps || []).filter(st => ['before_due', 'on_due', 'after_due'].includes(st.timingRef));
      if (!dueSteps.length) continue;
      const fakeEvent = {
        action: rule.action,
        key: occurrenceKey,
        entityId: order._id,
        clientId: order.userId,
        leadId: null,
        occurredAt: candidate.due,
        matchKeys: [`order:${order._id}`],
        details: { dueDate: candidate.due },
      };
      for (const run of planRuns({ ...rule, steps: dueSteps }, fakeEvent, candidate.due, ctx)) {
        if (!startedAfterActivation && run.dueAt < cutoff) continue;
        const stepKey = `${run.ruleId}:${run.ruleRevision}:${run.step}`;
        if (existingKeys.has(stepKey)) continue;
        pendingRuns.push(run);
        existingKeys.add(stepKey);
        planned++;
      }
    }
  }
  await upsertRunsBulk(pendingRuns);
  return planned;
}

async function processActionRules(now = new Date(), { plan = true } = {}) {
  if (!enabled()) return { enabled: false };
  await require('./packageStart').processAbandonedCheckouts(now).catch(err => console.error('[abandoned checkouts]', err.message));
  const events = await processEvents();
  const projected = plan ? await planProjectedMonthlyRuns() : 0;
  const renewalCron = require('../cron/servicePlanRenewalCron');
  await renewalCron.pauseOverdueServicePlans(now).catch(() => 0);
  await renewalCron.expireUnpaidOneTimeProjects(now).catch(() => 0);
  const dispatched = await dispatchDue(now);
  const reconciled = await require('./communicationReminderReconcile').reconcilePendingReminders().catch(() => 0);
  return { enabled: true, events, projected, dispatched, reconciled };
}

async function hasActiveActionRule(action, scopeKind = null) {
  if (!enabled()) return false;
  const filter = { ...activeRuleFilter(), $or: [{ action }, { actions: action }], enabled: true, control: { $in: ['auto', 'review'] } };
  if (scopeKind) filter['scope.kind'] = scopeKind;
  return !!(await Rule.exists(filter));
}

/**
 * Safely enrolls currently open unpaid invoices into an active `invoice.created` reminder rule.
 * Idempotent via `occurrenceKey: invoice.created:<invoiceId>` and never bursts missed steps (dispatchDue sends only latest).
 */
async function enrollPendingInvoices(ruleId, { dryRun = true } = {}) {
  const rule = await Rule.findById(ruleId).lean();
  if (!rule) throw Object.assign(new Error('Rule not found.'), { status: 404 });
  if (!rule.enabled || !['auto', 'review'].includes(rule.control) || rule.kind !== 'reminder' || rule.action !== 'invoice.created') {
    throw Object.assign(new Error('Only active invoice reminder rules can enroll pending invoices.'), { status: 400 });
  }
  const invoices = await Invoice.find({
    invoiceType: { $in: BILLED },
    status: { $in: OPEN },
    amount: { $gt: 0 },
  }).sort({ dueDate: 1 }).lean();

  const siblingRules = await Rule.find({
    ...activeRuleFilter(),
    enabled: true,
    control: { $in: ['auto', 'review'] },
    kind: 'reminder',
    $or: [{ action: 'invoice.created' }, { actions: 'invoice.created' }],
  }).lean();
  let count = 0;
  let enrolled = 0;
  const samples = [];
  for (const invoice of invoices) {
    const order = invoice.orderId ? await Order.findById(invoice.orderId).lean() : null;
    if (order && (order.orderVisibility === 'cancelled' || order.status === 'cancelled')) continue;
    const isMonthly = isMonthlyOrder(order, invoice);
    const isOfferPayment = !!order?.paymentPolicy;
    const offerOffsets = Array.isArray(order?.paymentPolicy?.reminderOffsets) ? order.paymentPolicy.reminderOffsets : [];
    const packageSlug = packageSlugOf(order);
    const hasUploaded = order ? await orderHasUpload(order) : false;
    const dueDate = invoice.dueDate || order?.serviceNextBillingDate || null;
    const ctx = { invoice, order, isPaid: false, isMonthly, isOfferPayment, offerOffsets, packageSlug, hasUploaded, originSurface: '', dueDate };
    if (!ruleMatchesContext(rule, ctx)) continue;
    const matchingSiblings = siblingRules.filter(r => ruleMatchesContext(r, ctx));
    const effective = filterOverriddenRules(matchingSiblings.some(r => String(r._id) === String(rule._id)) ? matchingSiblings : [...matchingSiblings, rule]);
    if (!effective.some(r => String(r._id) === String(rule._id))) continue;

    const occurrenceKey = `invoice.created:${String(invoice._id)}`;
    if (await Run.exists({ ruleId: rule._id, occurrenceKey })) continue;

    const fakeEvent = {
      action: 'invoice.created',
      key: occurrenceKey,
      entityId: invoice._id,
      clientId: invoice.userId || order?.userId || null,
      leadId: null,
      occurredAt: invoice.createdAt || new Date(),
      matchKeys: [`invoice:${String(invoice._id)}`, ...(invoice.orderId ? [`order:${String(invoice.orderId)}`] : [])],
      details: { dueDate },
    };
    const runs = planRuns(rule, fakeEvent, dueDate, ctx);
    if (!runs.length) continue;

    count++;
    if (samples.length < 5) {
      const user = invoice.userId ? await User.findById(invoice.userId).select('name email').lean() : null;
      samples.push({
        customer: user?.name || user?.email || 'Customer',
        amount: Number(invoice.amount - (invoice.amountPaid || 0)),
        dueDate,
      });
    }
    if (!dryRun) {
      for (const run of runs) {
        const id = { ruleId: run.ruleId, ruleRevision: run.ruleRevision, occurrenceKey: run.occurrenceKey, step: run.step };
        await Run.updateOne(id, { $setOnInsert: run }, { upsert: true });
      }
      enrolled++;
    }
  }
  return { dryRun, count, enrolled, samples };
}

const ORDER_SYNC_ACTIONS = new Set([
  'plan.started', 'package.purchased', 'project.created', 'project.step_updated', 'project.upgrade_started',
  'plan.work_updated', 'plan.upload_in_progress', 'plan.upload_paused',
  'plan.upload_completed', 'plan.upload_rejected', 'plan.upload_updated', 'plan.expired',
  'order.upi_pending', 'plan.payment_rejected', 'payment.received',
]);

async function syncActiveOrdersAndInvoices({ dryRun = true, trailId = null, selectedKeys = null } = {}) {
  const selectedKeySet = Array.isArray(selectedKeys)
    ? new Set(selectedKeys.map(k => String(k || '').trim()).filter(Boolean))
    : null;
  const now = new Date();
  const nowMs = +now;
  const istToday = getZonedParts(now, 'Asia/Kolkata');
  const todayStart = zonedWallTimeToUtc(istToday.year, istToday.month, istToday.day, 0, 0, 'Asia/Kolkata');
  const ruleFilter = {
    ...activeRuleFilter(),
    startMode: { $in: [null, 'event'] },
    kind: 'reminder',
    enabled: true,
    control: { $in: ['auto', 'review'] },
    ...(trailId ? { trailId } : {}),
  };
  const allRules = await Rule.find(ruleFilter).lean();
  const orderRules = allRules.filter(r => {
    const acts = Array.isArray(r.actions) && r.actions.length ? r.actions : [r.action];
    return acts.some(a => ORDER_SYNC_ACTIONS.has(a));
  });
  const invoiceRules = allRules.filter(r => {
    const acts = Array.isArray(r.actions) && r.actions.length ? r.actions : [r.action];
    return acts.includes('invoice.created');
  });

  const report = {
    dryRun: Boolean(dryRun),
    checkedOrders: 0,
    checkedInvoices: 0,
    matchedCount: 0,
    scheduledCount: 0,
    alreadyScheduledCount: 0,
    byTrigger: [],
    items: [],
  };
  if (!orderRules.length && !invoiceRules.length) return report;

  const byTrigMap = new Map();
  const bumpTrig = (action, field) => {
    const label = ACTIONS[action]?.label || action;
    const entry = byTrigMap.get(action) || { action, label, matched: 0, scheduled: 0, alreadyScheduled: 0 };
    entry[field]++;
    byTrigMap.set(action, entry);
  };

  const scopeKinds = orderRules.map(r => r.scope?.kind || 'all');
  const onlyMonthlyScope = orderRules.length > 0 && scopeKinds.every(k => k === 'monthly');
  const onlyOneTimeScope = orderRules.length > 0 && scopeKinds.every(k => k === 'one_time');
  const wantsUpgradeSync = orderRules.some(r => {
    const acts = Array.isArray(r.actions) && r.actions.length ? r.actions : [r.action];
    return acts.includes('project.upgrade_started');
  });
  const [orders, invoices] = await Promise.all([
    orderRules.length
      ? Order.find({
          orderVisibility: { $ne: 'cancelled' },
          ...(wantsUpgradeSync
            ? { $or: [{ status: { $nin: ['completed', 'cancelled'] } }, { 'complimentaryUpgrades.status': 'in_progress' }] }
            : { status: { $nin: ['completed', 'cancelled'] } }),
          servicePlanStatus: { $ne: 'cancelled' },
          ...(onlyMonthlyScope ? { isServicePlan: true } : {}),
          ...(onlyOneTimeScope ? { isServicePlan: { $ne: true } } : {}),
        }).select(ORDER_CONTEXT_SELECT).sort({ updatedAt: -1 }).limit(500).lean()
      : Promise.resolve([]),
    invoiceRules.length
      ? Invoice.find({ invoiceType: { $in: BILLED }, status: { $in: OPEN } })
          .select('orderId userId invoiceNumber invoiceType status amount amountPaid dueDate installmentNumber createdAt')
          .sort({ dueDate: 1 }).limit(500).lean()
      : Promise.resolve([]),
  ]);
  report.checkedOrders = orders.length;
  report.checkedInvoices = invoices.length;

  const invOrderIds = invoices.map(i => i.orderId).filter(Boolean);
  const allOrderIds = [...new Set([...orders.map(o => String(o._id)), ...invOrderIds.map(String)])].map(id => new mongoose.Types.ObjectId(id));
  const invOrders = invOrderIds.length
    ? await Order.find({ _id: { $in: invOrderIds } }).select(ORDER_CONTEXT_SELECT).lean()
    : [];
  const orderMap = new Map([...orders, ...invOrders].map(o => [String(o._id), o]));

  const allUserIds = [...new Set([
    ...orders.map(o => o.userId),
    ...invoices.map(i => i.userId),
  ].filter(Boolean).map(String))];

  const needsUploadCheck = [...orderRules, ...invoiceRules].some(
    r => ruleConditionsOf(r).includes('upload_pending') || (Array.isArray(r.stopOn) && r.stopOn.includes('upload.completed')),
  );
  const needsPendingCheck = [...orderRules, ...invoiceRules].some(r => ruleConditionsOf(r).some(c => ['unpaid', 'pending_approval', 'installment_due'].includes(c)));

  const UpdateRequest = require('../models/updateRequestModel');
  const Transaction = require('../models/transactionModel');
  const [users, openInvs, pendingTxns, updateReqs, existingRuns] = await Promise.all([
    allUserIds.length ? User.find({ _id: { $in: allUserIds } }).select('name phone isActive isGuest deletedAt').lean() : Promise.resolve([]),
    orders.length ? Invoice.find({ orderId: { $in: orders.map(o => o._id) }, invoiceType: { $in: BILLED }, status: { $in: OPEN } }).select('orderId').lean() : Promise.resolve([]),
    (needsPendingCheck && allOrderIds.length) ? Transaction.find({ orderId: { $in: allOrderIds }, status: 'pending', paymentStatus: 'pending-approval' }).select('orderId').lean() : Promise.resolve([]),
    (needsUploadCheck && (allOrderIds.length || allUserIds.length))
      ? UpdateRequest.find({ $or: [...(allOrderIds.length ? [{ updatePlanId: { $in: allOrderIds } }] : []), ...(allUserIds.length ? [{ userId: { $in: allUserIds } }] : [])] }).select('updatePlanId userId createdAt').lean()
      : Promise.resolve([]),
    allUserIds.length ? Run.find({ source: 'action', clientId: { $in: allUserIds } }).select('ruleId occurrenceKey status reason').lean() : Promise.resolve([]),
  ]);

  const userMap = new Map(users.map(u => [String(u._id), u]));
  const openOrderSet = new Set(openInvs.map(i => String(i.orderId)));
  const pendingTxnOrderSet = new Set(pendingTxns.map(t => String(t.orderId)));
  const runsByOccurrence = new Map();
  for (const r of existingRuns) {
    const arr = runsByOccurrence.get(r.occurrenceKey) || [];
    arr.push(r);
    runsByOccurrence.set(r.occurrenceKey, arr);
  }
  const updatesByPlan = new Map();
  const updatesByUser = new Map();
  for (const u of updateReqs) {
    if (u.updatePlanId) {
      const k = String(u.updatePlanId);
      const arr = updatesByPlan.get(k) || [];
      arr.push(u);
      updatesByPlan.set(k, arr);
    }
    if (u.userId) {
      const k = String(u.userId);
      const arr = updatesByUser.get(k) || [];
      arr.push(u);
      updatesByUser.set(k, arr);
    }
  }

  const isUserEligible = user => Boolean(user && user.isActive !== false && !user.isGuest && !user.deletedAt);
  const checkHasUpload = order => orderHasUpload(order);
  const checkPendingApproval = order => {
    if (!order?._id) return false;
    if (Array.isArray(order.installments) && order.installments.some(inst => inst?.paymentStatus === 'pending-approval')) return true;
    return pendingTxnOrderSet.has(String(order._id));
  };
  const canEnrollOccurrence = (rule, occurrenceKey, legacyOccurrenceKey = null) => {
    const history = runsByOccurrence.get(occurrenceKey) || [];
    const legacyHistory = (legacyOccurrenceKey && legacyOccurrenceKey !== occurrenceKey)
      ? (runsByOccurrence.get(legacyOccurrenceKey) || [])
      : [];
    const sameRule = r => String(r.ruleId) === String(rule._id);
    const stopReasons = new Set(
      (Array.isArray(rule.stopOn) ? rule.stopOn : [])
        .map(act => ACTIONS[act]?.label)
        .filter(Boolean)
        .map(label => `Stopped: ${label}.`),
    );
    const legacyStoppedThisRule = r => r.status === 'cancelled'
      && r.reason
      && r.reason !== 'Trail updated or paused.'
      && (sameRule(r) || (r.reason.startsWith('Stopped: ') ? stopReasons.has(r.reason) : !r.reason.startsWith('Stopped: ')));

    if (history.some(r => sameRule(r) && ['scheduled', 'queued'].includes(r.status))
      || legacyHistory.some(r => sameRule(r) && ['scheduled', 'queued'].includes(r.status))) {
      return { ok: false, alreadyScheduled: true };
    }
    if (history.some(r => r.status === 'cancelled' && r.reason && r.reason !== 'Trail updated or paused.')
      || legacyHistory.some(legacyStoppedThisRule)) {
      return { ok: false, alreadyScheduled: false };
    }
    if ((rule.repeat?.mode || 'off') === 'off'
      && (history.some(r => r.status === 'sent') || legacyHistory.some(r => sameRule(r) && r.status === 'sent'))) {
      return { ok: false, alreadyScheduled: false };
    }
    return { ok: true, alreadyScheduled: false };
  };
  const seenItemKeys = new Set();
  const pushItem = item => {
    const k = `${item.entityType}:${item.entityId}:${item.action}`;
    if (seenItemKeys.has(k) || report.items.length >= 200) return;
    seenItemKeys.add(k);
    report.items.push(item);
  };
  const orderTitle = o => o?.orderItems?.[0]?.name || o?.servicePlanSnapshot?.serviceName || 'Project / Plan';
  const pendingSyncRuns = [];

  if (orderRules.length) {
    const { dueInstallment } = require('./projectDuePayment');
    for (const order of orders) {
      const user = userMap.get(String(order.userId));
      if (!isUserEligible(user)) continue;
      const isPaid = !openOrderSet.has(String(order._id)) && !orderHasUnpaidFields(order);
      const hasUploaded = needsUploadCheck ? await checkHasUpload(order) : false;
      const isPendingApproval = (!isPaid && needsPendingCheck) ? checkPendingApproval(order) : false;
      const dueInst = dueInstallment(order);
      const isInstallmentDue = !!dueInst;
      const ctx = {
        invoice: null,
        order,
        client: { phone: user.phone || '' },
        isPaid,
        isPendingApproval,
        isInstallmentDue,
        progress: Number(order.projectProgress || 0),
        remainingLimit: orderRemainingLimit(order),
        isMonthly: isMonthlyOrder(order),
        isOfferPayment: !!order.paymentPolicy,
        offerOffsets: Array.isArray(order.paymentPolicy?.reminderOffsets) ? order.paymentPolicy.reminderOffsets : [],
        packageSlug: packageSlugOf(order),
        hasUploaded,
        originSurface: '',
        dueDate: dueInst?.dueDate || order.serviceNextBillingDate || null,
        expiryDate: order.serviceNextBillingDate || null,
        deadlineDate: order.expectedCompletionDate || null,
        deactivationDate: resolveOneTimeDeactivationDate(order),
        inactivityCondition: resolveOneTimePackageConfig(order)?.inactivityCondition || 'upload_pending',
        inactivityCountdownDays: resolveOneTimePackageConfig(order)?.inactivityCountdownDays ?? 3,
      };

      const activeUpgrade = Array.isArray(order.complimentaryUpgrades)
        ? order.complimentaryUpgrades.find(u => u?.status === 'in_progress')
        : null;
      const matchedRules = [];
      for (const rule of orderRules) {
        const acts = Array.isArray(rule.actions) && rule.actions.length ? rule.actions : [rule.action];
        const hasUpgradeStarted = acts.includes('project.upgrade_started');
        const onlyUpgradeStarted = acts.every(a => a === 'project.upgrade_started');
        if (order.status === 'completed' && (!hasUpgradeStarted || !activeUpgrade)) continue;
        if (onlyUpgradeStarted && !activeUpgrade) continue;
        const onlyExpired = acts.every(a => a === 'plan.expired');
        if (onlyExpired && order.servicePlanStatus !== 'expired') continue;
        if (!onlyExpired && order.servicePlanStatus === 'expired') continue;
        const onlyUpiPending = acts.every(a => a === 'order.upi_pending');
        if (onlyUpiPending && !isPendingApproval) continue;
        const onlyStarted = acts.every(a => a === 'plan.started' || a === 'package.purchased');
        if (onlyStarted && (order.orderVisibility === 'pending-approval' || (order.isServicePlan && order.servicePlanStatus === 'pending'))) continue;
        const stops = Array.isArray(rule.stopOn) ? rule.stopOn : [];
        if (stops.includes('upload.completed') && hasUploaded) continue;
        if (stops.includes('payment.received') && isPaid) continue;
        if (!ruleMatchesContext(rule, ctx)) continue;
        matchedRules.push(rule);
      }

      for (const rule of filterOverriddenRules(matchedRules)) {
        const acts = Array.isArray(rule.actions) && rule.actions.length ? rule.actions : [rule.action];
        const isUpgradeRule = acts.includes('project.upgrade_started') && Boolean(activeUpgrade);
        const upgradeEventId = isUpgradeRule ? String(activeUpgrade._id) : '';
        const ruleCtx = isUpgradeRule && activeUpgrade.expectedCompletionDate
          ? { ...ctx, dueDate: activeUpgrade.expectedCompletionDate, deadlineDate: activeUpgrade.expectedCompletionDate }
          : ctx;
        const legacyOccurrenceKey = isUpgradeRule
          ? (rule.trailId && acts.length > 1
              ? `trail:${rule.trailId}:entity:${order._id}:upg:${upgradeEventId}`
              : `project.upgrade_started:${order._id}:${upgradeEventId}`)
          : (rule.trailId ? `trail:${rule.trailId}:entity:${order._id}` : `sync:${rule._id}:order:${order._id}`);
        const occurrenceKey = (!isUpgradeRule && rule.trailId && rule.trailBlockId)
          ? `trail:${rule.trailId}:blk:${rule.trailBlockId}:entity:${order._id}`
          : legacyOccurrenceKey;
        const gate = canEnrollOccurrence(rule, occurrenceKey, legacyOccurrenceKey);
        if (!gate.ok) {
          if (gate.alreadyScheduled) {
            report.alreadyScheduledCount++;
            bumpTrig(rule.action, 'alreadyScheduled');
          }
          continue;
        }
        const anchorCreatedAt = isUpgradeRule ? activeUpgrade.startedAt : order.createdAt;
        const isBackdated = Boolean(
          (ruleCtx.dueDate && +new Date(ruleCtx.dueDate) < nowMs) ||
          (anchorCreatedAt && rule.activatedAt && +new Date(anchorCreatedAt) < +new Date(rule.activatedAt)),
        );
        const isStartAction = ['plan.started', 'package.purchased', 'project.created'].includes(rule.action);
        const startOccurredAt = isUpgradeRule
          ? (activeUpgrade.startedAt || now)
          : (isStartAction ? (order.serviceCurrentCycleStartDate || order.createdAt || now) : now);
        const fakeEvent = {
          action: isUpgradeRule ? 'project.upgrade_started' : rule.action,
          key: occurrenceKey,
          entityId: order._id,
          orderId: order._id,
          clientId: order.userId || null,
          leadId: null,
          occurredAt: startOccurredAt,
          matchKeys: [`order:${order._id}`],
          details: isUpgradeRule
            ? {
                stage: 'started',
                upgradeId: upgradeEventId,
                ...(activeUpgrade.upgradeNumber ? { upgradeNumber: activeUpgrade.upgradeNumber } : {}),
                ...(activeUpgrade.workType ? { workType: activeUpgrade.workType } : {}),
                ...(Array.isArray(activeUpgrade.services) ? { services: activeUpgrade.services } : {}),
                ...(activeUpgrade.expectedCompletionDate ? { expectedCompletionDate: activeUpgrade.expectedCompletionDate, dueDate: activeUpgrade.expectedCompletionDate } : {}),
                isBackdated,
                fromSync: true,
              }
            : { dueDate: ruleCtx.dueDate, isBackdated, fromSync: true },
        };
        const planned = planRuns(rule, fakeEvent, ruleCtx.dueDate, ruleCtx);
        if (!planned.length) continue;
        const itemKey = `order:${order._id}:${rule.action}`;
        if (selectedKeySet !== null && !selectedKeySet.has(itemKey)) continue;
        report.matchedCount++;
        bumpTrig(rule.action, 'matched');
        pushItem({
          entityType: 'order',
          entityId: String(order._id),
          clientName: user.name || 'Customer',
          projectName: orderTitle(order),
          action: rule.action,
          label: ACTIONS[rule.action]?.label || rule.action,
          status: dryRun ? 'ready' : 'scheduled',
        });
        if (!dryRun) {
          pendingSyncRuns.push(...planned);
          report.scheduledCount++;
          bumpTrig(rule.action, 'scheduled');
        }
      }
    }
  }

  if (invoiceRules.length) {
    for (const invoice of invoices) {
      const user = userMap.get(String(invoice.userId));
      if (!isUserEligible(user)) continue;
      const order = invoice.orderId ? orderMap.get(String(invoice.orderId)) || null : null;
      if (invoice.orderId && (!order || order.orderVisibility === 'cancelled' || order.status === 'cancelled')) continue;
      const dueDate = invoice.dueDate || order?.serviceNextBillingDate || invoice.createdAt;
      if (!dueDate) continue;
      const ctx = {
        invoice,
        order,
        client: { phone: user.phone || '' },
        isPaid: false,
        isPendingApproval: (needsPendingCheck && order) ? checkPendingApproval(order) : false,
        isInstallmentDue: Boolean(invoice.installmentNumber),
        progress: Number(order?.projectProgress || 0),
        remainingLimit: orderRemainingLimit(order),
        isMonthly: invoice.invoiceType === 'plan_renewal' || !!order?.salesPackage || !!order?.isServicePlan,
        isOfferPayment: !!order?.paymentPolicy,
        offerOffsets: Array.isArray(order?.paymentPolicy?.reminderOffsets) ? order.paymentPolicy.reminderOffsets : [],
        packageSlug: packageSlugOf(order),
        hasUploaded: needsUploadCheck ? await checkHasUpload(order) : false,
        originSurface: '',
        dueDate,
        expiryDate: order?.serviceNextBillingDate || null,
        deadlineDate: order?.expectedCompletionDate || null,
      };
      const matched = invoiceRules.filter(r => ruleMatchesContext(r, ctx));
      for (const rule of filterOverriddenRules(matched)) {
        const legacyOccurrenceKey = rule.trailId ? `trail:${rule.trailId}:entity:${invoice._id}` : `sync:${rule._id}:invoice:${invoice._id}`;
        const occurrenceKey = (rule.trailId && rule.trailBlockId)
          ? `trail:${rule.trailId}:blk:${rule.trailBlockId}:entity:${invoice._id}`
          : legacyOccurrenceKey;
        const gate = canEnrollOccurrence(rule, occurrenceKey, legacyOccurrenceKey);
        if (!gate.ok) {
          if (gate.alreadyScheduled) {
            report.alreadyScheduledCount++;
            bumpTrig(rule.action, 'alreadyScheduled');
          }
          continue;
        }
        const isBackdated = Boolean(
          (dueDate && +new Date(dueDate) < nowMs) ||
          (invoice.createdAt && rule.activatedAt && +new Date(invoice.createdAt) < +new Date(rule.activatedAt)),
        );
        const fakeEvent = {
          action: 'invoice.created',
          key: occurrenceKey,
          entityId: invoice._id,
          orderId: invoice.orderId || null,
          clientId: invoice.userId || null,
          leadId: null,
          occurredAt: invoice.createdAt || now,
          matchKeys: [`invoice:${invoice._id}`, ...(invoice.orderId ? [`order:${invoice.orderId}`] : [])],
          details: { dueDate, isBackdated, fromSync: true },
        };
        const runs = planRuns(rule, fakeEvent, dueDate, ctx).filter(r => +new Date(r.dueAt) >= +todayStart);
        if (!runs.length) continue;
        const itemKey = `invoice:${invoice._id}:${rule.action}`;
        if (selectedKeySet !== null && !selectedKeySet.has(itemKey)) continue;
        report.matchedCount++;
        bumpTrig(rule.action, 'matched');
        pushItem({
          entityType: 'invoice',
          entityId: String(invoice._id),
          clientName: user.name || 'Customer',
          projectName: invoice.invoiceNumber || orderTitle(order),
          action: rule.action,
          label: ACTIONS[rule.action]?.label || rule.action,
          status: dryRun ? 'ready' : 'scheduled',
        });
        if (!dryRun) {
          pendingSyncRuns.push(...runs);
          report.scheduledCount++;
          bumpTrig(rule.action, 'scheduled');
        }
      }
    }
  }

  if (!dryRun) {
    await upsertRunsBulk(pendingSyncRuns);
  }

  if (!dryRun && selectedKeySet === null) {
    const projectedCount = await planProjectedMonthlyRuns(trailId).catch(() => 0);
    if (projectedCount > 0) {
      report.scheduledCount += projectedCount;
      bumpTrig('invoice.created', 'matched');
      const entry = byTrigMap.get('invoice.created');
      if (entry) entry.scheduled += projectedCount;
    }
  }

  report.byTrigger = [...byTrigMap.values()];
  return report;
}

async function reconcileOrdersAfterPolicySync(orderIds = []) {
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : []).map(String).filter(Boolean))];
  if (!ids.length) return { reconciledInvoices: 0 };
  const openInvoices = await Invoice.find({
    orderId: { $in: ids },
    invoiceType: { $in: BILLED },
    status: { $in: OPEN },
    amount: { $gt: 0 },
  }).lean();
  for (const invoice of openInvoices) {
    await Run.updateMany(
      {
        source: 'action',
        action: 'invoice.created',
        status: 'scheduled',
        $or: [{ entityId: invoice._id }, { matchKeys: `invoice:${invoice._id}` }],
      },
      { $set: { status: 'cancelled', reason: 'Re-synced after package policy update.' } },
    );
    await handleEvent({
      action: 'invoice.created',
      key: `invoice.created:${invoice._id}`,
      entityId: invoice._id,
      orderId: invoice.orderId,
      clientId: invoice.userId,
      leadId: null,
      occurredAt: invoice.createdAt || new Date(),
      matchKeys: [`invoice:${invoice._id}`, `order:${invoice.orderId}`],
      details: {
        dueDate: invoice.dueDate,
        invoiceType: invoice.invoiceType,
        serviceCycleNumber: invoice.serviceCycleNumber || null,
        isBackdated: Boolean(invoice.dueDate && +new Date(invoice.dueDate) < Date.now()),
      },
    });
  }
  await planProjectedMonthlyRuns().catch(() => {});
  return { reconciledInvoices: openInvoices.length };
}

module.exports = { processActionRules, processEvents, planProjectedMonthlyRuns, dispatchDue, dispatchRun, planRuns, stillValid, actionEligibility, resolveEventContext, ruleConditionsOf, ruleMatchesContext, executeDoAlso, executeSystemActions, hasForceTrailForOrder, normalizePlaceholders, hasActiveActionRule, enrollPendingInvoices, syncActiveOrdersAndInvoices, filterOverriddenRules, buildActionMessageValues, activeRuleFilter, cancelRunsForRules, orderUploadStatus, orderHasUpload, hasOneTimeProjectUpload, reconcileOrdersAfterPolicySync, nextWindowSlotAfter, parseHHMM, zonedWallTimeToUtc, getZonedParts };
