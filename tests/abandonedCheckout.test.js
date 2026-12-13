const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Product = require('../models/productModel');
const Order = require('../models/orderProductModel');
const StartRequest = require('../models/packageStartRequestModel');
const Event = require('../models/communicationActionEventModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const packageStart = require('../helpers/packageStart');
const worker = require('../helpers/actionRuleWorker');
const { ACTIONS } = require('../helpers/actionEvents');

let replset;
let buyer;
let plan;

before(async () => {
  process.env.ACTION_RULES_ENABLED = 'true';
  process.env.PACKAGE_START_REQUESTS_ENABLED = 'true';
  process.env.WEBSITE_URL = 'https://merasoftware.com';
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  await Promise.all([
    User.init(), Product.init(), Order.init(), StartRequest.init(),
    Event.init(), Rule.init(), Run.init(),
  ]);
  buyer = await User.create({
    name: 'Asha Sharma',
    email: 'asha@example.com',
    phone: '+919876543210',
    password: 'hashed-password',
    role: 'customer',
    roles: ['customer'],
    isActive: true,
  });
  plan = await Product.create({
    serviceName: 'Monthly SEO Growth',
    category: 'service_plan',
    isServicePlan: true,
    price: 3000,
    pricingMode: 'fixed',
    purchaseType: 'recurring',
    maxTenureMonths: 12,
    billingOptions: [{ billingCycle: 'monthly', discountPercent: 0 }, { billingCycle: 'quarterly', discountPercent: 10 }],
    releaseMode: 'all_at_once',
  });
});

after(async () => {
  await mongoose.disconnect();
  if (replset) await replset.stop();
});

beforeEach(async () => {
  await Promise.all([
    StartRequest.deleteMany({}),
    Event.deleteMany({}),
    Rule.deleteMany({}),
    Run.deleteMany({}),
    Order.deleteMany({}),
  ]);
});

test('Trigger registry exposes checkout.abandoned with 5-minute hover text and clean package.start_requested callback text', () => {
  assert.ok(ACTIONS['checkout.abandoned']);
  assert.equal(ACTIONS['checkout.abandoned'].label, 'Payment Not Completed (Checkout Abandoned)');
  assert.match(ACTIONS['checkout.abandoned'].when, /5 minutes/i);
  assert.equal(ACTIONS['checkout.abandoned'].supportsScope, true);
  assert.equal(ACTIONS['package.start_requested'].label, 'Package Callback Requested (Team Follow-Up)');
  assert.doesNotMatch(ACTIONS['package.start_requested'].when, /purchased package/i);
});

test('Standalone Plan buy checkout: captures once, updates on repeat click, waits 5 min, fires checkout.abandoned once with resumePath, and closes on plan order', async () => {
  const res1 = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(plan._id),
    choice: { purchase: 'monthly', tenureMonths: 3 },
    kind: 'buy',
  });
  assert.equal(res1.requested, true);
  assert.equal(res1.request.itemType, 'plan');
  assert.equal(res1.request.packageId, `plan:${plan._id}`);
  assert.equal(res1.request.resumePath, `/plans/${plan._id}?purchase=monthly&months=3`);

  // Repeat click before 5 min updates the same open record (no duplicate)
  const res2 = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(plan._id),
    choice: { purchase: 'quarterly', tenureMonths: 6 },
    kind: 'buy',
  });
  assert.equal(res2.requested, false);
  assert.equal(res2.request.id, res1.request.id);
  assert.equal(res2.request.resumePath, `/plans/${plan._id}?purchase=quarterly&months=6`);
  assert.equal(await StartRequest.countDocuments({ userId: buyer._id }), 1);

  // At +4 minutes: must NOT fire yet
  const t0 = new Date(res2.request.requestedAt);
  const at4m = await packageStart.processAbandonedCheckouts(new Date(t0.getTime() + 4 * 60 * 1000));
  assert.equal(at4m.emitted, 0);
  assert.equal(await Event.countDocuments({ action: 'checkout.abandoned' }), 0);

  // At +5 minutes + 1s: fires exactly once
  const at5m = await packageStart.processAbandonedCheckouts(new Date(t0.getTime() + 5 * 60 * 1000 + 1000));
  assert.equal(at5m.emitted, 1);
  const ev = await Event.findOne({ action: 'checkout.abandoned' }).lean();
  assert.ok(ev);
  assert.equal(ev.details.packageId, `plan:${plan._id}`);
  assert.equal(ev.details.billing, 'monthly');
  assert.equal(ev.details.resumePath, `/plans/${plan._id}?purchase=quarterly&months=6`);

  // Running again at +6 minutes does NOT re-emit
  const at6m = await packageStart.processAbandonedCheckouts(new Date(t0.getTime() + 6 * 60 * 1000));
  assert.equal(at6m.emitted, 0);
  assert.equal(await Event.countDocuments({ action: 'checkout.abandoned' }), 1);

  // Creating the plan order closes the checkout immediately
  const order = await Order.create({
    userId: buyer._id,
    productId: plan._id,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
    totalAmount: 3000,
    price: 3000,
    orderItems: [{ name: plan.serviceName, price: 3000 }],
  });
  const closed = await packageStart.closeOnProject({ order });
  assert.ok(closed);
  assert.equal(closed.closedReason, 'project_created');
});

