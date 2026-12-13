const mongoose = require('mongoose');
const StartRequest = require('../models/packageStartRequestModel');
const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const { readPackages, fail, quotePackage, quotePackageChoice } = require('./salesPackages');
const { parsePhone } = require('./phoneNumber');

// "Start my project" on a package page without a running offer (merasoftware/src/docs/package-offers.md,
// owner decisions 7 Nov 2026). The same steps as the offer card's Start (reservationStart.js), without a
// reservation: the person's one lead gets a follow-up line, the team gets a message, and the team is reminded
// once a day (at most 3 times) until it creates the project or closes the request. Two kinds (model `kind`):
// a callback also tells the customer that the team will contact them; a buy (the customize page's "Get this
// package", which goes on to the payment popup) tells the team only, and the customer hears when the project is
// created (packagePurchase.js).
// Behind PACKAGE_START_REQUESTS_ENABLED until it is tested on a real phone.
const DAY = 24 * 3600000;
const ABANDON_DELAY_MS = 5 * 60 * 1000;
const CHECKOUT_EXPIRY_MS = 7 * DAY;
const CHECKOUT_CLEANUP_MS = 30 * DAY;
const cleanupDateFrom = (now = new Date()) => new Date(new Date(now).getTime() + CHECKOUT_CLEANUP_MS);

// Supersedes any older open `buy` checkouts for this user on OTHER packages/plans (Latest-Wins: 1 active buy checkout per user).
// Never touches `callback` requests. Returns superseded IDs so their scheduled/queued runs can be cancelled after commit.
async function supersedeOtherBuyCheckouts({ userId, keepPackageId, now = new Date(), session = null }) {
  const filter = { userId, kind: 'buy', closedAt: null, packageId: { $ne: keepPackageId } };
  const others = await StartRequest.find(filter).select('_id').session(session).lean();
  if (!others.length) return [];
  const ids = others.map(r => r._id);
  await StartRequest.updateMany(
    { _id: { $in: ids }, closedAt: null },
    { $set: { closedAt: now, closedReason: 'replaced', cleanupAt: cleanupDateFrom(now) } },
    session ? { session } : {},
  );
  return ids;
}

async function cancelRunsForCheckouts(ids = [], reason = 'Replaced by a newer checkout attempt.') {
  if (!ids.length) return;
  const Run = require('../models/communicationReminderRunModel');
  const keys = ids.flatMap(rawId => [`package_start:${String(rawId)}`, `checkout:${String(rawId)}`]);
  await Run.updateMany(
    { source: 'action', status: { $in: ['scheduled', 'queued'] }, matchKeys: { $in: keys } },
    { $set: { status: 'cancelled', reason } },
  ).catch(err => console.error('[checkout cancel superseded runs]', err.message));
}
const MAX_ALERTS = 3;
const LOCK_MS = 2 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const KINDS = ['buy', 'callback'];
const enabled = () => process.env.PACKAGE_START_REQUESTS_ENABLED === 'true';
const safeId = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80;

function buildPackageResumePath(packageId, choice) {
  const params = new URLSearchParams();
  if (choice?.paymentOption) params.set('pay', String(choice.paymentOption));
  if (Number(choice?.advanceAmount) > 0) params.set('advance', String(choice.advanceAmount));
  if (choice?.billingCycle) params.set('cycle', String(choice.billingCycle));
  if (Number(choice?.tenureMonths) > 0) params.set('months', String(choice.tenureMonths));
  const qs = params.toString();
  return `/package/${encodeURIComponent(packageId)}/customize${qs ? `?${qs}` : ''}`;
}

function buildPlanResumePath(planId, choice) {
  const params = new URLSearchParams();
  if (choice?.purchase) params.set('purchase', String(choice.purchase));
  if (Number(choice?.tenureMonths) > 0) params.set('months', String(choice.tenureMonths));
  if (Number(choice?.files) > 0) params.set('files', String(choice.files));
  if (Number(choice?.updates) > 0) params.set('updates', String(choice.updates));
  if (choice?.releaseMode) params.set('release', String(choice.releaseMode));
  const qs = params.toString();
  return `/plans/${encodeURIComponent(String(planId))}${qs ? `?${qs}` : ''}`;
}

