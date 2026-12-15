const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const Transaction = require('../models/transactionModel');
const MonthlyInvoice = require('../models/monthlyInvoiceModel');
const Rule = require('../models/communicationActionRuleModel');
const CategoryBasePrice = require('../models/categoryBasePriceModel');
const Catalogue = require('../models/salesCatalogueModel');
const { parseAdminPaymentDate, resolveGraceEndAction } = require('../helpers/paymentDueDate');
const { recordAdminProjectPayment, recordAdminInstallmentPayment } = require('../helpers/projectPaymentSettlement');
const { markInvoicePaidAndResumePlan } = require('../helpers/invoiceLifecycle');
const { createTrail } = require('../helpers/communicationTrails');
const worker = require('../helpers/actionRuleWorker');
const { expireUnpaidOneTimeProjects } = require('../cron/servicePlanRenewalCron');

let replSet;
let admin;
let customer;

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  admin = await User.create({ name: 'Admin', email: 'admin@test.com', password: 'x', roles: ['admin'], isActive: true });
  customer = await User.create({ name: 'Client', email: 'client@test.com', password: 'x', roles: ['user'], isActive: true });
});

after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    Order.deleteMany({}),
    Invoice.deleteMany({}),
    Transaction.deleteMany({}),
    MonthlyInvoice.deleteMany({}),
    Rule.deleteMany({}),
    CategoryBasePrice.deleteMany({}),
    Catalogue.deleteMany({}),
  ]);
});

test('1. parseAdminPaymentDate rejects future/invalid/before-start dates and accepts valid backdates', () => {
  assert.equal(parseAdminPaymentDate(''), null);
  assert.equal(parseAdminPaymentDate(null), null);
  const past = new Date(Date.now() - 5 * 86400000);
  const parsed = parseAdminPaymentDate(past.toISOString(), { minDate: new Date(Date.now() - 10 * 86400000) });
  assert.equal(parsed.getTime(), past.getTime());

  assert.throws(() => parseAdminPaymentDate(new Date(Date.now() + 3600000).toISOString()), /cannot be in the future/i);
  assert.throws(() => parseAdminPaymentDate(new Date(Date.now() - 12 * 86400000).toISOString(), { minDate: new Date(Date.now() - 5 * 86400000) }), /earlier than the project start date/i);
});

test('2. Admin can record backdated initial payment and subsequent installment #2 with paidAt', async () => {
  const createdAt = new Date(Date.now() - 20 * 86400000);
  const backdate1 = new Date(Date.now() - 15 * 86400000);
  const backdate2 = new Date(Date.now() - 5 * 86400000);

  const order = await Order.create({
    userId: customer._id,
    price: 2000,
    totalAmount: 2000,
    paidAmount: 0,
    remainingAmount: 2000,
    isWebsiteProject: true,
    isPartialPayment: true,
    currentInstallment: 1,
    orderVisibility: 'pending-approval',
    status: 'pending',
    createdAt,
    installments: [
      { installmentNumber: 1, percentage: 10, amount: 200, paid: false, paymentStatus: 'none' },
      { installmentNumber: 2, percentage: 90, amount: 1800, paid: false, paymentStatus: 'none', progressThreshold: 90 },
    ],
    projectSnapshot: { displayName: 'Backdated Project', category: 'web', categoryLabel: 'Web', finalPrice: 2000 },
  });

  await Invoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: 'INV-TEST-1',
    invoiceType: 'project',
    installmentNumber: 1,
    amount: 200,
    amountPaid: 0,
    status: 'unpaid',
    invoiceDate: createdAt,
    dueDate: createdAt,
  });

  await recordAdminProjectPayment({
    orderId: order._id,
    actorId: admin._id,
    payment: { paymentMethod: 'cash', notes: 'Advance collected earlier' },
    preparedEvidence: {},
    paidAt: backdate1,
  });

  const inv1 = await Invoice.findOne({ orderId: order._id, installmentNumber: 1 }).lean();
  const tx1 = await Transaction.findOne({ orderId: order._id, invoiceId: inv1._id }).lean();
  assert.equal(inv1.status, 'paid');
  assert.equal(inv1.paidDate.getTime(), backdate1.getTime());
  assert.equal(tx1.date.getTime(), backdate1.getTime());

  await Order.updateOne({ _id: order._id }, { $set: { projectProgress: 90 } });
  await recordAdminInstallmentPayment({
    orderId: order._id,
    actorId: admin._id,
    payment: { paymentMethod: 'cash', notes: 'Final installment backdated' },
    preparedEvidence: {},
    paidAt: backdate2,
    installmentNumber: 2,
  });

  const updatedOrder = await Order.findById(order._id).lean();
  const inv2 = await Invoice.findOne({ orderId: order._id, installmentNumber: 2 }).lean();
  assert.equal(updatedOrder.paymentComplete, true);
  assert.equal(inv2.status, 'paid');
  assert.equal(inv2.paidDate.getTime(), backdate2.getTime());
});

