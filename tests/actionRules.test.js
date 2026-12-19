// Action rules phase 1 (all docs/Reminder.md §4). In-memory replica set: no real customer is contacted;
// the mail sender is replaced with a stub.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const User = require('../models/userModel');
const Invoice = require('../models/invoiceModel');
const Event = require('../models/communicationActionEventModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const { createProjectInvoice, markProjectInvoicePaid } = require('../helpers/paymentRecording');
const { cleanRule, createRule, updateRule, setRuleEnabled } = require('../helpers/actionRules');
const worker = require('../helpers/actionRuleWorker');
const { maySendReminder } = require('../helpers/communicationReminderEligibility');
const emailController = require('../helpers/emailController');

const DAY = 86400000;
let database, admin, customer, sent;
const realSend = emailController.sendSystemMail;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User.init(), Invoice.init(), Event.init(), Rule.init(), Run.init()]);
});
after(async () => { emailController.sendSystemMail = realSend; await mongoose.disconnect(); if (database) await database.stop(); });
beforeEach(async () => {
  process.env.ACTION_RULES_ENABLED = 'true';
  process.env.ACTION_RULES_LEGACY_ENABLED = 'true';
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
  [admin, customer] = await User.create([
    { name: 'Admin', email: 'admin@example.test', roles: ['admin'] },
    { name: 'Client', email: 'client@example.test', phone: '9876543210', roles: ['customer'] },
  ]);
  sent = [];
  emailController.sendSystemMail = async (event, mail, key) => { sent.push({ event, mail, key }); return 'sent'; };
});

const invoice = (extra = {}) => createProjectInvoice({ customerId: customer._id, orderId: new mongoose.Types.ObjectId(), amount: 1000,
  lineItems: [{ name: "Website", quantity: 1, price: 1000, total: 1000 }], ...extra });
const reminder = { action: 'invoice.created', control: 'auto', stopOn: ['payment.received'],
  steps: [{ afterDays: 0, channel: 'whatsapp', text: 'Invoice ready' }, { afterDays: 3, channel: 'email', subject: 'Reminder', text: 'Please pay' }],
  repeat: { everyDays: 2, times: 2 } };
async function activeRule(raw = reminder) {
  const rule = await createRule(raw, admin._id);
  await setRuleEnabled(rule._id, true);
  return rule;
}

test('form rules: a reminder needs a stop, an email needs a subject', () => {
  assert.throws(() => cleanRule({ ...reminder, stopOn: [] }), /needs a stop action/);
  assert.throws(() => cleanRule({ ...reminder, steps: [{ afterDays: 0, channel: 'email', text: 'x' }] }), /needs a subject/);
  assert.throws(() => cleanRule({ ...reminder, action: 'nope' }), /Choose the action/);
  const one = cleanRule({ action: 'plan.started', steps: [{ afterDays: 0, channel: 'whatsapp', text: 'Welcome' }] });
  assert.equal(one.control, 'off');
});

test('switch off: no action is recorded', async () => {
  process.env.ACTION_RULES_ENABLED = 'false';
  await invoice();
  assert.equal(await Event.countDocuments(), 0);
});

test('aborted transaction leaves no action; committed one leaves exactly one', async () => {
  const session = await mongoose.startSession();
  await assert.rejects(session.withTransaction(async () => {
    await invoice({ session });
    throw new Error('payment failed');
  }));
  assert.equal(await Event.countDocuments(), 0);
  await session.withTransaction(() => invoice({ session }));
  await session.endSession();
  assert.equal(await Event.countDocuments({ action: 'invoice.created' }), 1);
});

test('invoice created schedules steps and repeats once, even if handled twice', async () => {
  await activeRule();
  const bill = await invoice();
  await worker.processEvents();
  const event = await Event.findOne({ action: 'invoice.created' }).lean();
  assert.equal(event.status, 'done');
  assert.ok(event.expiresAt > new Date(Date.now() + DAY - 60000), 'log entry expires about 24 hours after handling');
  await Event.updateOne({ _id: event._id }, { $set: { status: 'new' } });
  await worker.processEvents();
  const runs = await Run.find({ source: 'action' }).sort({ step: 1 }).lean();
  assert.equal(runs.length, 4);
  const days = runs.map(run => Math.round((run.dueAt - event.occurredAt) / DAY));
  assert.deepEqual(days, [0, 3, 5, 7]);
  assert.equal(String(runs[0].entityId), String(bill._id));
  assert.equal(runs[0].subject, 'Payment Due for New Order or Monthly Renewal');
});

test('full payment stops the remaining reminders of that invoice only', async () => {
  await activeRule();
  const [paid, other] = [await invoice(), await invoice()];
  await worker.processEvents();
  await markProjectInvoicePaid({ invoice: paid, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ entityId: paid._id, status: 'cancelled' }), 4);
  assert.equal(await Run.countDocuments({ entityId: other._id, status: 'scheduled' }), 4);
});

test('partial payment does not stop reminders', async () => {
  await activeRule();
  const bill = await invoice();
  await worker.processEvents();
  await markProjectInvoicePaid({ invoice: bill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 400 });
  await worker.processEvents();
  assert.equal(await Event.countDocuments({ action: 'payment.received' }), 0);
  assert.equal(await Run.countDocuments({ entityId: bill._id, status: 'scheduled' }), 4);
});

test('check before sending: a paid invoice gets no reminder even without a stop action', async () => {
  await activeRule();
  const bill = await invoice();
  await worker.processEvents();
  await Invoice.updateOne({ _id: bill._id }, { $set: { status: 'paid' } });
  await worker.dispatchDue(new Date());
  const first = await Run.findOne({ entityId: bill._id, step: 0 }).lean();
  assert.equal(first.status, 'cancelled');
  assert.equal(first.reason, 'Invoice is already paid.');
  assert.equal(sent.length, 0);
});

test('due message is sent once, with the customer details', async () => {
  await activeRule();
  const bill = await invoice();
  await worker.processEvents();
  assert.equal(await worker.dispatchDue(new Date()), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'reminder.automated');
  assert.equal(sent[0].mail.values.name, 'Client');
  assert.equal(sent[0].mail.values.amount, '₹1,000');
  const run = await Run.findOne({ entityId: bill._id, step: 0 }).lean();
  assert.equal(run.status, 'sent');
  await worker.dispatchDue(new Date());
  assert.equal(sent.length, 1, 'no second send');
});

test('handoff check: right phone allowed, changed phone refused, rule off refused', async () => {
  const rule = await activeRule();
  await invoice();
  await worker.processEvents();
  const run = await Run.findOne({ step: 0 }).lean();
  assert.equal((await maySendReminder(run._id, { phone: '919876543210' })).allowed, true);
  assert.equal((await maySendReminder(run._id, { phone: '919999999999' })).allowed, false);
  await setRuleEnabled(rule._id, false);
  assert.equal((await maySendReminder(run._id)).reason, 'Rule is off.');
});

test('missed steps: only the latest due message goes, older ones are skipped', async () => {
  await activeRule();
  await invoice();
  await worker.processEvents();
  await worker.dispatchDue(new Date(Date.now() + 4 * DAY));
  const runs = await Run.find({ source: 'action' }).sort({ step: 1 }).lean();
  assert.deepEqual(runs.map(run => run.status), ['skipped', 'sent', 'scheduled', 'scheduled']);
  assert.equal(sent.length, 1);
});

test('editing a rule makes a new version; planned messages keep their text', async () => {
  const rule = await activeRule();
  await invoice();
  await worker.processEvents();
  const edited = await updateRule(rule._id, { ...reminder, steps: [{ afterDays: 0, channel: 'whatsapp', text: 'New text' }, reminder.steps[1]] });
  assert.equal(edited.revision, 2);
  const run = await Run.findOne({ step: 0 }).lean();
  assert.equal(run.text, 'Invoice ready');
  await invoice();
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ text: 'New text', ruleRevision: 2 }), 1);
});

test('a rule turned on later does not reach back to older actions', async () => {
  await invoice();
  await activeRule();
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ source: 'action' }), 0);
});

test('project completed: once per round, stopped only when the whole project is paid', async () => {
  const { projectCompleted } = require('../helpers/actionEvents');
  await activeRule({ action: 'project.completed', control: 'auto', stopOn: ['payment.received'],
    steps: [{ afterDays: 1, channel: 'whatsapp', text: 'Project ready, please pay' }], repeat: { everyDays: 2, times: 1 } });
  const orderId = new mongoose.Types.ObjectId();
  const order = { _id: orderId, userId: customer._id, projectProgress: 100, lifecycleEvents: [{ eventType: 'completed' }] };
  await projectCompleted(order);
  await projectCompleted(order);
  assert.equal(await Event.countDocuments({ action: 'project.completed' }), 1);
  const [first, second] = [await invoice({ orderId }), await invoice({ orderId })];
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ action: 'project.completed', status: 'scheduled' }), 2);
  await markProjectInvoicePaid({ invoice: first, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ action: 'project.completed', status: 'scheduled' }), 2, 'one invoice still open');
  await markProjectInvoicePaid({ invoice: second, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ action: 'project.completed', status: 'cancelled' }), 2);
});

test('due-date relative steps: 3d before due, on due date, and 2d after due', async () => {
  const due = new Date('2026-12-10T10:00:00.000Z');
  const rule = await activeRule({
    action: 'invoice.created',
    control: 'auto',
    condition: 'unpaid',
    stopOn: ['payment.received'],
    steps: [
      { timingRef: 'before_due', days: 3, channel: 'whatsapp', text: '3 days left' },
      { timingRef: 'on_due', days: 0, channel: 'whatsapp', text: 'Due today' },
      { timingRef: 'after_due', days: 2, channel: 'whatsapp', text: 'Overdue' },
    ],
  });
  await invoice({ dueDate: due });
  await worker.processEvents();
  const runs = await Run.find({ ruleId: rule._id }).sort({ step: 1 }).lean();
  assert.equal(runs.length, 3);
  assert.equal(runs[0].dueAt.toISOString(), '2026-12-07T10:00:00.000Z');
  assert.equal(runs[1].dueAt.toISOString(), '2026-12-10T10:00:00.000Z');
  assert.equal(runs[2].dueAt.toISOString(), '2026-12-12T10:00:00.000Z');
});

test('condition (paid vs unpaid) and package scope (digital-growth-package) filter rules cleanly', async () => {
  const Order = require('../models/orderProductModel');
  const dgpOrder = await Order.create({
    userId: customer._id,
    orderNumber: `ORD-DGP-${Date.now()}`,
    price: 4999,
    orderItems: [{ name: 'Digital Growth Package', quantity: 1, price: 4999 }],
    salesPackage: { packageSlug: 'digital-growth-package', packageName: 'Digital Growth Package', months: 1 },
  });
  const otherOrder = await Order.create({
    userId: customer._id,
    orderNumber: `ORD-OTH-${Date.now()}`,
    price: 9999,
    orderItems: [{ name: 'Basic Website', quantity: 1, price: 9999 }],
  });

  const dgpUnpaidRule = await activeRule({
    kind: 'template',
    control: 'auto',
    action: 'invoice.created',
    condition: 'unpaid',
    scope: { kind: 'package', packageSlug: 'digital-growth-package' },
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Pay for Digital Growth Package' }],
  });
  await invoice({ orderId: dgpOrder._id });
  await invoice({ orderId: otherOrder._id });
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: dgpUnpaidRule._id }), 1);
});

test('admin audience resolves and verifies against configured teamContacts', async () => {
  await User.updateOne({ _id: admin._id }, { $set: { adminContact: { email: admin.email, whatsappNumbers: ['+919999988888'] } } });
  const adminRule = await activeRule({
    kind: 'template',
    control: 'auto',
    audience: 'admin',
    action: 'invoice.created',
    steps: [{ timingRef: 'after_action', days: 0, channel: 'both', subject: 'Admin alert', text: 'New invoice' }],
  });
  await invoice();
  await worker.processEvents();
  const run = await Run.findOne({ ruleId: adminRule._id }).lean();
  assert.equal(run.audience, 'admin');
  assert.equal((await worker.actionEligibility(run, { emails: [admin.email], phone: '+919999988888' })).allowed, true);
  assert.equal((await worker.actionEligibility(run, { phone: '+911111122222' })).allowed, false);
});

test('action-aware validation rejects unsupported condition or scope for non-scoped action', () => {
  assert.throws(() => cleanRule({
    kind: 'template',
    action: 'payment.received',
    condition: 'unpaid',
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Thanks' }],
  }), /valid condition/i);
  assert.throws(() => cleanRule({
    kind: 'template',
    action: 'user.signed_up',
    condition: 'anytime',
    scope: { kind: 'monthly' },
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Thanks' }],
  }), /scope is not available/i);
});

test('doAlso validation rejects Won stage, unknown type, or empty note', () => {
  assert.throws(() => cleanRule({
    kind: 'template',
    action: 'whatsapp.ad_received',
    doAlso: [{ type: 'change_lead_stage', stage: 'Won' }],
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Hi' }],
  }), /valid lead stage/i);
  assert.throws(() => cleanRule({
    kind: 'template',
    action: 'whatsapp.ad_received',
    doAlso: [{ type: 'add_lead_note', note: '   ' }],
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Hi' }],
  }), /follow-up note/i);
  const valid = cleanRule({
    kind: 'template',
    action: 'whatsapp.ad_received',
    doAlso: [{ type: 'change_lead_stage', stage: 'NotNow' }, { type: 'add_lead_note', note: 'Auto replied' }, { type: 'stop_reminders' }],
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Hi' }],
  });
  assert.equal(valid.doAlso.length, 3);
});

test('whatsapp.ad_received plans lead-only run and executeDoAlso updates non-Won lead', async () => {
  const Lead = require('../models/leadModel');
  const lead = await Lead.create({ phone: '+919811122233', status: 'Inquiry', source: 'WhatsApp ad', name: 'Asha' });
  const rule = await activeRule({
    kind: 'template',
    control: 'auto',
    audience: 'customer',
    action: 'whatsapp.ad_received',
    doAlso: [{ type: 'change_lead_stage', stage: 'NotNow' }, { type: 'add_lead_note', note: 'Replied to {name}' }],
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Welcome {name}' }],
  });
  const { whatsappAdReceived } = require('../helpers/actionEvents');
  await whatsappAdReceived({ _id: new mongoose.Types.ObjectId(), phone: '919811122233', text: 'Interested', sentAt: new Date() }, { leadId: lead._id });
  await worker.processEvents();
  const run = await Run.findOne({ ruleId: rule._id }).lean();
  assert.ok(run, 'run created for lead');
  assert.equal(String(run.leadId), String(lead._id));
  assert.equal(run.clientId, null);
  assert.equal((await worker.actionEligibility(run, { phone: '+919811122233' })).allowed, true);

  await worker.executeDoAlso(run, { lead }, { name: 'Asha' }, text => text.replace('{name}', 'Asha'));
  const updated = await Lead.findById(lead._id).lean();
  assert.equal(updated.status, 'NotNow');
  assert.equal(updated.followUps.length, 2);
  assert.equal(updated.followUps[1].note, 'Replied to Asha');

  // Converted client leads never change status via change_lead_stage.
  const wonLead = await Lead.create({ phone: '+919811122244', status: 'Contacted', source: 'WhatsApp ad', name: 'Matured', convertedToUserId: customer._id });
  await worker.executeDoAlso({ ...run, leadId: wonLead._id, clientId: customer._id }, { lead: wonLead }, { name: 'Matured' }, text => text);
  const wonAfter = await Lead.findById(wonLead._id).lean();
  assert.equal(wonAfter.status, 'Contacted');
});

