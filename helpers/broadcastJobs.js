const crypto = require('node:crypto');
const { Broadcast, BroadcastRecipient: Recipient } = require('../models/broadcastModel');
const { Queue, Lock, finishedExpiry } = require('../whatsapp/src/models.js');
const { enqueueWhatsApp } = require('./whatsappQueue');
const { audience, eligible } = require('./broadcastAudience');
const { readComposition, compositionParts, requiresConfirmedName, compositionHtml, compositionTitle, findOfferPreviewUrl } = require('./broadcastContent');
const { getOptOutSettings, formatWhatsAppFooter, appendWhatsAppFooter, buildUnsubscribeUrl, formatEmailFooter } = require('./offerOptOut');
const { completeAcceptance } = require('./broadcastService');
const { filterEligibleRecipients } = require('./broadcastEligibility');
const ACTIVE = ['waiting', 'releasing', 'pending', 'paused', 'sending'];
const QUEUED = ['releasing', 'pending', 'paused', 'sending'];
const BROADCAST_PRIORITY = 20;
const EMAIL_BATCH_LIMIT = 25;
const nameRule = broadcast => ({ requireName: requiresConfirmedName(broadcast) });
const recipientNameValue = (broadcast, lead) => lead?.resolvedName || (broadcast?.templatePurpose === 'offer_campaign' ? 'there' : '');

async function maybeEmitBroadcastSent(broadcastId, leadId) {
  if (!broadcastId || !leadId) return;
  const rows = await Recipient.find({ broadcastId, leadId }).select('state sentAt').lean();
  if (!rows.length || rows.some(r => r.state !== 'sent' || !r.sentAt)) return;
  const anchorAt = new Date(Math.max(...rows.map(r => +new Date(r.sentAt))));
  await require('./actionEvents').broadcastSent(broadcastId, leadId, { anchorAt }).catch(err => console.error('[action broadcast.sent]', err.message));
}

async function reconcile() {
  for (const recipient of await Recipient.find({ channel: { $ne: 'email' }, state: { $in: QUEUED } }).lean()) {
    const queued = await Queue.findById(recipient._id).lean();
    if (!queued) {
      if (recipient.queuedAt) await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'expired', reason: 'Queue record is no longer available; not resent automatically.' } });
      continue;
    }
    const broadcast = await Broadcast.findById(recipient.broadcastId).lean();
    if (queued.status === 'pending' && (!broadcast || broadcast.state === 'cancelled' || !await eligible(broadcast.audience, recipient, nameRule(broadcast)))) {
      // Compare-and-set: do not cancel a row the real sender has already claimed.
      await Queue.updateOne({ _id: queued._id, status: 'pending' }, { $set: { status: 'cancelled', lastError: broadcast?.state === 'cancelled' ? 'Stopped by admin.' : 'Lead left the selected group or its number changed.', expiresAt: finishedExpiry(new Date()) } });
    }
    const latest = await Queue.findById(recipient._id).lean();
    if (latest) {
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: latest.status, queuedAt: recipient.queuedAt || latest.createdAt, reason: latest.lastError || '', ...(latest.sentAt ? { sentAt: latest.sentAt } : {}) } });
      if (latest.status === 'sent') await maybeEmitBroadcastSent(recipient.broadcastId, recipient.leadId);
    }
  }
  // A finished send stays in Broadcast history even after the shared queue TTL.
  for (const row of await Broadcast.find({ state: 'ready' }).lean()) {
    if (!await Recipient.exists({ broadcastId: row._id, state: { $in: ACTIVE } })) {
      const done = await Broadcast.findOneAndUpdate(
        { _id: row._id, state: 'ready' },
        { $set: { state: 'finished', finishedAt: new Date() } },
        { new: true },
      ).lean();
      if (done?.repeat?.enabled) {
        const nextCycle = (done.repeat.cycle || 1) + 1;
        const withinLimit = done.repeat.limitMode === 'until_stopped' || nextCycle <= Math.max(1, Number(done.repeat.maxTimes || 1));
        if (withinLimit) {
          const parentId = done.repeat.parentBroadcastId || done._id;
          const everyDays = Math.max(1, Number(done.repeat.everyDays || 2));
          const reqKey = `repeat:${parentId}:c${nextCycle}`;
          await Broadcast.updateOne(
            { createdBy: done.createdBy, requestKey: reqKey },
            {
              $setOnInsert: {
                createdBy: done.createdBy,
                requestKey: reqKey,
                fingerprint: `${done.fingerprint}:c${nextCycle}`,
                audience: done.audience,
                message: done.message,
                channel: done.channel,
                templateId: done.templateId,
                origin: done.origin,
                templatePurpose: done.templatePurpose,
                offerSlug: done.offerSlug || '',
                packageKey: done.packageKey || '',
                offerEndsAt: done.offerEndsAt || '',
                offerCycle: done.offerCycle || 1,
                deliveryMode: done.deliveryMode || 'only_new',
                includeStopFooter: Boolean(done.includeStopFooter),
                repeat: { ...done.repeat, cycle: nextCycle, parentBroadcastId: parentId },
                state: 'scheduled',
                scheduledAt: new Date(Date.now() + everyDays * 86400000),
              },
            },
            { upsert: true },
          );
        }
      }
    }
  }
}

