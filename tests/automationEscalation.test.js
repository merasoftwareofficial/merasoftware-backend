// Phase 2 end-to-end verification: Escalation / Timeout Conditions, System Actions, Stage Handoff,
// Plan Deactivation Countdown, Auto-Recovery on Stop, and Portal orderState derivation.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const Lead = require('../models/leadModel');
const Event = require('../models/communicationActionEventModel');
const Trail = require('../models/communicationTrailModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const { createTrail, setTrailEnabled } = require('../helpers/communicationTrails');
const { emitAction } = require('../helpers/actionEvents');
const worker = require('../helpers/actionRuleWorker');
const { getOrderState } = require('../helpers/orderStatusEngine');
const emailController = require('../helpers/emailController');

const DAY = 86400000;
let database, admin, customer, sent;
const realSend = emailController.sendSystemMail;

before(async () => {
  process.env.ACTION_RULES_ENABLED = 'true';
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User.init(), Order.init(), Invoice.init(), Lead.init(), Event.init(), Trail.init(), Rule.init(), Run.init()]);
  admin = await User.create({ name: 'Admin', email: 'admin@test.com', password: 'secret', role: 'ADMIN' });
  customer = await User.create({ name: 'Ravi Kumar', email: 'ravi@test.com', phone: '9876543210', password: 'secret', role: 'GENERAL', isActive: true });
});

after(async () => {
  emailController.sendSystemMail = realSend;
  await mongoose.disconnect();
  if (database) await database.stop();
});

beforeEach(async () => {
  sent = [];
  emailController.sendSystemMail = async (_event, mail) => {
    sent.push(mail);
    return 'sent';
  };
  await Promise.all([
    Order.deleteMany({}),
    Invoice.deleteMany({}),
    Lead.deleteMany({}),
    Event.deleteMany({}),
    Trail.deleteMany({}),
    Rule.deleteMany({}),
    Run.deleteMany({}),
  ]);
});