test('placeholders and formatting: normalizes single braces, renders new links, bold/italic in email & WhatsApp', () => {
  const { render, compose } = require('../helpers/emailMarkup');
  const { messageText } = require('../helpers/whatsappQueue');

  const raw = 'Hi {name}, **{{planName}}** _pending_ {{amount}}\n- View: {{packageLink}}';
  const normalized = worker.normalizePlaceholders(raw);
  assert.equal(normalized, 'Hi {{name}}, **{{planName}}** _pending_ {{amount}}\n- View: {{packageLink}}');

  const filled = render(normalized, { name: 'Riya', planName: 'Growth', amount: '₹4,999', packageLink: 'https://merasoftware.com/package/digital_growth' });
  const mail = compose(filled);
  assert.match(mail.html, /<strong>Growth<\/strong>/);
  assert.match(mail.html, /<em>pending<\/em>/);
  assert.match(mail.html, /href="https:\/\/merasoftware\.com\/package\/digital_growth"/);
  assert.doesNotMatch(mail.html, /<em>growth<\/em>/);

  const wa = messageText({ subject: 'Payment Due', text: filled, plain: mail.text });
  assert.match(wa, /^\*Payment Due\*/);
  assert.match(wa, /\*Growth\* _pending_/);
});

test('review mode: stages pending EmailDraft instead of auto-sending and marks run queued', async () => {
  const rule = await activeRule({
    kind: 'template',
    action: 'plan.started',
    audience: 'customer',
    condition: 'anytime',
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Hi {{name}}, plan started.' }],
    control: 'review',
    enabled: true,
  });
  assert.equal(rule.control, 'review');
  assert.equal(rule.enabled, true);

  const Order = require('../models/orderProductModel');
  const order = await Order.create({ userId: customer._id, price: 4999, orderItems: [{ name: 'Review Plan', qty: 1, price: 4999 }] });
  await require('../helpers/actionEvents').emitAction('plan.started', {
    key: `plan.started:${order._id}:review-test-${Date.now()}`,
    entityId: order._id,
    clientId: customer._id,
    orderId: order._id,
    matchKeys: [`order:${order._id}`],
  });
  await worker.processEvents();
  const run = await Run.findOne({ ruleId: rule._id }).lean();
  assert.ok(run, 'run planned for review rule');

  const check = await worker.stillValid(run);
  assert.equal(check.ok, true);
  assert.equal(check.control, 'review');

  const emailController = require('../helpers/emailController');
  const origSend = emailController.sendSystemMail;
  let captured = null;
  emailController.sendSystemMail = async (_event, _mail, _key, _source, opts) => {
    captured = opts;
    return 'staged-review';
  };
  try {
    const res = await worker.dispatchRun(run._id, new Date(Date.now() + 1000));
    assert.equal(res, 'queued');
    assert.equal(captured?.reviewOnly, true);
    const after = await Run.findById(run._id).lean();
    assert.equal(after.status, 'queued');
  } finally {
    emailController.sendSystemMail = origSend;
  }
});

test('origin tracking and turning on a draft rule: new stays new, migrated becomes migrated_edited, off promotes to auto', async () => {
  const newRule = await createRule({
    kind: 'template',
    action: 'plan.started',
    steps: [{ timingRef: 'after_action', days: 0, channel: 'whatsapp', text: 'Draft hi {{name}}' }],
    control: 'off',
    enabled: false,
  }, admin._id);
  assert.equal(newRule.origin, 'new');
  assert.equal(newRule.control, 'off');

  const turnedOn = await setRuleEnabled(newRule._id, true);
  assert.equal(turnedOn.enabled, true);
  assert.equal(turnedOn.control, 'auto');

  const migrated = await createRule({
    kind: 'reminder',
    action: 'invoice.created',
    origin: 'migrated',
    migratedFrom: 'old-rule-123',
    steps: [{ timingRef: 'before_due', days: 3, channel: 'whatsapp', text: 'Due soon' }],
    stopOn: ['payment.received'],
    control: 'auto',
    enabled: true,
  }, admin._id);
  assert.equal(migrated.origin, 'migrated');
  assert.equal(migrated.migratedFrom, 'old-rule-123');

  const edited = await updateRule(migrated._id, {
    kind: 'reminder',
    action: 'invoice.created',
    steps: [{ timingRef: 'before_due', days: 2, channel: 'whatsapp', text: 'Due in 2d' }],
    stopOn: ['payment.received'],
    control: 'auto',
    enabled: true,
  });
  assert.equal(edited.origin, 'migrated_edited');
  assert.equal(edited.migratedFrom, 'old-rule-123');
});

test('broadcast.sent plans lead-only run, blocks converted/blocked leads, and migrates legacy rules idempotently', async () => {
  const Lead = require('../models/leadModel');
  const LegacyRule = require('../models/communicationReminderRuleModel');
  const { migrateLegacyReminderRules } = require('../helpers/migrateLegacyReminderRules');

  const legacyMonthly = await LegacyRule.create({
    name: 'Legacy monthly',
    source: 'monthly_package',
    enabled: false,
    createdBy: admin._id,
    steps: [{ offsetDays: -3, channel: 'whatsapp', subject: 'Due', text: 'Pay {{name}}' }],
  });
  const legacyBroadcast = await LegacyRule.create({
    name: 'Legacy broadcast',
    source: 'broadcast',
    enabled: true,
    activatedAt: new Date(Date.now() - 1000),
    createdBy: admin._id,
    steps: [{ offsetDays: 2, channel: 'whatsapp', subject: 'Follow up', text: 'Hi {{name}}' }],
  });

  const pendingLegacyRun = await Run.create({
    ruleId: legacyBroadcast._id,
    ruleRevision: 1,
    source: 'broadcast',
    occurrenceKey: `legacy:${legacyBroadcast._id}`,
    step: 0,
    entityId: new mongoose.Types.ObjectId(),
    dueAt: new Date(Date.now() + 3600000),
    subject: 'Follow up',
    text: 'Hi',
    channel: 'whatsapp',
    status: 'scheduled',
  });

  const previewRun = await migrateLegacyReminderRules({ dryRun: true });
  assert.equal(previewRun.migrated, 54);
  assert.equal(previewRun.disabledLegacy, 1);

  const firstRun = await migrateLegacyReminderRules();
  assert.equal(firstRun.migrated, 54);
  assert.equal(firstRun.disabledLegacy, 1);
  assert.equal(firstRun.cancelledRuns, 1);
  const secondRun = await migrateLegacyReminderRules();
  assert.equal(secondRun.migrated, 0);
  assert.equal(secondRun.skipped, 54);
  assert.equal(secondRun.disabledLegacy, 0);

  const [disabledLegacyDoc, cancelledLegacyRun] = await Promise.all([
    LegacyRule.findById(legacyBroadcast._id).lean(),
    Run.findById(pendingLegacyRun._id).lean(),
  ]);
  assert.equal(disabledLegacyDoc.enabled, false);
  assert.equal(cancelledLegacyRun.status, 'cancelled');

  const migratedBroadcast = await Rule.findOne({ migratedFrom: String(legacyBroadcast._id) }).lean();
  assert.equal(migratedBroadcast.action, 'broadcast.sent');
  assert.equal(migratedBroadcast.origin, 'migrated');
  assert.equal(migratedBroadcast.enabled, true);

  const lead = await Lead.create({ name: 'Broadcast Lead', phone: '9876500011', status: 'Inquiry' });
  await require('../helpers/actionEvents').broadcastSent(new mongoose.Types.ObjectId(), lead._id);
  await worker.processEvents();
  const run = await Run.findOne({ ruleId: migratedBroadcast._id, leadId: lead._id }).lean();
  assert.ok(run, 'broadcast.sent run planned');
  assert.equal((await worker.stillValid(run)).ok, true);

  await Lead.updateOne({ _id: lead._id }, { $set: { convertedToUserId: customer._id } });
  const afterConvert = await worker.stillValid(run);
  assert.equal(afterConvert.ok, false);

  await LegacyRule.deleteMany({ _id: { $in: [legacyMonthly._id, legacyBroadcast._id] } });
});

test('cleanupActionRules previews and removes exact duplicates and links unpaired customer/admin rules', async () => {
  const { cleanupActionRules } = require('../helpers/migrateLegacyReminderRules');
  const actionId = 'A99';
  const base = {
    name: 'Cleanup test rule',
    actionId,
    action: 'test.cleanup',
    kind: 'template',
    condition: 'anytime',
    scope: { kind: 'all', packageSlug: '' },
    repeat: { times: 0 },
    stopOn: [],
    enabled: false,
    createdBy: admin._id,
  };
  const now = new Date();
  const [dupOld, dupNew, cust, adm] = await Rule.create([
    { ...base, audience: 'customer', steps: [{ channel: 'whatsapp', text: 'Dup msg' }], createdAt: new Date(now.getTime() - 10000), updatedAt: new Date(now.getTime() - 10000) },
    { ...base, audience: 'customer', steps: [{ channel: 'whatsapp', text: 'Dup msg' }], createdAt: new Date(now.getTime() - 5000), updatedAt: new Date(now.getTime() - 5000) },
    { ...base, actionId: 'A98', action: 'test.cleanup.pair', audience: 'customer', steps: [{ channel: 'whatsapp', text: 'Pair cust' }], createdAt: now, updatedAt: now },
    { ...base, actionId: 'A98', action: 'test.cleanup.pair', audience: 'admin', steps: [{ channel: 'whatsapp', text: 'Pair admin' }], createdAt: new Date(now.getTime() + 1000), updatedAt: new Date(now.getTime() + 1000) },
  ]);

  const preview = await cleanupActionRules({ dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.duplicatesRemoved, 1);
  assert.equal(preview.pairsLinked, 1);
  assert.equal(await Rule.countDocuments({ _id: { $in: [dupOld._id, dupNew._id, cust._id, adm._id] } }), 4);

  const applied = await cleanupActionRules({ dryRun: false });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.duplicatesRemoved, 1);
  assert.equal(applied.pairsLinked, 1);

  assert.equal(await Rule.findById(dupOld._id), null);
  assert.ok(await Rule.findById(dupNew._id));
  const [updatedCust, updatedAdm] = await Promise.all([Rule.findById(cust._id), Rule.findById(adm._id)]);
  assert.ok(updatedCust.pairId);
  assert.equal(updatedCust.pairId, updatedAdm.pairId);

  await Rule.deleteMany({ _id: { $in: [dupNew._id, cust._id, adm._id] } });
});

test('repeat supports perDay (1-4x/day) and up to 60 total sends', () => {
  const { cleanRule } = require('../helpers/actionRules');
  const { planRuns } = require('../helpers/actionRuleWorker');

  const cleaned = cleanRule({
    kind: 'reminder',
    action: 'invoice.created',
    audience: 'customer',
    steps: [{ timingRef: 'on_due', days: 0, channel: 'whatsapp', text: 'Due today' }],
    repeat: { times: 3, everyDays: 2, perDay: 2 },
    stopOn: ['payment.received'],
  });
  assert.deepEqual(cleaned.repeat, { everyDays: 2, times: 3, perDay: 2 });

  const due = new Date('2026-12-01T09:00:00.000Z');
  const runs = planRuns({ _id: 'r1', revision: 1, ...cleaned }, { action: 'invoice.created', key: 'k1', entityId: 'e1', occurredAt: due, matchKeys: [] }, due);
  assert.equal(runs.length, 7); // 1 initial + 3 * 2 repeats
  assert.equal(runs[1].dueAt.toISOString(), '2026-12-03T09:00:00.000Z');
  assert.equal(runs[2].dueAt.toISOString(), '2026-12-03T21:00:00.000Z');

  assert.throws(() => cleanRule({
    kind: 'reminder',
    action: 'invoice.created',
    audience: 'customer',
    steps: [{ timingRef: 'on_due', days: 0, channel: 'whatsapp', text: 'Due' }],
    repeat: { times: 20, everyDays: 1, perDay: 4 },
    stopOn: ['payment.received'],
  }), /At most 60 messages/);
});

test('dispatchRun populates legacy {{package}}, {{planLink}}, and paid {{amount}} for payment.received', async () => {
  const Order = require('../models/orderProductModel');
  const prevFrontend = process.env.FORNTEND_URL;
  const prevWebsite = process.env.PORTFOLIO_WEBSITE_URL;
  process.env.FORNTEND_URL = 'https://portal.example.com';
  process.env.PORTFOLIO_WEBSITE_URL = 'https://example.com';
  const originalSendSystemMail = emailController.sendSystemMail;
  const captured = [];
  emailController.sendSystemMail = async (_type, mail) => {
    captured.push(mail);
    return 'sent';
  };
  try {
    const order = await Order.create({
      userId: customer._id,
      price: 1999,
      totalAmount: 1999,
      isServicePlan: true,
      salesPackage: { packageName: 'Growth Pack', packageSlug: 'growth-pack' },
      orderItems: [{ name: 'Growth Pack', price: 1999, quantity: 1 }],
    });
    const invoice = await Invoice.create({
      userId: customer._id,
      orderId: order._id,
      invoiceNumber: 'INV-TEST-1999',
      invoiceType: 'plan_renewal',
      amount: 1999,
      amountPaid: 1999,
      status: 'paid',
      dueDate: new Date('2026-12-01T00:00:00.000Z'),
    });
    const rule = await Rule.create({
      name: 'Paid ack',
      kind: 'template',
      action: 'payment.received',
      audience: 'customer',
      condition: 'anytime',
      scope: { kind: 'all', packageSlug: '' },
      steps: [{ timingRef: 'after_action', days: 0, afterDays: 0, channel: 'whatsapp', subject: '', text: 'Paid {{amount}} for {{package}} {{planLink}} {{packageLink}}' }],
      repeat: { times: 0, perDay: 1 },
      stopOn: [],
      control: 'auto',
      enabled: true,
      createdBy: admin._id,
    });
    const run = await Run.create({
      ruleId: rule._id,
      ruleRevision: 1,
      source: 'action',
      action: 'payment.received',
      audience: 'customer',
      occurrenceKey: `test-paid:${invoice._id}`,
      step: 0,
      entityId: invoice._id,
      clientId: customer._id,
      dueAt: new Date(Date.now() - 1000),
      subject: 'Paid',
      text: 'Paid {{amount}} for {{package}} {{planLink}} {{packageLink}}',
      channel: 'whatsapp',
      status: 'scheduled',
    });
    const res = await worker.dispatchRun(run._id);
    assert.equal(res, 'sent');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].values.amount, '₹1,999');
    assert.equal(captured[0].values.package, 'Growth Pack');
    assert.ok(captured[0].values.planLink.includes(`/plan-details/${order._id}`));
    assert.ok(captured[0].values.packageLink.includes('/package/growth-pack'));
  } finally {
    emailController.sendSystemMail = originalSendSystemMail;
    process.env.FORNTEND_URL = prevFrontend;
    process.env.PORTFOLIO_WEBSITE_URL = prevWebsite;
  }
});