const requestView = row => row && ({
  id: String(row._id), packageId: row.packageId, itemType: row.itemType || 'package',
  title: row.packageSnapshot?.name || row.packageId,
  kind: row.kind || 'callback',
  price: row.packageSnapshot?.price ?? null, category: row.packageSnapshot?.category || null, choice: row.packageSnapshot?.choice || null,
  quote: row.packageSnapshot?.quote || null, requestedAt: row.requestedAt, resumePath: row.resumePath || '',
  abandonedAt: row.abandonedAt || null, expiresAt: row.expiresAt || null,
  closedAt: row.closedAt || null,
  closedReason: row.closedReason || null, projectId: row.projectId ? String(row.projectId) : null,
  status: row.closedAt ? 'closed' : 'requested',
});

async function activeOwner(userId, session = null) {
  const user = await User.findById(userId).session(session);
  if (!user || user.isGuest || user.isActive === false || user.deletedAt) fail('An active permanent account is required', 403);
  return user;
}

async function listPackageStarts(userId) {
  await activeOwner(userId);
  const rows = await StartRequest.find({ userId }).sort({ requestedAt: -1 }).lean();
  // The running package projects (helpers/packagePurchase.js), so the page asks before a second purchase.
  const activeProjects = await require('./packagePurchase').activePackageProjects(userId);
  return { requests: rows.map(requestView), activeProjects, enabled: enabled() };
}

// The customer's choice on the customize page (package.md §3), as the request stores it.
const choiceFromQuote = quote => (quote.billing === 'monthly'
  ? { billingCycle: quote.monthly.billingCycle, tenureMonths: quote.monthly.tenureMonths }
  : { paymentOption: quote.paymentOption, ...(quote.advance ? { advanceAmount: quote.advance.selected } : {}) });

