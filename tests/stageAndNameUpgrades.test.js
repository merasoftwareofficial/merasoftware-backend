const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const leadModel = require('../models/leadModel');
const userModel = require('../models/userModel');
const updateLeadController = require('../controller/lead/updateLead');
const getLeadDetailController = require('../controller/lead/getLeadDetail');
const { linkPersonLead } = require('../helpers/personLead');
const { subscribePerson } = require('../helpers/offerOptIn');
const { audience } = require('../helpers/broadcastAudience');
const { leadStatusLabel, leadCategoryConfig } = require('../helpers/leadStatuses');

let db;
let adminUser;

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return out; },
    out,
  };
};

before(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri(), { dbName: 'stage-and-name-upgrades-test' });
  await Promise.all([leadModel.init(), userModel.init()]);
  adminUser = await userModel.create({
    name: 'Admin',
    email: 'admin@example.test',
    phone: '9800000000',
    password: 'hashedpassword',
    roles: ['admin'],
  });
});

beforeEach(async () => {
  await Promise.all([
    leadModel.deleteMany({}),
    userModel.deleteMany({ _id: { $ne: adminUser._id } }),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await db?.stop();
});

test('SSOT stage labels match Ongoing, Subscribed, Defaulter, Incapable, Not Interested', () => {
  assert.equal(leadStatusLabel('Contacted'), 'Ongoing');
  assert.equal(leadStatusLabel('OfferSubscription'), 'Subscribed');
  assert.equal(leadStatusLabel('NotInterested'), 'Defaulter');
  assert.equal(leadStatusLabel('Incapable'), 'Incapable');
  assert.equal(leadStatusLabel('Dead'), 'Not Interested');

  const config = leadCategoryConfig();
  assert.equal(config.labels.Contacted, 'Ongoing');
  assert.equal(config.labels.OfferSubscription, 'Subscribed');
  assert.equal(config.labels.NotInterested, 'Defaulter');
  assert.equal(config.labels.Incapable, 'Incapable');
  assert.equal(config.labels.Dead, 'Not Interested');
});

test('Lead and Client stage can change without a remark; empty no-op still fails', async () => {
  const lead = await leadModel.create({ name: 'Test Lead', phone: '9811111111', status: 'Contacted' });

  // No remark and same stage -> 400
  const noOp = makeRes();
  await updateLeadController({
    userRole: 'admin',
    userId: adminUser._id,
    params: { leadId: String(lead._id) },
    body: { action: 'followUp', badge: 'Contacted', note: '' },
  }, noOp);
  assert.equal(noOp.out.statusCode, 400);

  // No remark and new stage -> succeeds with auto note
  const changed = makeRes();
  await updateLeadController({
    userRole: 'admin',
    userId: adminUser._id,
    params: { leadId: String(lead._id) },
    body: { action: 'followUp', badge: 'Incapable', note: '' },
  }, changed);
  assert.equal(changed.out.statusCode, 200);
  assert.equal(changed.out.body.data.status, 'Incapable');
  assert.equal(changed.out.body.data.followUps.at(-1).note, 'Stage changed from Ongoing to Incapable.');

  // Client category can also change without remark
  const clientUser = await userModel.create({
    name: 'Client Person',
    email: 'client@example.test',
    phone: '9822222222',
    password: 'hashedpassword',
    roles: ['customer'],
  });
  const clientLead = await leadModel.create({
    name: 'Client Person',
    phone: '9822222222',
    email: 'client@example.test',
    status: 'Contacted',
    convertedToUserId: clientUser._id,
  });

  const clientChange = makeRes();
  await updateLeadController({
    userRole: 'admin',
    userId: adminUser._id,
    params: { leadId: String(clientLead._id) },
    body: { action: 'followUp', badge: 'NotInterested', note: '' },
  }, clientChange);
  assert.equal(clientChange.out.statusCode, 200);
  assert.equal(clientChange.out.body.data.status, 'NotInterested');
  assert.equal(clientChange.out.body.data.followUps.at(-1).note, 'Category changed from Ongoing to Defaulter.');
});

test('Client subscription uses single stage OfferSubscription and clears when moved back to Ongoing', async () => {
  const clientUser = await userModel.create({
    name: 'Sub Client',
    email: 'subclient@example.test',
    phone: '9833333333',
    password: 'hashedpassword',
    roles: ['customer'],
  });
  const clientLead = await leadModel.create({
    name: 'Sub Client',
    phone: '9833333333',
    email: 'subclient@example.test',
    status: 'Contacted',
    convertedToUserId: clientUser._id,
  });

  await subscribePerson({
    name: 'Sub Client',
    phone: '9833333333',
    email: 'subclient@example.test',
    sendWelcome: false,
  });

  const afterSub = await leadModel.findById(clientLead._id).lean();
  assert.equal(afterSub.status, 'OfferSubscription');
  assert.ok(afterSub.offerSubscribedAt);
  assert.equal((await audience('clients:OfferSubscription')).count, 1);
  assert.equal((await audience('clients:Contacted')).count, 0);

  // Move back to Ongoing -> clears offerSubscribedAt so no double membership
  const moveRes = makeRes();
  await updateLeadController({
    userRole: 'admin',
    userId: adminUser._id,
    params: { leadId: String(clientLead._id) },
    body: { action: 'followUp', badge: 'Contacted', note: '' },
  }, moveRes);
  assert.equal(moveRes.out.statusCode, 200);
  const afterMove = await leadModel.findById(clientLead._id).lean();
  assert.equal(afterMove.status, 'Contacted');
  assert.equal(afterMove.offerSubscribedAt, null);
  assert.equal((await audience('clients:OfferSubscription')).count, 0);
  assert.equal((await audience('clients:Contacted')).count, 1);
});

test('Campaign audience allows all stages except Unsubscribed', async () => {
  await leadModel.create([
    { name: 'Lead A', phone: '9844444441', status: 'Dead' },
    { name: 'Lead B', phone: '9844444442', status: 'NotInterested' },
    { name: 'Lead C', phone: '9844444443', status: 'Incapable' },
    { name: 'Lead D', phone: '9844444444', status: 'Wrong' },
    { name: 'Lead E', phone: '9844444445', status: 'Unsubscribed' },
  ]);

  assert.equal((await audience('leads:Dead')).count, 1);
  assert.equal((await audience('leads:NotInterested')).count, 1);
  assert.equal((await audience('leads:Incapable')).count, 1);
  assert.equal((await audience('leads:Wrong')).count, 1);
  assert.equal((await audience('leads:Unsubscribed')).count, 0);
  assert.equal((await audience('leads:Dead,leads:NotInterested,leads:Incapable,leads:Wrong,leads:Unsubscribed')).count, 4);
});

test('Self-signup updates pre-saved lead name to the user signup name and preserves earlier name in timeline', async () => {
  const existing = await leadModel.create({
    name: 'City',
    businessName: 'City Computer',
    phone: '9988000681',
    status: 'Contacted',
  });
  const member = await userModel.create({
    name: 'HARIINDER PAL SINGH',
    email: 'citycomputeramritsar20@gmail.com',
    phone: '+919988000681',
    password: 'hashedpassword',
    roles: ['member'],
  });

  await linkPersonLead(member);
  const updated = await leadModel.findById(existing._id).lean();
  assert.equal(updated.name, 'HARIINDER PAL SINGH');
  assert.ok(updated.followUps.some(f => f.note.includes('Earlier saved name: City')));

  // Also check getLeadDetail syncs lead.name with clientAccount.name if ever out of step
  await userModel.updateOne({ _id: member._id }, { $set: { roles: ['customer'] } });
  await leadModel.updateOne({ _id: existing._id }, { $set: { convertedToUserId: member._id, name: 'Outdated' } });
  const detailRes = makeRes();
  await getLeadDetailController({ userRole: 'admin', params: { leadId: String(existing._id) } }, detailRes);
  assert.equal(detailRes.out.statusCode, 200);
  assert.equal(detailRes.out.body.data.name, 'HARIINDER PAL SINGH');
});