test('dispatchRun normalizes single-brace {name} inside doAlso add_lead_note', async () => {
  const Lead = require('../models/leadModel');
  const lead = await Lead.create({ phone: '+919811199900', status: 'Inquiry', source: 'WhatsApp ad', name: 'Meera' });
  const rule = await Rule.create({
    name: 'Ad note test',
    kind: 'template',
    action: 'whatsapp.ad_received',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'all', packageSlug: '' },
    steps: [{ timingRef: 'after_action', days: 0, afterDays: 0, channel: 'whatsapp', subject: '', text: 'Hi {name}' }],
    repeat: { times: 0, perDay: 1 },
    stopOn: [],
    doAlso: [{ type: 'add_lead_note', note: 'Auto-replied to {name}' }],
    control: 'auto',
    enabled: true,
    createdBy: admin._id,
  });
  const run = await Run.create({
    ruleId: rule._id,
    ruleRevision: 1,
    source: 'action',
    action: 'whatsapp.ad_received',
    audience: 'customer',
    occurrenceKey: `test-note:${lead._id}`,
    step: 0,
    entityId: new mongoose.Types.ObjectId(),
    leadId: lead._id,
    dueAt: new Date(Date.now() - 1000),
    subject: 'Hi',
    text: 'Hi {name}',
    channel: 'whatsapp',
    doAlso: [{ type: 'add_lead_note', note: 'Auto-replied to {name}' }],
    status: 'scheduled',
  });
  const originalSendSystemMail = emailController.sendSystemMail;
  emailController.sendSystemMail = async () => 'sent';
  try {
    const res = await worker.dispatchRun(run._id);
    assert.equal(res, 'sent');
    const updatedLead = await Lead.findById(lead._id).lean();
    assert.equal(updatedLead.followUps.at(-1).note, 'Auto-replied to Meera');
  } finally {
    emailController.sendSystemMail = originalSendSystemMail;
  }
});

test('communicationActions.list() loads EmailPolicy modes without error and marks off/customer-triggered templates accurately', async () => {
  const { EmailPolicy } = require('../models/emailControlModel');
  const communicationActions = require('../helpers/communicationActions');

  // By default: plan.started (system) is auto/active; plan.payment.submitted (customer-triggered) is off/inactive until turned on.
  const initial = await communicationActions.list();
  const a105Before = initial.actions.find(a => a.id === 'A105');
  assert.ok(a105Before);
  const planStartedBefore = a105Before.builtIn.templates.find(t => t.event === 'plan.started');
  const paymentSubmittedBefore = a105Before.builtIn.templates.find(t => t.event === 'plan.payment.submitted');
  assert.equal(planStartedBefore.mode, 'auto');
  assert.equal(planStartedBefore.active, true);
  assert.equal(paymentSubmittedBefore.mode, 'off');
  assert.equal(paymentSubmittedBefore.active, false);

  // Turn plan.started off and plan.payment.submitted auto in EmailPolicy
  await EmailPolicy.findOneAndUpdate({ event: 'plan.started' }, { $set: { mode: 'off' } }, { upsert: true });
  await EmailPolicy.findOneAndUpdate({ event: 'plan.payment.submitted' }, { $set: { mode: 'auto' } }, { upsert: true });

  const after = await communicationActions.list();
  const a105After = after.actions.find(a => a.id === 'A105');
  const planStartedAfter = a105After.builtIn.templates.find(t => t.event === 'plan.started');
  const paymentSubmittedAfter = a105After.builtIn.templates.find(t => t.event === 'plan.payment.submitted');
  assert.equal(planStartedAfter.mode, 'off');
  assert.equal(planStartedAfter.active, false);
  assert.equal(paymentSubmittedAfter.mode, 'auto');
  assert.equal(paymentSubmittedAfter.active, true);

  await EmailPolicy.deleteMany({ event: { $in: ['plan.started', 'plan.payment.submitted'] } });
});

test('hours timing unit works for after_action and before_due (B35 reservation countdown)', () => {
  const { cleanRule } = require('../helpers/actionRules');
  const { planRuns } = require('../helpers/actionRuleWorker');

  const cleaned = cleanRule({
    kind: 'reminder',
    action: 'reservation.created',
    audience: 'customer',
    steps: [
      { timingRef: 'after_action', unit: 'hours', hours: 24, channel: 'whatsapp', text: '24h passed' },
      { timingRef: 'before_due', unit: 'hours', hours: 6, channel: 'whatsapp', text: '6h left' },
      { timingRef: 'before_due', unit: 'hours', hours: 1, channel: 'whatsapp', text: '1h left' },
    ],
    repeat: { times: 0 },
    stopOn: ['project.created', 'reservation.expired'],
  });
  assert.equal(cleaned.steps[0].unit, 'hours');
  assert.equal(cleaned.steps[0].hours, 24);

  const reservedAt = new Date('2026-12-01T10:00:00.000Z');
  const deadline = new Date('2026-12-04T10:00:00.000Z');
  const runs = planRuns({ _id: 'r_hours', revision: 1, ...cleaned }, { action: 'reservation.created', key: 'k_res', entityId: 'res1', occurredAt: reservedAt, matchKeys: [] }, deadline);
  assert.equal(runs.length, 3);
  assert.equal(runs[0].dueAt.toISOString(), '2026-12-02T10:00:00.000Z');
  assert.equal(runs[1].dueAt.toISOString(), '2026-12-04T04:00:00.000Z');
  assert.equal(runs[2].dueAt.toISOString(), '2026-12-04T09:00:00.000Z');
});

test('offer_payment scope matches offer orders and plans runs from saved paymentPolicy.reminderOffsets', () => {
  const { cleanRule } = require('../helpers/actionRules');
  const { planRuns, ruleMatchesContext } = require('../helpers/actionRuleWorker');

  const cleaned = cleanRule({
    kind: 'reminder',
    action: 'invoice.created',
    audience: 'customer',
    condition: 'unpaid',
    scope: { kind: 'offer_payment' },
    steps: [{ timingRef: 'before_due', unit: 'days', days: 1, channel: 'email', subject: 'Offer due', text: 'Pay {{amount}}' }],
    repeat: { times: 0 },
    stopOn: ['payment.received'],
  });
  assert.equal(cleaned.scope.kind, 'offer_payment');
  assert.equal(ruleMatchesContext(cleaned, { isPaid: false, isOfferPayment: false }), false);
  assert.equal(ruleMatchesContext(cleaned, { isPaid: false, isOfferPayment: true }), true);

  const due = new Date('2026-12-10T00:00:00.000Z');
  const runs = planRuns(
    { _id: 'r_offer', revision: 1, ...cleaned },
    { action: 'invoice.created', key: 'k_inv', entityId: 'inv1', occurredAt: new Date('2026-12-01T00:00:00.000Z'), matchKeys: [] },
    due,
    { isOfferPayment: true, offerOffsets: [-3, 0, 2] },
  );
  assert.equal(runs.length, 3);
  assert.equal(runs[0].dueAt.toISOString(), '2026-12-07T00:00:00.000Z');
  assert.equal(runs[1].dueAt.toISOString(), '2026-12-10T00:00:00.000Z');
  assert.equal(runs[2].dueAt.toISOString(), '2026-12-12T00:00:00.000Z');
});

test('B37/B39 start request signals and built-in reminder seeds migrate cleanly without Built-in (Old) reminders', async () => {
  const { migrateLegacyReminderRules } = require('../helpers/migrateLegacyReminderRules');
  const communicationActions = require('../helpers/communicationActions');

  const res = await migrateLegacyReminderRules({ dryRun: false, actorId: admin._id });
  assert.ok(res.migrated >= 5);

  const migratedB37 = await Rule.findOne({ migratedFrom: 'builtin:B37' }).lean();
  const migratedB39 = await Rule.findOne({ migratedFrom: 'builtin:B39' }).lean();
  assert.equal(migratedB37.origin, 'migrated');
  assert.equal(migratedB37.audience, 'admin');
  assert.equal(migratedB39.origin, 'migrated');
  assert.equal(migratedB39.actionId, 'B39');

  const list = await communicationActions.list();
  const b39 = list.actions.find(a => a.id === 'B39');
  const b35 = list.actions.find(a => a.id === 'B35');
  assert.equal(b39.builtIn.reminders.length, 0);
  assert.equal(b35.builtIn.reminders.length, 0);
  assert.ok(b39.rules.some(r => r.origin === 'migrated'));
});

test('Batch T1 templates migrate with 1 shared ActionRule across A13/A26/A82 and hide Built-in (Old) only when migrated', async () => {
  const { migrateLegacyReminderRules } = require('../helpers/migrateLegacyReminderRules');
  const communicationActions = require('../helpers/communicationActions');
  await migrateLegacyReminderRules({ dryRun: false, actorId: admin._id });
  const list = await communicationActions.list();
  const a58 = list.actions.find(a => a.id === 'A58');
  const a13 = list.actions.find(a => a.id === 'A13');
  const a26 = list.actions.find(a => a.id === 'A26');
  const a82 = list.actions.find(a => a.id === 'A82');
  const a44 = list.actions.find(a => a.id === 'A44');

  // Migrated Batch T1 templates show as ActionRules with origin=migrated and no Built-in (Old) duplicate
  assert.equal(a58.builtIn.templates.length, 0);
  assert.ok(a58.rules.some(r => r.migratedFrom === 'template:lead.created' && r.origin === 'migrated'));
  assert.equal(a13.builtIn.templates.length, 0);
  assert.equal(a26.builtIn.templates.length, 0);
  assert.equal(a82.builtIn.templates.length, 0);
  assert.ok(a26.rules.some(r => r.migratedFrom === 'template:sendUpdateRequestNotification'));
  assert.ok(a82.rules.some(r => r.migratedFrom === 'template:sendUserConfirmation'));

  // All active-flow templates (including A44) are now migrated to ActionRules with origin=migrated
  assert.equal(a44.builtIn.templates.length, 0);
  assert.ok(a44.rules.some(r => r.migratedFrom === 'template:sendProjectCancellationEmail' && r.origin === 'migrated'));
});

test('enrollPendingInvoices previews and idempotently enrolls open unpaid invoices without bursting', async () => {
  const { createRule } = require('../helpers/actionRules');
  const { enrollPendingInvoices } = require('../helpers/actionRuleWorker');

  const oldDue = new Date(Date.now() - 5 * 86400000);
  const inv = await Invoice.create({
    userId: customer._id,
    orderId: new mongoose.Types.ObjectId(),
    invoiceNumber: 'INV-OLD-PENDING-1',
    invoiceType: 'project',
    amount: 4999,
    amountPaid: 0,
    dueDate: oldDue,
    status: 'unpaid',
    createdAt: oldDue,
  });

  const rule = await createRule({
    kind: 'reminder',
    action: 'invoice.created',
    actionId: 'A104',
    audience: 'customer',
    condition: 'unpaid',
    scope: { kind: 'all' },
    steps: [
      { timingRef: 'before_due', unit: 'days', days: 3, channel: 'whatsapp', text: '3d before' },
      { timingRef: 'on_due', unit: 'days', days: 0, channel: 'whatsapp', text: 'Due today' },
    ],
    repeat: { times: 0 },
    stopOn: ['payment.received'],
    control: 'auto',
    enabled: true,
  }, admin._id);

  const preview = await enrollPendingInvoices(rule._id, { dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.count, 1);
  assert.equal(preview.enrolled, 0);
  assert.equal(preview.samples[0].amount, 4999);

  const applied = await enrollPendingInvoices(rule._id, { dryRun: false });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.enrolled, 1);
  assert.equal(await Run.countDocuments({ ruleId: rule._id, occurrenceKey: `invoice.created:${inv._id}` }), 2);

  const second = await enrollPendingInvoices(rule._id, { dryRun: true });
  assert.equal(second.count, 0);
});

test('planProjectedMonthlyRuns plans due reminders for scope "all" and backdated packages started after activation', async () => {
  const Order = require('../models/orderProductModel');
  const rule = await createRule({
    kind: 'reminder',
    action: 'plan.started',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'all' },
    steps: [
      { timingRef: 'before_due', unit: 'days', days: 3, channel: 'whatsapp', text: '3d before due' },
      { timingRef: 'on_due', unit: 'days', days: 0, channel: 'whatsapp', text: 'Due today' },
    ],
    repeat: { times: 0 },
    stopOn: ['payment.received'],
    control: 'auto',
    enabled: true,
  }, admin._id);

  // Backdated package started just now (after rule.activatedAt), whose next due date is in 2 days
  // (so 3d before_due falls 1 day before activatedAt, yet should still be planned).
  const nextDue = new Date(Date.now() + 2 * DAY);
  const backdatedOrder = await Order.create({
    userId: customer._id,
    totalAmount: 1999,
    price: 1999,
    isServicePlan: true,
    servicePlanStatus: 'active',
    serviceCyclePrice: 1999,
    serviceBillingCycleMonths: 1,
    serviceBillingTenureMonths: 3,
    serviceTotalCycles: 3,
    serviceCurrentCycleNumber: 1,
    serviceNextBillingDate: nextDue,
    serviceStartNotifiedAt: new Date(Date.now() + 1000),
    salesPackage: { package: { id: 'growth-pack', name: 'Growth Pack' }, packageSlug: 'growth-pack' },
    orderItems: [{ name: 'Growth Pack', quantity: 1, originalPrice: 1999, finalPrice: 1999 }],
    createdAt: new Date(Date.now() - 28 * DAY),
  });

  const planned = await worker.planProjectedMonthlyRuns();
  assert.ok(planned >= 2);
  const runs = await Run.find({ ruleId: rule._id, entityId: backdatedOrder._id }).sort({ step: 1 }).lean();
  assert.equal(runs.length, 2);
  assert.equal(runs[0].occurrenceKey, `projected:${backdatedOrder._id}:2`);
});

test('communicationActions.list() returns kaam-based triggers with origins and shared rules', async () => {
  const communicationActions = require('../helpers/communicationActions');
  await createRule({
    kind: 'template',
    action: 'plan.started',
    actionId: '',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'all' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', text: 'Welcome!' }],
    repeat: { times: 0 },
    stopOn: [],
    control: 'auto',
    enabled: true,
  }, admin._id);

  const result = await communicationActions.list();
  assert.ok(Array.isArray(result.triggers) && result.triggers.length > 0);
  const planStartedTrigger = result.triggers.find(t => t.triggerKey === 'plan.started');
  assert.ok(planStartedTrigger);
  assert.ok(planStartedTrigger.origins.some(o => o.id === 'A29' && o.surface === 'Admin'));
  assert.ok(planStartedTrigger.origins.some(o => o.id === 'A105' && o.surface === 'Client'));
  assert.equal(planStartedTrigger.rules.length, 1);
});

test('purpose, originFilter, specific package.id matching, and upload_pending + upload.completed stop', async () => {
  const Order = require('../models/orderProductModel');
  const UpdateRequest = require('../models/updateRequestModel');
  const { packagePurchased, uploadCompleted } = require('../helpers/actionEvents');

  const rule = await createRule({
    purpose: 'One-time Data Upload Pending',
    kind: 'reminder',
    action: 'package.purchased',
    originFilter: ['Client'],
    audience: 'customer',
    condition: 'upload_pending',
    scope: { kind: 'package', packageSlug: 'starter-pack' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 1, channel: 'whatsapp', text: 'Please upload your data for {{package}}' }],
    repeat: { times: 2, everyDays: 2, perDay: 1 },
    stopOn: ['upload.completed'],
    control: 'auto',
    enabled: true,
  }, admin._id);

  assert.ok(rule.name.startsWith('One-time Data Upload Pending'));

  // Order with nested salesPackage.package.id (as saved by packagePurchase)
  const order = await Order.create({
    userId: customer._id,
    totalAmount: 999,
    price: 999,
    salesPackage: { package: { id: 'starter-pack', name: 'Starter Pack' } },
    orderItems: [{ name: 'Starter Pack', quantity: 1, originalPrice: 999, finalPrice: 999 }],
  });

  await packagePurchased(order);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: rule._id, entityId: order._id, status: 'scheduled' }), 3);

  // Client uploads data -> upload.completed cancels scheduled runs
  const upload = await UpdateRequest.create({ userId: customer._id, updatePlanId: order._id, title: 'My files' });
  await uploadCompleted(upload);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: rule._id, entityId: order._id, status: 'cancelled' }), 3);
});

