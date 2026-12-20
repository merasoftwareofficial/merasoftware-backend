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
require('../models/developerModel');
const { EmailDraft, EmailHistory, EmailPolicy, EmailTemplate } = require('../models/emailControlModel');
const { Queue } = require('../whatsapp/src/models.js');
const { requestMiddleware } = require('../helpers/emailController');
const { assertUploadOrder } = require('../helpers/uploadOrderPolicy');
const { buildActionMessageValues } = require('../helpers/actionRuleWorker');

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
  await Promise.all([User, Order, Invoice, ActionEvent, EmailDraft, EmailHistory, EmailPolicy, EmailTemplate, Queue].map((m) => m.deleteMany({})));
  admin = await User.create({ name: 'Admin', email: 'admin@example.test', roles: ['admin'] });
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