async function requestPlanBuyCheckout({ userId, planId, choice, countryCode, phone }, retry = true) {
  if (!mongoose.isValidObjectId(planId)) fail('Choose a valid service plan');
  const Product = require('../models/productModel');
  const plan = await Product.findOne({ _id: planId, category: 'service_plan', isServicePlan: true, retiredAt: null, archivedAt: null }).lean();
  if (!plan) fail('This service plan is not available.', 404);

  const enteredPhone = phone ? parsePhone({ countryCode, phone }) : null;
  await activeOwner(userId);

  const keyPackageId = `plan:${String(plan._id)}`;
  const cleanChoice = choice && typeof choice === 'object' ? {
    ...(choice.purchase ? { purchase: String(choice.purchase) } : {}),
    ...(Number(choice.tenureMonths) > 0 ? { tenureMonths: Number(choice.tenureMonths) } : {}),
    ...(Number(choice.files) > 0 ? { files: Number(choice.files) } : {}),
    ...(Number(choice.updates) > 0 ? { updates: Number(choice.updates) } : {}),
    ...(choice.releaseMode ? { releaseMode: String(choice.releaseMode) } : {}),
  } : null;

  let price = Number(plan.price || 0);
  let billing = cleanChoice?.purchase === 'one_time' ? 'one_time' : 'monthly';
  let quoteSummary = null;
  if (cleanChoice?.purchase) {
    try {
      const { resolvePurchase } = require('./servicePlanPurchase');
      const resolved = resolvePurchase(plan, cleanChoice);
      if (resolved?.quote) {
        price = Number(resolved.quote.firstPayment ?? resolved.quote.totalPrice ?? price);
        billing = resolved.quote.purchase === 'one_time' ? 'one_time' : 'monthly';
        quoteSummary = {
          finalPrice: Number(resolved.quote.totalPrice ?? price),
          dueNow: Number(resolved.quote.firstPayment ?? price),
          ...(resolved.quote.cyclePrice ? { cyclePrice: resolved.quote.cyclePrice, totalCycles: resolved.quote.totalCycles } : {}),
        };
      }
    } catch { /* fall back to base plan price; checkout tracking never blocks paying */ }
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHECKOUT_EXPIRY_MS);
  const resumePath = buildPlanResumePath(plan._id, cleanChoice);
  const snapshot = {
    id: keyPackageId,
    planId: String(plan._id),
    name: plan.serviceName || 'Service Plan',
    category: plan.categoryKey || 'service_plan',
    price,
    billing,
    ...(cleanChoice ? { choice: cleanChoice } : {}),
    ...(quoteSummary ? { quote: quoteSummary } : {}),
  };

  const open = await StartRequest.findOne({ userId, packageId: keyPackageId, closedAt: null }).lean();
  if (open) {
    const superseded = await supersedeOtherBuyCheckouts({ userId, keepPackageId: keyPackageId, now });
    if (superseded.length) await cancelRunsForCheckouts(superseded);
    if (!open.abandonedAt) {
      const updated = await StartRequest.findOneAndUpdate(
        { _id: open._id, closedAt: null, abandonedAt: null },
        { $set: { packageSnapshot: snapshot, resumePath, requestedAt: now, expiresAt } },
        { new: true },
      ).lean();
      return { request: requestView(updated || open), requested: false };
    }
    return { request: requestView(open), requested: false };
  }

  const { isClient, ensureWonLead } = require('./wonLead');
  let created, client = false, supersededIds = [];
  try {
    await mongoose.connection.transaction(async session => {
      created = null;
      supersededIds = [];
      const user = await activeOwner(userId, session);
      if (!user.phone && enteredPhone) {
        user.phone = enteredPhone; user.phoneVerified = false;
        await user.save({ session });
      }
      await User.updateOne({ _id: userId }, { $inc: { __v: 1 } }, { session });
      supersededIds = await supersedeOtherBuyCheckouts({ userId, keepPackageId: keyPackageId, now, session });
      client = isClient(user);
      let lead = null;
      if (!client && user.phone) {
        lead = (await require('./personLead').linkPersonLead(user, { session, source: 'Plan checkout started' })).lead;
      }
      [created] = await StartRequest.create([{
        userId, packageId: keyPackageId, itemType: 'plan', kind: 'buy',
        requestedAt: now, expiresAt, resumePath, leadId: lead?._id || null,
        packageSnapshot: snapshot,
      }], { session });
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const row = await StartRequest.findOne({ userId, packageId: keyPackageId, closedAt: null }).lean();
    if (!row) throw error;
    if (retry && !row.abandonedAt) return requestPlanBuyCheckout({ userId, planId, choice, countryCode, phone }, false);
    return { request: requestView(row), requested: false };
  }
  if (supersededIds.length) await cancelRunsForCheckouts(supersededIds);
  try {
    if (client && !created.leadId) {
      const lead = await ensureWonLead(await User.findById(userId));
      if (lead) await StartRequest.updateOne({ _id: created._id }, { $set: { leadId: lead._id } });
    }
  } catch (error) { console.error('[plan checkout] lead link:', error.message); }
  return { request: requestView(created.toObject()), requested: true };
}

async function requestPackageStart(input, retry = true) {
  const { userId, packageId, planId, itemType = 'package', choice, countryCode, phone, kind = 'callback', confirmRepeat = false } = input;
  if (itemType === 'plan' || (planId && !packageId)) {
    return requestPlanBuyCheckout({ userId, planId: planId || String(packageId || '').replace(/^plan:/, ''), choice, countryCode, phone }, retry);
  }
  if (kind !== 'buy' && !enabled()) fail('Starting a project from a package is not enabled yet', 503);
  if (!safeId(packageId)) fail('Choose a package');
  if (!KINDS.includes(kind)) fail('Choose how you want to start this package');
  const enteredPhone = phone ? parsePhone({ countryCode, phone }) : null;
  await activeOwner(userId);
  // "Proceed to pay" on a package whose project is still running asks the customer first (helpers/packagePurchase.js):
  // no new request and no team notice until they confirm a second one. A callback is never stopped.
  if (kind === 'buy' && confirmRepeat !== true) {
    const { activePackageProject, alreadyBought } = require('./packagePurchase');
    const running = await activePackageProject(userId, packageId);
    if (running) throw alreadyBought(running);
  }
  const item = (await readPackages()).find(row => row.id === packageId && row.status === 'published');
  if (!item) fail('This package is not available.', 404);
  let quoted = null;
  let price = item.discountedPrice ?? item.regularPrice;
  const hasChoice = !!choice && typeof choice === 'object';
  if (item.billing && (hasChoice || kind === 'buy')) {
    if (!hasChoice) fail('Choose how you want to buy this package');
    quoted = quotePackageChoice(item, (await require('./websiteOffers').fetchWebsiteCatalogue()).offers, choice);
    price = quoted.finalPrice;
  } else if (item.billing) {
    try { price = quotePackage(item, (await require('./websiteOffers').fetchWebsiteCatalogue()).offers).quote.finalPrice; } catch { /* normal price */ }
  }
  const now = new Date();
  const savedChoice = quoted ? choiceFromQuote(quoted) : (hasChoice ? choice : null);
  const resumePath = kind === 'buy' ? buildPackageResumePath(packageId, savedChoice) : '';
  const expiresAt = kind === 'buy' ? new Date(now.getTime() + CHECKOUT_EXPIRY_MS) : null;
  const snapshot = {
    id: item.id, name: item.name, category: item.category, regularPrice: item.regularPrice, price,
    ...(quoted ? { billing: quoted.billing, choice: savedChoice, quote: { finalPrice: quoted.finalPrice, dueNow: quoted.dueNow,
      offerSlug: quoted.offer?.slug || null, ...(quoted.monthly ? { cyclePrice: quoted.monthly.cyclePrice, totalCycles: quoted.monthly.totalCycles } : {}) } } : {}),
  };

  // A repeat click returns the open request; for an open buy before 5-min abandonment, refresh its choice/resumePath/requestedAt.
  // A callback asked for while a buy is open replaces it below.
  const open = await StartRequest.findOne({ userId, packageId, closedAt: null }).lean();
  if (open && !(open.kind === 'buy' && kind === 'callback')) {
    if (kind === 'buy') {
      const superseded = await supersedeOtherBuyCheckouts({ userId, keepPackageId: packageId, now });
      if (superseded.length) await cancelRunsForCheckouts(superseded);
    }
    if (kind === 'buy' && open.kind === 'buy' && !open.abandonedAt) {
      const updated = await StartRequest.findOneAndUpdate(
        { _id: open._id, closedAt: null, abandonedAt: null },
        { $set: { packageSnapshot: snapshot, resumePath, requestedAt: now, expiresAt } },
        { new: true },
      ).lean();
      return { request: requestView(updated || open), requested: false };
    }
    return { request: requestView(open), requested: false };
  }
  const { isClient, ensureWonLead } = require('./wonLead');
  let created, client = false, supersededIds = [];
  try {
    await mongoose.connection.transaction(async session => {
      created = null;
      supersededIds = [];
      const user = await activeOwner(userId, session);
      // Owner rule: no lead without a phone. Older accounts add it here once (HTTP 428 asks for it).
      if (!user.phone) {
        if (!enteredPhone) fail('Add your mobile number to start your project', 428);
        user.phone = enteredPhone; user.phoneVerified = false;
        await user.save({ session });
      }
      // Serialize concurrent requests for one owner, so two requests cannot create two leads.
      await User.updateOne({ _id: userId }, { $inc: { __v: 1 } }, { session });
      // A callback closes the person's open buy on this package; a new buy supersedes open buys on other packages/plans.
      if (kind === 'callback') {
        await StartRequest.updateOne(
          { userId, packageId, closedAt: null, kind: 'buy' },
          { $set: { closedAt: now, closedReason: 'callback_requested', cleanupAt: cleanupDateFrom(now) } },
          { session },
        );
      } else if (kind === 'buy') {
        supersededIds = await supersedeOtherBuyCheckouts({ userId, keepPackageId: packageId, now, session });
      }
      client = isClient(user);
      let lead = null;
      if (!client) {
        lead = (await require('./personLead').linkPersonLead(user, { session, source: 'Package start request' })).lead;
        if (lead && !lead.phone) { lead.phone = user.phone; await lead.save({ session }); }
      }
      [created] = await StartRequest.create([{
        userId, packageId, itemType: 'package', kind, requestedAt: now, expiresAt, resumePath,
        leadId: lead?._id || null, packageSnapshot: snapshot,
      }], { session });
    });
  } catch (error) {
    // Two clicks at once: the unique open request lets one win; the other returns it. A callback that lost to a
    // buy is asked again once, so it replaces that buy instead of vanishing.
    if (error.code !== 11000) throw error;
    const row = await StartRequest.findOne({ userId, packageId, closedAt: null }).lean();
    if (!row) throw error;
    if (retry && kind === 'callback' && row.kind === 'buy') return requestPackageStart(input, false);
    return { request: requestView(row), requested: false };
  }
  if (supersededIds.length) await cancelRunsForCheckouts(supersededIds);
  try {
    // A client without a lead gets the Won lead every client has (wonLead.js), as reservationStart.js does.
    const lead = client ? await ensureWonLead(await User.findById(userId)) : await Lead.findById(created.leadId);
    if (lead) {
      const noteAt = new Date();
      const wording = kind === 'buy' ? 'Started buying the package' : 'Wants to start the project on the package';
      await Lead.updateOne({ _id: lead._id }, { $push: { followUps: { note: `${wording} ${item.name} `
        + `(₹${Number(price).toLocaleString('en-IN')}). Requested from the package page.`, badge: lead.status, date: noteAt, createdAt: noteAt } } });
      if (!created.leadId) await StartRequest.updateOne({ _id: created._id }, { $set: { leadId: lead._id } });
    }
  } catch (error) { console.error('[package start] lead follow-up:', error.message); }
  // Callback fires package.start_requested immediately; buy waits 5 minutes via processAbandonedCheckouts() and fires checkout.abandoned only if still unpaid.
  if (kind !== 'buy') {
    await require('./actionEvents').packageStartRequested(created.toObject()).catch(err => console.error('[action package.start_requested]', err.message));
  }
  return { request: requestView(created.toObject()), requested: true };
}

async function messageContext(row, extra = {}) {
  const user = await User.findById(row.userId).lean();
  const fresh = await StartRequest.findById(row._id).lean();
  return { user, request: { ...row, leadId: fresh?.leadId || row.leadId, isClient: require('./wonLead').isClient(user), ...extra } };
}

// Sends each request's messages once (dedupe keys): the team's always, the customer's only for a callback.
// Called right after the request and by the job.
async function deliverPackageStartNotices({ requestId = null, now = new Date(), limit = 10 } = {}) {
  if (!enabled()) return [];
  const rows = await StartRequest.find({ ...(requestId ? { _id: requestId } : {}), kind: { $ne: 'buy' }, noticesAt: null,
    $or: [{ noticeNextAttemptAt: null }, { noticeNextAttemptAt: { $lte: now } }] }).limit(limit).lean();
  const results = [];
  for (const row of rows) {
    // The lock: only one caller sends a request's messages at a time.
    const claimed = await StartRequest.updateOne({ _id: row._id, noticesAt: null, noticeNextAttemptAt: row.noticeNextAttemptAt ?? null },
      { $set: { noticeNextAttemptAt: new Date(now.getTime() + LOCK_MS) } });
    if (!claimed.modifiedCount) continue;
    try {
      const { user, request } = await messageContext(row);
      const send = require('./emailController').sendReservationMail;
      const team = await send('package.start.request.admin', request, user, `package-start-request:${row._id}`);
      const customer = row.kind !== 'buy' && user && !user.deletedAt && user.isActive !== false
        ? await send('package.start.request.received', request, user, `package-start-received:${row._id}`) : 'not-sent';
      await StartRequest.updateOne({ _id: row._id }, { $set: { noticesAt: new Date(), noticeFailure: '' } });
      results.push({ id: String(row._id), team, customer });
    } catch (error) {
      await StartRequest.updateOne({ _id: row._id }, { $set: { noticeFailure: error.message, noticeNextAttemptAt: new Date(now.getTime() + RETRY_MS) } });
      results.push({ id: String(row._id), failed: error.message });
    }
  }
  return results;
}

// A request nobody acted on: the team is told again after each full day, at most 3 times.
async function alertPendingPackageStarts({ now = new Date(), limit = 20 } = {}) {
  if (!enabled()) return [];
  if (await require('./actionRuleWorker').hasActiveActionRule('package.start_requested')) return [];
  const rows = await StartRequest.find({ kind: { $ne: 'buy' }, closedAt: null, remindersPaused: { $ne: true }, alerts: { $lt: MAX_ALERTS }, requestedAt: { $lte: new Date(now.getTime() - DAY) } })
    .sort({ requestedAt: 1 }).limit(limit).lean();
  const results = [];
  for (const row of rows) {
    const days = Math.floor((now - new Date(row.requestedAt)) / DAY);
    const alerts = row.alerts || 0;
    if (days <= alerts) continue;
    const claimed = await StartRequest.updateOne({ _id: row._id, closedAt: null, remindersPaused: { $ne: true }, alerts }, { $set: { alerts: alerts + 1 } });
    if (!claimed.modifiedCount) continue;
    try {
      const { user, request } = await messageContext(row, { waitingDays: days });
      const status = await require('./emailController').sendReservationMail('package.start.request.admin', request, user,
        `package-start-pending:${row._id}:${alerts + 1}`);
      results.push({ id: String(row._id), alert: alerts + 1, status });
    } catch (error) {
      // Not sent: give the alert back so the next run tries again.
      await StartRequest.updateOne({ _id: row._id, alerts: alerts + 1 }, { $set: { alerts } });
      results.push({ id: String(row._id), alert: alerts + 1, failed: error.message });
    }
  }
  return results;
}

// Runs every minute inside processActionRules():
// 1. Auto-expires open buy checkouts past their 7-day expiresAt.
// 2. Fires `checkout.abandoned` once for any open buy checkout still unpaid 5 minutes after "Proceed to pay".
async function processAbandonedCheckouts(now = new Date(), { limit = 50 } = {}) {
  const nowDate = new Date(now);
  const expiredRes = await StartRequest.updateMany(
    { kind: 'buy', closedAt: null, expiresAt: { $ne: null, $lte: nowDate } },
    { $set: { closedAt: nowDate, closedReason: 'expired', cleanupAt: cleanupDateFrom(nowDate) } },
  );
  const cutoff = new Date(nowDate.getTime() - ABANDON_DELAY_MS);
  const candidates = await StartRequest.find({
    kind: 'buy',
    closedAt: null,
    abandonedAt: null,
    requestedAt: { $lte: cutoff },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: nowDate } }],
  }).sort({ requestedAt: 1 }).limit(limit).lean();

  const Order = require('../models/orderProductModel');
  let emitted = 0;
  for (const row of candidates) {
    // Race-condition guard: if an order was already created for this user & package/plan since requestedAt, close instead of firing.
    const isPlan = row.itemType === 'plan' || String(row.packageId || '').startsWith('plan:');
    const planObjId = isPlan ? String(row.packageId || '').replace(/^plan:/, '') : null;
    const recentOrder = await Order.findOne({
      userId: row.userId,
      createdAt: { $gte: new Date(new Date(row.requestedAt).getTime() - 60000) },
      orderVisibility: { $ne: 'cancelled' },
      ...(isPlan && mongoose.isValidObjectId(planObjId)
        ? { isServicePlan: true, productId: planObjId }
        : {
          $or: [
            { 'salesPackage.packageId': row.packageId },
            { 'salesPackage.slug': row.packageId },
            { 'projectSnapshot.salesAgreement.package.id': row.packageId },
            { 'servicePlanSnapshot.packageSlug': row.packageId },
          ],
        }),
    }).select('_id').lean();
    if (recentOrder) {
      await StartRequest.updateOne(
        { _id: row._id, closedAt: null },
        { $set: { closedAt: nowDate, closedReason: 'project_created', projectId: recentOrder._id, cleanupAt: cleanupDateFrom(nowDate) } },
      );
      continue;
    }
    const claimed = await StartRequest.findOneAndUpdate(
      { _id: row._id, closedAt: null, abandonedAt: null },
      { $set: { abandonedAt: nowDate } },
      { new: true },
    ).lean();
    if (!claimed) continue;
    await require('./actionEvents').checkoutAbandoned(claimed).catch(err => console.error('[action checkout.abandoned]', err.message));
    emitted += 1;
  }
  return { emitted, expired: expiredRes?.modifiedCount || 0 };
}

