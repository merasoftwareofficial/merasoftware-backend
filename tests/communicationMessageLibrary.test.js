const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const User = require('../models/userModel');
const Trail = require('../models/communicationTrailModel');
const Library = require('../models/communicationMessageLibraryModel');
const {
  listLibrary,
  createLibraryItem,
  updateLibraryItem,
  deleteLibraryItem,
} = require('../helpers/communicationMessageLibrary');
const {
  createTrail,
  deleteTrail,
  normalizeReminderStep,
} = require('../helpers/communicationTrails');

let database;
let admin;

before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User.init(), Trail.init(), Library.init()]);
});

after(async () => {
  await mongoose.disconnect();
  if (database) await database.stop();
});

beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) {
    await collection.deleteMany({});
  }
  admin = await User.create({ name: 'Admin', email: 'admin@example.test', roles: ['admin'] });
});

test('strictly separates template vs reminder and enforces unique name per kind', async () => {
  const tpl = await createLibraryItem({
    kind: 'template',
    audience: 'client',
    name: 'Payment Receipt',
    channel: 'whatsapp',
    text: 'Thanks {{name}} for your payment.',
  }, admin._id);

  // Same name is allowed for reminder kind
  const rem = await createLibraryItem({
    kind: 'reminder',
    audience: 'client',
    name: 'Payment Receipt',
    channel: 'email',
    subject: 'Reminder',
    text: 'Please pay {{amount}}.',
  }, admin._id);

  assert.equal(tpl.kind, 'template');
  assert.equal(rem.kind, 'reminder');

  await assert.rejects(
    () => createLibraryItem({
      kind: 'template',
      audience: 'admin',
      name: 'payment receipt',
      channel: 'whatsapp',
      text: 'Duplicate',
    }, admin._id),
    err => err.status === 409,
  );

  const templates = await listLibrary({ kind: 'template' });
  const reminders = await listLibrary({ kind: 'reminder' });
  assert.equal(templates.length, 1);
  assert.equal(reminders.length, 1);
  assert.equal(templates[0].name, 'Payment Receipt');
  assert.equal(reminders[0].name, 'Payment Receipt');
});

test('filters by audience (client, admin, both)', async () => {
  await createLibraryItem({ kind: 'template', audience: 'client', name: 'Client Only', channel: 'whatsapp', text: 'Hi client' }, admin._id);
  await createLibraryItem({ kind: 'template', audience: 'admin', name: 'Admin Only', channel: 'whatsapp', text: 'Hi admin' }, admin._id);
  await createLibraryItem({ kind: 'template', audience: 'both', name: 'Shared Both', channel: 'whatsapp', text: 'Hi both' }, admin._id);

  const clientList = await listLibrary({ kind: 'template', audience: 'client' });
  const adminList = await listLibrary({ kind: 'template', audience: 'admin' });
  const allList = await listLibrary({ kind: 'template', audience: 'both' });

  assert.deepEqual(clientList.map(i => i.name).sort(), ['Client Only', 'Shared Both']);
  assert.deepEqual(adminList.map(i => i.name).sort(), ['Admin Only', 'Shared Both']);
  assert.equal(allList.length, 3);
});

test('deleting a trail never deletes saved library templates or reminders', async () => {
  const tpl = await createLibraryItem({
    kind: 'template',
    audience: 'client',
    name: 'Welcome Client',
    channel: 'whatsapp',
    text: 'Welcome {{name}}!',
  }, admin._id);

  const rem = await createLibraryItem({
    kind: 'reminder',
    audience: 'client',
    name: 'Due Reminder 1',
    channel: 'whatsapp',
    text: 'Payment due {{dueDate}}',
  }, admin._id);

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: {
        channel: 'whatsapp',
        subject: '',
        text: tpl.text,
        templates: [{ id: tpl.id, name: tpl.name, channel: tpl.channel, subject: tpl.subject, text: tpl.text, isDefault: true }],
      },
    },
    reminders: [{
      id: 1,
      audience: 'client',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [{ libraryId: rem.id, libraryName: rem.name, amount: 3, unit: 'days', pos: 'before', channel: 'whatsapp', subject: '', text: rem.text }],
      adminSteps: [{ amount: 3, unit: 'days', pos: 'before', channel: 'whatsapp', subject: '', text: '' }],
      stopOn: ['payment.received'],
    }],
  }, admin._id);

  await deleteTrail(trail._id);
  const trailAfter = await Trail.findById(trail._id).lean();
  assert.equal(trailAfter, null);

  const tplsAfter = await listLibrary({ kind: 'template' });
  const remsAfter = await listLibrary({ kind: 'reminder' });
  assert.equal(tplsAfter.length, 1);
  assert.equal(remsAfter.length, 1);
  assert.equal(tplsAfter[0].id, tpl.id);
  assert.equal(remsAfter[0].id, rem.id);
});

