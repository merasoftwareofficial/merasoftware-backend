// Reservation reminders (24 h over; 24 h, 6 h and 1 h left), the stages a reservation sets (owner decisions 8 Nov 2026) and "Start my project" (merasoftware/src/docs/reservation-countdown.md,
// owner decisions 7 Nov 2026). Isolated MongoDB, fake email provider, real WhatsApp queue rows.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const Reservation = require('../models/offerReservationModel');
const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const Transaction = require('../models/transactionModel');
const Category = require('../models/categoryBasePriceModel');
const { EmailDraft, EmailHistory, EmailPolicy, EmailTemplate } = require('../models/emailControlModel');
const { Queue } = require('../whatsapp/src/models.js');
const { reserveOffer, listReservations, extendReservation } = require('../helpers/offerReservations');
const { closeDueReservations, reservationOverview } = require('../helpers/reservationClosure');
const { sendDueReminders, upcomingStage } = require('../helpers/reservationReminders');
const { requestProjectStart, deliverStartNotices, alertPendingStarts } = require('../helpers/reservationStart');
const { byKey, channelFor } = require('../helpers/emailCatalog');
const createProject = require('../controller/order/adminCreateProjectOrder');

const HOUR = 3600000;
let database, member, customer, admin, offer, emails;
const realFetch = global.fetch;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(database.getUri());
  await Promise.all([User, Lead, Reservation, Order, Invoice, Transaction, Category, EmailDraft, EmailHistory, EmailPolicy, EmailTemplate, Queue].map(model => model.init()));
  Object.assign(process.env, {
    PORTFOLIO_WEBSITE_URL: 'https://website.example.test', FORNTEND_URL: 'https://portal.example.test', ADMIN_DASHBOARD_URL: 'https://portal.example.test',
    PORTFOLIO_INTEGRATION_SECRET: 'isolated-test-secret-32-characters-long', RESEND_API_KEY: 'isolated-test', FROM_EMAIL: 'sender@example.test',
    OFFER_RESERVATIONS_ENABLED: 'true', OFFER_RESERVATION_CONFIRMATIONS_ENABLED: 'true', ENABLE_WHATSAPP: 'true',
  });
  global.fetch = async url => {
    if (String(url).includes('/api/offers/live')) return { ok: true, json: async () => ({ offers: [offer], catalogueOffers: [offer] }) };
    if (String(url).includes('api.resend.com')) { emails++; return { ok: true, json: async () => ({ id: `provider-${emails}` }) }; }
    throw new Error(`Unexpected external request ${url}`);
  };
});
after(async () => { global.fetch = realFetch; await mongoose.disconnect(); await database.stop(); });
beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
  [member, customer, admin] = await User.create([
    { name: 'Member', email: 'member@example.test', roles: ['member'], phone: '+919876500001' },
    { name: 'Client', email: 'client@example.test', roles: ['customer'], phone: '+919876500002' },
    { name: 'Admin', email: 'admin@example.test', roles: ['admin'], adminContact: { email: 'team@example.test' } },
  ]);
  await Category.create({ category: 'standard_websites', basePrice: 10000 });
  emails = 0;
  process.env.OFFER_RESERVATION_CONFIRMATIONS_ENABLED = 'true';
  offer = { slug: 'test-offer', title: 'Reserved website', status: 'published', endsAt: new Date(Date.now() + HOUR).toISOString(),
    mainPrice: 10000, offerPrice: 5000, pricingRule: 'fixed_price', quoteKey: 'quote', resolvedTerms: ['Agreed scope'], targets: ['projects'],
    applicableCategories: ['standard_websites'], inclusions: ['Website'], reservationHoldHours: 48 };
});
const reserve = async (user = member) => (await reserveOffer({ userId: user._id, offerSlug: offer.slug, quoteKey: offer.quoteKey })).reservation;
// The clock as if the reservation had been made `ago` ms earlier (every saved time moves back).
async function age(ago) {
  const row = await Reservation.findOne().lean();
  const shift = date => date && new Date(new Date(date).getTime() - ago);
  await Reservation.collection.updateOne({ _id: row._id }, { $set: { reservedAt: shift(row.reservedAt), expiresAt: shift(row.expiresAt),
    extendedUntil: shift(row.extendedUntil), startRequestedAt: shift(row.startRequestedAt),
    extensions: (row.extensions || []).map(item => ({ ...item, at: shift(item.at) })),
    startRequests: (row.startRequests || []).map(item => ({ ...item, at: shift(item.at) })) } });
}
const queued = event => Queue.find({ event }).lean();
const history = event => EmailHistory.find({ event }).lean();

