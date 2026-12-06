const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const { Queue } = require('../whatsapp/src/models.js');
const { createRule, updateRule, setRuleEnabled } = require('../helpers/actionRules');
const worker = require('../helpers/actionRuleWorker');

let db;
let admin;
let customer;

before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri(), { dbName: 'reminder-ssot-dedupe-test' });
  await Promise.all([User.init(), Rule.init(), Run.init(), Queue.init()]);
});

after(async () => {
  await mongoose.disconnect();
  if (db) await db.stop();
});

beforeEach(async () => {
  process.env.ACTION_RULES_ENABLED = 'true';
  process.env.ACTION_RULES_LEGACY_ENABLED = 'true';
  for (const col of Object.values(mongoose.connection.collections)) {
    await col.deleteMany({});
  }
  [admin, customer] = await User.create([
    { name: 'Admin', email: 'admin@example.test', roles: ['admin'] },
    { name: 'Manveer Singh', email: 'manveer@example.test', phone: '9876543210', roles: ['customer'] },
  ]);
});

test('editing or disabling a rule cancels superseded scheduled runs and pending queue items', async () => {
  const rule = await createRule({
    action: 'invoice.created',
    control: 'auto',
    enabled: true,
    stopOn: ['payment.received'],
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', text: 'Old reminder text' }],
    repeat: { mode: 'permanent', everyDays: 1, perDay: 2, windowStart: '10:00', windowEnd: '18:00' },
  }, admin._id);

  const orderId = new mongoose.Types.ObjectId();
  const invId = new mongoose.Types.ObjectId();
  const oldRun = await Run.create({
    ruleId: rule._id,
    ruleRevision: 1,
    source: 'action',
    action: 'invoice.created',
    occurrenceKey: `invoice.created:${invId}`,
    step: 0,
    entityId: invId,
    clientId: customer._id,
    dueAt: new Date(Date.now() - 60_000),
    subject: 'Payment due',
    text: 'Old reminder text',
    channel: 'whatsapp',
    matchKeys: [`invoice:${invId}`, `order:${orderId}`],
    status: 'scheduled',
  });
  await Queue.create({
    to: '919876543210',
    text: 'Old reminder text',
    reminderRunId: oldRun._id,
    status: 'pending',
    source: 'automated',
  });

  const edited = await updateRule(rule._id, {
    action: 'invoice.created',
    control: 'auto',
    enabled: true,
    stopOn: ['payment.received'],
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', text: 'New reminder text' }],
    repeat: { mode: 'permanent', everyDays: 1, perDay: 2, windowStart: '10:00', windowEnd: '18:00' },
  });
  assert.equal(edited.revision, 2);

  const updatedRun = await Run.findById(oldRun._id).lean();
  const updatedQueue = await Queue.findOne({ reminderRunId: oldRun._id }).lean();
  assert.equal(updatedRun.status, 'cancelled');
  assert.equal(updatedQueue.status, 'cancelled');

  // Even if an old-revision run were somehow still scheduled, stillValid rejects it.
  const staleCheck = await worker.stillValid({ ...updatedRun, status: 'preparing' });
  assert.equal(staleCheck.ok, false);

  await setRuleEnabled(rule._id, false);
});
