const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const Transaction = require('../models/transactionModel');
const Catalogue = require('../models/salesCatalogueModel');
const Category = require('../models/categoryBasePriceModel');
const { quotePackage, quoteChoice } = require('../helpers/salesPackages');
const { executePackageSwitch, assertSwitchableOrder, buildOrderCreditSummary } = require('../helpers/packageSwitchService');
const { buildRefundBreakdown } = require('../helpers/orderRefundService');
const { payProjectWallet } = require('../helpers/projectPaymentSettlement');
const { getOrderState } = require('../helpers/orderStatusEngine');

let database;
let admin;
let customer;
const realFetch = global.fetch;

const packagesMap = {
  'starter-one': {
    id: 'starter-one',
    name: 'Starter Site',
    status: 'published',
    category: 'standard_websites',
    description: 'Starter one-time package',
    regularPrice: 699,
    discountedPrice: 699,
    offerExtraPrice: 0,
    offerSlug: '',
    inclusions: ['Home page'],
    terms: ['Standard terms'],
    linkedPlanIds: [],
    order: 1,
    pages: [],
    billing: 'one_time',
    portalUploads: true,
    paymentOptions: ['full'],
    services: [],
  },
  'growth-one': {
    id: 'growth-one',
    name: 'Growth Site',
    status: 'published',
    category: 'standard_websites',
    description: 'Growth one-time package',
    regularPrice: 3500,
    discountedPrice: 3500,
    offerExtraPrice: 0,
    offerSlug: '',
    inclusions: ['Multi-page site'],
    terms: ['Growth terms'],
    linkedPlanIds: [],
    order: 2,
    pages: [],
    billing: 'one_time',
    portalUploads: true,
    paymentOptions: ['full', 'installments_2'],
    services: [],
  },
  'monthly-care': {
    id: 'monthly-care',
    name: 'Monthly Care',
    status: 'published',
    category: 'standard_websites',
    description: 'Monthly maintenance package',
    regularPrice: 1000,
    discountedPrice: 1000,
    offerExtraPrice: 0,
    offerSlug: '',
    inclusions: ['Monthly updates'],
    terms: ['Monthly terms'],
    linkedPlanIds: [],
    order: 3,
    pages: [],
    billing: 'monthly',
    portalUploads: true,
    monthly: {
      pricing: 'fixed',
      billingOptions: [{ billingCycle: 'monthly', discountPercent: 0 }],
      maxTenureMonths: 12,
      uploadsPerMonth: 5,
      graceUploadRule: 'same',
      preDueReminderDays: 5,
      graceReminderDays: 1,
      graceEndAction: 'pause_and_expire',
    },
    services: [],
  },
};

before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User, Order, Invoice, Transaction, Catalogue, Category].map((m) => m.init()));
  process.env.PORTFOLIO_WEBSITE_URL = 'https://website.example.test';
  process.env.PORTFOLIO_INTEGRATION_SECRET = 'isolated-test-secret-32-characters-long';
  global.fetch = async (url) => {
    if (String(url).includes('/api/offers/live')) {
      return { ok: true, json: async () => ({ offers: [], catalogueOffers: [] }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
});

after(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  if (database) await database.stop();
});

beforeEach(async () => {
  await Promise.all([User, Order, Invoice, Transaction, Catalogue, Category].map((m) => m.deleteMany({})));
  admin = await User.create({ name: 'Admin', email: 'admin@test.local', password: 'pw', roles: ['admin'] });
  customer = await User.create({ name: 'Client', email: 'client@test.local', password: 'pw', roles: ['customer'], walletBalance: 5000 });
  await Category.create({ category: 'standard_websites', label: 'Standard Websites', basePrice: 699, isActive: true });
  await Catalogue.create({ _id: 'packages', packages: packagesMap, retiredPackageIds: {} });
});

async function seedOneTimeOrder({ packageItem, paidAmount = 0, paymentMethod = 'upi' }) {
  const order = await Order.create({
    userId: customer._id,
    price: packageItem.discountedPrice,
    totalAmount: packageItem.discountedPrice,
    paidAmount,
    remainingAmount: Math.max(0, packageItem.discountedPrice - paidAmount),
    paymentComplete: paidAmount >= packageItem.discountedPrice,
    orderVisibility: paidAmount > 0 ? 'approved' : 'pending-approval',
    status: paidAmount > 0 ? 'in_progress' : 'pending',
    isWebsiteProject: true,
    isPartialPayment: false,
    projectSnapshot: {
      displayName: packageItem.name,
      category: packageItem.category,
      categoryLabel: 'Standard Websites',
      finalPrice: packageItem.discountedPrice,
      salesAgreement: {
        version: 2,
        package: { id: packageItem.id, name: packageItem.name, category: packageItem.category },
        finalPrice: packageItem.discountedPrice,
      },
    },
    orderItems: [{ id: `project:${packageItem.category}`, name: packageItem.name, type: 'main', quantity: 1, originalPrice: packageItem.discountedPrice, finalPrice: packageItem.discountedPrice }],
  });

  const inv = await Invoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: `INV-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    invoiceType: 'project',
    amount: packageItem.discountedPrice,
    amountPaid: paidAmount,
    status: paidAmount >= packageItem.discountedPrice ? 'paid' : 'unpaid',
    dueDate: new Date(),
  });

  if (paidAmount > 0) {
    await Transaction.create({
      userId: customer._id,
      orderId: order._id,
      invoiceId: inv._id,
      transactionId: `TXN-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      amount: paidAmount,
      status: 'completed',
      paymentStatus: 'approved',
      type: 'payment',
      sourceType: 'invoice',
      paymentMethod,
      description: 'Seeded payment',
    });
  }

  return order;
}

