const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Template = require('../models/messageTemplateModel');
const { Broadcast, BroadcastRecipient } = require('../models/broadcastModel');
const { audience, normalizeAudience } = require('./broadcastAudience');
const { content, encode, title, fail, composition, readComposition, requiresConfirmedName, compositionTitle, compositionParts, compositionHtml, resolveOfferPlaceholders } = require('./broadcastContent');
const deterministicId = text => new mongoose.Types.ObjectId(crypto.createHash('sha256').update(text).digest('hex').slice(0, 24));
const objectId = value => { if (!mongoose.isValidObjectId(value)) fail('Invalid record.'); return value; };
const TEMPLATE_PURPOSES = ['broadcast', 'offer_campaign'];
const resolvePurpose = value => (value === 'offer_campaign' ? 'offer_campaign' : 'broadcast');
const { normalizePackageKey, resolveOfferCycle, filterEligibleRecipients, getFrequencySettings, saveFrequencySettings } = require('./broadcastEligibility');
const cleanOfferSlug = value => (typeof value === 'string' && /^[a-z0-9-]{1,120}$/i.test(value.trim()) ? value.trim() : '');

async function templateInput(input) {
  const extended = input.version === 2;
  const value = extended ? composition(input) : null;
  const doc = extended ? value.doc : content(input.doc);
  const name = input.name === undefined ? (extended ? compositionTitle(value) : title(doc)) : String(input.name).trim();
  if (!name || name.length > 100) fail('Use a message label of 1–100 characters.');
  return { name, message: extended ? JSON.stringify(value) : encode(doc) };
}
async function listTemplates(purpose = 'broadcast') {
  const rows = await Template.find({ purpose: resolvePurpose(purpose) }).sort({ lastUsedAt: -1, updatedAt: -1, _id: -1 }).lean();
  return rows.map(({ message, ...row }) => ({ ...row, ...readComposition(message) }));
}
async function saveTemplate(input, userId, id, purpose) {
  const resolvedPurpose = resolvePurpose(purpose ?? input?.purpose);
  const save = session => saveTemplateContent(input, userId, id, session, resolvedPurpose);
  return input.media ? require('./broadcastMedia').withMediaLock(input.media.id, save) : save();
}
async function saveTemplateContent(input, userId, id, session, purpose = 'broadcast') {
  const values = await templateInput(input);
  const offerSlug = purpose === 'offer_campaign' ? cleanOfferSlug(input?.offerSlug) : '';
  const hasUniversalFlag = purpose === 'offer_campaign' && input?.isUniversalDefault !== undefined;
  const isUniversalDefault = hasUniversalFlag ? Boolean(input.isUniversalDefault) : false;
  if (isUniversalDefault) {
    await Template.updateMany(
      { purpose: 'offer_campaign', isUniversalDefault: true, ...(id ? { _id: { $ne: objectId(id) } } : {}) },
      { $set: { isUniversalDefault: false } },
      { session }
    );
  }
  if (!id) {
    const data = { ...values, purpose, ...(purpose === 'offer_campaign' ? { offerSlug, isUniversalDefault } : {}), createdBy: userId };
    return session ? (await Template.create([data], { session }))[0] : Template.create(data);
  }
  const update = { ...values, ...(purpose === 'offer_campaign' ? { offerSlug, ...(hasUniversalFlag ? { isUniversalDefault } : {}) } : {}) };
  const row = await Template.findOneAndUpdate({ _id: objectId(id), purpose }, { $set: update }, { new: true, session });
  if (!row) throw Object.assign(new Error('Saved message not found.'), { status: 404 });
  return row;
}
async function deleteTemplate(id, purpose = 'broadcast') {
  const row = await Template.findOneAndDelete({ _id: objectId(id), purpose: resolvePurpose(purpose) });
  if (!row) throw Object.assign(new Error('Saved message not found.'), { status: 404 });
}
async function submit(input, userId) {
  const accept = session => acceptBroadcast(input, userId, session);
  return input.media ? require('./broadcastMedia').withMediaLock(input.media.id, accept) : accept();
}
async function acceptBroadcast(input, userId, session) {
  const selectedAudience = normalizeAudience(input.audience);
  if (typeof input.requestKey !== 'string' || !/^[a-zA-Z0-9-]{16,100}$/.test(input.requestKey)) fail('A valid send request key is required.');
  if (!['new', 'template'].includes(input.origin)) fail('Choose a new or saved message.');
  const channel = input.channel || 'whatsapp';
  require('./reviewDelivery').channelsFor(channel);
  const message = input.version === 2 ? JSON.stringify(composition(input)) : encode(input.doc);
  if (channel !== 'whatsapp' && !readComposition(message).subject) fail('Write an email subject.');
  const templateId = input.origin === 'template' ? objectId(input.templateId) : undefined;
  let scheduledAt = null;
  if (input.scheduledAt !== undefined && input.scheduledAt !== null && String(input.scheduledAt).trim() !== '') {
    scheduledAt = new Date(input.scheduledAt);
    if (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
      fail('Choose a future date and time to schedule.');
    }
  }
  const includeStopFooter = Boolean(input.includeStopFooter);
  const rawRepeat = input.repeat && typeof input.repeat === 'object' ? input.repeat : null;
  const repeat = rawRepeat?.enabled ? {
    enabled: true,
    everyDays: Math.max(1, Math.min(90, Number.parseInt(rawRepeat.everyDays, 10) || 2)),
    limitMode: rawRepeat.limitMode === 'until_stopped' ? 'until_stopped' : 'limited',
    maxTimes: Math.max(1, Math.min(30, Number.parseInt(rawRepeat.maxTimes, 10) || 3)),
    cycle: 1,
    parentBroadcastId: null,
    stopOn: Array.isArray(rawRepeat.stopOn) ? [...new Set(rawRepeat.stopOn.map(String).filter(Boolean))] : [],
  } : { enabled: false, everyDays: 2, limitMode: 'limited', maxTimes: 3, cycle: 1, parentBroadcastId: null, stopOn: [] };
  const templatePurpose = resolvePurpose(input.templatePurpose);
  const offerSlug = templatePurpose === 'offer_campaign' ? cleanOfferSlug(input.offerSlug) : '';
  const packageKey = templatePurpose === 'offer_campaign' ? normalizePackageKey(input) : '';
  const offerEndsAt = templatePurpose === 'offer_campaign' && typeof input.offerEndsAt === 'string' ? input.offerEndsAt.trim().slice(0, 64) : '';
  const deliveryMode = input.deliveryMode === 'ignore_limits' ? 'ignore_limits' : 'only_new';
  const rebootCycle = Boolean(input.rebootCycle);
  const cycleInfo = await resolveOfferCycle({ offerSlug, packageKey, offerEndsAt, reboot: rebootCycle });
  const offerCycle = cycleInfo.nextCycle;
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([selectedAudience, message, input.origin, templateId, channel, scheduledAt ? scheduledAt.toISOString() : null, includeStopFooter, repeat, offerSlug, packageKey, offerCycle, deliveryMode])).digest('hex');
  const id = deterministicId(`${userId}:${input.requestKey}`);
  let row = await Broadcast.findById(id).session(session || null);
  if (!row) {
    if (templateId && !await Template.exists({ _id: templateId, purpose: { $in: TEMPLATE_PURPOSES } }).session(session || null)) fail('Saved message no longer exists.');
    const requireName = requiresConfirmedName({ templatePurpose, message });
    const aud = await audience(selectedAudience, { requireName, channel });
    if (!aud.count) fail(requireName ? 'No one in the selected group(s) has both a usable number and a name. Remove the name from the message, or choose another group.' : 'The selected group(s) have no eligible phone numbers.');
    const filtered = await filterEligibleRecipients(aud.recipients, {
      offerSlug,
      packageKey,
      offerCycle,
      offerEndsAt,
      templateId,
      fingerprint,
      deliveryMode,
      reboot: rebootCycle,
    });
    if (!filtered.eligible.length) {
      fail('All recipients in the selected group(s) have already received this offer or are within the minimum gap period. Switch to "Send to everyone in stage" to override.');
    }
    try {
      const data = { _id: id, createdBy: userId, requestKey: input.requestKey, fingerprint, audience: selectedAudience, message, channel, templateId, origin: input.origin, templatePurpose, includeStopFooter, repeat, ...(offerSlug ? { offerSlug } : {}), packageKey, offerEndsAt, offerCycle, deliveryMode, ...(scheduledAt ? { state: 'scheduled', scheduledAt } : {}) };
      row = session ? (await Broadcast.create([data], { session }))[0] : await Broadcast.create(data);
    } catch (error) { if (session || error.code !== 11000) throw error; row = await Broadcast.findById(id); }
  }
  const legacyFingerprint = crypto.createHash('sha256').update(JSON.stringify([selectedAudience, message, input.origin, templateId])).digest('hex');
  if (row.fingerprint !== fingerprint && !(!row.channel && row.fingerprint === legacyFingerprint)) throw Object.assign(new Error('This send request was already used for a different message.'), { status: 409 });
  await completeAcceptance(row, session);
  return { id: row._id, state: row.state, accepted: true };
}
async function completeAcceptance(row, session) {
  if (row.acceptanceCompletedAt) return;
  // Retry-safe side effects: one template per new broadcast, and never an implicit template edit.
  if (row.origin === 'new') {
    const autoId = deterministicId(`broadcast-template:${row._id}`);
    const autoPurpose = resolvePurpose(row.templatePurpose);
    await Template.updateOne({ _id: autoId }, { $setOnInsert: { purpose: autoPurpose, ...(autoPurpose === 'offer_campaign' ? { offerSlug: row.offerSlug || '' } : {}), name: compositionTitle(readComposition(row.message)), message: row.message, createdBy: row.createdBy, sourceBroadcastId: row._id }, $max: { lastUsedAt: row.createdAt } }, { upsert: true, session });
  } else {
    await Template.updateOne({ _id: row.templateId, purpose: { $in: TEMPLATE_PURPOSES } }, { $max: { lastUsedAt: row.createdAt } }, { session });
  }
  // Acceptance is replayable: an older recovery must never replace a newer preference.
  await require('../models/emailControlModel').EmailPolicy.updateOne({ event: 'broadcast.manual', $or: [{ updatedAt: { $lte: row.createdAt } }, { updatedAt: { $exists: false } }] }, { $set: { channel: row.channel || 'whatsapp', updatedAt: row.createdAt } }, { timestamps: false, session });
  await require('../models/emailControlModel').EmailPolicy.updateOne({ event: 'broadcast.manual' }, { $setOnInsert: { channel: row.channel || 'whatsapp', updatedAt: row.createdAt } }, { upsert: true, timestamps: false, session });
  await Broadcast.updateOne({ _id: row._id }, { $set: { acceptanceCompletedAt: new Date() } }, { session });
}
async function history() {
  const rows = await Broadcast.find().sort({ createdAt: -1 }).limit(30).lean();
  const counts = await BroadcastRecipient.aggregate([{ $match: { broadcastId: { $in: rows.map(row => row._id) } } }, { $group: { _id: { id: '$broadcastId', state: '$state' }, count: { $sum: 1 } } }]);
  return rows.map(row => {
    const ch = row.channel || 'whatsapp';
    return {
      id: row._id, audience: row.audience, channel: ch,
      title: compositionTitle(readComposition(row.message), { preferBody: ch === 'whatsapp' }),
      state: row.state, scheduledAt: row.scheduledAt || null, total: row.total, excluded: row.excluded || {}, createdAt: row.createdAt,
      counts: Object.fromEntries(counts.filter(count => String(count._id.id) === String(row._id)).map(count => [count._id.state, count.count])),
    };
  });
}
async function cancelScheduled(id) {
  objectId(id);
  const now = new Date();
  const updated = await Broadcast.findOneAndUpdate(
    { _id: id, state: { $in: ['scheduled', 'preparing', 'ready'] } },
    { $set: { state: 'cancelled', finishedAt: now } },
    { new: true }
  ).lean();
  if (!updated) {
    const existing = await Broadcast.findById(id).select('state').lean();
    if (!existing) throw Object.assign(new Error('Campaign not found.'), { status: 404 });
    throw Object.assign(new Error('Only scheduled or active campaigns can be stopped.'), { status: 409 });
  }
  const cancellableStates = ['waiting', 'releasing', 'pending', 'paused'];
  const targets = await BroadcastRecipient.find({ broadcastId: id, state: { $in: cancellableStates } }).select('_id').lean();
  if (targets.length) {
    const targetIds = targets.map(row => row._id);
    const { Queue, finishedExpiry } = require('../whatsapp/src/models.js');
    await Promise.all([
      BroadcastRecipient.updateMany(
        { _id: { $in: targetIds }, state: { $in: cancellableStates } },
        { $set: { state: 'cancelled', reason: 'Stopped by admin.' } }
      ),
      Queue.updateMany(
        { broadcastRecipientId: { $in: targetIds }, status: { $in: ['pending', 'paused'] } },
        { $set: { status: 'cancelled', lastError: 'Stopped by admin.', expiresAt: finishedExpiry(now) } }
      ),
    ]);
  }
  return { id: updated._id, state: updated.state, cancelledRecipients: targets.length, message: targets.length ? `Campaign stopped (${targets.length} remaining delivery cancelled).` : 'Campaign stopped.' };
}
async function recipients(id, pageInput) {
  objectId(id);
  const page = Math.max(1, Math.min(100000, Number.parseInt(pageInput, 10) || 1));
  const filter = { broadcastId: id };
  const [rows, total] = await Promise.all([
    BroadcastRecipient.find(filter).sort({ _id: 1 }).skip((page - 1) * 50).limit(50).select('phone email channel part parts state reason sentAt').lean(),
    BroadcastRecipient.countDocuments(filter),
  ]);
  return { rows, total, page, pages: Math.ceil(total / 50) };
}
async function retryEmail(id) {
  objectId(id);
  const broadcast = await Broadcast.findById(id);
  if (!broadcast) throw Object.assign(new Error('Broadcast not found.'), { status: 404 });
  const { EmailDraft, EmailHistory } = require('../models/emailControlModel');
  let count = 0;
  for (const recipient of await BroadcastRecipient.find({ broadcastId: id, channel: 'email', state: 'failed' }).lean()) {
    const draft = await EmailDraft.findById(recipient._id).lean();
    const accepted = await EmailHistory.exists({ draftId: recipient._id, status: 'sent', providerId: { $nin: [null, ''] } });
    if (accepted || draft?.status === 'sent') {
      await BroadcastRecipient.updateOne({ _id: recipient._id, state: 'failed' }, { $set: { state: 'sent', sentAt: draft?.sentAt, reason: '' } });
    } else if (draft?.status === 'failed' && draft.expiresAt > new Date() && Date.now() - draft.createdAt.getTime() < 23 * 3600000) {
      // Reuse the same provider key while its 24-hour dedupe window is still valid.
      count += (await BroadcastRecipient.updateOne({ _id: recipient._id, state: 'failed' }, { $set: { state: 'waiting', reason: '' } })).modifiedCount;
    }
  }
  if (count) await Broadcast.updateOne({ _id: id }, { $set: { state: 'ready' }, $unset: { finishedAt: 1 } });
  return { count, message: count ? `${count} failed email deliveries will retry through the existing email service.` : 'No safe email retries are available. Interrupted or older deliveries need review to avoid duplicates.' };
}
async function testSend(input, userId) {
  const channels = require('./reviewDelivery').channelsFor(input?.channel || 'whatsapp');
  const value = composition(input || {});
  const values = { name: String(input?.testName || '').trim() || 'Test User' };
  const parts = compositionParts(value, values);
  let testPhone = null;
  let testEmail = null;
  let whatsappQueued = 0;
  let emailSent = false;
  if (channels.includes('whatsapp')) {
    testPhone = require('./whatsappQueue').normalizePhone(input?.testPhone);
    if (!testPhone) fail('Enter a valid WhatsApp test phone number.');
  }
  if (channels.includes('email')) {
    testEmail = String(input?.testEmail || '').trim().toLowerCase();
    if (!require('./emailValidator').isAccountEmail(testEmail)) fail('Enter a valid test email address.');
    if (!String(value.subject || '').trim()) fail('Enter an email subject.');
  }
  if (testPhone) {
    const { enqueueWhatsApp } = require('./whatsappQueue');
    const { getOptOutSettings, formatWhatsAppFooter, appendWhatsAppFooter } = require('./offerOptOut');
    const optOutFooter = formatWhatsAppFooter(await getOptOutSettings());
    const { findOfferPreviewUrl } = require('./broadcastContent');
    const offerSlug = cleanOfferSlug(input?.offerSlug);
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx];
      const isLastPart = idx >= parts.length - 1;
      const text = isLastPart ? appendWhatsAppFooter(part.text, optOutFooter, part.media ? 1024 : 60000) : part.text;
      const linkPreviewUrl = !part.media && offerSlug ? findOfferPreviewUrl(text, offerSlug) : '';
      await enqueueWhatsApp({
        to: testPhone,
        text,
        ...(part.media ? { media: part.media } : {}),
        ...(linkPreviewUrl ? { linkPreviewUrl } : {}),
        event: 'broadcast.manual',
        application: 'website',
      });
      whatsappQueued += 1;
    }
  }
  if (testEmail) {
    const { EmailDraft } = require('../models/emailControlModel');
    const draftId = new mongoose.Types.ObjectId();
    const plain = parts.map(part => [part.text, part.media?.url].filter(Boolean).join('\n')).join('\n\n');
    const subject = value.subject || compositionTitle(value);
    await EmailDraft.create({
      _id: draftId,
      event: 'broadcast.manual',
      application: 'portal',
      actor: userId,
      to: [testEmail],
      subject,
      text: plain,
      plain,
      html: compositionHtml(value, values),
      delivery: { channels: ['email'], lockedAt: new Date(), subject, text: plain, emailStatus: 'pending', whatsappStatus: 'not-selected' },
      status: 'pending',
      expiresAt: new Date(Date.now() + 7 * 86400000),
      source: 'broadcast_test',
    });
    await require('./emailController').decide(String(draftId), userId, { choice: 'send', channels: 'email', subject, text: plain }, { application: 'portal', portalAdmin: true, broadcastDelivery: true });
    emailSent = true;
  }
  return { whatsappQueued, emailSent, testPhone, testEmail };
}