test('100% catalog mapping (179 actions in 7 folders) + dynamic installment_due, minProgress & maxRemainingLimit', async () => {
  const communicationActions = require('../helpers/communicationActions');
  const Order = require('../models/orderProductModel');
  const { projectStepUpdated, planStarted } = require('../helpers/actionEvents');

  const result = await communicationActions.list();
  assert.equal(result.folders.length, 6);
  assert.ok(Array.isArray(result.stopChoices) && result.stopChoices.length >= 10);
  // Every single catalog action (179/179) is mapped to a Work Group
  const unmapped = result.actions.filter(a => !a.triggerKey);
  assert.equal(unmapped.length, 0);

  // 1. Dynamic installment_due + minProgress: 30%
  const instRule = await createRule({
    purpose: 'Installment Milestone Alert',
    kind: 'reminder',
    action: 'project.step_updated',
    audience: 'customer',
    condition: 'installment_due',
    minProgress: 30,
    scope: { kind: 'all' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', text: 'Progress {{progress}} reached, pay {{amount}}' }],
    repeat: { times: 0 },
    stopOn: ['payment.received'],
    control: 'auto',
    enabled: true,
  }, admin._id);

  const partialOrder = await Order.create({
    userId: customer._id,
    totalAmount: 10000,
    price: 10000,
    isWebsiteProject: true,
    isPartialPayment: true,
    currentInstallment: 2,
    projectProgress: 20,
    installments: [
      { installmentNumber: 1, percentage: 30, amount: 3000, paid: true, progressThreshold: 0 },
      { installmentNumber: 2, percentage: 30, amount: 3000, paid: false, progressThreshold: 30 },
      { installmentNumber: 3, percentage: 40, amount: 4000, paid: false, progressThreshold: 60 },
    ],
    orderItems: [{ name: 'Custom Site', quantity: 1, originalPrice: 10000, finalPrice: 10000 }],
  });

  // At 20% progress, installment #2 (threshold 30%) is not due yet
  await projectStepUpdated(partialOrder, 'node-20');
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: instRule._id, entityId: partialOrder._id }), 0);

  // At 30% progress, installment #2 becomes due -> plans run
  partialOrder.projectProgress = 30;
  await partialOrder.save();
  await projectStepUpdated(partialOrder, 'node-30');
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: instRule._id, entityId: partialOrder._id, status: 'scheduled' }), 1);

  // 2. Dynamic maxRemainingLimit <= 2
  const limitRule = await createRule({
    purpose: 'Low Upload Limit Alert',
    kind: 'template',
    action: 'plan.started',
    audience: 'customer',
    condition: 'anytime',
    maxRemainingLimit: 2,
    scope: { kind: 'all' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', text: 'Only {{remainingLimit}} uploads left' }],
    repeat: { times: 0 },
    stopOn: [],
    control: 'auto',
    enabled: true,
  }, admin._id);

  const highLimitOrder = await Order.create({
    userId: customer._id,
    totalAmount: 4999,
    price: 4999,
    isServicePlan: true,
    currentMonthUpdatesLimit: 10,
    currentMonthUpdatesRemaining: 5,
    orderItems: [{ name: 'Monthly Plan', quantity: 1, originalPrice: 4999, finalPrice: 4999 }],
  });
  await planStarted(highLimitOrder);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: limitRule._id, entityId: highLimitOrder._id }), 0);

  const lowLimitOrder = await Order.create({
    userId: customer._id,
    totalAmount: 4999,
    price: 4999,
    isServicePlan: true,
    currentMonthUpdatesLimit: 10,
    currentMonthUpdatesRemaining: 2,
    orderItems: [{ name: 'Monthly Plan', quantity: 1, originalPrice: 4999, finalPrice: 4999 }],
  });
  await planStarted(lowLimitOrder);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: limitRule._id, entityId: lowLimitOrder._id, status: 'scheduled' }), 1);
});

test('Admin Review mode migrated template stages synchronous EmailDraft for instant popup and avoids worker duplicate', async () => {
  const { requestMiddleware, queueMail } = require('../helpers/emailController');
  const { projectCancelled } = require('../helpers/actionEvents');
  const Order = require('../models/orderProductModel');

  const reviewRule = await Rule.create({
    name: 'Project cancelled — review popup',
    kind: 'template',
    action: 'project.cancelled',
    audience: 'customer',
    condition: 'anytime',
    scope: { kind: 'all' },
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'both', subject: 'Custom Cancel Subject {{name}}', text: 'Custom cancel body for {{name}}' }],
    repeat: { times: 0 },
    stopOn: [],
    control: 'review',
    enabled: true,
    activatedAt: new Date(Date.now() - 5000),
    origin: 'migrated',
    migratedFrom: 'template:sendProjectCancellationEmail',
    createdBy: admin._id,
  });

  const cancelledOrder = await Order.create({
    userId: customer._id,
    totalAmount: 2500,
    price: 2500,
    orderItems: [{ name: 'Test Project', quantity: 1, originalPrice: 2500, finalPrice: 2500 }],
  });

  let responsePayload = null;
  await new Promise(resolve => {
    const req = {
      method: 'POST',
      originalUrl: `/api/admin/projects/${cancelledOrder._id}/cancel`,
      userId: admin._id,
      params: { orderId: String(cancelledOrder._id) },
      body: {},
    };
    const res = {
      statusCode: 200,
      headersSent: false,
      on() {},
      once() {},
      json(payload) {
        responsePayload = payload;
        resolve();
        return this;
      },
    };
    requestMiddleware(req, res, async () => {
      await queueMail('sendProjectCancellationEmail', {
        to: [customer.email],
        phone: customer.phone,
        subject: 'Old Subject',
        text: 'Old Text',
        values: { name: customer.name },
      });
      await projectCancelled(cancelledOrder);
      res.json({ success: true });
    });
  });

  // 1. Response includes emailDraftIds + awaiting-review so the Admin Popup opens immediately!
  assert.equal(responsePayload.emailStatus, 'awaiting-review');
  assert.equal(responsePayload.emailDraftIds.length, 1);

  // 2. Worker processes the event and skips creating a duplicate background run for the already-staged review template
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: reviewRule._id, entityId: cancelledOrder._id }), 0);
});

test('Phase 3 trails-only default: legacy trailId:null rules stay isolated while new CommunicationTrail rules fire', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const { createTrail } = require('../helpers/communicationTrails');
  const legacyRule = await activeRule({
    action: 'invoice.created',
    control: 'auto',
    stopOn: ['payment.received'],
    steps: [{ afterDays: 0, channel: 'whatsapp', text: 'Legacy should not fire' }],
  });
  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: '', text: 'New trail instant msg' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);
  const inv = await invoice();
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(await Run.countDocuments({ ruleId: legacyRule._id }), 0);
  const trailRules = await Rule.find({ trailId: trail._id }).lean();
  assert.equal(trailRules.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.text, 'New trail instant msg');
  assert.equal(await worker.hasActiveActionRule('invoice.created'), true);
});

test('Phase 3 admin multi-number WhatsApp + reminder.automated ignores stale EmailPolicy mode:off', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const prevWa = process.env.ENABLE_WHATSAPP;
  process.env.ENABLE_WHATSAPP = 'true';
  try {
    const { EmailPolicy } = require('../models/emailControlModel');
    const { availability } = require('../helpers/reviewDelivery');
    const { createTrail } = require('../helpers/communicationTrails');

    await EmailPolicy.create({ event: 'reminder.automated', mode: 'off', channel: 'whatsapp' });
    await User.updateOne({ _id: admin._id }, {
      $set: { adminContact: { email: 'ops@example.test', whatsappNumbers: ['9876543211', '9876543212'] } },
    });

    const rendered = await emailController.applyDefault('reminder.automated', {
      reviewed: true, to: ['ops@example.test'], subject: 'Admin alert', text: 'Hello admin',
    }, {});
    assert.ok(rendered && rendered.text === 'Hello admin');

    const trail = await createTrail({
      triggers: ['invoice.created'],
      scope: 'all',
      instant: {
        audience: 'admin',
        client: { channel: 'whatsapp', subject: '', text: '' },
        admin: { channel: 'whatsapp', subject: '', text: 'Admin instant alert' },
      },
      reminders: [],
    }, admin._id);
    const trailRule = await Rule.findOne({ trailId: trail._id }).lean();
    const run = await Run.create({
      ruleId: trailRule._id,
      ruleRevision: trailRule.revision,
      source: 'action',
      action: 'invoice.created',
      audience: 'admin',
      occurrenceKey: `test-admin-wa:${Date.now()}`,
      step: 0,
      entityId: (await invoice())._id,
      clientId: customer._id,
      dueAt: new Date(),
      channel: 'whatsapp',
      subject: 'Admin alert',
      text: 'Admin instant alert',
      status: 'scheduled',
    });

    const avail = await availability({ event: 'reminder.automated', to: ['ops@example.test'], reminderRunId: run._id });
    assert.equal(avail.choices.find(c => c.id === 'whatsapp')?.enabled, true);
    const phones = avail.recipients.map(r => r.phone).sort();
    assert.deepEqual(phones, ['919876543211', '919876543212']);

    for (const phone of phones) {
      const check = await worker.actionEligibility(run, { phone });
      assert.equal(check.allowed, true);
    }
  } finally {
    if (prevWa === undefined) delete process.env.ENABLE_WHATSAPP;
    else process.env.ENABLE_WHATSAPP = prevWa;
  }
});

test('3-stage SSOT trail loop: Template 1 -> Reminder 1 -> Stop(UPI) -> Template 2 -> Reminder 2 -> Stop(Paid) -> Template 3', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { orderUpiPending } = require('../helpers/actionEvents');

  await User.updateOne({ _id: admin._id }, { $set: { adminContact: { email: admin.email, whatsappNumbers: ['9876543211'] } } });
  const order = await Order.create({ userId: customer._id, price: 2500, orderItems: [{ name: 'Starter Site', qty: 1, price: 2500 }] });

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Bill ready', text: 'Stage 1 Template: Bill ready' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [{
      id: 1,
      startTrigger: '__main__',
      audience: 'client',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [{ amount: 3, unit: 'days', pos: 'before', channel: 'email', subject: 'Pay soon', text: 'Stage 1 Reminder' }],
      adminSteps: [],
      repeatMode: 'off',
      countDaysFrom: 'due_date',
      condition: 'unpaid',
      stopOn: ['order.upi_pending'],
      stopChains: {
        'order.upi_pending': {
          instant: {
            audience: 'admin',
            client: { channel: 'whatsapp', subject: '', text: '' },
            admin: { channel: 'email', subject: 'UPI submitted', text: 'Stage 2 Template: Review UPI' },
          },
          reminders: [{
            id: 2,
            startTrigger: '__main__',
            audience: 'admin',
            clientMode: 'separate',
            adminMode: 'separate',
            clientSteps: [],
            adminSteps: [{ amount: 2, unit: 'hours', pos: 'after', channel: 'email', subject: 'Approve UPI', text: 'Stage 2 Reminder' }],
            repeatMode: 'off',
            countDaysFrom: 'trigger_date',
            condition: 'any',
            stopOn: ['payment.received'],
            stopChains: {
              'payment.received': {
                instant: {
                  audience: 'client',
                  client: { channel: 'email', subject: 'Paid', text: 'Stage 3 Template: Payment approved' },
                  admin: { channel: 'whatsapp', subject: '', text: '' },
                },
                reminders: [],
              },
            },
          }],
        },
      },
    }],
  }, admin._id);

  const rules = await Rule.find({ trailId: trail._id }).lean();
  assert.equal(rules.length, 5);

  const due = new Date(Date.now() + 10 * DAY);
  const bill = await invoice({ orderId: order._id, dueDate: due });
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.text, 'Stage 1 Template: Bill ready');
  const stage1RemRule = rules.find(r => r.action === 'invoice.created' && r.kind === 'reminder');
  assert.equal(await Run.countDocuments({ ruleId: stage1RemRule._id, status: 'scheduled' }), 1);

  // Stop 1: Client submits UPI -> cancels Stage 1 Reminder, sends Stage 2 Template, schedules Stage 2 Reminder
  await orderUpiPending(order, { txId: new mongoose.Types.ObjectId() });
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(await Run.countDocuments({ ruleId: stage1RemRule._id, status: 'cancelled' }), 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mail.text, 'Stage 2 Template: Review UPI');
  const stage2RemRule = rules.find(r => r.action === 'order.upi_pending' && r.kind === 'reminder');
  assert.equal(await Run.countDocuments({ ruleId: stage2RemRule._id, status: 'scheduled' }), 1);

  // Stop 2: Admin approves payment -> cancels Stage 2 Reminder, sends Stage 3 Template
  await markProjectInvoicePaid({ invoice: bill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(await Run.countDocuments({ ruleId: stage2RemRule._id, status: 'cancelled' }), 1);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].mail.text, 'Stage 3 Template: Payment approved');
});

test('Linear stages[] + supportsScope: monthly trail fires on monthly payment.received & upload.completed, ignores one-time', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const UpdateRequest = require('../models/updateRequestModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { uploadCompleted } = require('../helpers/actionEvents');

  const monthlyOrder = await Order.create({
    userId: customer._id,
    price: 1999,
    isServicePlan: true,
    salesPackage: { packageSlug: 'monthly-pack', packageName: 'Monthly Pack', months: 1 },
    orderItems: [{ name: 'Monthly Pack', qty: 1, price: 1999 }],
  });
  const onetimeOrder = await Order.create({
    userId: customer._id,
    price: 4999,
    isServicePlan: false,
    orderItems: [{ name: 'One-Time Site', qty: 1, price: 4999 }],
  });

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'monthly',
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Monthly bill', text: 'Monthly S1 Template' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [{
      id: 1,
      startTrigger: '__main__',
      audience: 'client',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [{ amount: 3, unit: 'days', pos: 'before', channel: 'email', subject: 'Pay monthly', text: 'Monthly S1 Rem' }],
      adminSteps: [],
      repeatMode: 'off',
      countDaysFrom: 'due_date',
      condition: 'unpaid',
      stopOn: ['payment.received'],
    }],
    stages: [
      {
        id: 2,
        trigger: 'payment.received',
        instant: {
          audience: 'client',
          client: { channel: 'email', subject: 'Monthly paid', text: 'Monthly S2 Paid Template' },
          admin: { channel: 'whatsapp', subject: '', text: '' },
        },
        reminder: null,
      },
      {
        id: 3,
        trigger: 'upload.completed',
        instant: {
          audience: 'client',
          client: { channel: 'email', subject: 'Upload done', text: 'Monthly S3 Upload Template' },
          admin: { channel: 'whatsapp', subject: '', text: '' },
        },
        reminder: null,
      },
    ],
  }, admin._id);

  assert.equal(await Rule.countDocuments({ trailId: trail._id }), 4);

  const due = new Date(Date.now() + 10 * DAY);
  const [mBill, oBill] = [
    await invoice({ orderId: monthlyOrder._id, dueDate: due }),
    await invoice({ orderId: onetimeOrder._id, dueDate: due }),
  ];
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.text, 'Monthly S1 Template');

  // Pay both -> only monthly payment.received triggers Stage 2 Template
  await markProjectInvoicePaid({ invoice: mBill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await markProjectInvoicePaid({ invoice: oBill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mail.text, 'Monthly S2 Paid Template');

  // Upload on both -> only monthly upload.completed triggers Stage 3 Template
  const [mUp, oUp] = await UpdateRequest.create([
    { userId: customer._id, updatePlanId: monthlyOrder._id, title: 'M files' },
    { userId: customer._id, updatePlanId: onetimeOrder._id, title: 'O files' },
  ]);
  await uploadCompleted(mUp);
  await uploadCompleted(oUp);
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 3);
  assert.equal(sent[2].mail.text, 'Monthly S3 Upload Template');
});

