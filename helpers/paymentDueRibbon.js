const Rule = require('../models/communicationActionRuleModel');
const { DAY, resolveGraceCutoff, resolveGraceEndAction } = require('./paymentDueDate');
const { filterOverriddenRules } = require('./actionRuleWorker');

const DEFAULT_RIBBON_WINDOW_DAYS = 3;
const OPEN_INVOICE_STATUSES = ['unpaid', 'partially_paid', 'overdue'];

function orderPackageSlug(order) {
  const pkgSlug = String(
    order?.salesPackage?.packageSlug || order?.salesPackage?.slug || order?.salesPackage?.packageId ||
    order?.salesPackage?.package?.id || order?.projectSnapshot?.salesAgreement?.package?.id ||
    order?.servicePlanSnapshot?.packageSlug || '',
  ).trim();
  if (pkgSlug) return pkgSlug;
  if (order?.isServicePlan && order?.productId) {
    const pid = order.productId?._id || order.productId;
    return pid ? `plan:${String(pid)}` : '';
  }
  return '';
}

function ruleMatchesOrderScope(rule, order) {
  const kind = rule?.scope?.kind || 'all';
  if (kind === 'all') return true;
  const isMonthly = Boolean(order?.isServicePlan || order?.salesPackage);
  if (kind === 'monthly') return isMonthly;
  if (kind === 'one_time') return !isMonthly;
  if (kind === 'offer_payment') return Boolean(order?.paymentPolicy);
  const slug = orderPackageSlug(order);
  if (kind === 'package') return Boolean(rule.scope?.packageSlug && slug === rule.scope.packageSlug);
  if (kind === 'include') return Array.isArray(rule.scope?.includedPackages) && Boolean(slug) && rule.scope.includedPackages.includes(slug);
  if (kind === 'exclude') return !slug || !(Array.isArray(rule.scope?.excludedPackages) && rule.scope.excludedPackages.includes(slug));
  return true;
}

function maxBeforeDueDaysFromSteps(steps = []) {
  let maxDays = 0;
  for (const st of Array.isArray(steps) ? steps : []) {
    if (st?.timingRef !== 'before_due') continue;
    const days = st.unit === 'hours'
      ? Math.ceil(Number(st.hours || 0) / 24)
      : Number(st.days || 0);
    if (Number.isFinite(days) && days > maxDays) maxDays = days;
  }
  return maxDays;
}

async function loadBeforeDueRules() {
  return Rule.find({
    trailId: { $ne: null },
    enabled: true,
    kind: 'reminder',
    $or: [{ action: 'invoice.created' }, { actions: 'invoice.created' }],
    'steps.timingRef': 'before_due',
  }).select('steps scope kind').lean().catch(() => []);
}

function resolveRibbonWindowDays(order, rules = []) {
  const matched = (Array.isArray(rules) ? rules : []).filter(rule => ruleMatchesOrderScope(rule, order));
  const effective = filterOverriddenRules(matched);
  let maxDays = 0;
  for (const rule of effective) {
    const d = maxBeforeDueDaysFromSteps(rule.steps);
    if (d > maxDays) maxDays = d;
  }
  return maxDays > 0 ? maxDays : DEFAULT_RIBBON_WINDOW_DAYS;
}

function orderDisplayTitle(order) {
  return (
    order?.projectSnapshot?.displayName ||
    order?.servicePlanSnapshot?.serviceName ||
    order?.salesPackage?.package?.name ||
    order?.orderItems?.[0]?.name ||
    order?.productId?.serviceName ||
    'Order'
  );
}

/**
 * Derives an automatic 3-day pre-expiry / pre-deactivation countdown when there is no open unpaid invoice.
 * Reuses the exact eligibility rules from servicePlanRenewalCron.js and orderStatusEngine.js.
 */