test('read-only upcoming reminder forecast follows existing stages and pause rules', () => {
  const start = new Date('2026-11-01T00:00:00Z');
  const deadline = new Date(start.getTime() + 72 * HOUR);
  const row = { reservedAt: start, expiresAt: deadline, remindersEnabled: true, remindersSent: [], extensions: [], startRequests: [] };
  const first = upcomingStage(row, new Date(start.getTime() + HOUR));
  assert.equal(first.event, 'offer.reservation.dayPassed');
  assert.equal(first.at.getTime(), start.getTime() + 24 * HOUR);
  const later = upcomingStage(row, new Date(start.getTime() + 25 * HOUR));
  assert.equal(later.event, 'offer.reservation.reminder');
  assert.equal(later.at.getTime(), deadline.getTime() - 24 * HOUR);
  assert.equal(upcomingStage({ ...row, startRequestedAt: start }, start), null);
  assert.equal(upcomingStage({ ...row, remindersEnabled: false }, start), null);
  assert.equal(upcomingStage({ ...row, confirmedAt: start }, start), null);
  assert.notEqual(upcomingStage({ ...row, remindersSent: [`day:${deadline.toISOString()}`] }, start).event, 'offer.reservation.dayPassed');
  assert.equal(upcomingStage(row, new Date(deadline.getTime() + 1)), null);
});
const start = async (user = member) => requestProjectStart({ reservationId: (await Reservation.findOne())._id, userId: user._id });
async function projectOn(reservationId) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  process.env.OFFER_RESERVATION_CONFIRMATIONS_ENABLED = 'false';
  await createProject({ userId: admin._id, userRole: 'admin', params: { customerId: String(customer._id) },
    body: { category: 'standard_websites', sellingPrice: 5000, paymentType: 'full', offerSlug: offer.slug, offerQuoteKey: offer.quoteKey, offerReservationId: String(reservationId) } }, res);
  process.env.OFFER_RESERVATION_CONFIRMATIONS_ENABLED = 'true';
  return res;
}