test('Multi-trigger Stage 2: entity dedupe prevents double-send and include package scope isolates orders', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { orderUpiPending } = require('../helpers/actionEvents');

  const proOrder = await Order.create({
    userId: customer._id,
    price: 3999,
    isServicePlan: true,
    salesPackage: { packageSlug: 'pro-growth', packageName: 'Pro Growth', months: 1 },
    orderItems: [{ name: 'Pro Growth', qty: 1, price: 3999 }],
  });
  const otherOrder = await Order.create({
    userId: customer._id,
    price: 999,
    isServicePlan: true,
    salesPackage: { packageSlug: 'basic-pack', packageName: 'Basic Pack', months: 1 },
    orderItems: [{ name: 'Basic Pack', qty: 1, price: 999 }],
  });

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'include',
    selectedPackages: ['pro-growth'],
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Pro bill', text: 'Pro S1 Template' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
    stages: [{
      id: 2,
      triggers: ['order.upi_pending', 'payment.received'],
      instant: {
        audience: 'client',
        client: { channel: 'email', subject: 'Pro update', text: 'Pro S2 Multi-Trigger Template' },
        admin: { channel: 'whatsapp', subject: '', text: '' },
      },
      reminder: null,
    }],
  }, admin._id);

  assert.equal(trail.stages[0].triggers.length, 2);
  const due = new Date(Date.now() + 10 * DAY);
  const [proBill, otherBill] = [
    await invoice({ orderId: proOrder._id, dueDate: due }),
    await invoice({ orderId: otherOrder._id, dueDate: due }),
  ];
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.text, 'Pro S1 Template');

  // Fire BOTH stage 2 triggers on proOrder + both on otherOrder -> proOrder gets sent ONCE (deduped), otherOrder gets 0
  await orderUpiPending(proOrder, { txId: new mongoose.Types.ObjectId() });
  await orderUpiPending(otherOrder, { txId: new mongoose.Types.ObjectId() });
  await markProjectInvoicePaid({ invoice: proBill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await markProjectInvoicePaid({ invoice: otherBill, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mail.text, 'Pro S2 Multi-Trigger Template');
});

test('Consolidated plan.started (unified Project/Plan/Package Started), UPI-pending isolation, smart {{package}}/{{planLink}}, and project.step_updated stop', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const prevFrontend = process.env.FORNTEND_URL;
  process.env.FORNTEND_URL = 'https://portal.example.com';
  try {
  const Order = require('../models/orderProductModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { list: listActions } = require('../helpers/communicationActions');
  const { packagePurchased, planStarted, planPurchased, projectCreated, projectStepUpdated, STOP_CHOICES } = require('../helpers/actionEvents');

  // 1. Catalog exposes Plan / Package Started AND separate Project created (hides plan.purchased & package.purchased)
  const catalog = await listActions({ view: 'catalog' });
  const triggerKeys = catalog.triggers.map(t => t.triggerKey);
  assert.ok(triggerKeys.includes('plan.started'));
  assert.ok(triggerKeys.includes('project.created'));
  assert.ok(!triggerKeys.includes('plan.purchased'));
  assert.ok(!triggerKeys.includes('package.purchased'));
  const planTrigger = catalog.triggers.find(t => t.triggerKey === 'plan.started');
  assert.equal(planTrigger.label, 'Project, Plan, or Package Started (First Time Active)');
  assert.equal(planTrigger.folder, 'Projects, Plans & Packages');
  assert.equal(planTrigger.supportsPackageRules, true);
  assert.equal(planTrigger.supportsLimit, true);
  assert.ok(planTrigger.conditions.some(c => c.key === 'paid'));
  assert.ok(planTrigger.conditions.some(c => c.key === 'upload_pending'));
  assert.ok(planTrigger.conditions.some(c => c.key === 'installment_due'));
  const projTrigger = catalog.triggers.find(t => t.triggerKey === 'project.created');
  assert.equal(projTrigger.label, 'New Order Created (Paid, Advance, or Unpaid)');
  assert.equal(projTrigger.folder, 'Projects, Plans & Packages');
  assert.equal(projTrigger.supportsPackageRules, false);
  assert.equal(projTrigger.supportsProgress, true);
  assert.ok(projTrigger.conditions.some(c => c.key === 'upload_pending'));
  assert.ok(projTrigger.conditions.some(c => c.key === 'paid'));
  const stepTrigger = catalog.triggers.find(t => t.triggerKey === 'project.step_updated');
  assert.equal(stepTrigger.canStop, true);
  assert.ok(STOP_CHOICES.some(c => c.key === 'plan.started'));
  assert.ok(STOP_CHOICES.some(c => c.key === 'project.created'));

  // 2. Trail on plan.started catches approved one-time packagePurchased and monthly planStarted — NEVER unapproved planPurchased
  const pkgTrail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Welcome', text: 'Started {{package}} | {{planLink}}' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);
  const pkgRules = await Rule.find({ trailId: pkgTrail._id }).lean();
  assert.deepEqual(pkgRules[0].actions.sort(), ['package.purchased', 'plan.started']);

  const oneTimeOrder = await Order.create({
    userId: customer._id, price: 999, isWebsiteProject: true,
    projectSnapshot: { displayName: 'Business Website Pack', salesAgreement: { package: { id: 'starter', name: 'Business Website Pack' } } },
    orderItems: [{ name: 'Web (Base)', qty: 1, price: 999 }],
  });
  const monthlyOrder = await Order.create({
    userId: customer._id, isServicePlan: true, price: 499,
    salesPackage: { package: { id: 'monthly-pro', name: 'Monthly Pro' }, packageName: 'Monthly Pro' },
    orderItems: [{ name: 'Monthly Pro', qty: 1, price: 499 }],
  });
  const pendingUpiPlanOrder = await Order.create({
    userId: customer._id, isServicePlan: true, orderVisibility: 'pending-approval', price: 499,
    orderItems: [{ name: 'Pending UPI Plan', qty: 1, price: 499 }],
  });
  await packagePurchased(oneTimeOrder);
  await planStarted(monthlyOrder);
  await planPurchased(pendingUpiPlanOrder); // unapproved UPI must NOT trigger plan.started
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 2);
  const oneTimeMsg = sent.find(s => s.mail.values?.package === 'Business Website Pack');
  const monthlyMsg = sent.find(s => s.mail.values?.package === 'Monthly Pro');
  assert.ok(oneTimeMsg && oneTimeMsg.mail.values.planLink.includes(`/project-details/${oneTimeOrder._id}`));
  assert.ok(monthlyMsg && monthlyMsg.mail.values.planLink.includes(`/plan-details/${monthlyOrder._id}`));

  // 3. Separate Project created trail with upload_pending stops when project.step_updated fires
  const projTrail = await createTrail({
    triggers: ['project.created'],
    scope: 'onetime',
    instant: { audience: 'off', client: { channel: 'whatsapp', subject: '', text: '' }, admin: { channel: 'whatsapp', subject: '', text: '' } },
    reminders: [{
      id: 1,
      startTrigger: '__main__',
      audience: 'client',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'email', subject: 'Upload', text: 'Send data' }],
      adminSteps: [],
      repeatMode: 'off',
      countDaysFrom: 'trigger_date',
      condition: 'upload_pending',
      stopOn: ['project.step_updated'],
    }],
  }, admin._id);
  const projRule = await Rule.findOne({ trailId: projTrail._id }).lean();
  const projOrder = await Order.create({ userId: customer._id, isWebsiteProject: true, price: 1500, projectProgress: 0, orderItems: [{ name: 'Custom Site', qty: 1, price: 1500 }] });
  await projectCreated(projOrder);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: projRule._id, entityId: projOrder._id, status: 'scheduled' }), 1);
  await projectStepUpdated(projOrder, 'step-1');
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ ruleId: projRule._id, entityId: projOrder._id, status: 'cancelled' }), 1);
  } finally {
    if (prevFrontend === undefined) delete process.env.FORNTEND_URL;
    else process.env.FORNTEND_URL = prevFrontend;
  }
});

test('Stage 2+ supports multiple reminders[] and order-independent previous_timeout parent lookup', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const { createTrail } = require('../helpers/communicationTrails');
  const trail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    instant: { audience: 'off', client: { channel: 'whatsapp', subject: '', text: '' }, admin: { channel: 'whatsapp', subject: '', text: '' } },
    reminders: [],
    stages: [
      {
        // Timeout stage placed BEFORE its parent stage (id: 2) to verify order-independent lookup
        id: 3,
        source: 'previous_timeout',
        parentStageId: 2,
        triggers: [],
        onStartActions: [],
        instant: { audience: 'client', client: { channel: 'email', subject: 'Timeout', text: 'Timeout follow-up' }, admin: { channel: 'whatsapp', subject: '', text: '' } },
        reminders: [],
      },
      {
        id: 2,
        source: 'trigger',
        parentStageId: 0,
        triggers: ['invoice.created'],
        onStartActions: [],
        instant: { audience: 'off', client: { channel: 'whatsapp', subject: '', text: '' }, admin: { channel: 'whatsapp', subject: '', text: '' } },
        reminders: [
          {
            id: 1,
            startTrigger: '__main__',
            audience: 'client',
            clientMode: 'separate',
            adminMode: 'separate',
            clientSteps: [{ amount: 3, unit: 'days', pos: 'before', channel: 'email', subject: 'Due soon', text: 'Reminder A' }],
            adminSteps: [],
            repeatMode: 'off',
            countDaysFrom: 'due_date',
            condition: 'unpaid',
            stopOn: ['payment.received'],
          },
          {
            id: 2,
            startTrigger: '__main__',
            audience: 'client',
            clientMode: 'separate',
            adminMode: 'separate',
            clientSteps: [{ amount: 1, unit: 'days', pos: 'after', channel: 'email', subject: 'Overdue', text: 'Reminder B' }],
            adminSteps: [],
            repeatMode: 'off',
            countDaysFrom: 'due_date',
            condition: 'unpaid',
            stopOn: ['payment.received'],
          },
        ],
      },
    ],
  }, admin._id);

  assert.equal(trail.stages[0].triggers[0], 'invoice.created');
  assert.equal(trail.stages[1].reminders.length, 2);
  assert.ok(trail.stages[1].reminder);
  const stage2RemRules = await Rule.find({ trailId: trail._id, stageId: 2, kind: 'reminder' }).lean();
  assert.equal(stage2RemRules.length, 2);
});

test('invoice.resent and invoice.manual_reminder support package scope filtering', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { invoiceResent, invoiceManualReminder, ACTIONS } = require('../helpers/actionEvents');

  assert.equal(ACTIONS['invoice.resent'].supportsScope, true);
  assert.equal(ACTIONS['invoice.manual_reminder'].supportsScope, true);

  const proOrder = await Order.create({
    userId: customer._id, isServicePlan: true, price: 999,
    salesPackage: { packageSlug: 'pro-plan', packageName: 'Pro Plan' },
    orderItems: [{ name: 'Pro Plan', qty: 1, price: 999 }],
  });
  const proOrder2 = await Order.create({
    userId: customer._id, isServicePlan: true, price: 999,
    salesPackage: { packageSlug: 'pro-plan', packageName: 'Pro Plan' },
    orderItems: [{ name: 'Pro Plan', qty: 1, price: 999 }],
  });
  const basicOrder = await Order.create({
    userId: customer._id, isServicePlan: true, price: 499,
    salesPackage: { packageSlug: 'basic-plan', packageName: 'Basic Plan' },
    orderItems: [{ name: 'Basic Plan', qty: 1, price: 499 }],
  });

  await createTrail({
    triggers: ['invoice.resent', 'invoice.manual_reminder'],
    scope: 'include',
    selectedPackages: ['pro-plan'],
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Pro invoice', text: 'Pro only {{package}}' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  const due = new Date(Date.now() + 7 * DAY);
  const proBill = await invoice({ orderId: proOrder._id, dueDate: due });
  const proBill2 = await invoice({ orderId: proOrder2._id, dueDate: due });
  const basicBill = await invoice({ orderId: basicOrder._id, dueDate: due });

  await invoiceResent(proBill);
  await invoiceResent(basicBill);
  await invoiceManualReminder(basicBill);
  await worker.processActionRules(new Date(Date.now() + 60000));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.values.package, 'Pro Plan');

  await invoiceManualReminder(proBill2);
  await worker.processActionRules(new Date(Date.now() + 120000));
  assert.equal(sent.length, 2);
});

test('Instant Send only if (unpaid skips pending UPI) and multi-condition AND logic on Instant & Reminder', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const Transaction = require('../models/transactionModel');
  const { createTrail } = require('../helpers/communicationTrails');

  // 1. Instant template on invoice.created with condition ['unpaid'] skips UPI-submitted order, sends to pure unpaid order
  await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    instant: {
      audience: 'client',
      conditions: ['unpaid'],
      client: { channel: 'email', subject: 'Pay due', text: 'Please clear due {{package}}' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  const due = new Date(Date.now() + 5 * DAY);
  const upiOrder = await Order.create({
    userId: customer._id, price: 999, isWebsiteProject: true,
    projectSnapshot: { displayName: 'UPI Order Pack' },
    orderItems: [{ name: 'UPI Order Pack', qty: 1, price: 999 }],
  });
  await Transaction.create({
    userId: customer._id, orderId: upiOrder._id, amount: 999,
    transactionId: `TXN-UPI-${Date.now()}`,
    type: 'payment',
    description: 'UPI payment submitted',
    paymentMethod: 'upi', status: 'pending', paymentStatus: 'pending-approval',
  });
  const pureUnpaidOrder = await Order.create({
    userId: customer._id, price: 999, isWebsiteProject: true,
    projectSnapshot: { displayName: 'Pure Unpaid Pack' },
    orderItems: [{ name: 'Pure Unpaid Pack', qty: 1, price: 999 }],
  });

  await invoice({ orderId: upiOrder._id, dueDate: due });
  await invoice({ orderId: pureUnpaidOrder._id, dueDate: due });
  await worker.processActionRules(new Date(Date.now() + 60000));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.values.package, 'Pure Unpaid Pack');

  // 2. Multi-condition AND: ['unpaid', 'progress_min'] with progress_min=50 on Reminder
  const { projectCreated } = require('../helpers/actionEvents');
  await createTrail({
    triggers: ['project.created'],
    scope: 'all',
    instant: { audience: 'off', client: { channel: 'whatsapp', subject: '', text: '' }, admin: { channel: 'whatsapp', subject: '', text: '' } },
    reminders: [{
      id: 1,
      startTrigger: '__main__',
      audience: 'client',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [{ amount: 0, unit: 'days', pos: 'after', channel: 'email', subject: 'Milestone', text: 'Unpaid & >=50% {{package}}' }],
      adminSteps: [],
      repeatMode: 'off',
      countDaysFrom: 'trigger_date',
      conditions: ['unpaid', 'progress_min'],
      conditionValues: { progress_min: 50 },
      stopOn: ['payment.received'],
    }],
  }, admin._id);

  const lowProgOrder = await Order.create({
    userId: customer._id, price: 1500, isWebsiteProject: true, projectProgress: 20,
    projectSnapshot: { displayName: 'Low Progress' },
    orderItems: [{ name: 'Low Progress', qty: 1, price: 1500 }],
  });
  const highProgOrder = await Order.create({
    userId: customer._id, price: 1500, isWebsiteProject: true, projectProgress: 60,
    projectSnapshot: { displayName: 'High Progress' },
    orderItems: [{ name: 'High Progress', qty: 1, price: 1500 }],
  });
  await invoice({ orderId: lowProgOrder._id, dueDate: due });
  await invoice({ orderId: highProgOrder._id, dueDate: due });
  await projectCreated(lowProgOrder);
  await projectCreated(highProgOrder);
  await worker.processActionRules(new Date(Date.now() + 60000));

  assert.ok(sent.some(s => s.mail.subject === 'Milestone' && s.mail.values?.package === 'High Progress'));
  assert.ok(!sent.some(s => s.mail.subject === 'Milestone' && s.mail.values?.package === 'Low Progress'));
});