function buildLifecycleCountdownAlert({ order, rules = [], nowMs }) {
  if (!['approved', 'visible'].includes(order.orderVisibility)) return null;
  const orderId = String(order._id);
  const orderName = orderDisplayTitle(order);
  const deactivationDaysRemaining = order?.orderState?.deactivationDaysRemaining ?? null;

  if (deactivationDaysRemaining !== null && order?.orderState?.showDeactivationBanner !== false) {
    return {
      kind: 'deactivation',
      orderId,
      orderName,
      invoiceId: null,
      invoiceNumber: '',
      installmentNumber: null,
      amountDue: 0,
      dueDate: null,
      graceEndDate: null,
      graceDaysRemaining: 0,
      graceEndAction: null,
      daysRemaining: Math.max(0, Number(deactivationDaysRemaining)),
      daysOverdue: 0,
      ribbonWindowDays: DEFAULT_RIBBON_WINDOW_DAYS,
      isServicePlan: Boolean(order.isServicePlan),
      isPaused: false,
      isExpired: false,
      deactivationDaysRemaining: Math.max(0, Number(deactivationDaysRemaining)),
    };
  }

  if (order.isServicePlan && order.servicePlanStatus === 'active') {
    const isFixedTenure = Number(order.serviceTotalCycles || 0) > 0;
    const rawExpiry = order.servicePlanEndDate
      || ((!isFixedTenure && (order.serviceAutoRenew === false || order.serviceAutoRenewalStoppedAt)) ? order.serviceNextBillingDate : null);
    const expiry = rawExpiry ? new Date(rawExpiry) : null;
    if (expiry && Number.isFinite(expiry.getTime())) {
      const msLeft = expiry.getTime() - nowMs;
      const windowDays = resolveRibbonWindowDays(order, rules);
      if (msLeft >= 0 && msLeft <= windowDays * DAY) {
        return {
          kind: 'expiring_soon',
          orderId,
          orderName,
          invoiceId: null,
          invoiceNumber: '',
          installmentNumber: null,
          amountDue: 0,
          dueDate: null,
          expiryDate: expiry.toISOString(),
          graceEndDate: null,
          graceDaysRemaining: 0,
          graceEndAction: null,
          daysRemaining: Math.max(0, Math.ceil(msLeft / DAY)),
          daysOverdue: 0,
          ribbonWindowDays: windowDays,
          isServicePlan: true,
          isPaused: false,
          isExpired: false,
          deactivationDaysRemaining: null,
        };
      }
    }
  }

  if (
    order.isWebsiteProject &&
    !order.isServicePlan &&
    !order.projectDeactivated &&
    Number(order.projectProgress || 0) < 100 &&
    (Number(order.paidAmount || 0) > 0 || Boolean(order.paymentComplete))
  ) {
    const pkg = order.projectSnapshot?.salesAgreement?.package;
    const inactivityDays = Number(pkg?.inactivityDeactivateDays || 0);
    if (inactivityDays > 0) {
      const condition = pkg?.inactivityCondition || 'incomplete';
      const anchor = new Date(order.approvedAt || order.createdAt || nowMs);
      if (Number.isFinite(anchor.getTime())) {
        const { orderUploadStatus } = require('./actionRuleWorker');
        if (condition !== 'upload_pending' || orderUploadStatus(order).hasPendingUploads) {
          const countdownWindowDays = pkg?.inactivityCountdownDays !== undefined && pkg?.inactivityCountdownDays !== null
            ? Number(pkg.inactivityCountdownDays)
            : DEFAULT_RIBBON_WINDOW_DAYS;
          const deactivateMs = anchor.getTime() + inactivityDays * DAY;
          const msLeft = deactivateMs - nowMs;
          if (countdownWindowDays > 0 && msLeft >= 0 && msLeft <= countdownWindowDays * DAY) {
            const daysRemaining = Math.max(0, Math.ceil(msLeft / DAY));
            return {
              kind: 'deactivating_soon',
              orderId,
              orderName,
              invoiceId: null,
              invoiceNumber: '',
              installmentNumber: null,
              amountDue: 0,
              dueDate: null,
              deactivationDate: new Date(deactivateMs).toISOString(),
              graceEndDate: null,
              graceDaysRemaining: 0,
              graceEndAction: null,
              daysRemaining,
              daysOverdue: 0,
              ribbonWindowDays: countdownWindowDays,
              isServicePlan: false,
              isPaused: false,
              isExpired: false,
              deactivationDaysRemaining: daysRemaining,
            };
          }
        }
      }
    }
  }

  return null;
}