test('Paid within 5 minutes: closeOnProject closes open checkout and checkout.abandoned never fires', async () => {
  const res = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(plan._id),
    choice: { purchase: 'monthly', tenureMonths: 1 },
    kind: 'buy',
  });
  const t0 = new Date(res.request.requestedAt);
  const order = await Order.create({
    userId: buyer._id,
    productId: plan._id,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
    totalAmount: 3000,
    price: 3000,
    orderItems: [{ name: plan.serviceName, price: 3000 }],
  });
  await packageStart.closeOnProject({ order });

  const after5m = await packageStart.processAbandonedCheckouts(new Date(t0.getTime() + 6 * 60 * 1000));
  assert.equal(after5m.emitted, 0);
  assert.equal(await Event.countDocuments({ action: 'checkout.abandoned' }), 0);
});

test('7-day expiry auto-closes stale buy checkouts and blocks stillValid', async () => {
  const res = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(plan._id),
    choice: { purchase: 'monthly', tenureMonths: 1 },
    kind: 'buy',
  });
  const t0 = new Date(res.request.requestedAt);
  const after8d = await packageStart.processAbandonedCheckouts(new Date(t0.getTime() + 8 * 24 * 3600 * 1000));
  assert.equal(after8d.expired, 1);
  assert.equal(after8d.emitted, 0);
  const row = await StartRequest.findById(res.request.id).lean();
  assert.equal(row.closedReason, 'expired');
});

test('Trail worker: checkout.abandoned matches scope, populates {{checkoutLink}}/{{package}}/{{invoiceAmount}}, and cancels when paid', async () => {
  const tStart = new Date('2026-12-13T10:00:00Z');
  const rule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Abandoned Plan Reminder',
    kind: 'reminder',
    action: 'checkout.abandoned',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'monthly', packageSlug: '' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, afterDays: 0, channel: 'whatsapp', subject: '', text: 'Hi {{name}}, complete {{package}} ({{invoiceAmount}}): {{checkoutLink}}' }],
    repeat: { mode: 'off', times: 0 },
    stopOn: ['project.created', 'payment.received'],
    control: 'auto',
    enabled: true,
    activatedAt: new Date(tStart.getTime() - 60000),
    createdBy: buyer._id,
  });

  const row = await StartRequest.create({
    userId: buyer._id,
    packageId: `plan:${plan._id}`,
    itemType: 'plan',
    kind: 'buy',
    requestedAt: tStart,
    expiresAt: new Date(tStart.getTime() + 7 * 24 * 3600 * 1000),
    resumePath: `/plans/${plan._id}?purchase=monthly&months=3`,
    packageSnapshot: { id: `plan:${plan._id}`, name: 'Monthly SEO Growth', price: 3000, billing: 'monthly', quote: { dueNow: 3000 } },
  });

  const t5 = new Date(tStart.getTime() + 5 * 60 * 1000 + 1000);
  const res = await packageStart.processAbandonedCheckouts(t5);
  assert.equal(res.emitted, 1);
  await worker.processEvents();

  const runs = await Run.find({ ruleId: rule._id }).lean();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'scheduled');

  const check = await worker.stillValid(runs[0], t5);
  assert.equal(check.ok, true);
  assert.ok(check.packageStart);
  const vals = worker.buildActionMessageValues({
    client: check.client,
    packageStart: check.packageStart,
    action: runs[0].action,
    now: t5,
  });
  assert.equal(vals.name, 'Asha Sharma');
  assert.equal(vals.package, 'Monthly SEO Growth');
  assert.equal(vals.invoiceAmount, '₹3,000');
  assert.equal(vals.checkoutLink, `https://merasoftware.com/plans/${plan._id}?purchase=monthly&months=3`);

  // Now simulate payment -> closeOnProject emits project.created with package_start:<id>, cancelling scheduled run
  const order = await Order.create({
    userId: buyer._id,
    productId: plan._id,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'active',
    totalAmount: 3000,
    price: 3000,
    orderItems: [{ name: plan.serviceName, price: 3000 }],
  });
  await packageStart.closeOnProject({ order });
  await worker.processEvents();
  const updatedRun = await Run.findById(runs[0]._id).lean();
  assert.equal(updatedRun.status, 'cancelled');
});