async function dispatch({ now = new Date() } = {}) {
  if (process.env.CAMPAIGN_SYSTEM !== 'true') return { reason: 'disabled' };
  const [hasBroadcast, hasQueued] = await Promise.all([
    Broadcast.exists({ $or: [{ state: { $in: ['preparing', 'ready'] } }, { state: 'scheduled', scheduledAt: { $lte: now } }] }),
    Recipient.exists({ $or: [{ channel: { $ne: 'email' }, state: { $in: QUEUED } }, { channel: 'email', state: 'releasing' }] }),
  ]);
  if (!hasBroadcast && !hasQueued) return { reason: 'empty' };
  const owner = crypto.randomUUID();
  // Lease prevents overlapping dispatchers; queue unique index on broadcastRecipientId fences duplicates.
  try {
    await Lock.updateOne({ _id: 'broadcast-dispatch', $or: [{ expiresAt: { $lte: now } }, { owner }] }, { $set: { owner, expiresAt: new Date(now.getTime() + 120000) } }, { upsert: true });
  } catch (error) { if (error.code === 11000) return { reason: 'busy' }; throw error; }
  const ownsLease = () => Lock.exists({ _id: 'broadcast-dispatch', owner, expiresAt: { $gt: new Date() } });
  const renew = setInterval(() => { Lock.updateOne({ _id: 'broadcast-dispatch', owner }, { $set: { expiresAt: new Date(Date.now() + 120000) } }).catch(() => {}); }, 30000);
  renew.unref?.();
  try {
    await Broadcast.updateMany({ state: 'scheduled', scheduledAt: { $lte: now } }, { $set: { state: 'preparing' } });
    await reconcile();
    // Prepare accepted broadcasts (replayable after a crash).
    const preparing = await Broadcast.findOne({ state: 'preparing' }).sort({ createdAt: 1 }).lean();
    if (preparing) {
      await completeAcceptance(preparing);
      await upgradeRecipientIndex();
      const value = readComposition(preparing.message);
      const { recipients: rawRecipients, excluded } = await audience(preparing.audience, { ...nameRule(preparing), channel: preparing.channel || 'whatsapp' });
      let recipients = rawRecipients;
      if ((preparing.repeat?.cycle || 1) <= 1) {
        const filtered = await filterEligibleRecipients(rawRecipients, {
          offerSlug: preparing.offerSlug,
          packageKey: preparing.packageKey,
          offerCycle: preparing.offerCycle,
          offerEndsAt: preparing.offerEndsAt,
          templateId: preparing.templateId,
          fingerprint: preparing.fingerprint,
          deliveryMode: preparing.deliveryMode,
        });
        recipients = filtered.eligible;
        if (filtered.skippedAlreadySent) excluded.alreadySent = filtered.skippedAlreadySent;
        if (filtered.skippedGap) excluded.frequencyGap = filtered.skippedGap;
      }
      if ((preparing.repeat?.cycle || 1) > 1 && Array.isArray(preparing.repeat?.stopOn) && preparing.repeat.stopOn.length) {
        const stopSet = new Set(preparing.repeat.stopOn);
        const leadIds = [...new Set(rawRecipients.map(r => r.leadId).filter(Boolean))];
        const leadDocs = leadIds.length
          ? await Lead.find({ _id: { $in: leadIds } }).select('status convertedToUserId').lean()
          : [];
        const leadById = new Map(leadDocs.map(l => [String(l._id), l]));
        const userIds = leadDocs.map(l => l.convertedToUserId).filter(Boolean);
        let paidOrPendingUserIds = new Set();
        let completedUserIds = new Set();
        if (userIds.length && (stopSet.has('payment.received') || stopSet.has('order.upi_pending') || stopSet.has('project.completed'))) {
          const Order = require('../models/orderProductModel');
          const parentId = preparing.repeat.parentBroadcastId || preparing._id;
          const parentDoc = await Broadcast.findById(parentId).select('createdAt').lean();
          const since = parentDoc?.createdAt || preparing.createdAt;
          const orders = await Order.find({ userId: { $in: userIds }, updatedAt: { $gte: since } })
            .select('userId paymentStatus upiApprovalStatus status projectProgress')
            .lean();
          for (const o of orders) {
            const uid = String(o.userId);
            if (stopSet.has('payment.received') && o.paymentStatus === 'paid') paidOrPendingUserIds.add(uid);
            if (stopSet.has('order.upi_pending') && o.upiApprovalStatus === 'pending') paidOrPendingUserIds.add(uid);
            if (stopSet.has('project.completed') && (o.status === 'cancelled' || Number(o.projectProgress || 0) >= 100)) completedUserIds.add(uid);
          }
        }
        recipients = rawRecipients.filter(r => {
          const l = leadById.get(String(r.leadId));
          if (!l) return true;
          if (stopSet.has('whatsapp.reply') && ['unsubscribed', 'Unsubscribed'].includes(l.status)) return false;
          const uid = l.convertedToUserId ? String(l.convertedToUserId) : '';
          if (uid && (paidOrPendingUserIds.has(uid) || completedUserIds.has(uid))) return false;
          return true;
        });
      }
      for (const recipient of recipients) {
        if (!await ownsLease()) return { reason: 'lease-lost' };
        const channel = recipient.channel || 'whatsapp';
        let parts = 1, invalidContent = '';
        const previewName = recipient.name || (preparing.templatePurpose === 'offer_campaign' ? 'there' : '');
        try { if (channel !== 'email') parts = compositionParts(value, { name: previewName }).length; }
        catch (error) { invalidContent = error.message; }
        for (let part = 0; part < parts; part++) {
          const key = { broadcastId: preparing._id, channel, ...(channel === 'email' ? { email: recipient.email } : { phone: recipient.phone }), part };
          await Recipient.updateOne(key, { $setOnInsert: { ...key, leadId: recipient.leadId, parts, state: invalidContent ? 'skipped' : 'waiting', reason: invalidContent } }, { upsert: true });
        }
      }
      if (!await ownsLease()) return { reason: 'lease-lost' };
      const total = await Recipient.countDocuments({ broadcastId: preparing._id });
      await Broadcast.updateOne({ _id: preparing._id, state: 'preparing' }, { $set: { state: 'ready', total, excluded } });
    }
    await releaseEmail(ownsLease);
    const readyBroadcasts = await Broadcast.find({ state: 'ready' }).sort({ createdAt: 1 }).lean();
    if (!readyBroadcasts.length) return { reason: 'empty' };
    const broadcastById = new Map(readyBroadcasts.map(row => [String(row._id), row]));
    const readyIds = readyBroadcasts.map(row => row._id);
    const pendingRecipients = await Recipient.find({
      channel: { $ne: 'email' },
      state: { $in: ['waiting', 'releasing'] },
      broadcastId: { $in: readyIds },
    }).sort({ createdAt: 1, part: 1, _id: 1 }).lean();
    if (!pendingRecipients.length) {
      await reconcile();
      return { reason: 'empty' };
    }
    let optOutFooter = null;
    let queuedCount = 0;
    let lastQueuedId = null;
    const { normalizePhone } = require('./whatsappQueue');
    for (const recipient of pendingRecipients) {
      if (!await ownsLease()) return { reason: 'lease-lost' };
      const broadcast = broadcastById.get(String(recipient.broadcastId));
      if (!broadcast) continue;
      if (recipient.part > 0) {
        const previous = await Recipient.findOne({ broadcastId: recipient.broadcastId, phone: recipient.phone, part: recipient.part - 1 }).lean();
        if (previous?.state !== 'sent') {
          if (previous && !ACTIVE.includes(previous.state)) {
            await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'cancelled', reason: 'An earlier message part was not sent.' } });
          }
          continue;
        }
      }
      const lead = await eligible(broadcast.audience, recipient, nameRule(broadcast));
      if (!lead) {
        await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'skipped', reason: 'Lead left the selected group or its number changed.' } });
        continue;
      }
      let part;
      try { part = compositionParts(readComposition(broadcast.message), { name: recipientNameValue(broadcast, lead) })[recipient.part || 0]; }
      catch (error) {
        await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'skipped', reason: error.message } });
        continue;
      }
      let text = recipient.queueText;
      if (text === undefined || text === null) {
        text = part.text;
        const isLastPart = (recipient.part || 0) >= (recipient.parts || 1) - 1;
        if (isLastPart && broadcast.includeStopFooter === true) {
          if (optOutFooter === null) optOutFooter = formatWhatsAppFooter(await getOptOutSettings());
          text = appendWhatsAppFooter(text, optOutFooter, part.media ? 1024 : 60000);
        }
      }
      // Store exactly what this recipient will get before enqueue, so a crash uses the same text.
      await Recipient.updateOne({ _id: recipient._id, state: { $in: ['waiting', 'releasing'] } }, { $set: { state: 'releasing', queueText: text } });
      try {
        const linkPreviewUrl = !part.media && broadcast.templatePurpose === 'offer_campaign' && broadcast.offerSlug
          ? findOfferPreviewUrl(text, broadcast.offerSlug)
          : '';
        await enqueueWhatsApp({
          _id: recipient._id,
          broadcastRecipientId: recipient._id,
          priority: BROADCAST_PRIORITY,
          to: recipient.phone,
          text,
          ...(part.media ? { media: part.media } : {}),
          ...(linkPreviewUrl ? { linkPreviewUrl } : {}),
          event: 'broadcast.manual',
          application: 'website',
          ...(normalizePhone(lead.phone) !== recipient.phone ? { alt: true } : {}),
        });
      } catch (error) { if (error.code !== 11000) throw error; }
      const queued = await Queue.findById(recipient._id).lean();
      if (queued) {
        await Recipient.updateOne({ _id: recipient._id }, { $set: { state: queued.status, queuedAt: queued.createdAt, reason: queued.lastError || '', ...(queued.sentAt ? { sentAt: queued.sentAt } : {}) } });
        if (queued.status === 'sent') await maybeEmitBroadcastSent(recipient.broadcastId, recipient.leadId);
        queuedCount += 1;
        lastQueuedId = recipient._id;
      }
    }
    await reconcile();
    return queuedCount ? { reason: 'queued', count: queuedCount, recipientId: lastQueuedId } : { reason: 'empty' };
  } finally {
    clearInterval(renew);
    await Lock.updateOne({ _id: 'broadcast-dispatch', owner }, { $set: { expiresAt: new Date(0) } });
  }
}
// Replace only the obsolete recipient uniqueness constraint, after building its replacement.
// Existing records have implicit WhatsApp/part 0 defaults and keep their IDs/queue references.
async function upgradeRecipientIndex() {
  const indexes = await Recipient.collection.indexes().catch(error => { if (error.code === 26) return []; throw error; });
  if (indexes.some(index => index.name === 'broadcastId_1_phone_1')) {
    await Recipient.updateMany({ channel: { $exists: false } }, { $set: { channel: 'whatsapp', part: 0, parts: 1 } });
    await Recipient.collection.createIndex({ broadcastId: 1, channel: 1, phone: 1, email: 1, part: 1 }, { unique: true });
    await Recipient.collection.dropIndex('broadcastId_1_phone_1');
  }
}
async function releaseEmail(ownsLease) {
  const readyIds = await Broadcast.find({ state: 'ready' }).distinct('_id');
  const recipients = await Recipient.find({
    channel: 'email',
    $or: [
      ...(readyIds.length ? [{ state: { $in: ['waiting', 'releasing'] }, broadcastId: { $in: readyIds } }] : []),
      { state: 'releasing' },
    ],
  }).sort({ createdAt: 1, part: 1, _id: 1 }).limit(EMAIL_BATCH_LIMIT).lean();
  if (!recipients.length) return;
  const { EmailDraft, EmailHistory } = require('../models/emailControlModel');
  let optOutCache = null;
  for (const recipient of recipients) {
    if (!await ownsLease()) return;
    const broadcast = await Broadcast.findById(recipient.broadcastId).lean();
    if (!broadcast || broadcast.state === 'cancelled') continue;
    const lead = await eligible(broadcast.audience, recipient, nameRule(broadcast));
    if (!lead) {
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'skipped', reason: 'Person left the group, was blocked or their email changed.' } });
      continue;
    }
    let draft = await EmailDraft.findById(recipient._id).lean();
    const audit = await EmailHistory.findOne({ draftId: recipient._id, status: 'sent', providerId: { $nin: [null, ''] } }).select('sentAt providerId').lean();
    if (draft?.status === 'sent' || draft?.providerId || audit) {
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'sent', sentAt: draft?.sentAt || audit?.sentAt, reason: '' } });
      await maybeEmitBroadcastSent(recipient.broadcastId, recipient.leadId);
      continue;
    }
    if (draft?.status === 'sending') {
      // Provider outcome is uncertain; never automatically resend after its idempotency window.
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'failed', reason: 'Email delivery was interrupted; check Email history before retrying.' } });
      continue;
    }
    if (draft?.attemptCount && Date.now() - draft.createdAt.getTime() >= 23 * 3600000) {
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'failed', reason: 'The safe email retry window ended before release. Review the provider result before sending again.' } });
      continue;
    }
    if (!draft) {
      const value = readComposition(broadcast.message), values = { name: recipientNameValue(broadcast, lead) };
      let parts;
      try { parts = compositionParts(value, values); }
      catch (error) {
        await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'skipped', reason: error.message } });
        continue;
      }
      let plain = parts.map(part => [part.text, part.media?.url].filter(Boolean).join('\n')).join('\n\n');
      let html = compositionHtml(value, values);
      if (broadcast.includeStopFooter === true) {
        if (!optOutCache) optOutCache = await getOptOutSettings();
        const footer = formatEmailFooter(optOutCache, buildUnsubscribeUrl(lead._id, recipient.email));
        plain = `${plain}${footer.plain}`;
        html = `${html}${footer.html}`;
      }
      draft = await EmailDraft.findOneAndUpdate({ _id: recipient._id }, { $setOnInsert: {
        event: 'broadcast.manual', application: 'portal', actor: broadcast.createdBy, to: [recipient.email],
        subject: value.subject || compositionTitle(value), text: plain, plain, html,
        delivery: { channels: ['email'], lockedAt: new Date(), subject: value.subject || compositionTitle(value), text: plain, emailStatus: 'pending', whatsappStatus: 'not-selected' },
        status: 'pending', expiresAt: new Date(Date.now() + 30 * 86400000), source: 'broadcast',
      } }, { upsert: true, new: true });
    }
    await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'releasing', emailDraftId: draft._id } });
    try {
      const accepted = draft.status === 'sent' || await EmailHistory.exists({ draftId: draft._id, status: 'sent', providerId: { $nin: [null, ''] } });
      if (!accepted) await require('./emailController').decide(String(draft._id), broadcast.createdBy, { choice: 'send', channels: 'email', subject: draft.subject, text: draft.text }, { application: 'portal', portalAdmin: true, broadcastDelivery: true });
      const result = await EmailDraft.findById(draft._id).lean();
      const sentAudit = result?.status === 'sent' ? null : await EmailHistory.findOne({ draftId: draft._id, status: 'sent', providerId: { $nin: [null, ''] } }).select('sentAt').lean();
      const sent = result?.status === 'sent' || !!result?.providerId || !!sentAudit;
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: sent ? 'sent' : 'failed', sentAt: result?.sentAt || sentAudit?.sentAt, reason: sent ? '' : result?.failure || 'Email delivery needs review.' } });
      if (sent) await maybeEmitBroadcastSent(recipient.broadcastId, recipient.leadId);
    } catch (error) {
      await Recipient.updateOne({ _id: recipient._id }, { $set: { state: 'failed', reason: error.message } });
    }
  }
}
module.exports = { dispatch, reconcile, upgradeRecipientIndex };