test('One-time package UPI approval and packageStart.closeOnProject fire Plan / Package Started (scope: onetime)', async () => {
  delete process.env.ACTION_RULES_LEGACY_ENABLED;
  const Order = require('../models/orderProductModel');
  const Transaction = require('../models/transactionModel');
  const StartRequest = require('../models/packageStartRequestModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const { approveProjectPayment } = require('../helpers/projectPaymentSettlement');
  const { closeOnProject } = require('../helpers/packageStart');

  await createTrail({
    triggers: ['plan.started'],
    scope: 'onetime',
    instant: {
      audience: 'client',
      client: { channel: 'email', subject: 'Package Started', text: 'Started {{package}}' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  // 1. One-time package bought with UPI (pending-approval, created 2 days ago) -> approved today -> Plan / Package Started fires
  const twoDaysAgo = new Date(Date.now() - 2 * DAY);
  const upiPkgOrder = await Order.create({
    userId: customer._id, price: 2499, isWebsiteProject: true, orderVisibility: 'pending-approval',
    createdAt: twoDaysAgo,
    projectSnapshot: {
      displayName: 'Google Business Pack',
      salesAgreement: { package: { id: 'google-profile-pro', name: 'Google Business Pack' } },
    },
    orderItems: [{ name: 'Google Business Pack', qty: 1, price: 2499 }],
  });
  const due = new Date(Date.now() + 5 * DAY);
  const inv = await invoice({ orderId: upiPkgOrder._id, amount: 2499, dueDate: due });
  const tx = await Transaction.create({
    userId: customer._id, orderId: upiPkgOrder._id, invoiceId: inv._id, amount: 2499,
    transactionId: `TXN-PKG-APPROVE-${Date.now()}`,
    type: 'payment', description: 'UPI package purchase',
    paymentMethod: 'upi', status: 'pending', paymentStatus: 'pending-approval',
    verifiedBy: admin._id,
  });

  await approveProjectPayment(tx.transactionId, admin._id);
  await worker.processActionRules(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.values.package, 'Google Business Pack');

  // 2. packageStart.closeOnProject on approved one-time package -> Plan / Package Started fires
  const startPkgOrder = await Order.create({
    userId: customer._id, price: 1999, isWebsiteProject: true, orderVisibility: 'approved',
    projectSnapshot: {
      displayName: 'Starter Pack',
      salesAgreement: { package: { id: 'starter-pack', name: 'Starter Pack' } },
    },
    orderItems: [{ name: 'Starter Pack', qty: 1, price: 1999 }],
  });
  await StartRequest.create({
    userId: customer._id,
    packageId: 'starter-pack',
    packageName: 'Starter Pack',
    requestedAt: new Date(),
    packageSnapshot: { id: 'starter-pack', name: 'Starter Pack' },
  });
  await closeOnProject({ order: startPkgOrder });
  await worker.processActionRules(new Date(Date.now() + 120000));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].mail.values.package, 'Starter Pack');
});

test('upload.completed resolves {{package}}, {{progress}}, {{remainingLimit}}, and {{planLink}} from linked Order', async () => {
  const prevFrontend = process.env.FORNTEND_URL;
  process.env.FORNTEND_URL = 'https://portal.example.com';
  try {
    const Order = require('../models/orderProductModel');
    const UpdateRequest = require('../models/updateRequestModel');
    const { uploadCompleted } = require('../helpers/actionEvents');
    const { createTrail } = require('../helpers/communicationTrails');

    await createTrail({
      name: 'Upload Package Variable Test',
      triggers: ['upload.completed'],
      scope: 'all',
      instant: {
        audience: 'client',
        client: {
          channel: 'whatsapp',
          subject: 'Data Submitted',
          text: 'Your data for the {{package}} package has been submitted ({{progress}}, remaining {{remainingLimit}}).',
        },
        admin: { channel: 'whatsapp', subject: '', text: '' },
      },
      reminders: [],
    }, admin._id);

    const order = await Order.create({
      userId: customer._id,
      totalAmount: 1999,
      price: 1999,
      isServicePlan: true,
      projectProgress: 45,
      currentMonthUpdatesRemaining: 3,
      salesPackage: { package: { id: 'digital-growth-package', name: 'Digital Growth Package' } },
      orderItems: [{ name: 'Digital Growth Package', quantity: 1, originalPrice: 1999, finalPrice: 1999 }],
    });

    const upload = await UpdateRequest.create({
      userId: customer._id,
      updatePlanId: order._id,
      title: 'Client assets',
    });

    await uploadCompleted(upload);
    await worker.processActionRules(new Date(Date.now() + 60000));

    assert.equal(sent.length, 1);
    assert.equal(sent[0].mail.values.package, 'Digital Growth Package');
    assert.equal(sent[0].mail.values.progress, '45%');
    assert.equal(sent[0].mail.values.remainingLimit, '3');
    assert.equal(sent[0].mail.values.workStatus, '45% completed with 3 updates remaining');
    assert.ok(sent[0].mail.values.planLink.includes(`/plan-details/${order._id}`));
  } finally {
    if (prevFrontend === undefined) delete process.env.FORNTEND_URL;
    else process.env.FORNTEND_URL = prevFrontend;
  }
});

test('buildActionMessageValues resolves {{workStatus}} smartly via SSOT serviceAllowance, progress, and plan state', () => {
  const { buildActionMessageValues } = worker;
  assert.equal(buildActionMessageValues({ order: null }).workStatus, '');
  assert.equal(buildActionMessageValues({ order: { projectProgress: 0 } }).workStatus, '0% completed');
  assert.equal(buildActionMessageValues({ order: { projectProgress: 60 } }).workStatus, '60% completed');
  assert.equal(buildActionMessageValues({ order: { projectProgress: 100, currentMonthUpdatesRemaining: 5 } }).workStatus, '100% completed');
  assert.equal(buildActionMessageValues({ order: { projectProgress: 45, currentMonthUpdatesRemaining: 3 } }).workStatus, '45% completed with 3 updates remaining');
  assert.equal(buildActionMessageValues({ order: { projectProgress: 45, currentMonthUpdatesRemaining: 0 } }).workStatus, '45% completed (0 updates remaining)');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'active', servicePlanSnapshot: { portalAccessCount: 1 }, serviceAccessUsedInCycle: 0 } }).workStatus, 'active with 1 update remaining');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'active', servicePlanSnapshot: { portalAccessCount: 5 }, serviceAccessUsedInCycle: 0 } }).remainingLimit, '5');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'active', servicePlanSnapshot: { portalAccessCount: 5 }, serviceAccessUsedInCycle: 0 } }).workStatus, 'active with 5 updates remaining');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'active', servicePlanSnapshot: { portalAccessCount: 1 }, serviceAccessUsedInCycle: 1 } }).workStatus, 'all updates used (0 remaining)');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'expired', servicePlanSnapshot: { portalAccessCount: 3 }, serviceAccessUsedInCycle: 1 } }).workStatus, 'expired with 2 updates remaining');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'paused', servicePlanSnapshot: { portalAccessCount: 2 }, serviceAccessUsedInCycle: 0 } }).workStatus, 'paused with 2 updates remaining');
  assert.equal(buildActionMessageValues({ order: { isServicePlan: true, servicePlanStatus: 'active', servicePlanSnapshot: { limitScope: 'unlimited' } } }).workStatus, 'active with unlimited updates available');
});

test('back-dated planStarted skips instant templates and schedules current eligible reminder + future repeat without burst', async () => {
  const Order = require('../models/orderProductModel');
  const { planStarted } = require('../helpers/actionEvents');
  const customer = await User.create({ name: 'Backdate Client', email: 'backdate@example.com', phone: '9876543210', isActive: true });
  const trailId = new mongoose.Types.ObjectId();
  const activatedAt = new Date('2026-11-29T00:00:00Z');

  await Rule.create({
    trailId,
    name: 'Backdate template',
    createdBy: admin._id,
    action: 'plan.started',
    actions: ['plan.started', 'package.purchased'],
    kind: 'template',
    enabled: true,
    control: 'auto',
    activatedAt,
    steps: [{ afterDays: 0, timingRef: 'after_action', channel: 'email', subject: 'Started', text: 'Started {{name}}' }],
    stopOn: [],
    revision: 1,
  });

  await Rule.create({
    trailId,
    name: 'Backdate reminder',
    createdBy: admin._id,
    action: 'plan.started',
    actions: ['plan.started', 'package.purchased'],
    kind: 'reminder',
    enabled: true,
    control: 'auto',
    activatedAt,
    conditions: ['paid', 'upload_pending'],
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'email', subject: 'Upload needed', text: 'Hi {{name}}' }],
    repeat: { mode: 'permanent', everyDays: 2, perDay: 1 },
    stopOn: ['project.completed', 'upload.completed'],
    revision: 1,
  });

  const backdatedAt = new Date('2026-11-12T10:00:00Z');
  const order = await Order.create({
    userId: customer._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: false,
    price: 2099,
    orderItems: [{ name: 'Portfolio Website' }],
    createdAt: backdatedAt,
  });

  await planStarted(order, { isBackdated: true });
  await worker.processEvents();

  const runs = await Run.find({ clientId: customer._id }).sort({ step: 1 }).lean();
  assert.equal(runs.length, 2);
  assert.equal(runs.every(r => r.action === 'plan.started' && r.subject === 'Upload needed'), true);
  assert.ok(+new Date(runs[0].dueAt) >= Date.now() - 5000);
  assert.ok(+new Date(runs[1].dueAt) >= +new Date(runs[0].dueAt) + 86400000);
});

test('syncActiveOrdersAndInvoices batches queries, excludes inactive users, and returns client items', async () => {
  const Order = require('../models/orderProductModel');
  const activeUser = await User.create({ name: 'Manveer Test', email: 'manveer@example.com', phone: '9988367500', isActive: true });
  const inactiveUser = await User.create({ name: 'Deleted Test', email: 'deleted@example.com', phone: '9988367501', isActive: false });
  const trailId = new mongoose.Types.ObjectId();

  await Rule.create({
    trailId,
    name: 'Sync upload reminder',
    createdBy: admin._id,
    action: 'plan.started',
    actions: ['plan.started', 'package.purchased'],
    kind: 'reminder',
    enabled: true,
    control: 'auto',
    activatedAt: new Date('2026-11-29T00:00:00Z'),
    conditions: ['paid', 'upload_pending'],
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'email', subject: 'Upload reminder', text: 'Please upload {{name}}' }],
    stopOn: ['project.completed'],
    revision: 1,
  });

  const activeOrder = await Order.create({
    userId: activeUser._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: false,
    price: 2099,
    orderItems: [{ name: 'Standard Website (Base)' }],
    createdAt: new Date('2026-11-12T10:00:00Z'),
  });

  await Order.create({
    userId: inactiveUser._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: false,
    price: 2099,
    orderItems: [{ name: 'Old Inactive Website' }],
    createdAt: new Date('2026-10-12T10:00:00Z'),
  });

  const dry = await worker.syncActiveOrdersAndInvoices({ dryRun: true });
  assert.equal(dry.matchedCount, 1);
  assert.equal(dry.items.length, 1);
  assert.equal(dry.items[0].clientName, 'Manveer Test');
  assert.equal(dry.items[0].projectName, 'Standard Website (Base)');
  assert.equal(dry.items[0].status, 'ready');

  const applied = await worker.syncActiveOrdersAndInvoices({ dryRun: false });
  assert.equal(applied.scheduledCount, 1);
  assert.equal(applied.items[0].status, 'scheduled');

  const runs = await Run.find({ entityId: activeOrder._id }).lean();
  assert.equal(runs.length, 1);
});

test('syncActiveOrdersAndInvoices respects selectedKeys when provided', async () => {
  const Order = require('../models/orderProductModel');
  const userA = await User.create({ name: 'User A', email: 'usera@example.com', phone: '9988367510', isActive: true });
  const userB = await User.create({ name: 'User B', email: 'userb@example.com', phone: '9988367511', isActive: true });
  const trailId = new mongoose.Types.ObjectId();

  await Rule.create({
    trailId,
    name: 'Selective sync test',
    createdBy: admin._id,
    action: 'plan.started',
    actions: ['plan.started'],
    kind: 'reminder',
    enabled: true,
    control: 'auto',
    activatedAt: new Date('2026-11-29T00:00:00Z'),
    conditions: ['paid'],
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'email', subject: 'Started', text: 'Hi {{name}}' }],
    stopOn: ['project.completed'],
    revision: 1,
  });

  const orderA = await Order.create({
    userId: userA._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: false,
    price: 1000,
    orderItems: [{ name: 'Plan A' }],
    createdAt: new Date('2026-11-10T10:00:00Z'),
  });
  const orderB = await Order.create({
    userId: userB._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: false,
    price: 1000,
    orderItems: [{ name: 'Plan B' }],
    createdAt: new Date('2026-11-11T10:00:00Z'),
  });

  const dry = await worker.syncActiveOrdersAndInvoices({ dryRun: true });
  assert.equal(dry.matchedCount, 2);

  const selectedKey = `order:${orderA._id}:plan.started`;
  const applied = await worker.syncActiveOrdersAndInvoices({ dryRun: false, selectedKeys: [selectedKey] });
  assert.equal(applied.scheduledCount, 1);
  assert.equal(applied.items.length, 1);
  assert.equal(applied.items[0].entityId, String(orderA._id));

  assert.equal(await Run.countDocuments({ entityId: orderA._id }), 1);
  assert.equal(await Run.countDocuments({ entityId: orderB._id }), 0);
});

