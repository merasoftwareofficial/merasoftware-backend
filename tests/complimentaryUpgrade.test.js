const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.RESEND_API_KEY = 'not-a-real-provider-key';
process.env.FROM_EMAIL = 'sender@example.test';
process.env.TOKEN_SECRET_KEY = 'isolated-complimentary-upgrade-secret';
process.env.FORNTEND_URL = 'https://portal.example.test';

// Real routes, mail scope, review decision, WhatsApp queue, upload gate and action triggers on an isolated DB.
const mongoose = require('mongoose');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');
const User = require('../models/userModel');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const ActionEvent = require('../models/communicationActionEventModel');
const CommunicationTrail = require('../models/communicationTrailModel');
const CommunicationActionRule = require('../models/communicationActionRuleModel');
const CommunicationReminderRun = require('../models/communicationReminderRunModel');
require('../models/developerModel');
const { EmailDraft, EmailHistory, EmailPolicy, EmailTemplate } = require('../models/emailControlModel');
const { Queue } = require('../whatsapp/src/models.js');
const { requestMiddleware } = require('../helpers/emailController');
const { assertUploadOrder } = require('../helpers/uploadOrderPolicy');
const { createTrail } = require('../helpers/communicationTrails');
const { buildActionMessageValues, processEvents, dispatchDue, syncActiveOrdersAndInvoices } = require('../helpers/actionRuleWorker');

const nativeFetch = global.fetch;
let db, server, base, admin, customer, mails;
const cookie = (user, role) => `token=${jwt.sign({ _id: String(user._id), role }, process.env.TOKEN_SECRET_KEY)}`;
async function call(path, method = 'POST', body, auth = cookie(admin, 'admin')) {
  const response = await nativeFetch(`${base}${path}`, {
    method,
    headers: { Cookie: auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, ...await response.json() };
}
const project = (fields = {}) => Order.create({
  userId: customer._id,
  price: 25000,
  isWebsiteProject: true,
  projectProgress: 100,
  orderVisibility: 'approved',
  projectSnapshot: { displayName: 'Sharma Billing App' },
  ...fields,
});
const sendDraft = (draft, channels) => call(`/email-control/drafts/${draft._id}/decision`, 'POST', {
  choice: 'send',
  channels,
  subject: draft.subject,
  subjectDoc: draft.templateSubjectDoc,
  doc: draft.templateDoc || draft.doc,
  templateId: draft.selectedTemplateId,
});

before(async () => {
  db = await MongoMemoryServer.create();
  process.env.MONGODB_URI = db.getUri();
  await mongoose.connect(db.getUri(), { dbName: 'complimentary-upgrade-isolated-test' });
  await Promise.all([Queue.init(), Invoice.init(), ActionEvent.init()]);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  const authToken = require('../middleware/authToken');
  const upgradeController = require('../controller/order/complimentaryUpgrade');
  app.use(requestMiddleware);
  app.use('/email-control', require('../routes/emailControl'));
  app.post('/admin/projects/:orderId/complimentary-upgrades', authToken, upgradeController.startUpgradeController);
  app.post('/admin/projects/:orderId/complimentary-upgrades/:upgradeId/complete', authToken, upgradeController.completeUpgradeController);
  app.get('/order-details/:orderId', authToken, require('../controller/order/getOrderDetails'));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  global.fetch = async (url, options) => {
    mails.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'provider-id' }), { status: 200 });
  };
});

beforeEach(async () => {
  process.env.ENABLE_WHATSAPP = 'true';
  process.env.ACTION_RULES_ENABLED = 'true';
  mails = [];
  await Promise.all([User, Order, Invoice, ActionEvent, CommunicationTrail, CommunicationActionRule, CommunicationReminderRun, EmailDraft, EmailHistory, EmailPolicy, EmailTemplate, Queue].map((m) => m.deleteMany({})));
  admin = await User.create({
    name: 'Admin',
    email: 'admin@example.test',
    roles: ['admin'],
    adminContact: { email: 'admin@example.test', whatsappNumbers: ['9876543211'] },
  });
  customer = await User.create({ name: 'Ravi', email: 'ravi@example.test', phone: '9876543210', roles: ['customer'] });
});

after(async () => {
  global.fetch = nativeFetch;
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await db?.stop();
});