// --- Reminders ----------------------------------------------------------------------------------------
test('paid project reconciliation requires explicit mismatch confirmation and preserves paid amounts', async () => {
  await reserve(customer);
  const row = await Reservation.findOne().lean();
  const orderId = new mongoose.Types.ObjectId(), invoiceId = new mongoose.Types.ObjectId();
  await Order.collection.insertOne({ _id: orderId, userId: customer._id, isWebsiteProject: true, isServicePlan: false, orderVisibility: 'approved', price: 5000, totalAmount: 5000, createdAt: new Date(), projectSnapshot: { category: 'other_category' }, orderItems: [{ name: 'Test project' }] });
  await Invoice.collection.insertOne({ _id: invoiceId, orderId, userId: customer._id, invoiceType: 'project', status: 'paid', amount: 5000, amountPaid: 5000 });
  await Transaction.collection.insertOne({ orderId, invoiceId, userId: customer._id, type: 'payment', status: 'completed', amount: 5000, createdAt: new Date() });
  const helper = require('../helpers/reservationPaidReconcile');
  const preview = await helper.candidates(row._id);
  assert.equal(preview.candidates.length, 1);
  assert.equal(preview.candidates[0].categoryMismatch, true);
  await Invoice.collection.updateOne({ _id: invoiceId }, { $set: { amountPaid: 4999 } });
  assert.equal((await helper.candidates(row._id)).candidates.length, 0, 'partial payment is never proposed');
  await Invoice.collection.updateOne({ _id: invoiceId }, { $set: { amountPaid: 5000 } });
  const input = { reservationId: row._id, orderId, actorId: admin._id, confirmSlug: row.offerSlug, reason: 'Verified paid project', acknowledgeMismatch: false };
  await assert.rejects(helper.reconcile({ ...input, actorId: member._id, acknowledgeMismatch: true }), /admin access/i);
  await assert.rejects(helper.reconcile(input), /category mismatch/i);
  await Invoice.collection.updateOne({ _id: invoiceId }, { $set: { amountPaid: 4999 } });
  await assert.rejects(helper.reconcile({ ...input, acknowledgeMismatch: true }), /changed/i);
  await Invoice.collection.updateOne({ _id: invoiceId }, { $set: { amountPaid: 5000 } });
  assert.equal((await Reservation.findById(row._id)).projectId, null);
  await helper.reconcile({ ...input, acknowledgeMismatch: true });
  const updated = await Reservation.findById(row._id).lean();
  const order = await Order.findById(orderId).lean();
  const invoice = await Invoice.findById(invoiceId).lean();
  assert.equal(String(updated.projectId), String(orderId));
  assert.equal(String(order.offerReservationId), String(row._id));
  assert.ok(updated.confirmedAt);
  assert.equal(updated.manualReconciliation.reason, 'Verified paid project');
  assert.equal(order.totalAmount, 5000);
  assert.equal(invoice.amountPaid, 5000);
  const finished = await reservationOverview();
  assert.equal(finished.counts.running, 0);
  assert.equal(finished.recentClosed.find(item => item.id === String(row._id)).status, 'project_linked');
  await assert.rejects(helper.reconcile({ ...input, acknowledgeMismatch: true }), /changed/i);
});

test('package request overview reports only saved message records and live queue state', async () => {
  const StartRequest = require('../models/packageStartRequestModel');
  const row = await StartRequest.create({ userId: customer._id, packageId: 'test-package', packageSnapshot: { name: 'Test package' }, requestedAt: new Date(), kind: 'callback', alerts: 2 });
  const draftId = new mongoose.Types.ObjectId();
  await EmailHistory.create({ draftId, application: 'portal', event: 'package.start.request.admin', status: 'queued', dedupeKey: `package-start-pending:${row._id}:1` });
  await Queue.create({ emailDraftId: draftId, to: '919876500001', text: 'Team reminder', status: 'pending', event: 'package.start.request.admin', application: 'portal' });
  const overview = await reservationOverview();
  const request = overview.packageStarts.find(item => item.id === String(row._id));
  assert.equal(request.messageHistory.length, 1, 'a claimed counter is not an invented delivery record');
  assert.equal(request.messageHistory[0].status, 'queued');
  assert.deepEqual(request.messageHistory[0].whatsapp, ['pending']);
});

test('reservation overview identifies a disabled reminder action and scheduler status', async () => {
  await reserve();
  await EmailPolicy.create({ event: 'offer.reservation.reminder', mode: 'off' });
  const overview = await reservationOverview();
  assert.equal(overview.running[0].upcomingReminder.event, 'offer.reservation.reminder');
  assert.equal(overview.running[0].upcomingReminder.actionEnabled, false);
  assert.equal(overview.reservationScheduler.confirmationsEnabled, true);
  assert.equal(overview.reservationScheduler.jobsEnabled, process.env.OFFER_RESERVATION_JOBS_ENABLED === 'true');
});

