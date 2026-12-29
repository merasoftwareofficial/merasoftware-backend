const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const CallingEntry = require('../models/callingEntryModel');
const callingSheet = require('../controller/lead/callingSheet');
const createLead = require('../controller/lead/createLead');

let replset;
let adminUser;

const mockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
};

const reqAs = (role, { body = {}, params = {}, query = {} } = {}) => ({
  userId: adminUser._id,
  userRole: role,
  body,
  params,
  query,
});

before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  await Promise.all([User.init(), Lead.init(), CallingEntry.init()]);
  adminUser = await User.create({
    name: 'Admin User',
    email: 'admin-calling@example.com',
    password: 'hashed-password',
    roles: ['admin'],
    isActive: true,
  });
});

after(async () => {
  await mongoose.disconnect();
  if (replset) await replset.stop();
});

beforeEach(async () => {
  await Promise.all([
    CallingEntry.deleteMany({}),
    Lead.deleteMany({}),
    User.deleteMany({ _id: { $ne: adminUser._id } }),
  ]);
});

test('non-admin access is rejected with 403', async () => {
  const res = mockRes();
  await callingSheet.listEntries(reqAs('customer'), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

test('checkPhones and createEntry block duplicates across Calling Sheet, Leads (main & alt), Trash, and Accounts', async () => {
  await Lead.create({
    name: 'Existing Lead',
    phone: '+919876543210',
    altPhone: '9876500001',
    status: 'Contacted',
  });
  await Lead.create({
    name: 'Trashed Lead',
    phone: '9876500002',
    deletedAt: new Date(),
  });
  await User.create({
    name: 'Direct Client',
    email: 'direct@example.com',
    phone: '09876500003',
    roles: ['customer'],
  });

  // Check normalized 10-digit formats against existing lead/alt/trash/account
  const checkRes = mockRes();
  await callingSheet.checkPhones(reqAs('admin', {
    body: { phones: ['9876543210', '+91 98765 00001', '9876500002', '9876500003', '9876599999'] },
  }), checkRes);
  assert.equal(checkRes.statusCode, 200);
  assert.equal(checkRes.body.data.results['9876543210'].where, 'lead');
  assert.equal(checkRes.body.data.results['+91 98765 00001'].where, 'lead');
  assert.equal(checkRes.body.data.results['9876500002'].where, 'trash');
  assert.equal(checkRes.body.data.results['9876500003'].where, 'account');
  assert.equal(checkRes.body.data.results['9876599999'], null);

  // Creating with existing lead phone returns 409
  const dupRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', {
    body: { name: 'Dup', phone: '9876543210' },
  }), dupRes);
  assert.equal(dupRes.statusCode, 409);
  assert.equal(dupRes.body.conflict.where, 'lead');

  // Creating unique entry succeeds
  const okRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', {
    body: {
      name: 'Fresh Prospect',
      businessName: 'Fresh Co',
      phone: '9876599999',
      altPhone: '9876588888',
      location: 'Delhi',
      source: 'Outbound Call',
      note: 'Google Maps',
    },
  }), okRes);
  assert.equal(okRes.statusCode, 201);
  assert.equal(okRes.body.data.phoneKey, '919876599999');

  // Second entry with same phone as Calling Sheet entry is blocked
  const sheetDupRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', {
    body: { name: 'Again', phone: '+91 98765 99999' },
  }), sheetDupRes);
  assert.equal(sheetDupRes.statusCode, 409);
  assert.equal(sheetDupRes.body.conflict.where, 'calling_sheet');
});

test('bulkCreateEntries imports unique rows and skips duplicates', async () => {
  await Lead.create({ name: 'Already Lead', phone: '9811111111' });

  const res = mockRes();
  await callingSheet.bulkCreateEntries(reqAs('admin', {
    body: {
      rows: [
        { name: 'Dup', phone: '9811111111' },
        { name: 'One', phone: '9822222222', location: 'Jaipur' },
        { name: 'Two (dup in batch)', phone: '+91 98222 22222' },
        { name: 'Three', phone: '9833333333' },
      ],
    },
  }), res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.createdCount, 2);
  assert.equal(res.body.data.skippedCount, 2);
});

test('initiateCall persists state and createLead with callingEntryId removes row only on success', async () => {
  const createRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', {
    body: { name: 'Riya', businessName: 'Riya Studio', phone: '9844444444', location: 'Mumbai', source: 'Outbound Call', note: 'Instagram' },
  }), createRes);
  const entryId = String(createRes.body.data._id);

  // Mark call initiated + send to phone
  const callRes = mockRes();
  await callingSheet.updateEntry(reqAs('admin', {
    params: { entryId },
    body: { action: 'initiateCall', sendToPhone: true },
  }), callRes);
  assert.equal(callRes.statusCode, 200);
  assert.ok(callRes.body.data.callInitiatedAt);
  assert.ok(callRes.body.data.callRequestedAt);

  // Failed createLead (missing name) must NOT delete the calling entry
  const failLeadRes = mockRes();
  await createLead(reqAs('admin', {
    body: { name: '', phone: '9844444444', callingEntryId: entryId },
  }), failLeadRes);
  assert.equal(failLeadRes.statusCode, 400);
  assert.equal(await CallingEntry.countDocuments({ _id: entryId }), 1);

  // Valid createLead removes the calling entry automatically
  const okLeadRes = mockRes();
  await createLead(reqAs('admin', {
    body: {
      name: 'Riya',
      businessName: 'Riya Studio',
      phone: '9844444444',
      source: 'Outbound Call',
      notes: 'City: Mumbai\nInstagram',
      callingEntryId: entryId,
    },
  }), okLeadRes);
  assert.equal(okLeadRes.statusCode, 201);
  assert.equal(await CallingEntry.countDocuments({ _id: entryId }), 0);
  assert.equal(await Lead.countDocuments({ phone: '9844444444' }), 1);
});