test('Latest-Wins (1 active buy checkout per user): trying Plan B closes Plan A, cancels Plan A reminders, sets 30-day cleanupAt, and fires only for Plan B', async () => {
  const planB = await Product.create({
    serviceName: 'Pro Ads Growth',
    category: 'service_plan',
    isServicePlan: true,
    price: 6000,
    pricingMode: 'fixed',
    purchaseType: 'recurring',
    maxTenureMonths: 12,
    billingOptions: [{ billingCycle: 'monthly', discountPercent: 0 }],
    releaseMode: 'all_at_once',
  });

  // 1. User clicks Proceed to pay on Plan A
  const resA = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(plan._id),
    choice: { purchase: 'monthly', tenureMonths: 1 },
    kind: 'buy',
  });
  // Simulate a scheduled reminder run already existing for Plan A
  const rule = await Rule.create({
    trailId: new mongoose.Types.ObjectId(),
    name: 'Abandoned Checkout Reminder',
    kind: 'reminder',
    action: 'checkout.abandoned',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'all', packageSlug: '' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, afterDays: 0, channel: 'whatsapp', subject: '', text: 'Complete {{package}}: {{checkoutLink}}' }],
    repeat: { mode: 'off', times: 0 },
    stopOn: ['project.created'],
    control: 'auto',
    enabled: true,
    activatedAt: new Date(Date.now() - 60000),
    createdBy: buyer._id,
  });
  const oldRun = await Run.create({
    ruleId: rule._id,
    ruleRevision: 1,
    source: 'action',
    action: 'checkout.abandoned',
    occurrenceKey: `checkout.abandoned:${resA.request.id}`,
    step: 0,
    entityId: resA.request.id,
    clientId: buyer._id,
    dueAt: new Date(Date.now() + 3600000),
    channel: 'whatsapp',
    subject: 'Payment Not Completed',
    text: 'Complete Plan A',
    stopOn: ['project.created'],
    matchKeys: [`package_start:${resA.request.id}`, `checkout:${resA.request.id}`],
    status: 'scheduled',
  });

  // 2. User switches and clicks Proceed to pay on Plan B
  const resB = await packageStart.requestPackageStart({
    userId: buyer._id,
    itemType: 'plan',
    planId: String(planB._id),
    choice: { purchase: 'monthly', tenureMonths: 1 },
    kind: 'buy',
  });

  // Plan A is closed as 'replaced' with 30-day cleanupAt, and its scheduled run is cancelled immediately
  const rowA = await StartRequest.findById(resA.request.id).lean();
  assert.equal(rowA.closedReason, 'replaced');
  assert.ok(rowA.closedAt);
  assert.ok(rowA.cleanupAt);
  const diffDays = (new Date(rowA.cleanupAt) - new Date(rowA.closedAt)) / (24 * 3600 * 1000);
  assert.ok(diffDays >= 29.9 && diffDays <= 30.1);
  const refreshedRun = await Run.findById(oldRun._id).lean();
  assert.equal(refreshedRun.status, 'cancelled');

  // Strictly 1 open buy checkout for this user (Plan B)
  const openCount = await StartRequest.countDocuments({ userId: buyer._id, kind: 'buy', closedAt: null });
  assert.equal(openCount, 1);

  // After 5 min, checkout.abandoned fires ONLY for Plan B (never Plan A)
  const t5 = new Date(new Date(resB.request.requestedAt).getTime() + 5 * 60 * 1000 + 1000);
  const out = await packageStart.processAbandonedCheckouts(t5);
  assert.equal(out.emitted, 1);
  const events = await Event.find({ action: 'checkout.abandoned' }).lean();
  assert.equal(events.length, 1);
  assert.equal(events[0].details.packageId, `plan:${planB._id}`);
});