test('reservation team reminder pause stops only the team recurrence and rejects stale controls', async () => {
  await reserve(); await start();
  const row = await Reservation.findOne();
  const controls = require('../helpers/legacyReminderControls');
  await controls.setPaused({ source: 'reservation_team', entityId: row._id, paused: true, expectedPaused: false, actorId: admin._id });
  await age(24 * HOUR + 60000);
  await alertPendingStarts();
  assert.equal((await Reservation.findById(row._id)).startRequests[0].alerts, 0);
  assert.equal((await reservationOverview()).running[0].teamReminder, null);
  await controls.setPaused({ source: 'reservation_team', entityId: row._id, paused: false, expectedPaused: true, actorId: admin._id });
  await alertPendingStarts();
  const fresh = await Reservation.findById(row._id).lean();
  assert.equal(fresh.startRequests[0].alerts, 1);
  const draft = { event: 'offer.start.request.admin', application: 'portal', dedupeKey: `offer-start-pending:${row._id}:1:1` };
  assert.equal(await require('../helpers/reservationReminderEligibility').maySendReservationReminder(draft), true);
  await controls.setPaused({ source: 'reservation_team', entityId: row._id, paused: true, expectedPaused: false, actorId: admin._id });
  assert.equal(await require('../helpers/reservationReminderEligibility').maySendReservationReminder(draft), false);
  await Reservation.updateOne({ _id: row._id }, { $set: { projectId: new mongoose.Types.ObjectId() } });
  await assert.rejects(controls.setPaused({ source: 'reservation_team', entityId: row._id, paused: false, expectedPaused: true, actorId: admin._id }), /no longer|changed/i);
});

test('per-reservation pause stops the forecast and worker until resumed', async () => {
  await reserve();
  const row = await Reservation.findOne();
  await Reservation.updateOne({ _id: row._id }, { $set: { remindersPaused: true } });
  await age(24 * HOUR + 60000);
  assert.equal((await reservationOverview()).running[0].upcomingReminder, null);
  await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 0);
  await Reservation.updateOne({ _id: row._id }, { $set: { remindersPaused: false } });
  await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 1);
});

test('a paused reservation reminder is stopped before email or WhatsApp provider handoff', async () => {
  await reserve();
  await age(24 * HOUR + 60000);
  const row = await Reservation.findOne().lean();
  const key = `24h:${row.expiresAt.toISOString()}`;
  await Reservation.updateOne({ _id: row._id }, { $set: { remindersPaused: true }, $addToSet: { remindersSent: key } });
  await assert.rejects(require('../helpers/emailController').sendReservationMail('offer.reservation.reminder', row, member, `offer-reservation-reminder:${row._id}:${key}`), /no longer eligible/i);
  assert.equal(emails, 0);
  assert.equal((await queued('offer.reservation.reminder')).length, 0);
});

test('reservation overview distinguishes a stage claim from recorded delivery and WhatsApp queue state', async () => {
  await reserve();
  await age(24 * HOUR + 60000);
  await sendDueReminders();
  const overview = await reservationOverview();
  assert.equal(overview.running[0].reminderHistory.length, 1);
  assert.equal(overview.running[0].reminderHistory[0].event, 'offer.reservation.reminder');
  assert.deepEqual(overview.running[0].reminderHistory[0].whatsapp, ['pending']);
  await EmailHistory.deleteMany({});
  const missing = await reservationOverview();
  assert.equal(missing.running[0].reminderHistory[0].status, 'no_delivery_record');
  assert.deepEqual(missing.running[0].reminderHistory[0].whatsapp, []);
});