test('3. markInvoicePaidAndResumePlan respects paidAt for backdated plan invoice payment', async () => {
  const backdate = new Date(Date.now() - 4 * 86400000);
  const order = await Order.create({
    userId: customer._id,
    price: 1000,
    totalAmount: 1000,
    isWebsiteProject: true,
    isServicePlan: true,
    orderVisibility: 'approved',
    servicePlanStatus: 'paused',
  });
  const mInv = await MonthlyInvoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: 'MINV-1',
    amount: 1000,
    status: 'overdue',
    renewalMonth: 2,
    renewalPeriodStart: new Date(Date.now() - 10 * 86400000),
    renewalPeriodEnd: new Date(Date.now() + 20 * 86400000),
    dueDate: new Date(Date.now() - 6 * 86400000),
  });

  const res = await markInvoicePaidAndResumePlan({
    invoiceId: mInv._id,
    paymentMethod: 'cash',
    markedPaidBy: admin._id,
    paidAt: backdate,
  });

  assert.equal(res.invoice.status, 'paid');
  assert.equal(res.invoice.paidDate.getTime(), backdate.getTime());
  assert.equal(res.transaction.date.getTime(), backdate.getTime());
});

test('4. Trail conditionPolicy: package_default lets package auto_cancel run; force_trail overrides cron', async () => {
  const now = new Date();
  const pastDue = new Date(+now - 10 * 86400000);
  const order = await Order.create({
    userId: customer._id,
    price: 1500,
    totalAmount: 1500,
    paidAmount: 0,
    remainingAmount: 1500,
    isWebsiteProject: true,
    isServicePlan: false,
    orderVisibility: 'approved',
    status: 'in_progress',
    createdAt: pastDue,
    projectSnapshot: {
      displayName: 'Auto Cancel Pkg',
      category: 'web',
      categoryLabel: 'Web',
      finalPrice: 1500,
      salesAgreement: { package: { id: 'website-social-pack', paymentDueDays: 5, graceEndAction: 'auto_cancel' } },
    },
  });
  assert.equal(resolveGraceEndAction(order), 'auto_cancel');

  await Invoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: 'INV-CANCEL-1',
    invoiceType: 'project',
    amount: 1500,
    amountPaid: 0,
    status: 'overdue',
    invoiceDate: pastDue,
    dueDate: pastDue,
  });

  // Create a force_trail rule with lifecycle override
  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    conditionPolicy: 'force_trail',
    enabled: true,
    control: 'auto',
    instant: { audience: 'off' },
    reminders: [{
      id: 1,
      audience: 'client',
      countDaysFrom: 'trigger_date',
      condition: 'unpaid',
      clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'whatsapp', text: 'Pay now' }],
      onTimeout: { enabled: true, afterDays: 5, condition: 'unpaid', actions: [{ key: 'plan.expire', config: {} }] },
    }],
  }, admin._id);

  assert.equal(trail.conditionPolicy, 'force_trail');
  assert.equal(await worker.hasForceTrailForOrder(order), true);

  // Cron should skip auto-cancel while force_trail governs this order
  const cancelledWhileForced = await expireUnpaidOneTimeProjects(now);
  assert.equal(cancelledWhileForced, 0);

  // Switch rule to package_default -> cron should now auto-cancel per package rule
  await Rule.updateMany({ trailId: trail._id }, { $set: { conditionPolicy: 'package_default' } });
  assert.equal(await worker.hasForceTrailForOrder(order), false);

  const cancelledOnDefault = await expireUnpaidOneTimeProjects(now);
  assert.equal(cancelledOnDefault, 1);
});

