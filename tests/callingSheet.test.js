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
    body: { name: 'Again', phone: '098765-99999' },
  }), sheetDupRes);
  assert.equal(sheetDupRes.statusCode, 409);
  assert.equal(sheetDupRes.body.conflict.where, 'calling_sheet');
});

test('createEntry and updateEntry enforce 10-digit normalization (strip leading 0/separators, keep 91) and bulkDeleteEntries removes selected rows', async () => {
  // Leading 0 + spaces + hyphens + dots are ignored; 91-starting 10-digit numbers stay intact
  const okRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', {
    body: { name: '', phone: ' 009123-456.789 ', location: 'Jaipur' },
  }), okRes);
  assert.equal(okRes.statusCode, 201);
  assert.equal(okRes.body.data.phone, '9123456789');

  // <10 or >10 digits after stripping leading 0/separators fail
  const shortRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', { body: { phone: '0 9876-543' } }), shortRes);
  assert.equal(shortRes.statusCode, 400);

  const longRes = mockRes();
  await callingSheet.createEntry(reqAs('admin', { body: { phone: '98765 43210 1' } }), longRes);
  assert.equal(longRes.statusCode, 400);

  // Legacy truncated row: editing name/note succeeds without modifying phone, and fixing phone normalizes it
  const legacy = await CallingEntry.create({
    name: '',
    businessName: 'Old Row',
    phone: '098773109',
    phoneKey: '098773109',
    createdBy: adminUser._id,
  });
  const noteEdit = mockRes();
  await callingSheet.updateEntry(reqAs('admin', {
    params: { entryId: String(legacy._id) },
    body: { name: 'Fixed Name', note: 'Updated note' },
  }), noteEdit);
  assert.equal(noteEdit.statusCode, 200);
  assert.equal(noteEdit.body.data.name, 'Fixed Name');

  const phoneFix = mockRes();
  await callingSheet.updateEntry(reqAs('admin', {
    params: { entryId: String(legacy._id) },
    body: { phone: '09877-310.901' },
  }), phoneFix);
  assert.equal(phoneFix.statusCode, 200);
  assert.equal(phoneFix.body.data.phone, '9877310901');

  const delRes = mockRes();
  await callingSheet.bulkDeleteEntries(reqAs('admin', {
    body: { ids: [String(okRes.body.data._id), String(legacy._id)] },
  }), delRes);
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.body.data.deletedCount, 2);
  assert.equal(await CallingEntry.countDocuments({}), 0);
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

  // Closing popup without saving resets callInitiatedAt and callRequestedAt
  const clearRes = mockRes();
  await callingSheet.updateEntry(reqAs('admin', {
    params: { entryId },
    body: { action: 'clearCallInitiated' },
  }), clearRes);
  assert.equal(clearRes.statusCode, 200);
  assert.equal(clearRes.body.data.callInitiatedAt, null);
  assert.equal(clearRes.body.data.callRequestedAt, null);

  // Failed createLead (invalid phone) must NOT delete the calling entry
  const failLeadRes = mockRes();
  await createLead(reqAs('admin', {
    body: { name: '', phone: '98444', callingEntryId: entryId },
  }), failLeadRes);
  assert.equal(failLeadRes.statusCode, 400);
  assert.equal(await CallingEntry.countDocuments({ _id: entryId }), 1);

  // Valid createLead (even without name) removes the calling entry automatically
  const okLeadRes = mockRes();
  await createLead(reqAs('admin', {
    body: {
      name: '',
      businessName: 'Riya Studio',
      phone: '098444-44444',
      source: 'Outbound Call',
      notes: 'City: Mumbai\nInstagram',
      callingEntryId: entryId,
    },
  }), okLeadRes);
  assert.equal(okLeadRes.statusCode, 201);
  assert.equal(await CallingEntry.countDocuments({ _id: entryId }), 0);
  assert.equal(await Lead.countDocuments({ phone: '9844444444' }), 1);
});
