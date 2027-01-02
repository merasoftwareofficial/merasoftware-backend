const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Trail = require('../models/communicationTrailModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const { createTrail, updateTrail } = require('../helpers/communicationTrails');
const { syncActiveOrdersAndInvoices } = require('../helpers/actionRuleWorker');

let db;
let adminUser;

before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri(), { dbName: 'trail-sync-isolation-test' });
  adminUser = await User.create({
    name: 'Admin',
    email: 'admin@example.test',
    phone: '9800000000',
    password: 'hashedpassword',
    roles: ['admin'],
  });
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({ _id: { $ne: adminUser._id } }),
    Order.deleteMany({}),
    Trail.deleteMany({}),
    Rule.deleteMany({}),
    Run.deleteMany({}),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await db?.stop();
});

test('Stopping one reminder (Upload Reminder) in a trail does not block another reminder (Deactivation Warning) on re-sync', async () => {
  const client = await User.create({
    name: 'Kanwar Test',
    email: 'kanwar@example.test',
    phone: '+917973186100',
    password: 'hashedpassword',
    roles: ['customer'],
  });

  const created50DaysAgo = new Date(Date.now() - 50 * 24 * 60 * 60 * 1000);
  const order = await Order.create({
    userId: client._id,
    quantity: 1,
    price: 2099,
    status: 'in_progress',
    orderVisibility: 'approved',
    isServicePlan: false,
    paymentComplete: true,
    totalAmount: 2099,
    paidAmount: 2099,
    remainingAmount: 0,
    projectProgress: 0,
    createdAt: created50DaysAgo,
    orderItems: [{ id: 'pkg', name: 'All in One Startup Package', type: 'main', quantity: 1, originalPrice: 2099, finalPrice: 2099 }],
    projectSnapshot: {
      salesAgreement: {
        version: 2,
        package: {
          id: 'all-in-one-startup-package-2',
          name: 'All in One Startup Package',
          billing: 'one_time',
          portalUploads: true,
          inactivityDeactivateDays: 60,
          inactivityCondition: 'incomplete',
          inactivityCountdownDays: 15,
        },
      },
    },
  });

  const trailPayload = {
    triggers: ['plan.started'],
    scope: 'all',
    control: 'auto',
    enabled: true,
    instant: { audience: 'off', client: { text: '' }, admin: { text: '' } },
    reminders: [
      {
        id: 12,
        audience: 'client',
        clientMode: 'separate',
        clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'whatsapp', text: 'Please upload data' }],
        repeatMode: 'permanent',
        repeatEveryDays: 1,
        repeatWindowStart: '14:22',
        condition: 'paid',
        conditions: ['paid'],
        stopOn: ['upload.completed', 'project.completed'],
      },
      {
        id: 13,
        audience: 'client',
        clientMode: 'separate',
        timingMode: 'package',
        countDaysFrom: 'deactivation_date',
        clientSteps: [{ amount: 15, unit: 'days', pos: 'before', packageStage: 'pre_deactivation', channel: 'whatsapp', text: 'Deactivation warning' }],
        repeatMode: 'until_due',
        repeatEveryDays: 1,
        repeatWindowStart: '16:00',
        condition: 'paid',
        conditions: ['paid'],
        stopOn: ['project.completed', 'project.deactivated'],
      },
    ],
  };

  const createdTrail = await createTrail(trailPayload, adminUser._id);
  const rules = await Rule.find({ trailId: createdTrail._id, kind: 'reminder' }).lean();
  const uploadRule = rules.find(r => r.trailBlockId === '0:12:customer');
  const deactRule = rules.find(r => r.trailBlockId === '0:13:customer');
  assert.ok(uploadRule);
  assert.ok(deactRule);

  // Simulate legacy shared-occurrenceKey Upload Reminder stopped by upload.completed before trail edit
  await Run.create({
    ruleId: uploadRule._id,
    ruleRevision: 1,
    source: 'action',
    action: 'plan.started',
    audience: 'customer',
    runKind: 'message',
    occurrenceKey: `trail:${createdTrail._id}:entity:${order._id}`,
    step: 0,
    entityId: order._id,
    clientId: client._id,
    dueAt: new Date(Date.now() - 86400000),
    channel: 'whatsapp',
    subject: 'Upload reminder',
    text: 'Please upload data',
    status: 'cancelled',
    reason: 'Stopped: Client Data / Files Uploaded (Portal or Link).',
  });

  // Also test updating the trail (creates new ruleIds) and syncing
  await updateTrail(createdTrail._id, trailPayload, adminUser._id);
  const updatedRules = await Rule.find({ trailId: createdTrail._id, kind: 'reminder' }).lean();
  const newDeactRule = updatedRules.find(r => r.trailBlockId === '0:13:customer');
  assert.ok(newDeactRule);

  const scheduledDeactRuns = await Run.find({ ruleId: newDeactRule._id, entityId: order._id, status: 'scheduled' }).lean();
  assert.ok(scheduledDeactRuns.length > 0, 'Deactivation Warning should schedule even when Upload Reminder was stopped');

  // Re-running sync does not duplicate already-scheduled deactivation runs
  const secondSync = await syncActiveOrdersAndInvoices({ dryRun: false, trailId: createdTrail._id });
  assert.equal(secondSync.scheduledCount, 0);
});