test('cleanRule preserves repeat windowStart/windowEnd/timezoneMode and updateTrail auto-resyncs active orders', async () => {
  const Order = require('../models/orderProductModel');
  const { createTrail, updateTrail } = require('../helpers/communicationTrails');
  const activeUser = await User.create({ name: 'SLN Test', email: 'sln@example.com', phone: '9988367502', isActive: true });
  const order = await Order.create({
    userId: activeUser._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    projectProgress: 0,
    isServicePlan: true,
    servicePlanStatus: 'active',
    price: 3000,
    orderItems: [{ name: 'Website Update Plan' }],
    createdAt: new Date('2026-12-01T10:00:00Z'),
  });

  const cleaned = cleanRule({
    name: 'Window Test',
    action: 'plan.started',
    kind: 'reminder',
    control: 'auto',
    steps: [{ timingRef: 'on_due', unit: 'days', days: 0, channel: 'email', subject: 'Hi', text: 'Hello {{name}}' }],
    repeat: { mode: 'permanent', everyDays: 1, perDay: 2, windowStart: '10:00', windowEnd: '19:00', timezoneMode: 'ist' },
    stopOn: ['project.completed'],
  });
  assert.equal(cleaned.repeat.windowStart, '10:00');
  assert.equal(cleaned.repeat.windowEnd, '19:00');
  assert.equal(cleaned.repeat.timezoneMode, 'ist');

  const trail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    reminders: [{
      audience: 'client',
      condition: 'paid',
      conditions: ['paid', 'upload_pending'],
      repeatMode: 'permanent',
      repeatEveryDays: 1,
      repeatPerDay: 2,
      repeatWindowStart: '10:00',
      repeatWindowEnd: '19:00',
      clientSteps: [{ pos: 'on', unit: 'days', amount: 0, channel: 'email', subject: 'Upload', text: 'Upload {{name}}' }],
      stopOn: ['project.completed'],
    }],
  }, admin._id);

  await updateTrail(trail._id, {
    triggers: ['plan.started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    reminders: [{
      audience: 'client',
      condition: 'paid',
      conditions: ['paid', 'upload_pending'],
      repeatMode: 'permanent',
      repeatEveryDays: 1,
      repeatPerDay: 2,
      repeatWindowStart: '11:30',
      repeatWindowEnd: '20:30',
      clientSteps: [{ pos: 'on', unit: 'days', amount: 0, channel: 'email', subject: 'Upload Updated', text: 'Upload {{name}}' }],
      stopOn: ['project.completed'],
    }],
  }, admin._id);

  const savedRules = await Rule.find({ trailId: trail._id, kind: 'reminder' }).lean();
  assert.equal(savedRules.length, 1);
  assert.equal(savedRules[0].repeat.windowStart, '11:30');
  assert.equal(savedRules[0].repeat.windowEnd, '20:30');

  const activeRuns = await Run.find({ entityId: order._id, status: 'scheduled' }).lean();
  assert.ok(activeRuns.length >= 1);
  assert.equal(activeRuns[0].subject, 'Upload Updated');
});

test('syncActiveOrdersAndInvoices and stillValid block deleted-order and cancelled-order invoices', async () => {
  const Order = require('../models/orderProductModel');
  const activeUser = await User.create({ name: 'Orphan Test', email: 'orphan@example.com', phone: '9988367503', isActive: true });
  const trailId = new mongoose.Types.ObjectId();

  const rule = await Rule.create({
    trailId,
    name: 'Invoice Due',
    createdBy: admin._id,
    action: 'invoice.created',
    actions: ['invoice.created'],
    kind: 'reminder',
    enabled: true,
    control: 'auto',
    activatedAt: new Date('2026-11-28T00:00:00Z'),
    conditions: ['unpaid'],
    steps: [{ afterDays: 0, timingRef: 'on_due', channel: 'email', subject: 'Pay', text: 'Pay {{name}}' }],
    stopOn: ['payment.received'],
    revision: 1,
  });

  const cancelledOrder = await Order.create({
    userId: activeUser._id,
    orderVisibility: 'cancelled',
    status: 'in_progress',
    price: 2099,
    orderItems: [{ name: 'Cancelled Website' }],
  });

  await Invoice.create({
    userId: activeUser._id,
    orderId: new mongoose.Types.ObjectId(), // deleted order
    invoiceNumber: 'INV-DEL-001',
    invoiceType: 'project',
    status: 'unpaid',
    amount: 2099,
    dueDate: new Date(Date.now() + 86400000),
  });

  const cancelledInv = await Invoice.create({
    userId: activeUser._id,
    orderId: cancelledOrder._id,
    invoiceNumber: 'INV-CAN-001',
    invoiceType: 'project',
    status: 'unpaid',
    amount: 2099,
    dueDate: new Date(Date.now() + 86400000),
  });

  const syncRes = await worker.syncActiveOrdersAndInvoices({ dryRun: true });
  assert.equal(syncRes.matchedCount, 0);

  const run = await Run.create({
    ruleId: rule._id,
    ruleRevision: 1,
    source: 'action',
    action: 'invoice.created',
    occurrenceKey: `test:${cancelledInv._id}`,
    step: 0,
    entityId: cancelledInv._id,
    clientId: activeUser._id,
    dueAt: new Date(Date.now() - 1000),
    channel: 'email',
    subject: 'Pay',
    text: 'Pay',
    stopOn: ['payment.received'],
    status: 'scheduled',
  });

  const check = await worker.stillValid(run);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'Project or plan is unavailable.');
});

test('windowStart slot alignment prevents double-send on sync, supports everyDays>1 + perDay>1, and validates windowEnd', async () => {
  const { createTrail } = require('../helpers/communicationTrails');
  await assert.rejects(() => createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    reminders: [{
      audience: 'client',
      repeatMode: 'permanent',
      repeatEveryDays: 1,
      repeatPerDay: 2,
      repeatWindowStart: '17:00',
      repeatWindowEnd: '10:00',
      clientSteps: [{ pos: 'after', unit: 'days', amount: 0, channel: 'whatsapp', text: 'Hi {{name}}' }],
      stopOn: ['project.completed'],
    }],
  }, admin._id), /valid end time after start time/i);

  const rule = {
    _id: new mongoose.Types.ObjectId(),
    trailId: new mongoose.Types.ObjectId(),
    revision: 1,
    action: 'plan.started',
    actions: ['plan.started'],
    kind: 'reminder',
    audience: 'customer',
    baseDate: 'trigger_date',
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel: 'whatsapp', subject: '', text: 'Hi {{name}}' }],
    repeat: { mode: 'permanent', everyDays: 2, perDay: 2, windowStart: '10:00', windowEnd: '23:59', timezoneMode: 'ist' },
    stopOn: ['project.completed'],
  };
  const runs = worker.planRuns(rule, {
    action: 'plan.started',
    key: `test:slot:${Date.now()}`,
    entityId: new mongoose.Types.ObjectId(),
    clientId: new mongoose.Types.ObjectId(),
    occurredAt: new Date(Date.now() - 86400000),
    matchKeys: [],
    details: { isBackdated: true, fromSync: true },
  }, null, { client: { phone: '919988367500' } });

  assert.ok(runs.length >= 2);
  const gapMs = +new Date(runs[1].dueAt) - +new Date(runs[0].dueAt);
  assert.ok(gapMs > 0, 'step 1 must be strictly after step 0 (no duplicate slot)');
  assert.ok(+new Date(runs[0].dueAt) > Date.now() - 5000, 'step 0 must snap to a future slot');
});

test('plan.started defaults to trigger_date so active monthly plans schedule immediately, and stillValid blocks cancelled/completed plans', async () => {
  const Order = require('../models/orderProductModel');
  const { createTrail } = require('../helpers/communicationTrails');
  const activeUser = await User.create({ name: 'SLN Monthly', email: 'sln-monthly@example.com', phone: '9463169689', isActive: true });

  const monthlyOrder = await Order.create({
    userId: activeUser._id,
    orderVisibility: 'approved',
    status: 'in_progress',
    isServicePlan: true,
    servicePlanStatus: 'active',
    serviceNextBillingDate: new Date(Date.now() + 30 * 86400000),
    price: 880,
    orderItems: [{ name: 'Website Update Plan' }],
    createdAt: new Date(Date.now() - 86400000),
  });

  const trail = await createTrail({
    triggers: ['plan.started'],
    scope: 'all',
    enabled: true,
    control: 'auto',
    reminders: [{
      audience: 'client',
      condition: 'paid',
      conditions: ['paid', 'upload_pending'],
      repeatMode: 'permanent',
      repeatEveryDays: 1,
      repeatPerDay: 2,
      repeatWindowStart: '10:00',
      repeatWindowEnd: '23:59',
      clientSteps: [{ pos: 'after', unit: 'days', amount: 0, channel: 'whatsapp', text: 'Upload {{name}}' }],
      stopOn: ['project.completed'],
    }],
  }, admin._id);

  const savedRule = await Rule.findOne({ trailId: trail._id, kind: 'reminder' }).lean();
  assert.equal(savedRule.baseDate, 'trigger_date');

  await worker.syncActiveOrdersAndInvoices({ dryRun: false, trailId: trail._id });
  const runs = await Run.find({ entityId: monthlyOrder._id, status: 'scheduled' }).sort({ step: 1 }).lean();
  assert.ok(runs.length >= 1);
  assert.ok(+new Date(runs[0].dueAt) < Date.now() + 2 * 86400000, 'must schedule in current window, not 30 days later');

  // Cancelled servicePlanStatus must be blocked by stillValid
  await Order.updateOne({ _id: monthlyOrder._id }, { $set: { servicePlanStatus: 'cancelled' } });
  let check = await worker.stillValid(runs[0]);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'Project or plan is unavailable.');

  // Completed project with upload_pending/project.completed stop must be blocked by stillValid
  await Order.updateOne({ _id: monthlyOrder._id }, { $set: { servicePlanStatus: 'active', status: 'completed' } });
  check = await worker.stillValid(runs[0]);
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'Project is already completed.');
});

test('backdated markProjectInvoicePaid marks payment.received isBackdated, skips template, and still stops open reminders; live payment still sends', async () => {
  const { createTrail } = require('../helpers/communicationTrails');
  const payTrail = await createTrail({
    triggers: ['payment.received'],
    scope: 'all',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: '', text: 'Paid {{amount}}' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);
  const invTrail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    reminders: [{
      audience: 'client',
      condition: 'unpaid',
      clientSteps: [{ pos: 'after', unit: 'days', amount: 1, channel: 'whatsapp', text: 'Pay {{amount}}' }],
      stopOn: ['payment.received'],
    }],
  }, admin._id);
  await Rule.updateMany({ trailId: { $in: [payTrail._id, invTrail._id] } }, { $set: { activatedAt: new Date(Date.now() - 40 * DAY) } });

  const backInv = await invoice();
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ entityId: backInv._id, action: 'invoice.created', status: 'scheduled' }), 1);

  const paidAt = new Date(Date.now() - 10 * DAY);
  await markProjectInvoicePaid({ invoice: backInv, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000, paidAt });
  const backEvent = await Event.findOne({ key: `payment.received:${backInv._id}` }).lean();
  assert.equal(new Date(backEvent.occurredAt).getTime(), paidAt.getTime());
  assert.equal(backEvent.details.isBackdated, true);

  await worker.processEvents();
  await worker.dispatchDue(new Date(Date.now() + 60000));
  assert.equal(await Run.countDocuments({ entityId: backInv._id, action: 'invoice.created', status: 'cancelled' }), 1);
  assert.equal(await Run.countDocuments({ entityId: backInv._id, action: 'payment.received' }), 0);
  assert.equal(sent.length, 0);

  const liveInv = await invoice();
  await markProjectInvoicePaid({ invoice: liveInv, customerId: customer._id, paymentMethod: 'cash', actorId: admin._id, amount: 1000 });
  const liveEvent = await Event.findOne({ key: `payment.received:${liveInv._id}` }).lean();
  assert.notEqual(liveEvent.details.isBackdated, true);

  await worker.processEvents();
  await worker.dispatchDue(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
});

test('has_grace_period condition: exposed for payment due triggers and filters orders without grace days', async () => {
  const { list: listActions } = require('../helpers/communicationActions');
  const { createTrail } = require('../helpers/communicationTrails');
  const Order = require('../models/orderProductModel');
  const { invoiceCreated } = require('../helpers/actionEvents');

  const catalog = await listActions({ view: 'catalog' });
  assert.ok(catalog.conditions.some(c => c.key === 'has_grace_period'));
  const invTrigger = catalog.triggers.find(t => t.triggerKey === 'invoice.created');
  const instTrigger = catalog.triggers.find(t => t.triggerKey === 'installment.due');
  assert.ok(invTrigger.conditions.some(c => c.key === 'has_grace_period'));
  assert.ok(instTrigger.conditions.some(c => c.key === 'has_grace_period'));
  assert.deepEqual(invTrigger.baseDates, ['due_date', 'grace_end_date', 'trigger_date']);
  assert.ok(Array.isArray(invTrigger.systemActions) && invTrigger.systemActions.length > 0);

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    reminders: [{
      audience: 'client',
      conditions: ['unpaid', 'has_grace_period'],
      clientSteps: [{ pos: 'after', unit: 'days', amount: 0, channel: 'whatsapp', text: 'Grace reminder {{amount}}' }],
      stopOn: ['payment.received'],
    }],
  }, admin._id);
  await Rule.updateMany({ trailId: trail._id }, { $set: { activatedAt: new Date(Date.now() - 40 * DAY) } });

  const orderWithGrace = await Order.create({
    userId: customer._id,
    orderItems: [{ name: 'Grace Pkg', qty: 1, price: 1000 }],
    price: 1000,
    totalAmount: 1000,
    salesPackage: { packageSlug: 'grace-pkg', package: { paymentDueDays: 5 } },
  });
  const orderNoGrace = await Order.create({
    userId: customer._id,
    orderItems: [{ name: 'No Grace Pkg', qty: 1, price: 1000 }],
    price: 1000,
    totalAmount: 1000,
    salesPackage: { packageSlug: 'no-grace-pkg', package: { paymentDueDays: 0 } },
  });

  const invWithGrace = await Invoice.create({
    userId: customer._id,
    orderId: orderWithGrace._id,
    invoiceNumber: 'INV-GRACE-1',
    invoiceType: 'project',
    status: 'unpaid',
    amount: 1000,
    dueDate: new Date(Date.now() - 60000),
  });
  const invNoGrace = await Invoice.create({
    userId: customer._id,
    orderId: orderNoGrace._id,
    invoiceNumber: 'INV-NOGRACE-1',
    invoiceType: 'project',
    status: 'unpaid',
    amount: 1000,
    dueDate: new Date(Date.now() - 60000),
  });

  await invoiceCreated(invWithGrace);
  await invoiceCreated(invNoGrace);

  await worker.processEvents();
  assert.equal(await Run.countDocuments({ entityId: invWithGrace._id, status: 'scheduled' }), 1);
  assert.equal(await Run.countDocuments({ entityId: invNoGrace._id, status: 'scheduled' }), 0);

  // Send-time stillValid guard also blocks if package grace days become 0
  const scheduledRun = await Run.findOne({ entityId: invWithGrace._id, status: 'scheduled' }).lean();
  await Order.updateOne({ _id: orderWithGrace._id }, { $set: { 'salesPackage.package.paymentDueDays': 0 } });
  const blockedCheck = await worker.stillValid(scheduledRun);
  assert.equal(blockedCheck.ok, false);
  assert.equal(blockedCheck.reason, 'Package does not have a grace period.');

  await Order.updateOne({ _id: orderWithGrace._id }, { $set: { 'salesPackage.package.paymentDueDays': 5 } });
  await worker.dispatchDue(new Date(Date.now() + 60000));
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].mail?.text || sent[0].text || sent[0].message || ''), /Grace reminder/);
});