async function makeServiceOrderAndInvoice(now) {
  const order = await Order.create({
    userId: customer._id,
    price: 2500,
    totalAmount: 2500,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
    servicePlanSnapshot: { serviceName: 'Monthly SEO Care', packageSlug: 'monthly-seo' },
    serviceNextBillingDate: now,
    orderItems: [{ name: 'Monthly SEO Care', price: 2500, quantity: 1 }],
  });
  const invoice = await Invoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: `INV-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    invoiceType: 'plan_renewal',
    status: 'unpaid',
    amount: 2500,
    amountPaid: 0,
    dueDate: now,
    lineItems: [{ name: 'Monthly SEO Care', price: 2500, quantity: 1 }],
  });
  return { order, invoice };
}

function buildTwoStageDeactivationTrail() {
  return {
    triggers: ['invoice.created'],
    scope: 'all',
    selectedPackages: [],
    instant: { audience: 'off' },
    reminders: [{
      id: 1,
      audience: 'client',
      clientMode: 'separate',
      clientSteps: [{ amount: 0, unit: 'days', pos: 'after', channel: 'whatsapp', subject: '', text: 'Pay your bill {{name}}' }],
      repeatMode: 'limited',
      repeatForDays: 5,
      repeatEveryDays: 1,
      repeatPerDay: 1,
      countDaysFrom: 'trigger_date',
      condition: 'unpaid',
      stopOn: ['payment.received'],
      onTimeout: {
        enabled: true,
        afterDays: 5,
        condition: 'unpaid',
        actions: [{ key: 'stage.continue', config: {} }],
        nextStageId: 1,
      },
    }],
    stages: [{
      id: 1,
      source: 'previous_timeout',
      parentStageId: 0,
      onStartActions: [{
        key: 'plan.deactivation_countdown',
        config: { graceDays: 3, finalStatus: 'expired', showPortalBanner: true, autoRecoverOnStop: true },
      }],
      instant: {
        audience: 'client',
        client: { channel: 'whatsapp', subject: '', text: 'Warning: plan deactivating in {{deactivationDays}} days' },
      },
      reminder: {
        id: 1,
        audience: 'client',
        clientMode: 'separate',
        clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'whatsapp', subject: '', text: 'Grace reminder ({{deactivationDays}}d left)' }],
        repeatMode: 'limited',
        repeatForDays: 2,
        repeatEveryDays: 1,
        repeatPerDay: 1,
        countDaysFrom: 'trigger_date',
        condition: 'unpaid',
        stopOn: ['payment.received'],
        onTimeout: {
          enabled: true,
          afterDays: 2,
          condition: 'unpaid',
          actions: [{ key: 'plan.expire', config: { autoRecoverOnStop: false } }],
          nextStageId: null,
        },
      },
    }],
    control: 'auto',
    enabled: true,
  };
}

test('5-day timeout hands off to Stage 2 (3-day deactivation countdown) then expires plan and emits plan.expired', async () => {
  const t0 = new Date('2026-11-01T10:00:00Z');
  const trail = await createTrail(buildTwoStageDeactivationTrail(), admin._id);
  await Rule.updateMany({ trailId: trail._id }, { $set: { activatedAt: new Date(+t0 - 1000) } });

  const { order, invoice } = await makeServiceOrderAndInvoice(t0);
  await emitAction('invoice.created', {
    key: `invoice.created:${invoice._id}`,
    entityId: invoice._id,
    orderId: order._id,
    clientId: customer._id,
    occurredAt: t0,
    matchKeys: [`invoice:${invoice._id}`, `order:${order._id}`],
    details: { dueDate: t0 },
  });

  // Day 0: process event + dispatch Day 0 reminder (Stage 2 must NOT run yet)
  await worker.processEvents();
  await worker.dispatchDue(t0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Pay your bill/);
  let freshOrder = await Order.findById(order._id).lean();
  assert.equal(Boolean(freshOrder.deactivationCountdown?.active), false);

  // Day 5: Stage 1 timeout fires -> hands off to Stage 2
  const t5 = new Date(+t0 + 5 * DAY);
  await worker.dispatchDue(t5);
  // Dispatch Stage 2 immediate onStartActions (deactivation countdown) & instant warning message
  await worker.dispatchDue(t5);

  freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.deactivationCountdown?.active, true);
  assert.equal(freshOrder.servicePlanStatus, 'active');

  const stateDuringCountdown = getOrderState(freshOrder, t5);
  assert.equal(stateDuringCountdown.code, 'plan_active');
  assert.equal(stateDuringCountdown.tone, 'warning');
  assert.equal(stateDuringCountdown.deactivationDaysRemaining, 3);

  // Day 8: countdown ends -> plan expires and emits plan.expired
  const t8 = new Date(+t5 + 3 * DAY);
  await worker.dispatchDue(t8);

  freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.servicePlanStatus, 'expired');
  assert.equal(freshOrder.deactivationCountdown?.active, false);
  const expiredState = getOrderState(freshOrder);
  assert.equal(expiredState.label, 'Expired');

  const expiredEvent = await Event.findOne({ action: 'plan.expired', entityId: order._id }).lean();
  assert.ok(expiredEvent, 'plan.expired trigger event should be emitted');
});

test('payment.received during deactivation countdown cancels expiry and clears countdown', async () => {
  const t0 = new Date('2026-11-01T10:00:00Z');
  const trail = await createTrail(buildTwoStageDeactivationTrail(), admin._id);
  await Rule.updateMany({ trailId: trail._id }, { $set: { activatedAt: new Date(+t0 - 1000) } });

  const { order, invoice } = await makeServiceOrderAndInvoice(t0);
  await emitAction('invoice.created', {
    key: `invoice.created:${invoice._id}`,
    entityId: invoice._id,
    orderId: order._id,
    clientId: customer._id,
    occurredAt: t0,
    matchKeys: [`invoice:${invoice._id}`, `order:${order._id}`],
    details: { dueDate: t0 },
  });

  await worker.processEvents();
  const t5 = new Date(+t0 + 5 * DAY);
  await worker.dispatchDue(t5);
  await worker.dispatchDue(t5);

  let freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.deactivationCountdown?.active, true);

  // Day 6: Client pays -> payment.received arrives
  const t6 = new Date(+t5 + 1 * DAY);
  await Invoice.updateOne({ _id: invoice._id }, { $set: { status: 'paid', amountPaid: 2500 } });
  await emitAction('payment.received', {
    key: `payment.received:${invoice._id}`,
    entityId: invoice._id,
    orderId: order._id,
    clientId: customer._id,
    occurredAt: t6,
    matchKeys: [`invoice:${invoice._id}`, `order:${order._id}`],
  });
  await worker.processEvents();

  freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.deactivationCountdown?.active, false);
  assert.equal(freshOrder.servicePlanStatus, 'active');

  // Day 8: nothing expires
  const t8 = new Date(+t5 + 3 * DAY);
  await worker.dispatchDue(t8);
  freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.servicePlanStatus, 'active');
});

test('upload_pending timeout pauses plan, creates lead once, and upload.completed auto-resumes plan', async () => {
  const t0 = new Date('2026-11-01T10:00:00Z');
  const trail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    instant: { audience: 'off' },
    reminders: [{
      id: 1,
      audience: 'client',
      clientMode: 'separate',
      clientSteps: [{ amount: 0, unit: 'days', pos: 'after', channel: 'whatsapp', subject: '', text: 'Please upload your monthly data' }],
      repeatMode: 'limited',
      repeatForDays: 5,
      repeatEveryDays: 1,
      repeatPerDay: 1,
      countDaysFrom: 'trigger_date',
      condition: 'upload_pending',
      stopOn: ['upload.completed'],
      onTimeout: {
        enabled: true,
        afterDays: 5,
        condition: 'upload_pending',
        actions: [
          { key: 'plan.pause', config: { autoRecoverOnStop: true } },
          { key: 'lead.create', config: { stage: 'Positive', note: 'No upload in 5 days' } },
        ],
      },
    }],
    stages: [],
    control: 'auto',
    enabled: true,
  }, admin._id);
  await Rule.updateMany({ trailId: trail._id }, { $set: { activatedAt: new Date(+t0 - 1000) } });

  const { order } = await makeServiceOrderAndInvoice(t0);
  await emitAction('plan.started', {
    key: `plan.started:${order._id}`,
    entityId: order._id,
    orderId: order._id,
    clientId: customer._id,
    occurredAt: t0,
    matchKeys: [`order:${order._id}`],
  });

  await worker.processEvents();
  const t5 = new Date(+t0 + 5 * DAY);
  await worker.dispatchDue(t5);

  let freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.servicePlanStatus, 'paused');
  assert.equal(freshOrder.automationPause?.active, true);

  const leads = await Lead.find({ email: 'ravi@test.com' }).lean();
  assert.equal(leads.length, 1);
  assert.equal(leads[0].status, 'Positive');

  // Client uploads data on Day 6 -> auto-resumes plan to active
  const t6 = new Date(+t5 + 1 * DAY);
  await emitAction('upload.completed', {
    key: `upload.completed:${order._id}`,
    entityId: order._id,
    orderId: order._id,
    clientId: customer._id,
    occurredAt: t6,
    matchKeys: [`order:${order._id}`],
  });
  await worker.processEvents();

  freshOrder = await Order.findById(order._id).lean();
  assert.equal(freshOrder.servicePlanStatus, 'active');
  assert.equal(freshOrder.automationPause?.active, false);
});

test('setTrailEnabled toggles system_action and stage_handoff rules together with reminders', async () => {
  const trail = await createTrail(buildTwoStageDeactivationTrail(), admin._id);
  let rules = await Rule.find({ trailId: trail._id }).lean();
  assert.ok(rules.some(r => r.kind === 'stage_handoff'));
  assert.ok(rules.some(r => r.kind === 'system_action'));
  assert.ok(rules.every(r => r.enabled === true));

  await setTrailEnabled(trail._id, false);
  rules = await Rule.find({ trailId: trail._id }).lean();
  assert.ok(rules.every(r => r.enabled === false && r.control === 'off'));

  await setTrailEnabled(trail._id, true);
  rules = await Rule.find({ trailId: trail._id }).lean();
  assert.ok(rules.every(r => r.enabled === true && r.control === 'auto'));
});

test('SSOT conditions: upload_pending after uploads, limit_min/max on unlimited, and paid/unpaid with unbilled installments', async () => {
  const UpdateRequest = require('../models/updateRequestModel');
  const t0 = new Date('2026-11-01T10:00:00Z');

  // 1. Active website project with 2 prior uploads still has upload_pending = true and passes limit_min
  const projectOrder = await Order.create({
    userId: customer._id,
    price: 2099,
    totalAmount: 2099,
    paidAmount: 2099,
    remainingAmount: 0,
    status: 'in_progress',
    projectProgress: 90,
    isWebsiteProject: true,
    isServicePlan: false,
    orderVisibility: 'approved',
    orderItems: [{ name: 'Portfolio Website', quantity: 1, originalPrice: 2099, finalPrice: 2099 }],
  });
  await UpdateRequest.create({ userId: customer._id, updatePlanId: projectOrder._id, title: 'Upload 1' });
  await UpdateRequest.create({ userId: customer._id, updatePlanId: projectOrder._id, title: 'Upload 2' });

  const uploadRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Project Upload & Limit Min',
    kind: 'reminder',
    action: 'plan.started',
    audience: 'customer',
    conditions: ['paid', 'upload_pending'],
    minRemainingLimit: 1,
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'whatsapp', text: 'Hi {{name}}' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(+t0 - 1000),
  });
  const limitMaxRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Limit Max Rule',
    kind: 'reminder',
    action: 'plan.started',
    audience: 'customer',
    conditions: ['anytime'],
    maxRemainingLimit: 5,
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'whatsapp', text: 'Hi {{name}}' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(+t0 - 1000),
  });

  const projCtx = await worker.resolveEventContext({ action: 'plan.started', entityId: projectOrder._id, orderId: projectOrder._id, clientId: customer._id });
  assert.equal(worker.ruleMatchesContext(uploadRule, projCtx), true);
  assert.equal(worker.ruleMatchesContext(limitMaxRule, projCtx), false);

  // Completed project has no pending uploads
  await Order.updateOne({ _id: projectOrder._id }, { $set: { status: 'completed', projectProgress: 100 } });
  const completedCtx = await worker.resolveEventContext({ action: 'plan.started', entityId: projectOrder._id, orderId: projectOrder._id, clientId: customer._id });
  assert.equal(worker.ruleMatchesContext(uploadRule, completedCtx), false);

  // 2. Limited service plan: remaining > 0 -> upload_pending true; remaining === 0 -> false
  const limitedPlan = await Order.create({
    userId: customer._id,
    price: 1000,
    totalAmount: 1000,
    isServicePlan: true,
    servicePlanStatus: 'active',
    serviceAccessUsedInCycle: 1,
    servicePlanSnapshot: { serviceName: 'Limited Plan', portalAccessCount: 3, limitScope: 'limited', capability: 'upload_data' },
  });
  const limitedCtx = await worker.resolveEventContext({ action: 'plan.started', entityId: limitedPlan._id, orderId: limitedPlan._id, clientId: customer._id });
  assert.equal(worker.ruleMatchesContext(uploadRule, limitedCtx), true);
  assert.equal(worker.ruleMatchesContext(limitMaxRule, limitedCtx), true);

  await Order.updateOne({ _id: limitedPlan._id }, { $set: { serviceAccessUsedInCycle: 3 } });
  const exhaustedCtx = await worker.resolveEventContext({ action: 'plan.started', entityId: limitedPlan._id, orderId: limitedPlan._id, clientId: customer._id });
  assert.equal(worker.ruleMatchesContext(uploadRule, exhaustedCtx), false);

  // 3. Unbilled second installment: order is NOT fully paid (unpaid = true, paid = false)
  const instOrder = await Order.create({
    userId: customer._id,
    price: 5000,
    totalAmount: 5000,
    paidAmount: 2500,
    remainingAmount: 2500,
    isPartialPayment: true,
    currentInstallment: 2,
    installments: [
      { installmentNumber: 1, percentage: 50, amount: 2500, paid: true },
      { installmentNumber: 2, percentage: 50, amount: 2500, paid: false, progressThreshold: 40 },
    ],
  });
  const paidRule = { conditions: ['paid'] };
  const unpaidRule = { conditions: ['unpaid'] };
  const instCtx = await worker.resolveEventContext({ action: 'plan.started', entityId: instOrder._id, orderId: instOrder._id, clientId: customer._id });
  assert.equal(worker.ruleMatchesContext(paidRule, instCtx), false);
  assert.equal(worker.ruleMatchesContext(unpaidRule, instCtx), true);
});

test('TriggerPoints SSOT: 8 wired triggers (plan.closed start+stop, repeatable user.signed_in, suspended account.updated) & 6 internal hidden', async () => {
  const communicationActions = require('../helpers/communicationActions');
  const { planClosed, userSignedIn, accountUpdated } = require('../helpers/actionEvents');

  // 1. UI catalog exposes the 8 wired triggers and hides the 6 internal ones
  const catalog = await communicationActions.list();
  const visibleKeys = new Set(catalog.triggers.map(t => t.triggerKey));
  for (const k of ['plan.closed', 'user.signed_up', 'user.profile_updated', 'user.profile_completed', 'account.updated', 'ticket.updated', 'preview.updated', 'subscription.updated']) {
    assert.ok(visibleKeys.has(k), `Expected ${k} to be visible`);
  }
  const byTriggerKey = new Map(catalog.triggers.map(t => [t.triggerKey, t]));
  assert.equal(byTriggerKey.get('user.signed_up')?.label, 'Website Account Signed Up');
  assert.equal(byTriggerKey.get('user.profile_updated')?.label, 'Client Profile Updated');
  assert.equal(byTriggerKey.get('user.profile_completed')?.label, 'Client Profile / KYC Completed');
  assert.ok(!byTriggerKey.get('user.signed_up')?.origins?.some(o => o.id === 'A73' || o.id === 'A74' || o.id === 'A76' || o.id === 'A78'), 'user.signed_up should only map signup, not OTP or profile updates');
  assert.ok(byTriggerKey.get('account.updated')?.origins?.some(o => o.id === 'A72'), 'A72 set-new-password should map to account.updated');
  for (const k of ['catalogue.plan_updated', 'offer.target_updated', 'website.content_updated', 'product.updated', 'trash.updated', 'settings.updated']) {
    assert.ok(!visibleKeys.has(k), `Expected ${k} to be hidden`);
  }

  // 2. plan.closed stops a running plan.started reminder and fires a plan.closed rule
  const { order } = await makeServiceOrderAndInvoice(new Date());
  const startRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Active Plan Reminder',
    kind: 'reminder',
    action: 'plan.started',
    audience: 'customer',
    condition: 'anytime',
    steps: [{ afterDays: 2, timingRef: 'after_action', channel: 'whatsapp', text: 'Reminder {{name}}' }],
    stopOn: ['plan.closed'],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(Date.now() - 1000),
  });
  const closedRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Plan Closed Alert',
    kind: 'template',
    action: 'plan.closed',
    audience: 'customer',
    condition: 'anytime',
    steps: [{ afterDays: 0, timingRef: 'after_action', channel: 'whatsapp', text: 'Closed {{name}}' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(Date.now() - 1000),
  });
  await emitAction('plan.started', { key: `plan.started:${order._id}:t1`, entityId: order._id, orderId: order._id, clientId: customer._id, matchKeys: [`order:${order._id}`] });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: startRule._id, entityId: order._id, status: 'scheduled' }), 1);

  await planClosed(order, { reason: 'auto_renewal_stopped' });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: startRule._id, entityId: order._id, status: 'cancelled' }), 1);
  assert.equal(await Run.countDocuments({ ruleId: closedRule._id, entityId: order._id }), 1);

  // 3. user.signed_in is repeatable across multiple logins
  const loginRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Login Alert',
    kind: 'template',
    action: 'user.signed_in',
    audience: 'customer',
    condition: 'anytime',
    steps: [{ afterDays: 0, timingRef: 'after_action', channel: 'whatsapp', text: 'Signed in {{name}}' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(Date.now() - 1000),
  });
  await userSignedIn(customer, { originSurface: 'Client', role: 'general' });
  await new Promise(r => setTimeout(r, 10));
  await userSignedIn(customer, { originSurface: 'Client', role: 'general' });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: loginRule._id, clientId: customer._id }), 2);

  // 4. account.updated stillValid allows suspended user (isActive: false)
  const suspended = await User.create({ name: 'Susp User', email: 'susp@test.com', password: 'pw', phone: '9876543219', isActive: false });
  const acctRule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Account Status Alert',
    kind: 'template',
    action: 'account.updated',
    audience: 'customer',
    condition: 'anytime',
    steps: [{ afterDays: 0, timingRef: 'after_action', channel: 'whatsapp', text: 'Account updated' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
    activatedAt: new Date(Date.now() - 1000),
  });
  await accountUpdated(suspended, { changeType: 'disabled', originSurface: 'Admin' });
  await worker.processEvents();
  const acctRun = await Run.findOne({ ruleId: acctRule._id, clientId: suspended._id }).lean();
  assert.ok(acctRun);
  const check = await worker.stillValid(acctRun);
  assert.equal(check.ok, true);
});

test('Service plan SSOT status: Active -> Consumed (remaining 0) -> Expired (endDate passed, even if consumed)', async () => {
  const { getOrderState } = require('../helpers/orderStatusEngine');
  const { processServicePlanRenewals } = require('../cron/servicePlanRenewalCron');
  const now = new Date('2026-12-03T12:00:00Z');
  const futureEnd = new Date('2026-12-20T12:00:00Z');
  const pastEnd = new Date('2026-11-11T12:00:00Z');

  // 1. Valid date + remaining > 0 -> Active
  const plan = await Order.create({
    userId: customer._id,
    price: 1490,
    totalAmount: 1490,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
    servicePlanEndDate: futureEnd,
    serviceNextBillingDate: futureEnd,
    serviceTotalCycles: 1,
    serviceCurrentCycleNumber: 1,
    serviceAccessUsedInCycle: 0,
    servicePlanSnapshot: { serviceName: 'Starter Update Plan', portalAccessCount: 1, limitScope: 'per_month', capability: 'upload_data' },
  });
  assert.equal(getOrderState(plan, now).label, 'Active');

  // 2. Valid date + remaining === 0 -> Consumed
  plan.serviceAccessUsedInCycle = 1;
  await plan.save();
  assert.equal(getOrderState(plan, now).label, 'Consumed');

  // 3. Date expired + remaining === 0 -> Expired (expiry beats Consumed)
  plan.servicePlanEndDate = pastEnd;
  plan.serviceNextBillingDate = pastEnd;
  await plan.save();
  assert.equal(getOrderState(plan, now).label, 'Expired');

  // 4. processServicePlanRenewals marks date-expired servicePlanStatus='expired' in DB
  await processServicePlanRenewals(now);
  const fresh = await Order.findById(plan._id).lean();
  assert.equal(fresh.servicePlanStatus, 'expired');
  assert.equal(fresh.serviceNextBillingDate, null);
});