const AUTO_PUBLISH_EVENT = 'offer.auto_publish';
const AUTO_PUBLISH_RULES = ['offer_or_universal', 'force_universal'];

async function getAutoPublishSettings() {
  const { EmailPolicy } = require('../models/emailControlModel');
  const policy = await EmailPolicy.findOne({ event: AUTO_PUBLISH_EVENT }).lean();
  return {
    enabled: policy ? policy.mode !== 'off' : true,
    rule: AUTO_PUBLISH_RULES.includes(policy?.offerPublishRule) ? policy.offerPublishRule : 'offer_or_universal',
    channel: ['whatsapp', 'email', 'both'].includes(policy?.channel) ? policy.channel : 'both',
  };
}

async function saveAutoPublishSettings(input) {
  const { EmailPolicy } = require('../models/emailControlModel');
  const enabled = input?.enabled !== false;
  const rule = AUTO_PUBLISH_RULES.includes(input?.rule) ? input.rule : 'offer_or_universal';
  const channel = String(input?.channel || 'both');
  require('./reviewDelivery').channelsFor(channel);
  await EmailPolicy.findOneAndUpdate(
    { event: AUTO_PUBLISH_EVENT },
    { $set: { mode: enabled ? 'auto' : 'off', offerPublishRule: rule, channel } },
    { upsert: true, new: true }
  );
  return { enabled, rule, channel };
}