test('unpaid order switches cleanly and cancels old unpaid invoice', async () => {
  const oldOrder = await seedOneTimeOrder({ packageItem: packagesMap['starter-one'], paidAmount: 0 });
  const quoted = quotePackage(packagesMap['growth-one'], []);

  const result = await executePackageSwitch({
    orderId: oldOrder._id,
    actorId: admin._id,
    body: {
      packageId: 'growth-one',
      packageQuoteKey: quoted.quoteKey,
      sellingPrice: 3500,
      paymentType: 'full',
      reason: 'Switch before payment',
    },
  });

  const refreshedOld = await Order.findById(oldOrder._id).lean();
  const oldInvoices = await Invoice.find({ orderId: oldOrder._id }).lean();
  assert.equal(refreshedOld.orderVisibility, 'switched');
  assert.equal(String(refreshedOld.switchedToOrderId), String(result.newOrder._id));
  assert.equal(getOrderState(refreshedOld).code, 'switched');
  assert.ok(oldInvoices.every((i) => i.status === 'cancelled'));

  assert.equal(result.newOrder.totalAmount, 3500);
  assert.equal(result.newOrder.paidAmount, 0);
  assert.equal(result.newOrder.remainingAmount, 3500);
  assert.equal(result.newOrder.packageSwitchMeta.fromPackageName, 'Starter Site');
});

test('paid one-time upgrade transfers ₹699 as advance credit and lets client pay remaining ₹2,801', async () => {
  const oldOrder = await seedOneTimeOrder({ packageItem: packagesMap['starter-one'], paidAmount: 699 });
  const quoted = quotePackage(packagesMap['growth-one'], []);

  const result = await executePackageSwitch({
    orderId: oldOrder._id,
    actorId: admin._id,
    body: {
      packageId: 'growth-one',
      packageQuoteKey: quoted.quoteKey,
      sellingPrice: 3500,
      paymentType: 'full',
      reason: 'Upgrade from 699 to 3500',
    },
  });

  assert.equal(result.newOrder.paidAmount, 699);
  assert.equal(result.newOrder.remainingAmount, 2801);
  assert.equal(result.newOrder.paymentComplete, false);
  assert.equal(result.firstInvoice.amount, 3500);
  assert.equal(result.firstInvoice.amountPaid, 699);
  assert.equal(result.firstInvoice.status, 'partially_paid');

  // Client pays remaining ₹2,801 via wallet
  const payRes = await payProjectWallet(customer._id, {
    orderId: result.newOrder._id,
    invoiceId: result.firstInvoice._id,
    amount: 2801,
  });
  assert.equal(payRes.order.paidAmount, 3500);
  assert.equal(payRes.order.remainingAmount, 0);
  assert.equal(payRes.order.paymentComplete, true);
  assert.equal(payRes.invoice.status, 'paid');

  // Old order refund breakdown must now be 0 (money moved to new order)
  const oldBreakdown = await buildRefundBreakdown(oldOrder._id);
  assert.equal(oldBreakdown.refundable, 0);
});