test('5. Backdated monthly plan generates past due cycles on historical dates and markInvoiceAsPaid settles plan_renewal in its backdated month', async () => {
  const { buildPackagePlanOrderData, persistPackagePlanOrder, startPaidPackagePlan } = require('../helpers/packagePlanOrder');
  const { quoteChoice } = require('../helpers/salesPackages');
  const { preparePaymentEvidence } = require('../helpers/paymentEvidence');
  const { syncDueServiceCycles } = require('../cron/servicePlanRenewalCron');
  const { markInvoiceAsPaid } = require('../controller/invoice/monthlyInvoiceController');

  const pkg = {
    id: 'pkg-backdate-monthly', name: 'Google & Social Media Combo', category: 'web', billing: 'monthly',
    monthly: { pricingMode: 'fixed', billingOptions: [{ billingCycle: 'monthly', pricePerCycle: 5000 }] }, features: [], terms: [],
  };
  const choiceResult = quoteChoice(pkg, { quote: { finalPrice: 5000, regularPrice: 5000, offer: null }, quoteKey: 'k' }, { billingCycle: 'monthly', tenureMonths: 6 });
  const commercial = {
    finalPrice: 5000, basePrice: 5000, referenceTotal: 5000,
    agreement: { version: 2, package: { id: pkg.id, name: pkg.name }, regularPrice: 5000, offerDiscount: 0, extras: [] },
    monthly: { billingCycle: 'monthly', tenureMonths: 6, unitPrice: 5000, planQuote: choiceResult.monthly.planQuote },
  };

  const now = new Date();
  const start4MonthsAgo = new Date(now);
  start4MonthsAgo.setMonth(start4MonthsAgo.getMonth() - 3);
  start4MonthsAgo.setDate(5);
  start4MonthsAgo.setHours(10, 0, 0, 0);
  const payCycle1 = new Date(start4MonthsAgo.getTime() + 86400000);

  const orderData = buildPackagePlanOrderData({ userId: customer._id, item: pkg, commercial, startDate: start4MonthsAgo });
  const ev = await preparePaymentEvidence({ paymentMethod: 'cash', reference: '', details: {}, capturedVia: 'admin' });
  const { order, invoice } = await persistPackagePlanOrder({
    orderData, actorId: admin._id, startDate: start4MonthsAgo,
    payment: { kind: 'admin', recordPayment: { paymentMethod: 'cash' }, preparedEvidence: ev, paidAt: payCycle1 },
  });
  await startPaidPackagePlan({ order, invoice, reviewStart: true });
  await syncDueServiceCycles(order._id, now, { skipNotifications: true });

  const allInvs = await Invoice.find({ orderId: order._id, invoiceType: { $in: ['project', 'plan_renewal'] } }).sort({ serviceCycleNumber: 1 }).lean();
  assert.ok(allInvs.length >= 3, `expected at least 3 cycles, got ${allInvs.length}`);
  assert.equal(allInvs[0].status, 'paid');
  assert.equal((await Order.findById(order._id).lean()).servicePlanStatus, 'paused');

  // Settle each unpaid plan_renewal via markInvoiceAsPaid with its historical backdated paymentDate
  const unpaid = allInvs.filter(i => i.status !== 'paid');
  for (let idx = 0; idx < unpaid.length; idx++) {
    const inv = unpaid[idx];
    const payDate = new Date(new Date(inv.invoiceDate).getTime() + 86400000);
    const req = { userId: admin._id, userRole: 'admin', params: { invoiceId: String(inv._id) }, body: { paymentMethod: 'cash', paymentDate: payDate.toISOString() } };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await markInvoiceAsPaid(req, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const settledInv = await Invoice.findById(inv._id).lean();
    assert.equal(settledInv.status, 'paid');
    assert.equal(settledInv.paidDate.getTime(), payDate.getTime());
    const txn = await Transaction.findOne({ invoiceId: inv._id }).lean();
    assert.equal(txn.date.getTime(), payDate.getTime());
    const expectedStatus = idx < unpaid.length - 1 ? 'paused' : 'active';
    assert.equal((await Order.findById(order._id).lean()).servicePlanStatus, expectedStatus);
  }
  assert.equal((await Order.findById(order._id).lean()).serviceCompletedCycles, allInvs.length);
});

test('6. Trail package_default preserves extra Send-only-if conditions on instant and reminders without overriding package rules', async () => {
  const { createTrail } = require('../helpers/communicationTrails');
  const Rule = require('../models/communicationActionRuleModel');

  const trail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    conditionPolicy: 'package_default',
    control: 'auto',
    instant: {
      audience: 'client',
      conditionPolicy: 'package_default',
      conditions: ['limit_min'],
      conditionValues: { limit_min: 1 },
      client: { channel: 'whatsapp', subject: '', text: 'Welcome! You have uploads left.', templates: [{ id: 't1', name: 'Default', channel: 'whatsapp', subject: '', text: 'Welcome! You have uploads left.', isDefault: true }] },
    },
    reminders: [{
      id: 1,
      audience: 'client',
      countDaysFrom: 'trigger_date',
      conditionPolicy: 'package_default',
      conditions: ['upload_pending', 'limit_min'],
      conditionValues: { limit_min: 2 },
      clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'whatsapp', text: 'Upload reminder' }],
    }],
  }, admin._id);

  const rules = await Rule.find({ trailId: trail._id }).lean();
  const instRule = rules.find(r => r.kind === 'template');
  const remRule = rules.find(r => r.kind === 'reminder');
  assert.ok(instRule, 'instant template rule should exist');
  assert.ok(remRule, 'reminder rule should exist');
  assert.equal(instRule.conditionPolicy, 'package_default');
  assert.equal(remRule.conditionPolicy, 'package_default');
  assert.equal(instRule.minRemainingLimit, 1);
  assert.deepEqual(remRule.conditions, ['upload_pending']);
  assert.equal(remRule.minRemainingLimit, 2);
});