async function autoPublishOffer(input, userId) {
  const slug = cleanOfferSlug(input?.slug);
  const title = String(input?.title || '').trim();
  if (!slug || !title) fail('Offer slug and title are required.');
  const settings = await getAutoPublishSettings();
  if (!settings.enabled) return { skipped: true, reason: 'disabled' };
  if (process.env.CAMPAIGN_SYSTEM !== 'true') return { skipped: true, reason: 'campaign_system_disabled' };

  let template = null;
  if (settings.rule === 'force_universal') {
    template = await Template.findOne({ purpose: 'offer_campaign', isUniversalDefault: true }).lean();
  } else {
    template = await Template.findOne({ purpose: 'offer_campaign', offerSlug: slug }).sort({ lastUsedAt: -1, updatedAt: -1, _id: -1 }).lean();
    if (!template) template = await Template.findOne({ purpose: 'offer_campaign', isUniversalDefault: true }).lean();
  }
  if (!template) template = await Template.findOne({ purpose: 'offer_campaign', isUniversalDefault: true }).lean();
  if (!template) template = await Template.findOne({ purpose: 'offer_campaign' }).sort({ lastUsedAt: -1, updatedAt: -1, _id: -1 }).lean();
  if (!template) return { skipped: true, reason: 'no_template' };

  const resolved = resolveOfferPlaceholders(readComposition(template.message), { slug, title, offerPrice: input?.offerPrice });
  if (settings.channel !== 'whatsapp' && !resolved.subject) resolved.subject = title.slice(0, 300);

  const startsAtMs = Number(input?.startsAt);
  const scheduledAt = Number.isFinite(startsAtMs) && startsAtMs > Date.now() + 60_000 ? new Date(startsAtMs).toISOString() : undefined;
  const requestKey = `auto-publish-${slug}-${Date.now()}`.slice(0, 100);
  const emptyDoc = { type: 'doc', content: [{ type: 'paragraph' }] };

  try {
    const result = await submit({
      version: 2,
      audience: ['leads:OfferSubscription', 'clients:OfferSubscription'],
      origin: 'template',
      templateId: String(template._id),
      channel: settings.channel,
      templatePurpose: 'offer_campaign',
      offerSlug: slug,
      packageKey: normalizePackageKey(input),
      offerEndsAt: input?.endsAt ? String(input.endsAt) : '',
      deliveryMode: 'only_new',
      requestKey,
      doc: resolved.doc,
      caption: resolved.caption || emptyDoc,
      position: resolved.position || 'after',
      subject: resolved.subject || '',
      ...(resolved.media ? { media: resolved.media } : {}),
      ...(scheduledAt ? { scheduledAt } : {}),
    }, userId);
    return { skipped: false, ...result, templateId: String(template._id), templateName: template.name };
  } catch (error) {
    if (error.status === 400 && /no eligible|usable number/i.test(error.message)) {
      return { skipped: true, reason: 'no_audience' };
    }
    throw error;
  }
}

