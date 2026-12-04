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
