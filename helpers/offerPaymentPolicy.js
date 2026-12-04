const Invoice = require('../models/invoiceModel');
const { getDueUnpaidInvoiceFilter } = require('./projectDuePayment');

const MODES = ['advance', 'limited_uploads', 'pay_later'];
const DAY = 86400000;
const fail = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };

function freezePaymentPolicy(offer, now = new Date()) {
  const raw = offer?.paymentPolicy;
  if (!raw || raw.mode === 'current') return null;
  if (!MODES.includes(raw.mode)) fail('Invalid offer payment policy');
  if (!['first_purchase', 'every_cycle'].includes(raw.cycleScope)) fail('Select the payment-policy billing cycles');
  if (!Number.isInteger(raw.dueDays) || raw.dueDays < 0 || raw.dueDays > 365) fail('Payment due days must be between 0 and 365');
  if (raw.mode === 'limited_uploads' && (!Number.isInteger(raw.uploadAllowance) || raw.uploadAllowance < 1 || raw.uploadAllowance > 10000)) fail('Enter a valid pre-payment upload allowance');
  if (!Array.isArray(raw.reminderOffsets) || raw.reminderOffsets.length > 10 || raw.reminderOffsets.some(n => !Number.isInteger(n) || n < -365 || n > 365)) fail('Enter valid reminder days relative to the due date');
  const minimumAdvance = raw.minimumAdvance;
  if (minimumAdvance && (raw.mode !== 'advance' || !['fixed', 'percentage'].includes(minimumAdvance.type)
    || !Number.isFinite(minimumAdvance.value) || minimumAdvance.value <= 0
    || Math.abs(minimumAdvance.value * 100 - Math.round(minimumAdvance.value * 100)) > 0.00001
    || (minimumAdvance.type === 'percentage' && minimumAdvance.value > 100))) fail('Enter a valid minimum advance payment');
  return { version: 1, offerSlug: offer.slug, offerTitle: offer.title, appliedAt: now,
    mode: raw.mode, dueDays: raw.dueDays, cycleScope: raw.cycleScope,
    uploadAllowance: raw.mode === 'limited_uploads' ? raw.uploadAllowance : 0,
    ...(minimumAdvance ? { minimumAdvance: { type: minimumAdvance.type, value: minimumAdvance.value } } : {}),
    reminderOffsets: [...new Set(raw.reminderOffsets)].sort((a, b) => a - b) };
}
function freezePackagePaymentPolicy(paymentRule, offer = null, now = new Date()) {
  if (paymentRule && paymentRule.mode && paymentRule.mode !== 'current') {
    if (!MODES.includes(paymentRule.mode)) fail('Invalid package payment rule');
    const dueDays = Number(paymentRule.dueDays ?? 0);
    if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) fail('Payment due days must be between 0 and 365');
    if (paymentRule.mode === 'limited_uploads') {
      const allowance = Number(paymentRule.uploadAllowance);
      if (!Number.isInteger(allowance) || allowance < 1 || allowance > 10000) fail('Enter a valid pre-payment upload allowance');
    }
    const isAdvance = paymentRule.mode === 'advance';
    const advType = paymentRule.advanceType || 'fixed';
    const advVal = Number(paymentRule.advanceValue);
    if (isAdvance && (!['fixed', 'percentage'].includes(advType) || !Number.isFinite(advVal) || advVal <= 0
      || Math.abs(advVal * 100 - Math.round(advVal * 100)) > 0.00001 || (advType === 'percentage' && advVal > 100))) {
      fail('Enter a valid minimum advance payment');
    }
    const balanceDueBasis = isAdvance && paymentRule.balanceDueBasis === 'progress' ? 'progress' : 'days';
    const balanceDueProgress = balanceDueBasis === 'progress' ? Number(paymentRule.balanceDueProgress) : undefined;
    if (balanceDueBasis === 'progress' && (!Number.isInteger(balanceDueProgress) || balanceDueProgress < 1 || balanceDueProgress > 100)) {
      fail('Due at progress % must be a whole number between 1 and 100');
    }
    return {
      version: 1, source: 'package', offerSlug: offer?.slug || null, offerTitle: offer?.title || 'Package rule', appliedAt: now,
      mode: paymentRule.mode, dueDays, cycleScope: 'first_purchase',
      uploadAllowance: paymentRule.mode === 'limited_uploads' ? Number(paymentRule.uploadAllowance) : 0,
      ...(isAdvance ? { minimumAdvance: { type: advType, value: advVal }, balanceDueBasis,
        ...(balanceDueProgress !== undefined ? { balanceDueProgress } : {}) } : {}),
      reminderOffsets: [],
    };
  }
  return freezePaymentPolicy(offer, now);
}
function minimumAdvanceRule(source) {
  if (!source) return null;
  if (source.mode === 'advance' && Number(source.advanceValue) > 0) {
    return { type: source.advanceType || 'fixed', value: Number(source.advanceValue) };
  }
  return source.paymentPolicy?.mode === 'advance' ? source.paymentPolicy.minimumAdvance : null;
}
function minimumAdvanceAmount(source, totalAmount) {
  const rule = minimumAdvanceRule(source);
  if (!rule) return null;
  const totalPaise = Math.round(Number(totalAmount) * 100);
  const paise = rule.type === 'percentage'
    ? Math.ceil(totalPaise * Number(rule.value) / 100)
    : Math.round(Number(rule.value) * 100);
  if (!(paise > 0) || paise > totalPaise) fail('The minimum advance must be within the final project price');
  return paise / 100;
}
// A plan's billing cycles (a monthly package is a plan too): after cycle 1 only an every-cycle offer keeps its mode.
function modeForCycle(order, cycle = order.serviceCurrentCycleNumber || 1) {
  const policy = order.paymentPolicy;
  if (!policy) return 'current';
  return order.isServicePlan && cycle > 1 && policy.cycleScope !== 'every_cycle' ? 'advance' : policy.mode;
}
const allowsDeferredPayment = policy => ['limited_uploads', 'pay_later'].includes(policy?.mode);
const paymentDueDate = (policy, start = new Date()) => new Date(new Date(start).getTime() + Number(policy?.dueDays || 0) * DAY);