test('7. Fixed-days advance sets installment dueDates on settlement without 40%/90% thresholds, keeps uploads open until dueDate, and emits installment.due', async () => {
  const prevFlag = process.env.ACTION_RULES_ENABLED;
  process.env.ACTION_RULES_ENABLED = 'true';
  try {
    const ActionEvent = require('../models/communicationActionEventModel');
    const { buildAdvanceInstallments, resolveAdvanceSecondThreshold } = require('../helpers/projectInstallments');
    const { dueInstallment } = require('../helpers/projectDuePayment');
    const { getPaymentAccess } = require('../helpers/offerPaymentPolicy');

    const policy = { mode: 'advance', dueDays: 10, balanceDueBasis: 'days', appliedAt: new Date() };
    const secondThreshold = resolveAdvanceSecondThreshold(policy);
    assert.equal(secondThreshold, null);

    const installments = buildAdvanceInstallments(3000, 3, 1000, { secondThreshold });
    assert.deepEqual(installments.map(i => i.progressThreshold), [null, null, null]);

    const order = await Order.create({
      userId: customer._id,
      price: 3000,
      totalAmount: 3000,
      paidAmount: 0,
      remainingAmount: 3000,
      isWebsiteProject: true,
      isPartialPayment: true,
      currentInstallment: 1,
      orderVisibility: 'pending-approval',
      status: 'pending',
      projectProgress: 0,
      paymentPolicy: policy,
      installments,
      projectSnapshot: { displayName: 'Fixed Days Site', category: 'web', categoryLabel: 'Web', finalPrice: 3000 },
    });

    await Invoice.create({
      userId: customer._id,
      orderId: order._id,
      invoiceNumber: 'INV-FD-1',
      invoiceType: 'project',
      installmentNumber: 1,
      amount: 1000,
      amountPaid: 0,
      status: 'unpaid',
      invoiceDate: new Date(),
      dueDate: new Date(),
    });

    await recordAdminProjectPayment({
      orderId: order._id,
      actorId: admin._id,
      payment: { paymentMethod: 'cash', notes: 'Advance #1' },
      preparedEvidence: {},
    });

    const afterFirst = await Order.findById(order._id).lean();
    assert.equal(afterFirst.currentInstallment, 2);
    assert.ok(afterFirst.installments[1].dueDate, 'Installment #2 should receive a dueDate immediately after #1 is paid');
    assert.equal(afterFirst.installments[2].dueDate || null, null);

    // At 0% progress (no 40%/90% gate), dueInstallment returns #2 and uploads stay open while dueDate is in the future.
    const due2 = dueInstallment(afterFirst);
    assert.equal(due2?.installmentNumber, 2);
    const accessOpen = await getPaymentAccess(afterFirst);
    assert.equal(accessOpen.allowed, true);
    assert.equal(accessOpen.overdue, false);

    // Once #2's dueDate passes, uploads lock cleanly.
    const overdueOrder = {
      ...afterFirst,
      installments: afterFirst.installments.map(i => (i.installmentNumber === 2 ? { ...i, dueDate: new Date(Date.now() - 86400000) } : i)),
    };
    const accessLocked = await getPaymentAccess(overdueOrder);
    assert.equal(accessLocked.allowed, false);
    assert.equal(accessLocked.overdue, true);

    const emitted = await ActionEvent.findOne({ action: 'installment.due', orderId: order._id }).lean();
    assert.ok(emitted, 'installment.due should emit for Fixed Days as soon as #1 is settled');
    assert.equal(emitted.details?.installmentNumber, 2);
  } finally {
    if (prevFlag === undefined) delete process.env.ACTION_RULES_ENABLED;
    else process.env.ACTION_RULES_ENABLED = prevFlag;
  }
});