// Called inside the project/plan-creation transaction: a project or plan closes the person's open request/checkout.
async function closeOnProject({ order, session }) {
  if (!order?.userId) return null;
  const packageId = require('./packagePlanOrder').packageIdOf(order)
    || (order.isServicePlan && order.productId ? `plan:${String(order.productId?._id || order.productId)}` : null);
  if (!packageId) return null;
  const closedNow = new Date();
  const closed = await StartRequest.findOneAndUpdate(
    { userId: order.userId, packageId, closedAt: null },
    { $set: { closedAt: closedNow, closedReason: 'project_created', projectId: order._id } },
    { ...(session ? { session } : {}), new: true },
  ).lean();
  if (closed && closed.kind === 'buy') {
    await StartRequest.updateOne({ _id: closed._id }, { $set: { cleanupAt: cleanupDateFrom(closedNow) } }, session ? { session } : {});
  }
  if (closed) {
    await require('./actionEvents').projectCreated(order, { packageStartId: closed._id, session });
    if (!order.isServicePlan && order.orderVisibility === 'approved') {
      await require('./actionEvents').packagePurchased(order, { session });
    }
  }
  return closed;
}

// The team closes a request by hand (the person no longer wants it, or it was handled another way).
async function closeByTeam({ requestId, actorId }) {
  if (!mongoose.isValidObjectId(requestId)) fail('Choose a request');
  const closedNow = new Date();
  const row = await StartRequest.findOneAndUpdate({ _id: requestId, closedAt: null },
    { $set: { closedAt: closedNow, closedReason: 'closed_by_team', closedBy: actorId } }, { new: true }).lean();
  if (!row) fail('This request is already closed or does not exist.', 409);
  if (row.kind === 'buy') {
    await StartRequest.updateOne({ _id: row._id }, { $set: { cleanupAt: cleanupDateFrom(closedNow) } });
  }
  await require('./actionEvents').startRequestClosed({ packageStartId: row._id, clientId: row.userId }).catch(err => console.error('[action start_request.closed]', err.message));
  return { request: requestView(row) };
}

module.exports = { requestPackageStart, listPackageStarts, deliverPackageStartNotices, alertPendingPackageStarts, processAbandonedCheckouts, closeOnProject, closeByTeam, requestView, buildPackageResumePath, buildPlanResumePath, MAX_ALERTS, ABANDON_DELAY_MS, CHECKOUT_EXPIRY_MS };