// Payment permission only. Lifecycle, ownership, capability and original quotas
// continue to be enforced by uploadOrderPolicy / projectUploadGate.
async function getPaymentAccess(order, { session = null } = {}) {
  if (!order.paymentPolicy) return null;
  const mode = modeForCycle(order);
  const filter = order.isServicePlan
    ? { orderId: order._id, invoiceType: { $in: ['project', 'plan_renewal'] }, status: { $in: ['unpaid', 'partially_paid', 'overdue'] } }
    : { ...getDueUnpaidInvoiceFilter(order), invoiceType: 'project', status: { $in: ['unpaid', 'partially_paid', 'overdue'] } };
  let query = Invoice.find(filter).select('amount amountPaid dueDate serviceCycleNumber');
  if (session) query = query.session(session);
  const invoices = await query.lean();
  const unpaid = invoices.filter(row => Number(row.amount) > Number(row.amountPaid || 0));
  // Later installment invoices are normally created only when money arrives.
  // The payment gate must still see an installment that has become due.
  if (!order.isServicePlan && order.isPartialPayment && filter.installmentNumber !== -1 && !unpaid.length) {
    const target = order.installments?.find(item => item.installmentNumber === order.currentInstallment && !item.paid);
    if (target && Number(target.amount) > 0) unpaid.push({ amount: target.amount, dueDate: target.dueDate || paymentDueDate(order.paymentPolicy, order.paymentPolicy.appliedAt) });
  }
  const used = Number(order.isServicePlan ? order.serviceAccessUsedInCycle : order.paymentPolicyUploads) || 0;
  const allowance = Number(order.paymentPolicy.uploadAllowance || 0);
  const due = unpaid.map(row => row.dueDate).filter(Boolean).sort((a, b) => new Date(a) - new Date(b))[0] || null;
  const paymentPending = unpaid.length > 0;
  const overdue = !!due && new Date(due) <= new Date();
  const advanceGraceOpen = mode === 'advance' && !order.isServicePlan && order.isPartialPayment && Number(order.currentInstallment || 1) > 1 && !!due && !overdue;
  const allowed = !paymentPending || mode === 'pay_later' || (mode === 'limited_uploads' && used < allowance) || advanceGraceOpen;
  return { mode, allowed, paymentPending, dueDate: due, overdue,
    uploadsRemaining: mode === 'limited_uploads' && paymentPending ? Math.max(0, allowance - used) : null,
    reason: allowed ? null : mode === 'limited_uploads' ? 'Your pre-payment upload allowance is used. Pay the required bill to continue.' : 'Payment is required before uploading data.' };
}

function policyLines(order) {
  const p = order?.paymentPolicy;
  if (!p) return [];
  return [`Payment offer: ${p.offerTitle}`, `Payment timing: ${p.mode.replaceAll('_', ' ')}`,
    ...(p.mode === 'limited_uploads' ? [`Uploads before required payment: ${p.uploadAllowance}`] : []),
    `Payment due: ${p.dueDays} day(s) after project creation / service-cycle start`,
    ...(order.isServicePlan ? [`Applies to: ${p.cycleScope === 'every_cycle' ? 'every billing cycle' : 'first purchase only'}`] : [])];
}
module.exports = { freezePaymentPolicy, freezePackagePaymentPolicy, minimumAdvanceRule, minimumAdvanceAmount, allowsDeferredPayment, modeForCycle, paymentDueDate, getPaymentAccess, policyLines, DAY };
