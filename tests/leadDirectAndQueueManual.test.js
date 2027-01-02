const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.TOKEN_SECRET_KEY = 'isolated-direct-queue-manual-secret';
process.env.RESEND_API_KEY = 'not-a-real-provider-key';
process.env.FROM_EMAIL = 'sender@example.test';

const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Lead = require('../models/leadModel');
const User = require('../models/userModel');
const { EmailDraft, EmailHistory } = require('../models/emailControlModel');
const { Inbox, Queue, Rule, State, STATE_ID } = require('../whatsapp/src/models.js');
const { requestMiddleware } = require('../helpers/emailController');

let db, server, base, admin;
const nativeFetch = global.fetch;
const cookie = (user = admin) => `token=${jwt.sign({ _id: String(user._id), role: user.roles[0] }, process.env.TOKEN_SECRET_KEY)}`;
async function api(path, method = 'GET', body) {
  const res = await nativeFetch(`${base}${path}`, {
    method,
    headers: { Cookie: cookie(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, ...await res.json() };
}

before(async () => {
  db = await MongoMemoryServer.create();
  process.env.MONGODB_URI = db.getUri();
  await mongoose.connect(db.getUri(), { dbName: 'lead-direct-queue-manual-test' });
  await Promise.all([Queue.init(), Lead.init(), Inbox.init()]);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(requestMiddleware);
  const authToken = require('../middleware/authToken');
  app.post('/admin/leads/:leadId/message', authToken, require('../controller/lead/leadMessage'));
  app.use('/api/whatsapp-control', authToken, require('../routes/whatsappControl'));
  app.use('/api/auto-reply', authToken, require('../routes/autoReply'));
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  process.env.ENABLE_WHATSAPP = 'true';
  await Promise.all([Lead, User, EmailDraft, EmailHistory, Queue, Inbox, Rule, State].map(m => m.deleteMany({})));
  admin = await User.create({
    name: 'Sandeep Admin',
    email: 'admin@example.test',
    roles: ['admin'],
    adminContact: { email: 'admin@example.test', whatsappNumbers: ['9811122233'] },
  });
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await db?.stop();
});

test('direct manual lead message records one follow-up with full message text and notifies admin when checked', async () => {
  const lead = await Lead.create({
    name: 'Aarav',
    businessName: 'Aarav Studio',
    phone: '+919876543210',
    status: 'Contacted',
  });

  const res = await api(`/admin/leads/${lead._id}/message`, 'POST', {
    direct: true,
    channel: 'whatsapp',
    text: 'Hello {{name}}, your website quote is ready.',
    notifyAdmin: true,
  });

  assert.equal(res.status, 200, res.message);
  assert.equal(res.data.adminNotified, true);

  const savedLead = await Lead.findById(lead._id).lean();
  assert.equal(savedLead.followUps.length, 1, 'should record exactly one follow-up entry (no duplicate)');
  assert.match(savedLead.followUps[0].note, /Hello Aarav, your website quote is ready\./);
  assert.equal(String(savedLead.followUps[0].createdBy), String(admin._id));

  const queueRows = await Queue.find().sort({ createdAt: 1 }).lean();
  assert.equal(queueRows.length, 2, '1 lead message + 1 admin alert');
  assert.equal(queueRows[0].to, '919876543210');
  assert.equal(queueRows[1].to, '919811122233');
  assert.match(queueRows[1].text, /Aarav Studio/);
  assert.match(queueRows[1].text, /Hello Aarav, your website quote is ready\./);
});

test('whatsapp queue upcoming and history enrich recipientName and businessName', async () => {
  const lead = await Lead.create({
    name: 'Meera',
    businessName: 'Meera Bakers',
    phone: '+919988776655',
    status: 'Contacted',
  });
  await api(`/admin/leads/${lead._id}/message`, 'POST', {
    direct: true,
    channel: 'whatsapp',
    text: 'Check queue enrichment.',
  });
  await Queue.create({ to: '919988776655', text: 'Fallback match row', status: 'sent', sentAt: new Date() });

  const upcoming = await api('/api/whatsapp-control/queue/upcoming');
  assert.equal(upcoming.status, 200);
  assert.equal(upcoming.data.rows.length, 1);
  assert.equal(upcoming.data.rows[0].recipientName, 'Meera');
  assert.equal(upcoming.data.rows[0].businessName, 'Meera Bakers');

  const history = await api('/api/whatsapp-control/queue?status=sent');
  assert.equal(history.status, 200);
  assert.equal(history.data.rows.length, 1);
  assert.equal(history.data.rows[0].recipientName, 'Meera');
  assert.equal(history.data.rows[0].businessName, 'Meera Bakers');
});

test('auto-reply manual trigger creates lead, queues reply even when automatic switches are off, and blocks team numbers', async () => {
  await State.create({
    _id: STATE_ID,
    autoReply: { recognise: false, sendReplies: false, addLeads: false },
  });

  const ok = await api('/api/auto-reply/manual-trigger', 'POST', {
    phone: '9876501234',
    name: 'Rohan',
    note: 'Instagram DM about website',
  });
  assert.equal(ok.status, 200, ok.message);
  assert.equal(ok.data.outcome, 'lead-and-reply');
  assert.equal(ok.data.replyQueued, true);

  const createdLead = await Lead.findById(ok.data.leadId).lean();
  assert.equal(createdLead.name, 'Rohan');
  assert.equal(Boolean(createdLead.nameFromWhatsapp), false);
  assert.equal(createdLead.status, 'Inquiry');
  assert.equal(createdLead.inquiry?.message, 'Instagram DM about website');

  const queued = await Queue.findOne({ to: '919876501234' }).lean();
  assert.ok(queued, 'auto reply should be queued');
  assert.equal(queued.event, 'auto-reply');

  const teamAttempt = await api('/api/auto-reply/manual-trigger', 'POST', {
    phone: '9811122233',
  });
  assert.equal(teamAttempt.status, 400);
  assert.match(teamAttempt.message, /team member/i);
});