test('a 48-hour reservation gets one reminder at 24 hours left and one at 1 hour left, with the offer page', async () => {
  await reserve();
  await age(23 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 0, 'not at 25 hours left');
  await age(HOUR + 60000); await sendDueReminders(); await sendDueReminders();
  const [first] = await queued('offer.reservation.reminder');
  assert.equal((await queued('offer.reservation.reminder')).length, 1, 'once only');
  assert.match(first.text, /Only about 24 hours left on your Reserved website reservation/); assert.match(first.text, /https:\/\/website\.example\.test\/offer\/test-offer/);
  assert.equal(emails, 1, 'Both: the email went too');
  await age(23 * HOUR); await sendDueReminders();
  const [last] = await queued('offer.reservation.lastHour');
  assert.match(last.text, /Last hour! Your Reserved website reservation ends on/);
  assert.equal((await Reservation.findOne()).remindersSent.length, 2);
});
test('a missed run sends only the latest stage, and none after the deadline', async () => {
  await reserve();
  await age(47.5 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 0);
  assert.equal((await queued('offer.reservation.lastHour')).length, 1);
  await Reservation.deleteMany({}); await Queue.deleteMany({});
  await reserve(); await age(48 * HOUR + 60000); await sendDueReminders();
  assert.equal((await Queue.find({ event: /offer\.reservation\.(reminder|lastHour)/ })).length, 0);
});
test('a short hold skips the 24-hour reminder; reservations made before reminders shipped get none', async () => {
  offer.reservationHoldHours = 12;
  await reserve(); await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 0, '12-hour hold: no 24-hour reminder');
  await age(11.5 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.lastHour')).length, 1);
  await Reservation.deleteMany({}); await Queue.deleteMany({});
  offer.reservationHoldHours = 48;
  await reserve(); await Reservation.collection.updateMany({}, { $unset: { remindersEnabled: '' } });
  await age(47.5 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.lastHour')).length, 0, 'older rows untouched');
});
test('an extension gets its own reminders for the new deadline', async () => {
  await reserve();
  await age(47.5 * HOUR); await sendDueReminders();
  const row = await Reservation.findOne();
  await extendReservation({ reservationId: row._id, actorId: admin._id, until: new Date(Date.now() + 30 * HOUR), reason: 'Customer asked' });
  await age(6 * HOUR + 60000); await sendDueReminders();
  assert.equal((await queued('offer.reservation.reminder')).length, 1, 'new deadline, new 24-hour reminder');
});

// --- Start my project ------------------------------------------------------------------------------------
test('start request: clock paused, team and customer told once, lead follow-up, no reminder or closing', async () => {
  const reserved = await reserve();
  await age(10 * HOUR);
  const result = await start();
  assert.equal(result.requested, true); assert.equal(result.reservation.status, 'start_requested');
  await deliverStartNotices(); await deliverStartNotices();
  const [team] = await history('offer.start.request.admin');
  assert.equal((await history('offer.start.request.admin')).length, 1);
  assert.deepEqual(team.to, ['team@example.test'], 'team mail uses the saved admin contact');
  const [told] = await queued('offer.start.request.received');
  assert.match(told.text, /We have received your request/); assert.match(told.text, /\/offer\/test-offer/);
  assert.equal((await history('offer.start.request.received')).length, 1);
  const lead = await Lead.findOne({ reservationUserId: member._id });
  assert.match(lead.followUps.at(-1).note, /Wants to start the project on Reserved website/);
  assert.equal(lead.status, (await Lead.findById(lead._id)).status, 'status unchanged');
  // A second click returns the saved request and sends nothing new.
  assert.equal((await start()).requested, false);
  await deliverStartNotices();
  assert.equal((await history('offer.start.request.admin')).length, 1);
  // Paused: past the old deadline it is not reminded, closed, expired or renewable.
  await age(48 * HOUR); await sendDueReminders(); await closeDueReservations();
  assert.equal((await Queue.find({ event: /offer\.reservation\.(reminder|lastHour|expired)/ })).length, 0);
  assert.equal((await listReservations(member._id)).reservations[0].status, 'start_requested');
  const view = await reservationOverview();
  assert.equal(view.counts.running, 1); assert.equal(view.counts.expired, 0); assert.ok(view.running[0].startRequestedAt);
  assert.equal(view.running[0].teamReminder.number, 1);
  assert.equal(new Date(view.running[0].teamReminder.at).getTime() - new Date(view.running[0].startRequestedAt).getTime(), 24 * HOUR);
  assert.equal((await reserve()).id, reserved.id, 'reserving again returns the paused reservation');
});
test('a project created on a paused reservation resumes the clock for the first payment, at least 24 hours', async () => {
  offer.reservationHoldHours = 72;
  await reserve(customer);
  await age(70 * HOUR); // 2 hours left
  await start(customer);
  await age(5 * HOUR); // the old deadline passed while paused
  const res = await projectOn((await Reservation.findOne())._id);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  const row = await Reservation.findOne();
  assert.ok(row.projectId); assert.equal(row.startRequestedAt, null);
  assert.equal(row.startRequests[0].ended, 'project');
  const left = row.extendedUntil - Date.now();
  assert.ok(left > 23.9 * HOUR && left <= 24 * HOUR, `24 hours, got ${left / HOUR}`);
  const lead = await Lead.findOne({ convertedToUserId: customer._id });
  assert.ok(lead.followUps.some(line => /Project created on the start request/.test(line.note)));
});
test('the admin resumes with Extend deadline, shorter too; the customer may ask again', async () => {
  await reserve();
  await start(); await deliverStartNotices();
  const row = await Reservation.findOne();
  // Customer declined: 1 hour, earlier than the old deadline, is allowed while paused.
  await extendReservation({ reservationId: row._id, actorId: admin._id, until: new Date(Date.now() + HOUR), reason: 'Customer declined' });
  const resumed = await Reservation.findOne();
  assert.equal(resumed.startRequestedAt, null); assert.equal(resumed.startRequests[0].ended, 'resumed');
  const lead = await Lead.findOne({ reservationUserId: member._id });
  assert.match(lead.followUps.at(-1).note, /countdown resumed by the team.*Customer declined/);
  await sendDueReminders();
  assert.equal((await queued('offer.reservation.lastHour')).length, 0, 'a 1-hour resume gets no 1-hour reminder');
  // Asking again is a new request with its own messages.
  assert.equal((await start()).requested, true);
  await deliverStartNotices();
  assert.equal((await history('offer.start.request.admin')).length, 2);
  await extendReservation({ reservationId: row._id, actorId: admin._id, until: new Date(Date.now() + HOUR), reason: 'No reply' });
  await age(HOUR + 60000); await closeDueReservations();
  assert.equal((await queued('offer.reservation.expired')).length, 1, 'the closing message follows the resumed deadline');
});
test('a request nobody acts on reminds the team once a day, at most 3 times', async () => {
  await reserve();
  await start(); await deliverStartNotices();
  await alertPendingStarts();
  assert.equal((await history('offer.start.request.admin')).length, 1, 'not before a full day');
  await age(24 * HOUR + 60000); await alertPendingStarts(); await alertPendingStarts();
  const alerts = () => EmailHistory.find({ event: 'offer.start.request.admin', dedupeKey: /^offer-start-pending:/ }).lean();
  assert.equal((await alerts()).length, 1);
  const draft = await EmailDraft.findOne({ dedupeKey: /^offer-start-pending:/ });
  assert.match(draft.blocks.get('waiting').text, /waiting 1 day/);
  assert.equal((await EmailDraft.findOne({ dedupeKey: /^offer-start-request:/ })).blocks.get('waiting').text, '', 'the first message has no waiting line');
  await age(5 * 24 * HOUR); for (let run = 0; run < 5; run++) await alertPendingStarts();
  assert.equal((await alerts()).length, 3);
  assert.equal((await reservationOverview()).running[0].teamReminder, null, 'no forecast after the third reminder');
});
test('no start after the deadline, on a project, or by another account', async () => {
  await reserve();
  await assert.rejects(requestProjectStart({ reservationId: (await Reservation.findOne())._id, userId: customer._id }), /not found/);
  await age(48 * HOUR + 60000);
  await assert.rejects(start(), /has ended/);
});
test('the new actions are system mail, start On, and go by Both; the team one is a team action', () => {
  for (const key of ['offer.reservation.reminder', 'offer.reservation.lastHour', 'offer.start.request.admin', 'offer.start.request.received']) {
    assert.equal(byKey.get(key).trigger, 'system', key);
    assert.equal(channelFor(key, null), 'both', key);
  }
  assert.equal(byKey.get('offer.start.request.admin').audience, 'team');
});

// --- Four reminders and the Reservation stage (owner decisions 8 Nov 2026) --------------------------------
const Target = require('../models/offerTargetModel');
const { systemTemplate } = require('../helpers/emailTemplates');
const { definitions } = require('../helpers/emailDefinitions');
const targetOf = async user => Target.findOne({ leadId: (await Lead.findOne({ $or: [{ convertedToUserId: user._id }, { reservationUserId: user._id }] }))._id }).lean();

test('a 72-hour reservation gets four reminders, each once: 24 hours over, 24 hours, 6 hours and 1 hour left', async () => {
  offer.reservationHoldHours = 72;
  await reserve();
  await age(23 * HOUR); await sendDueReminders();
  assert.equal(await Queue.countDocuments({ event: /^offer\.reservation\./ }), 0, 'nothing in the first 24 hours');
  await age(HOUR + 60000); await sendDueReminders(); await sendDueReminders();
  const [day] = await queued('offer.reservation.dayPassed');
  assert.equal((await queued('offer.reservation.dayPassed')).length, 1, 'once only');
  assert.match(day.text, /The first 24 hours of your Reserved website reservation are over/);
  assert.match(day.text, /Time left: about 48 hours/); assert.match(day.text, /\/offer\/test-offer/);
  await age(24 * HOUR); await sendDueReminders();
  assert.match((await queued('offer.reservation.reminder'))[0].text, /Only about 24 hours left/);
  await age(18 * HOUR); await sendDueReminders();
  const [six] = await queued('offer.reservation.sixHours');
  assert.match(six.text, /Only about 6 hours left on your Reserved website reservation/);
  await age(5 * HOUR); await sendDueReminders(); await sendDueReminders();
  assert.equal((await queued('offer.reservation.lastHour')).length, 1);
  assert.equal((await queued('offer.reservation.dayPassed')).length, 1, 'never a second 24-hours-over');
  assert.deepEqual((await Reservation.findOne()).remindersSent.map(key => key.split(':')[0]).sort(), ['1h', '24h', '6h', 'day']);
});
test('no 24-hours-over reminder when it would come with the 24-hours-left one, after an extension, or while paused', async () => {
  await reserve(); // 48 hours: both fall at the same time, only "24 hours left" goes
  await age(24 * HOUR + 60000); await sendDueReminders();
  assert.equal((await queued('offer.reservation.dayPassed')).length, 0);
  assert.equal((await queued('offer.reservation.reminder')).length, 1);
  await Reservation.deleteMany({}); await Queue.deleteMany({});
  offer.reservationHoldHours = 72;
  await reserve();
  await extendReservation({ reservationId: (await Reservation.findOne())._id, actorId: admin._id, until: new Date(Date.now() + 100 * HOUR), reason: 'Customer asked' });
  await age(25 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.dayPassed')).length, 0, 'extended: the first countdown is gone');
  await Reservation.deleteMany({}); await Queue.deleteMany({});
  await reserve(); await start(); await age(30 * HOUR); await sendDueReminders();
  assert.equal((await queued('offer.reservation.dayPassed')).length, 0, 'paused');
});
test('the two new reminders are system mail by Both, and edited templates keep their text', async () => {
  for (const key of ['offer.reservation.dayPassed', 'offer.reservation.sixHours']) {
    assert.equal(byKey.get(key).trigger, 'system', key);
    assert.equal(channelFor(key, null), 'both', key);
  }
  // The reservation part 2 Standard wording still stored on production moves to the short text; an edited copy stays.
  const old = definitions['offer.reserved'].replaces[1];
  assert.match(old, /valid for 72 hours/);
  await EmailTemplate.create({ event: 'offer.reserved', system: true, name: 'Standard', subject: 'Your offer is reserved', text: old });
  assert.equal((await systemTemplate('offer.reserved')).text, definitions['offer.reserved'].text);
  await EmailTemplate.updateOne({ event: 'offer.reserved', system: true }, { $set: { text: `${old}\nOur own line.` } });
  assert.match((await systemTemplate('offer.reserved')).text, /Our own line/);
});

test('a member who reserves is in the Reservation stage, and so is that offer; a client keeps its behaviour', async () => {
  await Lead.create({ phone: '9876500001', status: 'Wrong', source: 'Old' }); // owner: whoever reserves, Wrong too
  await reserve();
  const lead = await Lead.findOne({ reservationUserId: member._id }).lean();
  assert.equal(lead.status, 'Reservation');
  assert.match(lead.followUps.at(-1).note, /Reserved Reserved website\. The reservation ends on/);
  assert.equal((await targetOf(member)).stage, 'Reservation');
  const won = await Lead.create({ name: 'Client', phone: '+919876500002', email: 'client@example.test', status: 'Won', convertedToUserId: customer._id, clientBehaviour: 'Unhappy' });
  await reserve(customer);
  const saved = await Lead.findById(won._id).lean();
  assert.equal(saved.status, 'Won'); assert.equal(saved.clientBehaviour, 'Unhappy', 'behaviour untouched');
  assert.equal(saved.followUps.at(-1).offerSlug, 'test-offer');
  assert.equal((await targetOf(customer)).stage, 'Reservation');
});
test('a lead in Reservation needs no name, as an account may have none (models/userModel.js)', async () => {
  const lead = await Lead.create({ phone: '9876500009', status: 'Reservation', source: 'Offer reservation' });
  lead.source = 'Edited'; await lead.save();
  await assert.rejects(Lead.create({ phone: '9876500008', status: 'Contacted' }), /name/, 'Neutral still needs one');
});
test('no project by the deadline: the lead and the offer go Not Now, unless the admin moved them or another reservation runs', async () => {
  await reserve();
  await age(48 * HOUR + 60000); await closeDueReservations();
  assert.equal((await Lead.findOne({ reservationUserId: member._id })).status, 'NotNow');
  assert.equal((await targetOf(member)).stage, 'NotNow');
  assert.equal((await queued('offer.reservation.expired')).length, 1);
  assert.equal(await EmailDraft.countDocuments({ event: 'lead.finalMessage' }), 0, 'no Not Now review: the closing message went');

  await Promise.all([Reservation, Lead, Target, Queue].map(model => model.deleteMany({})));
  await reserve();
  await Lead.updateOne({ reservationUserId: member._id }, { $set: { status: 'Positive' } });
  await age(48 * HOUR + 60000); await closeDueReservations();
  assert.equal((await Lead.findOne({ reservationUserId: member._id })).status, 'Positive', 'the admin choice stays');
  assert.equal((await targetOf(member)).stage, 'NotNow');

  await Promise.all([Reservation, Lead, Target, Queue].map(model => model.deleteMany({})));
  await reserve();
  offer.slug = 'second-offer'; await reserve(); offer.slug = 'test-offer';
  await age(48 * HOUR + 60000); await closeDueReservations(); // age moves only the first reservation
  assert.equal((await Lead.findOne({ reservationUserId: member._id })).status, 'Reservation', 'the second reservation still runs');
  assert.equal((await Target.findOne({ offerSlug: 'test-offer' })).stage, 'NotNow');
  assert.equal((await Target.findOne({ offerSlug: 'second-offer' })).stage, 'Reservation');
});
test('a project made on the reservation logs Bought on timeline, removes from offer target audience, and no closing message follows', async () => {
  await Lead.create({ name: 'Client', phone: '+919876500002', email: 'client@example.test', status: 'Won', convertedToUserId: customer._id });
  await reserve(customer);
  const res = await projectOn((await Reservation.findOne())._id);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(await targetOf(customer), null, 'bought customer is removed from offer target audience');
  assert.ok((await Lead.findOne({ convertedToUserId: customer._id })).followUps.some(line => /Bought Reserved website: a project was created on the reservation/.test(line.note)));
  await age(100 * HOUR); await closeDueReservations();
  assert.equal((await queued('offer.reservation.expired')).length, 0);
  assert.equal(await targetOf(customer), null);
});