test('updating a library item syncs referencing trails and normalizeReminderStep preserves libraryId', async () => {
  const step = normalizeReminderStep({
    libraryId: '507f1f77bcf86cd799439011',
    libraryName: 'My Reminder',
    amount: 2,
    unit: 'days',
    pos: 'before',
    channel: 'whatsapp',
    text: 'Hello',
  });
  assert.equal(step.libraryId, '507f1f77bcf86cd799439011');
  assert.equal(step.libraryName, 'My Reminder');

  const tpl = await createLibraryItem({
    kind: 'template',
    audience: 'client',
    name: 'Old Name',
    channel: 'whatsapp',
    text: 'Old text',
  }, admin._id);

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: {
        channel: 'whatsapp',
        subject: '',
        text: 'Old text',
        templates: [{ id: tpl.id, name: tpl.name, channel: 'whatsapp', subject: '', text: 'Old text', isDefault: true }],
      },
    },
  }, admin._id);

  await updateLibraryItem(tpl.id, {
    name: 'New SSOT Name',
    channel: 'both',
    subject: 'Updated Subject',
    text: 'Updated SSOT text',
  }, admin._id);

  const updatedTrail = await Trail.findById(trail._id).lean();
  assert.equal(updatedTrail.instant.client.text, 'Updated SSOT text');
  assert.equal(updatedTrail.instant.client.channel, 'both');
  assert.equal(updatedTrail.instant.client.templates[0].name, 'New SSOT Name');

  await deleteLibraryItem(tpl.id);
  const remaining = await listLibrary({ kind: 'template' });
  assert.equal(remaining.length, 0);
});

test('getSystemMessageOptions filters by lead eligibility and saveSystemMessageOption persists channel/text', async () => {
  const Lead = require('../models/leadModel');
  const { getSystemMessageOptions, saveSystemMessageOption } = require('../helpers/leadMessage');

  const leadNoProposal = await Lead.create({ name: 'Test Lead', phone: '9876543210', email: 'lead@example.test', status: 'Inquiry' });
  const optsWithoutProp = await getSystemMessageOptions(leadNoProposal.toObject());
  assert.ok(optsWithoutProp.some(o => o.id === 'lead.message'));
  assert.ok(!optsWithoutProp.some(o => o.id === 'lead.proposal'));

  const leadWithProposal = await Lead.create({
    name: 'Prop Lead',
    phone: '9876543211',
    email: 'prop@example.test',
    status: 'Contacted',
    proposals: [{ version: 1, fileName: 'p.pdf', downloadLink: 'https://example.test/p.pdf' }],
  });
  const optsWithProp = await getSystemMessageOptions(leadWithProposal.toObject());
  assert.ok(optsWithProp.some(o => o.id === 'lead.proposal'));

  const saved = await saveSystemMessageOption(leadNoProposal.toObject(), 'lead.message', {
    channel: 'both',
    subject: 'Updated System Subject',
    text: 'Hi {{name}}, updated system message.',
  });
  assert.equal(saved.channel, 'both');
  assert.equal(saved.subject, 'Updated System Subject');
  assert.equal(saved.text, 'Hi {{name}}, updated system message.');
});

test('sendDirectLeadMessage fills converted client package values and blocks missing placeholders on bare leads', async () => {
  const Lead = require('../models/leadModel');
  const Order = require('../models/orderProductModel');
  const { sendDirectLeadMessage } = require('../helpers/leadMessage');
  const emailController = require('../helpers/emailController');

  const realSendSystemMail = emailController.sendSystemMail;
  const calls = [];
  emailController.sendSystemMail = async (ev, mail) => { calls.push({ ev, mail }); return 'sent'; };

  try {
    const bareLead = await Lead.create({ name: 'Bare Lead', phone: '9876543299', email: 'bare@example.test', status: 'Inquiry' });
    await assert.rejects(
      () => sendDirectLeadMessage(bareLead.toObject(), {
        channel: 'whatsapp',
        text: 'Hello {{name}},\nYour **{{package}}** has started.\nBest regards',
      }),
      err => err.status === 400 && /\{\{package\}\}/.test(err.message),
    );

    const clientUser = await User.create({ name: 'Jasmeet', email: 'jasmeet@example.test', phone: '9356393094', roles: ['customer'] });
    await Order.create({
      userId: clientUser._id,
      orderItems: [{ name: 'Digital Growth Package', quantity: 1, price: 5000 }],
      price: 5000,
    });
    const convertedLead = await Lead.create({
      name: 'Jasmeet',
      phone: '9356393094',
      email: 'jasmeet@example.test',
      status: 'Won',
      convertedToUserId: clientUser._id,
    });

    const res = await sendDirectLeadMessage(convertedLead.toObject(), {
      channel: 'whatsapp',
      text: 'Hello {{name}},\nYour **{{package}}** has started.\nBest regards',
    }, admin._id);
    assert.equal(res.status, 'sent');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mail.values.package, 'Digital Growth Package');
  } finally {
    emailController.sendSystemMail = realSendSystemMail;
  }
});