test('start and complete complimentary upgrade: no invoice, dynamic upgrade link, triggers, and line-by-line services', async () => {
  const order = await project();
  const started = await call(`/admin/projects/${order._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui_and_backend',
    servicesText: 'Faster **page loading**\nNew **header layout**\n',
  });
  assert.equal(started.status, 201, started.message);
  const upgrade = started.data.upgrade;
  assert.equal(upgrade.upgradeNumber, 1);
  assert.equal(upgrade.workType, 'ui_and_backend');
  assert.deepEqual(upgrade.services, ['Faster **page loading**', 'New **header layout**']);
  assert.equal(upgrade.status, 'in_progress');
  assert.ok(upgrade.startedAt);
  assert.equal(started.emailDraftIds.length, 1);

  const startDraft = (await call(`/email-control/drafts/${started.emailDraftIds[0]}`, 'GET')).data;
  assert.equal(startDraft.event, 'project.upgrade.started');
  assert.match(startDraft.text, new RegExp(`/project-details/${order._id}/upgrades/${upgrade._id}`));
  assert.match(startDraft.text, /UI & Backend/);
  assert.match(startDraft.text, /Faster page loading/);
  assert.equal((await sendDraft(startDraft, 'whatsapp')).data.status, 'queued');

  // Cannot start a second upgrade while one is in_progress
  const secondBlocked = await call(`/admin/projects/${order._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui',
    servicesText: 'Extra polish',
  });
  assert.equal(secondBlocked.status, 409);

  // Completed project blocks normal project uploads, but allows uploads tagged with the in_progress upgradeId
  await assert.rejects(() => assertUploadOrder(order, { fileCount: 1 }), /complete/i);
  const freshOrder = await Order.findById(order._id).lean();
  await assertUploadOrder(freshOrder, { fileCount: 1, upgradeId: upgrade._id });

  // Complete the upgrade
  const completed = await call(`/admin/projects/${order._id}/complimentary-upgrades/${upgrade._id}/complete`, 'POST', {});
  assert.equal(completed.status, 200, completed.message);
  assert.equal(completed.data.upgrade.status, 'completed');
  assert.ok(completed.data.upgrade.completedAt);
  assert.equal(completed.emailDraftIds.length, 1);

  const doneDraft = (await call(`/email-control/drafts/${completed.emailDraftIds[0]}`, 'GET')).data;
  assert.equal(doneDraft.event, 'project.upgrade.completed');
  assert.match(doneDraft.text, new RegExp(`/project-details/${order._id}/upgrades/${upgrade._id}`));
  assert.doesNotMatch(doneDraft.text, /complimentary invoice/i);
  assert.equal((await sendDraft(doneDraft, 'email')).data.status, 'sent');

  // Zero invoices ever created
  assert.equal(await Invoice.countDocuments(), 0);

  // Completed upgrade no longer accepts uploads
  const doneOrder = await Order.findById(order._id).lean();
  await assert.rejects(() => assertUploadOrder(doneOrder, { fileCount: 1, upgradeId: upgrade._id }), /already completed/i);

  // Sequential #2 upgrade can now be started
  const second = await call(`/admin/projects/${order._id}/complimentary-upgrades`, 'POST', {
    workType: 'backend',
    servicesText: 'Database indexing',
  });
  assert.equal(second.status, 201);
  assert.equal(second.data.upgrade.upgradeNumber, 2);

  // Automation triggers emitted for start and complete
  const events = await ActionEvent.find({ orderId: order._id }).lean();
  const names = events.map((e) => e.action);
  assert.ok(names.includes('project.upgrade_started'));
  assert.ok(names.includes('project.upgrade_completed'));
  assert.ok(names.includes('project.upgraded'));

  // Smart {{link}} in actionRuleWorker resolves to upgrade page when upgradeId is in event details
  const smartValues = buildActionMessageValues({
    client: customer,
    order: doneOrder,
    action: 'project.upgrade_started',
    event: { details: { upgradeId: String(upgrade._id) } },
  });
  assert.equal(smartValues.link, `https://portal.example.test/project-details/${order._id}/upgrades/${upgrade._id}`);
  assert.equal(smartValues.workType, 'UI & Backend');
});