async function previewEligibility(input) {
  const selectedAudience = normalizeAudience(input?.audience);
  const channel = input?.channel || 'whatsapp';
  require('./reviewDelivery').channelsFor(channel);
  const offerSlug = cleanOfferSlug(input?.offerSlug);
  const packageKey = offerSlug ? normalizePackageKey(input) : '';
  const offerEndsAt = offerSlug && typeof input?.offerEndsAt === 'string' ? input.offerEndsAt.trim().slice(0, 64) : '';
  const templateId = input?.templateId ? objectId(input.templateId) : undefined;
  const deliveryMode = input?.deliveryMode === 'ignore_limits' ? 'ignore_limits' : 'only_new';
  const reboot = Boolean(input?.rebootCycle);
  const requireName = Boolean(input?.requireName);
  const aud = await audience(selectedAudience, { requireName, channel });
  const filtered = await filterEligibleRecipients(aud.recipients, {
    offerSlug,
    packageKey,
    offerEndsAt,
    templateId,
    deliveryMode,
    reboot,
  });
  return {
    totalInAudience: aud.total,
    eligibleBeforeRules: aud.count,
    eligibleCount: filtered.eligible.length,
    skippedAlreadySent: filtered.skippedAlreadySent,
    skippedGap: filtered.skippedGap,
    activeCycle: filtered.activeCycle,
    effectiveCycle: filtered.effectiveCycle,
    isExtendedOffer: filtered.isExtendedOffer,
    priorCycleSentCount: filtered.priorCycleSentCount,
  };
}

module.exports = { retryEmail, submit, cancelScheduled, testSend, history, recipients, listTemplates, saveTemplate, deleteTemplate, getAutoPublishSettings, saveAutoPublishSettings, autoPublishOffer, getFrequencySettings, saveFrequencySettings, previewEligibility, deterministicId, completeAcceptance };