/**
 * SSOT builder for client portal payment due / overdue warning ribbon and automatic
 * 3-day pre-expiry / pre-deactivation countdowns.
 */
function buildPaymentDueAlert({ order, invoice, rules = [], hasPendingPayment = false, now = new Date() }) {
  if (!order) return null;
  if (['cancelled', 'switched', 'payment-rejected'].includes(order.orderVisibility)) return null;
  if (['cancelled', 'switched'].includes(order.servicePlanStatus)) return null;
  if (hasPendingPayment) return null;

  const nowMs = new Date(now).getTime();

  if (!invoice || !OPEN_INVOICE_STATUSES.includes(invoice.status)) {
    return buildLifecycleCountdownAlert({ order, rules, nowMs });
  }

  const amount = Number(invoice.amount || 0);
  const amountPaid = Number(invoice.amountPaid || 0);
  const amountDue = Math.round(Math.max(0, amount - amountPaid) * 100) / 100;
  if (!(amountDue > 0)) {
    return buildLifecycleCountdownAlert({ order, rules, nowMs });
  }

  const due = invoice.dueDate ? new Date(invoice.dueDate) : null;
  if (!due || !Number.isFinite(due.getTime())) {
    return buildLifecycleCountdownAlert({ order, rules, nowMs });
  }

  const msDiff = due.getTime() - nowMs;
  const daysRemaining = msDiff > 0 ? Math.ceil(msDiff / DAY) : Math.floor(msDiff / DAY);
  const ribbonWindowDays = resolveRibbonWindowDays(order, rules);

  const isPaused = order.isServicePlan && order.servicePlanStatus === 'paused';
  const isExpired = order.isServicePlan && order.servicePlanStatus === 'expired';
  const deactivationDaysRemaining = order?.orderState?.deactivationDaysRemaining ?? null;

  if (daysRemaining > ribbonWindowDays && !isPaused && deactivationDaysRemaining === null) {
    return null;
  }

  let kind = 'due_soon';
  if (msDiff <= 0 || invoice.status === 'overdue' || isPaused) {
    kind = 'overdue';
  } else if (daysRemaining === 0) {
    kind = 'due_today';
  }

  const graceCutoff = resolveGraceCutoff({ order, invoice, dueDate: due, protectBackdated: !order.isServicePlan });
  const graceDaysRemaining = (msDiff <= 0 && !isPaused && graceCutoff && graceCutoff.getTime() > nowMs)
    ? Math.max(1, Math.ceil((graceCutoff.getTime() - nowMs) / DAY))
    : 0;

  return {
    kind,
    orderId: String(order._id),
    orderName: orderDisplayTitle(order),
    invoiceId: String(invoice._id),
    invoiceNumber: invoice.invoiceNumber || '',
    installmentNumber: invoice.installmentNumber || null,
    amountDue,
    dueDate: due.toISOString(),
    graceEndDate: graceCutoff ? graceCutoff.toISOString() : null,
    graceDaysRemaining,
    graceEndAction: resolveGraceEndAction(order),
    daysRemaining: Math.max(0, daysRemaining),
    daysOverdue: msDiff < 0 ? Math.max(1, Math.ceil(Math.abs(msDiff) / DAY)) : 0,
    ribbonWindowDays,
    isServicePlan: Boolean(order.isServicePlan),
    isPaused: Boolean(isPaused),
    isExpired: Boolean(isExpired),
    deactivationDaysRemaining,
  };
}

module.exports = {
  DEFAULT_RIBBON_WINDOW_DAYS,
  loadBeforeDueRules,
  resolveRibbonWindowDays,
  buildPaymentDueAlert,
};
