const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Transaction = require('../models/transactionModel');
require('../models/productModel');
const deleteOrderController = require('../controller/order/deleteOrder');
const { prepareUpiPaymentEvidence } = require('../helpers/upiPaymentEvidence');
const { createPaymentTransaction } = require('../helpers/transactionService');

let database;
let admin;
let customer;

const mockRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
};

before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User, Order, Transaction].map((model) => model.init()));
});

after(async () => {
  await mongoose.disconnect();
  if (database) await database.stop();
});

beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) {
    await collection.deleteMany({});
  }
  [admin, customer] = await User.create([
    { name: 'Admin', email: 'admin@example.test', roles: ['admin'], phone: '+919876500001' },
    { name: 'Client', email: 'client@example.test', roles: ['customer'], phone: '+919876500002' },
  ]);
});

test('UPI reference stays blocked on active or cancelled project, but is released when project is deleted', async () => {
  const upiRef = '123456789012';

  const order = await Order.create({
    userId: customer._id,
    isWebsiteProject: true,
    orderVisibility: 'cancelled',
    cancelledAt: new Date(),
    price: 5000,
    totalAmount: 5000,
    paidAmount: 0,
    projectSnapshot: { displayName: 'Faulty Project' },
  });

  await createPaymentTransaction({
    userId: customer._id,
    transactionId: 'TXN-UPI-1',
    amount: 5000,
    upiTransactionId: upiRef,
    paymentMethod: 'upi',
    orderId: order._id,
    description: 'UPI payment for Faulty Project',
    status: 'completed',
    paymentStatus: 'approved',
  });

  // Cancelled (not deleted) project: UPI reference must remain blocked.
  await assert.rejects(
    () => prepareUpiPaymentEvidence({ reference: upiRef, capturedVia: 'admin' }),
    (err) => err.statusCode === 409 && /already recorded/i.test(err.message)
  );

  // Delete the cancelled project.
  const res = mockRes();
  await deleteOrderController(
    {
      userId: admin._id,
      userRole: 'admin',
      params: { orderId: String(order._id) },
      body: { selectedSections: ['order_record'] },
    },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  // Audit fields remain on the deleted project's transaction, while upiReferenceKey is unset.
  const archivedTxn = await Transaction.findOne({ transactionId: 'TXN-UPI-1' }).lean();
  assert.equal(archivedTxn.deletedProjectName, 'Faulty Project');
  assert.equal(archivedTxn.deletedProjectType, 'project');
  assert.equal(archivedTxn.upiTransactionId, upiRef);
  assert.equal(archivedTxn.paymentEvidence.upiReference, upiRef);
  assert.equal(archivedTxn.paymentEvidence.upiReferenceKey, undefined);

  // Same UPI reference can now be used on a new replacement project without 409 or E11000.
  const newOrder = await Order.create({
    userId: customer._id,
    isWebsiteProject: true,
    price: 5000,
    totalAmount: 5000,
    projectSnapshot: { displayName: 'Replacement Project' },
  });

  const newTxn = await createPaymentTransaction({
    userId: customer._id,
    transactionId: 'TXN-UPI-2',
    amount: 5000,
    upiTransactionId: upiRef,
    paymentMethod: 'upi',
    orderId: newOrder._id,
    description: 'UPI payment for Replacement Project',
    status: 'completed',
    paymentStatus: 'approved',
  });

  assert.equal(newTxn.paymentEvidence.upiReferenceKey, upiRef);
});