test('8. Advance overdue deactivationDate resolves from dueDate + overdueDeactivateDays, and advance_overdue vs inactivity Trails stay isolated', async () => {
  const prevFlag = process.env.ACTION_RULES_ENABLED;
  process.env.ACTION_RULES_ENABLED = 'true';
  try {
    const Run = require('../models/communicationReminderRunModel');
    const { deactivateOverdueAdvanceProjects, deactivateInactiveOneTimeProjects } = require('../cron/servicePlanRenewalCron');

    const duePast = new Date(Date.now() - 20 * 86400000);
    const dueFuture = new Date(Date.now() + 5 * 86400000);

    const overdueOrder = await Order.create({
      userId: customer._id,
      price: 5000,
      totalAmount: 5000,
      paidAmount: 1000,
      remainingAmount: 4000,
      isWebsiteProject: true,
      isPartialPayment: true,
      currentInstallment: 2,
      orderVisibility: 'approved',
      status: 'in_progress',
      projectProgress: 50,
      paymentPolicy: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days' },
      installments: [
        { installmentNumber: 1, percentage: 20, amount: 1000, paid: true, paymentStatus: 'none', progressThreshold: null },
        { installmentNumber: 2, percentage: 80, amount: 4000, paid: false, paymentStatus: 'none', progressThreshold: null, dueDate: duePast },
      ],
      projectSnapshot: {
        displayName: 'Overdue Pkg',
        category: 'web',
        categoryLabel: 'Web',
        finalPrice: 5000,
        salesAgreement: { package: { paymentRule: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days', overdueDeactivateDays: 15 } } },
      },
    });

    const countdownOrder = await Order.create({
      userId: customer._id,
      price: 5000,
      totalAmount: 5000,
      paidAmount: 1000,
      remainingAmount: 4000,
      isWebsiteProject: true,
      isPartialPayment: true,
      currentInstallment: 2,
      orderVisibility: 'approved',
      status: 'in_progress',
      projectProgress: 0,
      paymentPolicy: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days' },
      installments: [
        { installmentNumber: 1, percentage: 20, amount: 1000, paid: true, paymentStatus: 'none', progressThreshold: null },
        { installmentNumber: 2, percentage: 80, amount: 4000, paid: false, paymentStatus: 'none', progressThreshold: null, dueDate: dueFuture },
      ],
      projectSnapshot: {
        displayName: 'Countdown Pkg',
        category: 'web',
        categoryLabel: 'Web',
        finalPrice: 5000,
        salesAgreement: { package: { paymentRule: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days', overdueDeactivateDays: 15 } } },
      },
    });

    const noExpireOrder = await Order.create({
      userId: customer._id,
      price: 5000,
      totalAmount: 5000,
      paidAmount: 1000,
      remainingAmount: 4000,
      isWebsiteProject: true,
      isPartialPayment: true,
      currentInstallment: 2,
      orderVisibility: 'approved',
      status: 'in_progress',
      projectProgress: 0,
      paymentPolicy: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days' },
      installments: [
        { installmentNumber: 1, percentage: 20, amount: 1000, paid: true, paymentStatus: 'none', progressThreshold: null },
        { installmentNumber: 2, percentage: 80, amount: 4000, paid: false, paymentStatus: 'none', progressThreshold: null, dueDate: dueFuture },
      ],
      projectSnapshot: {
        displayName: 'No Expire Pkg',
        category: 'web',
        categoryLabel: 'Web',
        finalPrice: 5000,
        salesAgreement: { package: { paymentRule: { mode: 'advance', dueDays: 7, balanceDueBasis: 'days', overdueDeactivateDays: 0 } } },
      },
    });

    const valsWithExpiry = worker.buildActionMessageValues({ client: customer, order: countdownOrder, action: 'installment.due' });
    assert.ok(valsWithExpiry.deactivationDate, 'deactivationDate should be populated when overdueDeactivateDays > 0');
    assert.equal(valsWithExpiry.deactivationDays, '20');

    const valsNoExpiry = worker.buildActionMessageValues({ client: customer, order: noExpireOrder, action: 'installment.due' });
    assert.equal(valsNoExpiry.deactivationDate, '');

    const inactivityOrder = await Order.create({
      userId: customer._id,
      price: 4000,
      totalAmount: 4000,
      paidAmount: 4000,
      remainingAmount: 0,
      paymentComplete: true,
      isWebsiteProject: true,
      orderVisibility: 'approved',
      status: 'in_progress',
      projectProgress: 10,
      createdAt: new Date(Date.now() - 50 * 86400000),
      approvedAt: new Date(Date.now() - 50 * 86400000),
      projectSnapshot: {
        displayName: 'Inactive Pkg',
        category: 'web',
        categoryLabel: 'Web',
        finalPrice: 4000,
        salesAgreement: { package: { inactivityDeactivateDays: 45, inactivityCondition: 'incomplete' } },
      },
    });

    await createTrail({
      triggers: ['project.deactivated'],
      scope: 'all',
      control: 'auto',
      instant: {
        audience: 'client',
        conditions: ['advance_overdue'],
        client: { channel: 'whatsapp', subject: '', text: 'Overdue expired', templates: [{ id: '6b2000000000000000000001', name: 'Overdue', channel: 'whatsapp', subject: '', text: 'Overdue expired', isDefault: true }] },
      },
    }, admin._id);

    await createTrail({
      triggers: ['project.deactivated'],
      scope: 'all',
      control: 'auto',
      instant: {
        audience: 'client',
        conditions: ['inactivity'],
        client: { channel: 'whatsapp', subject: '', text: 'Inactivity expired', templates: [{ id: '6b2000000000000000000002', name: 'Inactivity', channel: 'whatsapp', subject: '', text: 'Inactivity expired', isDefault: true }] },
      },
    }, admin._id);

    const d1 = await deactivateOverdueAdvanceProjects(new Date());
    const d2 = await deactivateInactiveOneTimeProjects(new Date());
    assert.equal(d1, 1);
    assert.equal(d2, 1);

    await worker.processEvents();
    const runs = await Run.find({ action: 'project.deactivated' }).lean();
    const overdueRuns = runs.filter(r => String(r.entityId) === String(overdueOrder._id));
    const inactRuns = runs.filter(r => String(r.entityId) === String(inactivityOrder._id));
    assert.equal(overdueRuns.length, 1);
    assert.equal(overdueRuns[0].text, 'Overdue expired');
    assert.equal(inactRuns.length, 1);
    assert.equal(inactRuns[0].text, 'Inactivity expired');
  } finally {
    if (prevFlag === undefined) delete process.env.ACTION_RULES_ENABLED;
    else process.env.ACTION_RULES_ENABLED = prevFlag;
  }
});