test('cross-type downgrade (₹3,500 one-time -> ₹1,000 monthly) activates monthly plan and credits ₹2,500 to wallet without double-refund', async () => {
  const oldOrder = await seedOneTimeOrder({ packageItem: packagesMap['growth-one'], paidAmount: 3500, paymentMethod: 'upi' });
  const quoted = quotePackage(packagesMap['monthly-care'], []);
  const choice = quoteChoice(packagesMap['monthly-care'], quoted, { billingCycle: 'monthly', tenureMonths: 1 });

  const result = await executePackageSwitch({
    orderId: oldOrder._id,
    actorId: admin._id,
    body: {
      packageId: 'monthly-care',
      packageQuoteKey: quoted.quoteKey,
      monthlyChoice: { billingCycle: 'monthly', tenureMonths: 1 },
      sellingPrice: choice.finalPrice,
      refundMode: 'wallet',
      reason: 'Switch to monthly maintenance',
    },
  });

  assert.equal(result.newOrder.isServicePlan, true);
  assert.equal(result.newOrder.servicePlanStatus, 'active');
  assert.equal(result.newOrder.paidAmount, 1000);
  assert.equal(result.newOrder.remainingAmount, 0);

  const updatedClient = await User.findById(customer._id).lean();
  assert.equal(updatedClient.walletBalance, 5000 + 2500);

  const oldBreakdown = await buildRefundBreakdown(oldOrder._id);
  assert.equal(oldBreakdown.refundable, 0);

  // New monthly order has ₹1,000 refundable (not ₹3,500)
  const newBreakdown = await buildRefundBreakdown(result.newOrder._id, { includeRenewals: true });
  assert.equal(newBreakdown.refundable, 1000);

  // Internal allocation entries excluded from wallet passbook query
  const walletHistory = await Transaction.find({
    userId: customer._id,
    paymentMethod: { $ne: 'allocation' },
    $or: [{ type: { $in: ['deposit', 'refund'] } }, { paymentMethod: 'wallet' }],
  }).lean();
  assert.equal(walletHistory.length, 1);
  assert.equal(walletHistory[0].amount, 2500);
  assert.equal(walletHistory[0].type, 'refund');
});

test('blocks switching when a pending payment awaits approval on the old order', async () => {
  const oldOrder = await seedOneTimeOrder({ packageItem: packagesMap['starter-one'], paidAmount: 0 });
  await Transaction.create({
    userId: customer._id,
    orderId: oldOrder._id,
    transactionId: `PEND-${Date.now()}`,
    amount: 699,
    status: 'pending',
    paymentStatus: 'pending-approval',
    type: 'payment',
    paymentMethod: 'upi',
    description: 'Pending UPI',
  });

  await assert.rejects(
    () => assertSwitchableOrder(oldOrder._id),
    (err) => err.statusCode === 409 && /pending payments/i.test(err.message)
  );
  const creditSummary = await buildOrderCreditSummary(oldOrder);
  assert.equal(creditSummary.totalPaid, 0);
});

test('upgrade switch with recordPayment settles balance immediately (one-time & monthly)', async () => {
  const oldOne = await seedOneTimeOrder({ packageItem: packagesMap['starter-one'], paidAmount: 699 });
  const growthQuote = quotePackage(packagesMap['growth-one'], []);

  const oneRes = await executePackageSwitch({
    orderId: oldOne._id,
    actorId: admin._id,
    body: {
      packageId: 'growth-one',
      packageQuoteKey: growthQuote.quoteKey,
      sellingPrice: 3500,
      paymentType: 'full',
      recordPayment: {
        paymentMethod: 'cash',
        notes: 'Collected balance at switch',
      },
      reason: 'Upgrade with instant payment',
    },
  });

  assert.equal(oneRes.newOrder.paidAmount, 3500);
  assert.equal(oneRes.newOrder.remainingAmount, 0);
  assert.equal(oneRes.newOrder.paymentComplete, true);
  assert.equal(oneRes.firstInvoice.status, 'paid');
  assert.equal(oneRes.summary.recordedAtSwitch, 2801);

  const oldForMonthly = await seedOneTimeOrder({ packageItem: packagesMap['starter-one'], paidAmount: 699 });
  const mQuote = quotePackage(packagesMap['monthly-care'], []);
  const mChoice = quoteChoice(packagesMap['monthly-care'], mQuote, { billingCycle: 'monthly', tenureMonths: 1 });

  const mRes = await executePackageSwitch({
    orderId: oldForMonthly._id,
    actorId: admin._id,
    body: {
      packageId: 'monthly-care',
      packageQuoteKey: mQuote.quoteKey,
      monthlyChoice: { billingCycle: 'monthly', tenureMonths: 1 },
      sellingPrice: mChoice.finalPrice,
      recordPayment: {
        paymentMethod: 'upi',
        transactionReference: '123456789012',
      },
      reason: 'Monthly upgrade with UPI balance',
    },
  });

  assert.equal(mRes.newOrder.isServicePlan, true);
  assert.equal(mRes.newOrder.servicePlanStatus, 'active');
  assert.equal(mRes.newOrder.paidAmount, 1000);
  assert.equal(mRes.newOrder.remainingAmount, 0);
  assert.equal(mRes.newOrder.paymentComplete, true);
});