test('within_grace_period condition: allows permanent repeat while grace is active and auto-stops after grace ends', async () => {
  const { list: listActions } = require('../helpers/communicationActions');
  const { createTrail } = require('../helpers/communicationTrails');
  const Order = require('../models/orderProductModel');
  const { invoiceCreated } = require('../helpers/actionEvents');

  const catalog = await listActions({ view: 'catalog' });
  assert.ok(catalog.conditions.some(c => c.key === 'within_grace_period'));
  const invTrigger = catalog.triggers.find(t => t.triggerKey === 'invoice.created');
  assert.ok(invTrigger.conditions.some(c => c.key === 'within_grace_period'));

  const trail = await createTrail({
    triggers: ['invoice.created'],
    scope: 'all',
    reminders: [{
      audience: 'client',
      conditions: ['unpaid', 'within_grace_period'],
      countDaysFrom: 'due_date',
      clientSteps: [{ pos: 'on', unit: 'days', amount: 0, channel: 'whatsapp', text: 'Active grace {{amount}}' }],
      repeatMode: 'permanent',
      repeatEveryDays: 1,
      stopOn: ['payment.received'],
    }],
  }, admin._id);
  await Rule.updateMany({ trailId: trail._id }, { $set: { activatedAt: new Date(Date.now() - 40 * DAY) } });

  const dueDate = new Date(Date.now() - 1000);
  const order = await Order.create({
    userId: customer._id,
    orderItems: [{ name: 'Active Grace Pkg', qty: 1, price: 1000 }],
    price: 1000,
    totalAmount: 1000,
    salesPackage: { packageSlug: 'active-grace-pkg', package: { paymentDueDays: 2 } },
  });
  const inv = await Invoice.create({
    userId: customer._id,
    orderId: order._id,
    invoiceNumber: 'INV-ACTIVE-GRACE-1',
    invoiceType: 'project',
    status: 'unpaid',
    amount: 1000,
    dueDate,
  });

  await invoiceCreated(inv);
  await worker.processEvents();
  assert.equal(await Run.countDocuments({ entityId: inv._id, status: 'scheduled' }), 2);

  // Day 0 (within 2-day grace): sends and schedules Day 1 permanent repeat
  await worker.dispatchDue(new Date(dueDate.getTime() + 60000));
  assert.equal(sent.length, 1);
  assert.equal(await Run.countDocuments({ entityId: inv._id, status: 'scheduled' }), 1);

  // Day 3 (after 2-day grace ended): stillValid blocks send, cancels run, and stops permanent repeat
  await worker.dispatchDue(new Date(dueDate.getTime() + 3 * DAY));
  assert.equal(sent.length, 1);
  assert.equal(await Run.countDocuments({ entityId: inv._id, status: 'scheduled' }), 0);
  const cancelledRun = await Run.findOne({ entityId: inv._id, status: 'cancelled' }).lean();
  assert.equal(cancelledRun.reason, 'Grace period has ended.');
});

test('buildActionMessageValues exposes invoiceAmount, packageTotal, paidAmount, remainingAmount, paymentType', () => {
  const client = { name: 'Sahilpreet Kaur', email: 's@example.com' };
  const advanceOrder = {
    _id: 'ord1',
    totalAmount: 10999,
    paidAmount: 0,
    isPartialPayment: true,
    installments: [{ installmentNumber: 1, amount: 200 }, { installmentNumber: 2, amount: 10799 }],
  };
  const advanceInvoice = { _id: 'inv1', amount: 200, amountPaid: 0, status: 'unpaid', installmentNumber: 1 };

  const onCreate = worker.buildActionMessageValues({
    client,
    order: advanceOrder,
    invoice: advanceInvoice,
    action: 'invoice.created',
  });
  assert.equal(onCreate.invoiceAmount, '₹200');
  assert.equal(onCreate.amount, '₹200');
  assert.equal(onCreate.packageTotal, '₹10,999');
  assert.equal(onCreate.paidAmount, '₹0');
  assert.equal(onCreate.remainingAmount, '₹10,799');
  assert.equal(onCreate.paymentType, 'Advance (1st Installment)');

  const onPaid = worker.buildActionMessageValues({
    client,
    order: { ...advanceOrder, paidAmount: 200 },
    invoice: { ...advanceInvoice, amountPaid: 200, status: 'paid' },
    action: 'payment.received',
  });
  assert.equal(onPaid.invoiceAmount, '₹200');
  assert.equal(onPaid.paidAmount, '₹200');
  assert.equal(onPaid.remainingAmount, '₹10,799');

  const fullVals = worker.buildActionMessageValues({
    client,
    order: { _id: 'ord2', totalAmount: 4999, paidAmount: 0 },
    invoice: { _id: 'inv2', amount: 4999, amountPaid: 0, status: 'unpaid' },
    action: 'invoice.created',
  });
  assert.equal(fullVals.invoiceAmount, '₹4,999');
  assert.equal(fullVals.packageTotal, '₹4,999');
  assert.equal(fullVals.paidAmount, '₹0');
  assert.equal(fullVals.remainingAmount, '₹0');
  assert.equal(fullVals.paymentType, 'Full Payment');
});


test('buildActionMessageValues resolves {{remainingDays}} to grace cutoff on overdue monthly invoice instead of full-year plan end', () => {
  const { buildActionMessageValues } = worker;
  const now = new Date('2026-12-12T11:15:00.000Z');
  const order = {
    isServicePlan: true,
    servicePlanStatus: 'active',
    serviceTotalCycles: 12,
    servicePlanEndDate: new Date('2027-12-10T17:21:29.771Z'),
    serviceNextBillingDate: new Date('2027-01-10T17:21:29.771Z'),
    servicePlanSnapshot: { paymentDueDays: 9 },
  };
  const overdueInvoice = {
    _id: 'inv-1',
    status: 'unpaid',
    amount: 4999,
    amountPaid: 0,
    dueDate: new Date('2026-12-10T11:15:00.000Z'),
  };
  const overdueVals = buildActionMessageValues({ order, invoice: overdueInvoice, action: 'invoice.created', now });
  assert.equal(overdueVals.remainingDays, '7 days');
  assert.equal(overdueVals.elapsedDays, '2 days');

  const projectedBeforeDueVals = buildActionMessageValues({
    order: { ...order, serviceNextBillingDate: new Date('2026-12-15T11:15:00.000Z') },
    invoice: null,
    action: 'invoice.created',
    now,
  });
  assert.equal(projectedBeforeDueVals.remainingDays, '3 days');

  const paidStartVals = buildActionMessageValues({
    order,
    invoice: { ...overdueInvoice, status: 'paid', amountPaid: 4999 },
    action: 'plan.started',
    now,
  });
  assert.equal(paidStartVals.remainingDays, '364 days');
});

test('upload.completed distinguishes one-time salesPackage from monthly scope and evaluates limit conditions', async () => {
  const Order = require('../models/orderProductModel');
  const UpdateRequest = require('../models/updateRequestModel');
  const { ACTIONS, uploadCompleted } = require('../helpers/actionEvents');
  const { createTrail } = require('../helpers/communicationTrails');

  assert.equal(ACTIONS['upload.completed'].entityType, 'order');
  assert.equal(ACTIONS['upload.completed'].supportsLimit, true);
  assert.equal(ACTIONS['upload.completed'].supportsProgress, true);

  await createTrail({
    name: 'One-Time Upload Only',
    triggers: ['upload.completed'],
    scope: 'onetime',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: 'One-Time Received', text: 'One-time data received for {{package}}.' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  await createTrail({
    name: 'Monthly Upload Only',
    triggers: ['upload.completed'],
    scope: 'monthly',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: 'Monthly Received', text: 'Monthly data received for {{package}}.' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  const oneTimeOrder = await Order.create({
    userId: customer._id,
    totalAmount: 9999,
    price: 9999,
    isWebsiteProject: true,
    isServicePlan: false,
    salesPackage: { package: { id: 'starter-web', name: 'Starter Web', billing: 'one_time' } },
    orderItems: [{ name: 'Starter Web', quantity: 1, originalPrice: 9999, finalPrice: 9999 }],
  });

  const upload = await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: oneTimeOrder._id,
    title: 'Brand assets',
  });

  await uploadCompleted(upload);
  await worker.processActionRules(new Date(Date.now() + 60000));

  assert.equal(sent.length, 1);
  assert.ok(sent[0].mail.text.includes('One-time data received'));
});

test('orderHasUpload SSOT detects actual UpdateRequest on One-Time projects and prevents false inactivity deactivation', async () => {
  const Order = require('../models/orderProductModel');
  const UpdateRequest = require('../models/updateRequestModel');
  const { deactivateInactiveOneTimeProjects } = require('../cron/servicePlanRenewalCron');

  const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
  const project = await Order.create({
    userId: customer._id,
    totalAmount: 9999,
    price: 9999,
    paidAmount: 9999,
    paymentComplete: true,
    isWebsiteProject: true,
    isServicePlan: false,
    orderVisibility: 'approved',
    projectProgress: 10,
    approvedAt: oldDate,
    createdAt: oldDate,
    projectSnapshot: {
      displayName: 'One-Time Site',
      salesAgreement: {
        package: {
          portalUploads: true,
          inactivityDeactivateDays: 10,
          inactivityCondition: 'upload_pending',
        },
      },
    },
  });

  assert.equal(await worker.hasOneTimeProjectUpload(project), false);

  await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: project._id,
    title: 'Initial content',
  });

  assert.equal(await worker.hasOneTimeProjectUpload(project), true);
  assert.equal(await worker.hasOneTimeProjectUpload(project, new Set([String(project._id)])), true);

  const deactivatedCount = await deactivateInactiveOneTimeProjects(new Date());
  assert.equal(deactivatedCount, 0);
  const fresh = await Order.findById(project._id).lean();
  assert.notEqual(fresh.projectDeactivated, true);
});

test('upload.downloaded fires for One-Time & Monthly, stops upload.completed admin reminder, and markUnderReviewOnDownload does not double-fire plan.upload_updated', async () => {
  const Order = require('../models/orderProductModel');
  const UpdateRequest = require('../models/updateRequestModel');
  const Run = require('../models/communicationReminderRunModel');
  const { ACTIONS, uploadCompleted, uploadDownloaded } = require('../helpers/actionEvents');
  const { createTrail } = require('../helpers/communicationTrails');
  const { markUnderReviewOnDownload, setUploadStatus } = require('../helpers/uploadStatus');
  const { uploadStatus } = require('../helpers/servicePlanNotifications');

  assert.equal(ACTIONS['upload.downloaded'].entityType, 'order');
  assert.equal(ACTIONS['upload.downloaded'].canStop, true);

  await createTrail({
    name: 'Upload Follow-Up + Download Start',
    triggers: ['upload.completed'],
    scope: 'all',
    instant: {
      audience: 'off',
      client: { channel: 'whatsapp', subject: '', text: '' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [{
      audience: 'admin',
      clientMode: 'separate',
      adminMode: 'separate',
      clientSteps: [],
      adminSteps: [{ amount: 2, unit: 'hours', pos: 'after', channel: 'whatsapp', subject: 'Download Reminder', text: 'Download upload for {{package}}.' }],
      countDaysFrom: 'trigger_date',
      condition: 'any',
      stopOn: ['upload.downloaded'],
    }],
  }, admin._id);

  await createTrail({
    name: 'Client Work Started on Download',
    triggers: ['upload.downloaded'],
    scope: 'onetime',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: 'Work Started', text: 'We downloaded your files for {{package}} ({{progress}}).' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  await createTrail({
    name: 'Manual Status Update Only',
    triggers: ['plan.upload_updated'],
    scope: 'monthly',
    instant: {
      audience: 'client',
      client: { channel: 'whatsapp', subject: 'Status Changed', text: 'Status updated for {{package}}.' },
      admin: { channel: 'whatsapp', subject: '', text: '' },
    },
    reminders: [],
  }, admin._id);

  const oneTimeOrder = await Order.create({
    userId: customer._id,
    totalAmount: 4999,
    price: 4999,
    isWebsiteProject: true,
    isServicePlan: false,
    projectProgress: 20,
    salesPackage: { package: { id: 'one-time-site', name: 'One-Time Site', billing: 'one_time' } },
  });
  const oneTimeUpload = await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: oneTimeOrder._id,
    title: 'Project assets',
    awaitingFirstDownload: true,
  });

  await uploadCompleted(oneTimeUpload);
  await worker.processActionRules(new Date(Date.now() + 1000));
  assert.equal(await Run.countDocuments({ action: 'upload.completed', status: 'scheduled' }), 1);

  await uploadDownloaded(oneTimeUpload, { downloadedBy: admin._id });
  await worker.processActionRules(new Date(Date.now() + 2000));

  assert.equal(await Run.countDocuments({ action: 'upload.completed', status: 'scheduled' }), 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mail.values.package, 'One-Time Site');
  assert.equal(sent[0].mail.values.progress, '20%');

  const monthlyOrder = await Order.create({
    userId: customer._id,
    totalAmount: 1999,
    price: 1999,
    isServicePlan: true,
    servicePlanStatus: 'active',
    salesPackage: { package: { id: 'monthly-care', name: 'Monthly Care', billing: 'monthly' } },
  });
  const monthlyUpload = await UpdateRequest.create({
    userId: customer._id,
    updatePlanId: monthlyOrder._id,
    title: 'Monthly assets',
    awaitingFirstDownload: true,
  });

  const ActionEvent = require('../models/communicationActionEventModel');
  await markUnderReviewOnDownload(monthlyUpload._id, admin._id);
  await new Promise(r => setTimeout(r, 40));
  await worker.processActionRules(new Date(Date.now() + 3000));
  assert.equal((await UpdateRequest.findById(monthlyUpload._id).lean()).status, 'under_review');
  assert.equal(await ActionEvent.countDocuments({ action: 'plan.upload_updated' }), 0);

  const inProgRes = await setUploadStatus({ requestId: monthlyUpload._id, status: 'in_progress', note: 'Starting work', actorId: admin._id });
  await uploadStatus(monthlyUpload._id, 'in_progress', 'Starting work', inProgRes.step);
  assert.equal(await ActionEvent.countDocuments({ action: 'plan.upload_in_progress' }), 1);

  const pauseRes = await setUploadStatus({ requestId: monthlyUpload._id, status: 'paused', note: 'Need OTP', actorId: admin._id });
  await uploadStatus(monthlyUpload._id, 'paused', 'Need OTP', pauseRes.step);
  assert.equal(await ActionEvent.countDocuments({ action: 'plan.upload_paused' }), 1);
  const pauseEvent = await ActionEvent.findOne({ action: 'plan.upload_paused' }).lean();
  assert.equal(pauseEvent.details.developerComment, 'Need OTP');

  const resumeRes = await setUploadStatus({ requestId: monthlyUpload._id, status: 'in_progress', note: 'Resuming', actorId: admin._id });
  await uploadStatus(monthlyUpload._id, 'in_progress', 'Resuming', resumeRes.step);
  assert.equal(await ActionEvent.countDocuments({ action: 'plan.upload_in_progress' }), 2);

  const manualRes = await setUploadStatus({ requestId: monthlyUpload._id, status: 'completed', note: 'Done', actorId: admin._id });
  await uploadStatus(monthlyUpload._id, 'completed', 'Done', manualRes.step);
  await worker.processActionRules(new Date(Date.now() + 4000));
  assert.equal(await ActionEvent.countDocuments({ action: 'plan.upload_completed' }), 1);
  assert.equal(sent.at(-1).mail.values.package, 'Monthly Care');
});