test('guards: only admin, only completed non-cancelled project, valid workType and services', async () => {
  const incomplete = await project({ projectProgress: 60 });
  const cancelled = await project({ orderVisibility: 'cancelled' });
  const complete = await project();

  assert.equal((await call(`/admin/projects/${complete._id}/complimentary-upgrades`, 'POST', { workType: 'ui', servicesText: 'Fix' }, cookie(customer, 'customer'))).status, 403);
  assert.equal((await call(`/admin/projects/${incomplete._id}/complimentary-upgrades`, 'POST', { workType: 'ui', servicesText: 'Fix' })).status, 409);
  assert.equal((await call(`/admin/projects/${cancelled._id}/complimentary-upgrades`, 'POST', { workType: 'ui', servicesText: 'Fix' })).status, 409);
  assert.equal((await call(`/admin/projects/${complete._id}/complimentary-upgrades`, 'POST', { workType: 'invalid', servicesText: 'Fix' })).status, 400);
  assert.equal((await call(`/admin/projects/${complete._id}/complimentary-upgrades`, 'POST', { workType: 'ui', servicesText: '   \n  ' })).status, 400);
});

test('completing upgrade auto-completes open upgrade uploads and preserves rejected ones', async () => {
  const UpdateRequest = require('../models/updateRequestModel');
  const ord = await project();
  const started = await call(`/admin/projects/${ord._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui',
    servicesText: 'Header update',
  });
  assert.equal(started.status, 201);
  const upgId = started.data.upgrade._id;

  const openUpload = await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: ord._id,
    upgradeId: upgId,
    instructions: [{ text: 'Open upload' }],
    status: 'in_progress',
  });
  const rejectedUpload = await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: ord._id,
    upgradeId: upgId,
    instructions: [{ text: 'Rejected upload' }],
    status: 'rejected',
  });

  const completed = await call(`/admin/projects/${ord._id}/complimentary-upgrades/${upgId}/complete`, 'POST', {});
  assert.equal(completed.status, 200);

  const [openAfter, rejectedAfter] = await Promise.all([
    UpdateRequest.findById(openUpload._id).lean(),
    UpdateRequest.findById(rejectedUpload._id).lean(),
  ]);
  assert.equal(openAfter.status, 'completed');
  assert.equal(openAfter.statusHistory.at(-1).auto, true);
  assert.equal(openAfter.statusHistory.at(-1).note, 'Complimentary upgrade completed');
  assert.equal(rejectedAfter.status, 'rejected');
});

test('expectedCompletionDate validation, 10 AM window alignment, upgrade-scoped remainingDays/elapsedDays, 2-stage deadline trail, and sync', async () => {
  const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000);
  const oldProject = await project({ createdAt: sixtyDaysAgo, approvedAt: sixtyDaysAgo });

  // Invalid / past expectedCompletionDate are rejected cleanly
  assert.equal((await call(`/admin/projects/${oldProject._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui',
    servicesText: 'Invalid date',
    expectedCompletionDate: 'not-a-date',
  })).status, 400);
  assert.equal((await call(`/admin/projects/${oldProject._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui',
    servicesText: 'Past date',
    expectedCompletionDate: new Date(Date.now() - 3600000).toISOString(),
  })).status, 400);

  // Create a 2-stage Automated Message Trail for project.upgrade_started with 10:00 AM IST reminder window
  await createTrail({
    triggers: ['project.upgrade_started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    adminActionControl: 'auto',
    userActionControl: 'auto',
    instant: { audience: 'off' },
    reminders: [{
      id: 1,
      startTrigger: '__main__',
      audience: 'both',
      timingMode: 'manual',
      countDaysFrom: 'deadline_date',
      clientMode: 'separate',
      adminMode: 'universal',
      clientSteps: [{
        amount: 4,
        unit: 'days',
        pos: 'before',
        channel: 'email',
        subject: 'Update on {{package}} ({{elapsedDays}} elapsed)',
        text: 'Thanks for having patience! Running {{elapsedDays}}, target {{dueDate}}. {{services}} {{upgradeLink}}',
      }],
      adminSteps: [{
        amount: 4,
        unit: 'days',
        pos: 'before',
        channel: 'email',
        subject: 'Admin reminder: {{name}} ({{remainingDays}} left)',
        text: 'Work {{workType}} running {{elapsedDays}}, left {{remainingDays}}. {{upgradeLink}}',
      }],
      repeatMode: 'until_due',
      repeatEveryDays: 1,
      repeatPerDay: 1,
      repeatWindowStart: '10:00',
      stopOn: ['project.upgrade_completed'],
      onTimeout: {
        enabled: true,
        afterDays: 1,
        condition: 'not_stopped',
        actions: [{ key: 'stage.continue', config: {} }],
        nextStageId: 2,
      },
    }],
    stages: [{
      id: 2,
      source: 'previous_timeout',
      parentStageId: 0,
      triggers: ['project.upgrade_started'],
      instant: {
        audience: 'both',
        client: {
          channel: 'email',
          subject: 'Apologies for the delay on {{package}}',
          text: 'Sorry for the delay ({{elapsedDays}} overdue). Services: {{services}} {{upgradeLink}}',
        },
        admin: {
          channel: 'email',
          subject: 'Overdue alert: {{name}} ({{elapsedDays}} overdue)',
          text: 'Please follow up and complete: {{upgradeLink}}',
        },
      },
      reminders: [{
        id: 2,
        startTrigger: '__main__',
        audience: 'admin',
        timingMode: 'manual',
        countDaysFrom: 'trigger_date',
        adminMode: 'separate',
        adminSteps: [{
          amount: 1,
          unit: 'days',
          pos: 'after',
          channel: 'email',
          subject: 'Daily overdue follow-up: {{name}}',
          text: 'Still overdue by {{elapsedDays}}: {{upgradeLink}}',
        }],
        repeatMode: 'permanent',
        repeatEveryDays: 1,
        repeatPerDay: 1,
        stopOn: ['project.upgrade_completed'],
      }],
    }],
  }, admin._id);

  // Start upgrade with Calendar Date + Time (5 days ahead at 23:59 IST)
  const targetIstYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + 5 * 86400000));
  const targetIso = new Date(`${targetIstYmd}T23:59:00+05:30`).toISOString();
  const started = await call(`/admin/projects/${oldProject._id}/complimentary-upgrades`, 'POST', {
    workType: 'backend',
    servicesText: 'Faculty API upgrade\nHospital stats dynamic',
    expectedCompletionDate: targetIso,
  });
  assert.equal(started.status, 201, started.message);
  const upg = started.data.upgrade;
  assert.equal(new Date(upg.expectedCompletionDate).getTime(), new Date(targetIso).getTime());

  const freshOrder = await Order.findById(oldProject._id).lean();
  const instantVals = buildActionMessageValues({
    client: customer,
    order: freshOrder,
    action: 'project.upgrade_started',
    event: { occurredAt: upg.startedAt, details: { upgradeId: String(upg._id), expectedCompletionDate: upg.expectedCompletionDate } },
    now: new Date(new Date(upg.startedAt).getTime() + 1000),
  });
  assert.match(instantVals.remainingDays, /^[56] days$/);
  assert.equal(instantVals.elapsedDays, '0 days');

  // Process action event -> plans Stage 1 daily runs aligned to 10:00 AM IST + Stage 2 handoff
  await processEvents();
  const stage1ClientRuns = await CommunicationReminderRun.find({ action: 'project.upgrade_started', audience: 'customer', runKind: 'message' }).sort({ dueAt: 1 }).lean();
  const stage1AdminRuns = await CommunicationReminderRun.find({ action: 'project.upgrade_started', audience: 'admin', runKind: 'message' }).sort({ dueAt: 1 }).lean();
  const handoffRun = await CommunicationReminderRun.findOne({ action: 'project.upgrade_started', runKind: 'stage_handoff' }).lean();
  assert.ok(stage1ClientRuns.length >= 2, 'Stage 1 client daily runs should be scheduled');
  assert.ok(stage1AdminRuns.length >= 2, 'Stage 1 admin daily runs should be scheduled');
  assert.ok(handoffRun, 'Stage 2 handoff should be scheduled');
  assert.equal(String(handoffRun.eventDetails?.upgradeId), String(upg._id));

  // Verify Step 0 fires at 10:00 AM IST (never 23:59 at night)
  const firstClientIst = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(stage1ClientRuns[0].dueAt));
  assert.equal(firstClientIst, '10:00');

  // Dispatch Day 1 client & admin reminders at first scheduled dueAt
  const day1Due = new Date(Math.max(new Date(stage1ClientRuns[0].dueAt).getTime(), new Date(stage1AdminRuns[0].dueAt).getTime()) + 1000);
  await dispatchDue(day1Due);
  const sentDay1 = mails.slice(-2);
  assert.equal(sentDay1.length, 2);
  const clientDay1Mail = sentDay1.find((m) => m.to.includes('ravi@example.test'));
  const adminDay1Mail = sentDay1.find((m) => m.to.includes('admin@example.test'));
  assert.match(clientDay1Mail.text, /Thanks for having patience/);
  assert.match(clientDay1Mail.text, /Running (0 days|1 day)/);
  assert.match(clientDay1Mail.text, new RegExp(`/project-details/${oldProject._id}/upgrades/${upg._id}`));
  assert.match(adminDay1Mail.text, /Backend/);
  assert.match(adminDay1Mail.text, /left [45] days/);

  // Advance clock past deadline + 1 day -> Stage 2 handoff fires without crashing & carries upgradeId
  const afterDeadline = new Date(new Date(handoffRun.dueAt).getTime() + 1000);
  await dispatchDue(afterDeadline);
  await dispatchDue(new Date(afterDeadline.getTime() + 1000));
  const stage2ClientMail = mails.find((m) => /Apologies for the delay/i.test(m.subject));
  const stage2AdminMail = mails.find((m) => /Overdue alert/i.test(m.subject));
  assert.ok(stage2ClientMail, 'Stage 2 client apology email should send');
  assert.match(stage2ClientMail.text, /2 days overdue/);
  assert.match(stage2ClientMail.text, /Faculty API upgrade/);
  assert.ok(stage2AdminMail, 'Stage 2 admin alert email should send');
  assert.match(stage2AdminMail.text, new RegExp(`/project-details/${oldProject._id}/upgrades/${upg._id}`));

  // Rolling permanent Stage 2 admin reminder preserves eventDetails on next scheduled step
  const stage2AdminNext = await CommunicationReminderRun.findOne({ action: 'project.upgrade_started', audience: 'admin', status: 'scheduled', occurrenceKey: { $regex: /:st2$/ } }).lean();
  assert.ok(stage2AdminNext);
  assert.equal(String(stage2AdminNext.eventDetails?.upgradeId), String(upg._id));

  // Complete upgrade -> stops all remaining scheduled Stage 1 & Stage 2 runs
  const completed = await call(`/admin/projects/${oldProject._id}/complimentary-upgrades/${upg._id}/complete`, 'POST', {});
  assert.equal(completed.status, 200);
  await processEvents();
  const remainingScheduled = await CommunicationReminderRun.countDocuments({ entityId: oldProject._id, status: 'scheduled' });
  assert.equal(remainingScheduled, 0);

  // Starting a blank/optional-deadline upgrade on the same deadline-based trail must NOT schedule Stage 2 handoff on Day 0
  const noDaysStarted = await call(`/admin/projects/${oldProject._id}/complimentary-upgrades`, 'POST', {
    workType: 'ui',
    servicesText: 'Quick polish without fixed deadline',
  });
  assert.equal(noDaysStarted.status, 201);
  assert.equal(noDaysStarted.data.upgrade.expectedCompletionDate ?? null, null);
  await processEvents();
  const noDaysHandoff = await CommunicationReminderRun.findOne({
    action: 'project.upgrade_started',
    runKind: 'stage_handoff',
    'eventDetails.upgradeId': String(noDaysStarted.data.upgrade._id),
  }).lean();
  assert.equal(noDaysHandoff, null);

  // syncActiveOrdersAndInvoices re-enrolls active in-progress upgrade using its own unique key
  await CommunicationReminderRun.deleteMany({});
  const syncTrail = await createTrail({
    triggers: ['project.upgrade_started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    instant: { audience: 'off' },
    reminders: [{
      id: 3,
      startTrigger: '__main__',
      audience: 'admin',
      timingMode: 'manual',
      countDaysFrom: 'trigger_date',
      adminMode: 'separate',
      adminSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'email', subject: 'Sync check', text: 'Active {{upgradeLink}}' }],
      repeatMode: 'off',
      stopOn: ['project.upgrade_completed'],
    }],
  }, admin._id);
  const syncReport = await syncActiveOrdersAndInvoices({ dryRun: false, trailId: syncTrail._id });
  assert.equal(syncReport.scheduledCount, 1);
  const syncedRun = await CommunicationReminderRun.findOne({ action: 'project.upgrade_started', status: 'scheduled' }).lean();
  assert.ok(syncedRun);
  assert.equal(String(syncedRun.eventDetails?.upgradeId), String(noDaysStarted.data.upgrade._id));
});
