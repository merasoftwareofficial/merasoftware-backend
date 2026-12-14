import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { SLOT_MS, STATE_ID, OutgoingAttempt, finishedExpiry } from './models.js';
import { generateMessageIDV2 } from '@whiskeysockets/baileys';
import { effectiveSettings, inQuietHours, typingTime } from './settings.js';
import expiry from '../../helpers/finalMessageExpiry.js';
import stopFinalMessage from '../../helpers/stopFinalMessage.js';
import whatsappQueue from '../../helpers/whatsappQueue.js';
import contacts from '../../helpers/contactNumbers.js';
import reservationEligibility from '../../helpers/reservationReminderEligibility.js';
import packageEligibility from '../../helpers/packageStartReminderEligibility.js';
import offerPaymentEligibility from '../../helpers/offerPaymentReminderEligibility.js';

const INTERRUPTED = 'The service restarted while sending this message, so it may or may not have arrived. Not sent again automatically, to avoid a duplicate.';
const BROADCAST_ACTIVE_STATES = ['waiting', 'releasing', 'pending', 'paused', 'sending'];
const BROADCAST_MAX_AGE_HOURS = 7 * 24;

async function broadcastEligible(item) {
  if (!item.broadcastRecipientId) return true;
  const { Broadcast, BroadcastRecipient } = await import('../../models/broadcastModel.js').then(value => value.default);
  const recipient = await BroadcastRecipient.findById(item.broadcastRecipientId).lean();
  const broadcast = recipient && await Broadcast.findById(recipient.broadcastId).lean();
  if (!broadcast || broadcast.state === 'cancelled') return false;
  const content = await import('../../helpers/broadcastContent.js').then(value => value.default);
  const audience = await import('../../helpers/broadcastAudience.js').then(value => value.default);
  return !!await audience.eligible(broadcast.audience, recipient, { requireName: content.requiresConfirmedName(broadcast) });
}

async function syncBroadcastOutcome(item, outcome) {
  if (!item?.broadcastRecipientId) return;
  try {
    const { Broadcast, BroadcastRecipient } = await import('../../models/broadcastModel.js').then(value => value.default);
    const recipient = await BroadcastRecipient.findByIdAndUpdate(
      item.broadcastRecipientId,
      { $set: { state: outcome.status, reason: outcome.lastError || '', ...(outcome.sentAt ? { sentAt: outcome.sentAt } : {}) } },
      { new: true }
    ).lean();
    if (!recipient) return;
    if (outcome.status === 'sent' && recipient.broadcastId && recipient.leadId) {
      const rows = await BroadcastRecipient.find({ broadcastId: recipient.broadcastId, leadId: recipient.leadId }).select('state sentAt').lean();
      if (rows.length && rows.every(r => r.state === 'sent' && r.sentAt)) {
        const anchorAt = new Date(Math.max(...rows.map(r => +new Date(r.sentAt))));
        const actionEvents = await import('../../helpers/actionEvents.js').then(value => value.default);
        await actionEvents.broadcastSent(recipient.broadcastId, recipient.leadId, { anchorAt }).catch(err => console.error('[action broadcast.sent]', err.message));
      }
    }
    if (outcome.status !== 'pending' && recipient.broadcastId) {
      if (!await BroadcastRecipient.exists({ broadcastId: recipient.broadcastId, state: { $in: BROADCAST_ACTIVE_STATES } })) {
        await Broadcast.updateOne({ _id: recipient.broadcastId, state: 'ready' }, { $set: { state: 'finished', finishedAt: new Date() } });
      }
    }
  } catch (error) {
    console.error('[broadcast sync]', error.message);
  }
}
const NOT_ON_WHATSAPP = 'This number is not on WhatsApp.';
const TOO_OLD = 'Not sent: it waited more than a day (WhatsApp was paused or not linked).';
// Only new configurable reminders have this identity; old queue items keep their existing checks.
async function reminderEligible(item) {
  if (!item.reminderRunId) return true;
  return (await (await import('../../helpers/communicationReminderEligibility.js')).default.maySendReminder(item.reminderRunId, { phone: item.to })).allowed;
}

// Reservation reminders use permanent email history to identify their original reservation.
// A project, request or extension can change eligibility after the message enters the queue.
const RESERVATION_STAGES = reservationEligibility.EVENTS;
async function reservationReminderEligible(item, time) {
  if (!RESERVATION_STAGES.has(item.event) || item.application !== 'portal') return true;
  if (!item.emailDraftId) return false;
  const { EmailHistory } = await import('../../models/emailControlModel.js').then(value => value.default);
  const history = await EmailHistory.findOne({ draftId: item.emailDraftId, event: item.event }).select('dedupeKey').lean();
  return reservationEligibility.maySendReservationReminder({ event: item.event, application: item.application, dedupeKey: history?.dedupeKey }, time);
}

async function packageStartReminderEligible(item) {
  if (item.event !== 'package.start.request.admin' || item.application !== 'portal') return true;
  if (!item.emailDraftId) return false;
  const { EmailHistory } = await import('../../models/emailControlModel.js').then(value => value.default);
  const history = await EmailHistory.findOne({ draftId: item.emailDraftId, event: item.event }).select('dedupeKey').lean();
  return packageEligibility.maySendPackageStartReminder({ event: item.event, application: item.application, dedupeKey: history?.dedupeKey });
}

async function offerPaymentReminderEligible(item, time) {
  return offerPaymentEligibility.maySendOfferPaymentReminder({ event: item.event, application: item.application,
    offerReminderContext: item.offerReminderContext, ...(item.email ? { to: [item.email] } : {}) }, time);
}

export function dayKey(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// One queue step at a time: the caller sleeps for the returned milliseconds, then calls step() again.
// transport = the live WhatsApp connection: isConnected(), resolve(to) → jid or null, send(jid, text, typingMs) → message id.
// The sending rules (gap, quiet hours, typing, …) are read from the database on every step.
//
// One message at a time, across every running copy: a message goes out only while this copy holds the
// sending slot on whatsapp_state. The slot is taken in the same write that checks the gap and the pause,
// so two copies (Render runs two during a deploy) can never both start; it is renewed while the message is
// out and lapses SLOT_MS after its holder stops renewing (a copy that died), never while a send is running.
export function createSender({
  Queue, State, transport, config, now = () => new Date(), random = Math.random,
  owner = `${os.hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`, renewEveryMs = 20_000,
  sendEmail = null,
}) {
  const POLL_MS = 3_000;
  const slotFree = time => ({ $or: [{ sendingUntil: null }, { sendingUntil: { $lt: time } }] });
  const gapOver = time => ({ $or: [{ nextSendAt: null }, { nextSendAt: { $lte: time } }] });
  const holdUntil = time => new Date(time.getTime() + SLOT_MS);

  const ensureState = async () => await State.findById(STATE_ID).select('-qr').lean()
    || await State.findOneAndUpdate({ _id: STATE_ID }, { $setOnInsert: { _id: STATE_ID } },
      { upsert: true, new: true, setDefaultsOnInsert: true }).select('-qr').lean();
  const takeSlot = (time, extra = {}) => State.findOneAndUpdate({ _id: STATE_ID, $and: [slotFree(time), extra] },
    { $set: { sendingBy: owner, sendingUntil: holdUntil(time) } }, { new: true }).select('-qr').lean();
  const releaseSlot = (fields = {}) => State.updateOne({ _id: STATE_ID, sendingBy: owner },
    { $set: { ...fields, sendingUntil: null }, $unset: { sendingBy: 1 } });

  // While this copy holds the slot nobody else is sending, so a row still 'sending' was cut off by a
  // stop. It may or may not have arrived: marked failed, never sent again on its own.
  const failInterrupted = time => Queue.updateMany({ status: 'sending' },
    { $set: { status: 'failed', lastError: INTERRUPTED, expiresAt: finishedExpiry(time) } });

  async function recoverInterrupted() {
    const time = now();
    await ensureState();
    if (!await takeSlot(time)) return 0; // another copy is sending right now; its own step settles its row
    try { return (await failInterrupted(time)).modifiedCount; }
    finally { await releaseSlot(); }
  }

  async function step(prefetchedState = null) {
    const time = now();
    const state = prefetchedState || await ensureState();
    const rules = effectiveSettings(state.settings);
    // Expire first, even while paused or offline, so the admin page never shows stale messages as waiting.
    await Queue.updateMany({ status: 'pending', broadcastRecipientId: { $exists: false }, createdAt: { $lt: new Date(time.getTime() - rules.maxAgeHours * 3_600_000) } },
      { $set: { status: 'expired', lastError: TOO_OLD, expiresAt: finishedExpiry(time) } });
    const broadcastAgeHours = Math.max(rules.maxAgeHours, BROADCAST_MAX_AGE_HOURS);
    await Queue.updateMany({ status: 'pending', broadcastRecipientId: { $exists: true }, createdAt: { $lt: new Date(time.getTime() - broadcastAgeHours * 3_600_000) } },
      { $set: { status: 'expired', lastError: TOO_OLD, expiresAt: finishedExpiry(time) } });
    if (state.paused) return { waitMs: POLL_MS, reason: 'paused' };
    const waConnected = transport.isConnected();
    const channelFilter = waConnected ? {} : { channel: 'email' };
    if (!waConnected && !sendEmail) return { waitMs: POLL_MS, reason: 'offline' };
    if (inQuietHours(rules, time, config.timeZone)) return { waitMs: 60_000, reason: 'quiet-hours' };
    const gapLeft = state.nextSendAt ? state.nextSendAt.getTime() - time.getTime() : 0;
    if (gapLeft > 0) return { waitMs: Math.min(gapLeft, POLL_MS), gapLeftMs: gapLeft, reason: 'gap' };
    const nextPending = await Queue.findOne({ status: 'pending', ...channelFilter }).sort({ nextAttemptAt: 1 }).select('nextAttemptAt').lean();
    if (!nextPending) return { waitMs: POLL_MS, nextDueAt: null, reason: waConnected ? 'empty' : 'offline' };
    if (nextPending.nextAttemptAt && nextPending.nextAttemptAt > time) {
      return { waitMs: POLL_MS, nextDueAt: nextPending.nextAttemptAt, reason: 'empty' };
    }

    // The real check: slot free, gap over and not paused, all in one write.
    const slot = await takeSlot(time, { paused: { $ne: true }, ...gapOver(time) });
    if (!slot) return { waitMs: POLL_MS, reason: 'busy' };
    await failInterrupted(time);
    const item = await Queue.findOneAndUpdate({ status: 'pending', ...channelFilter, nextAttemptAt: { $lte: time } },
      { $set: { status: 'sending', sendPhase: 'preparing', attemptMessageId: generateMessageIDV2() }, $inc: { attempts: 1 } }, { sort: { priority: 1, createdAt: 1 }, new: true }).lean();
    if (!item) { await releaseSlot(); return { waitMs: POLL_MS, reason: 'empty' }; }
    // Book the shortest gap now, so even a lost final write cannot let the next message go sooner.
    await State.updateOne({ _id: STATE_ID, sendingBy: owner }, { $set: { nextSendAt: new Date(time.getTime() + rules.minGapSec * 1000) } });

    const renew = setInterval(() => {
      State.updateOne({ _id: STATE_ID, sendingBy: owner }, { $set: { sendingUntil: holdUntil(now()) } }).catch(() => {});
    }, renewEveryMs);
    renew.unref?.();
    let outcome;
    let attempted = false;
    let handedOff = false;
    try {
      const source = await whatsappQueue.queueSource(item);
      if (item.channel === 'email') {
        await Queue.updateOne({ _id: item._id, status: 'sending', attemptMessageId: item.attemptMessageId }, { $set: { source } });
        const reminderStillEligible = await reminderEligible(item) && await reservationReminderEligible(item, now()) && await packageStartReminderEligible(item) && await offerPaymentReminderEligible(item, now());
        if (!reminderStillEligible) {
          await Queue.updateOne({ _id: item._id, status: 'sending' }, { $set: { status: 'cancelled', lastError: 'Reminder eligibility changed before sending.', expiresAt: finishedExpiry(now()) } });
          await releaseSlot();
          return { waitMs: POLL_MS, reason: 'cancelled', itemId: item._id };
        }
        if (!sendEmail) throw new Error('Email sender is not configured.');
        attempted = true;
        const emailResult = await sendEmail(item);
        outcome = emailResult?.status === 'cancelled'
          ? { status: 'cancelled', lastError: 'Email draft was cancelled.' }
          : { status: 'sent', sentAt: emailResult?.sentAt || now(), lastError: null };
      } else {
        await OutgoingAttempt.create({ _id: item.attemptMessageId, queueId: item._id, to: item.to, source,
          cycleDraftId: item.finalMessageExpiryId || (item.event === 'lead.finalMessage' ? item.emailDraftId : undefined), phase: 'preparing' });
        await Queue.updateOne({ _id: item._id, status: 'sending', attemptMessageId: item.attemptMessageId }, { $set: { source } });
        const reminderStillEligible = await reminderEligible(item) && await reservationReminderEligible(item, now()) && await packageStartReminderEligible(item) && await offerPaymentReminderEligible(item, now());
        if (!reminderStillEligible || (item.alt && !contacts.altSendingEnabled()) || !await expiry.canSend(item) || !await broadcastEligible(item)) {
          const cancelReason = !reminderStillEligible ? 'Reminder eligibility changed before sending.' : item.broadcastRecipientId ? 'Broadcast eligibility changed before sending.' : expiry.CANCELLED;
          await Queue.updateOne({ _id: item._id, status: 'sending' }, { $set: { status: 'cancelled', lastError: cancelReason, expiresAt: finishedExpiry(now()) } });
          await OutgoingAttempt.updateOne({ _id: item.attemptMessageId }, { $set: { phase: 'cancelled' } });
          await syncBroadcastOutcome(item, { status: 'cancelled', lastError: cancelReason });
          await releaseSlot();
          return { waitMs: POLL_MS, reason: 'cancelled', itemId: item._id };
        }
        const jid = await transport.resolve(item.to);
        if (!jid) {
          outcome = { status: 'failed', lastError: NOT_ON_WHATSAPP };
        } else {
          attempted = true;
          const messageId = await transport.send(jid, item.text, typingTime(rules, item.text.length, random()), {
            messageId: item.attemptMessageId,
            ...(item.media?.url ? { media: item.media } : {}),
            ...(item.linkPreviewUrl ? { linkPreviewUrl: item.linkPreviewUrl } : {}),
            ...(item.finalMessageExpiryId ? { quoted: { key: { remoteJid: item.quotedMessage.chat, id: item.quotedMessage.id, fromMe: true }, message: { conversation: item.quotedMessage.text } } } : {}),
            beforeSend: async () => {
              if (!await reminderEligible(item) || !await reservationReminderEligible(item, now()) || !await packageStartReminderEligible(item) || !await offerPaymentReminderEligible(item, now()) || (item.alt && !contacts.altSendingEnabled()) || !await expiry.canSend(item) || !await broadcastEligible(item) || !await stopFinalMessage.claimHandoff(item)) return false;
              handedOff = true;
              await OutgoingAttempt.updateOne({ _id: item.attemptMessageId }, { $set: { phase: 'handoff', handedOffAt: now() } });
              return true;
            },
          });
          outcome = { status: 'sent', messageId, messageChat: jid, sentAt: now(), lastError: null };
        }
      }
    } catch (error) {
      const message = error?.message || 'Unknown sending error';
      outcome = error?.code === 'FINAL_MESSAGE_CHANGED'
        ? { status: 'cancelled', lastError: item.reminderRunId || RESERVATION_STAGES.has(item.event) || item.event === 'package.start.request.admin' || item.event === 'offer.payment.reminder' ? 'Reminder eligibility changed before sending.' : item.broadcastRecipientId ? 'Broadcast eligibility changed before sending.' : expiry.CANCELLED }
        : handedOff || item.attempts >= rules.maxAttempts
        ? { status: 'failed', lastError: message }
        : { status: 'pending', lastError: message, nextAttemptAt: new Date(now().getTime() + rules.retryDelayMin * 60_000) };
    } finally {
      clearInterval(renew);
    }
    const done = now();
    if (outcome.status !== 'pending') outcome.expiresAt = finishedExpiry(done);
    await Queue.updateOne({ _id: item._id, status: 'sending', attemptMessageId: item.attemptMessageId }, { $set: outcome });
    await syncBroadcastOutcome(item, outcome);
    if (item.channel !== 'email') {
      await OutgoingAttempt.updateOne({ _id: item.attemptMessageId }, { $set: { phase: outcome.status === 'pending' ? 'failed' : outcome.status, ...(outcome.messageId ? { resultMessageId: outcome.messageId } : {}) } });
    }
    if (outcome.status === 'sent' && outcome.messageId) {
      await (await import('../../helpers/stopFinalMessage.js')).default.noteOutgoing(item.to, outcome.messageId, outcome.sentAt)
        .catch(error => console.error('[final message] could not record our outgoing message:', error.message));
    }

    // Every step that talked to WhatsApp waits the full gap, even a failed one: it may still have arrived.
    // The gap is written in the same write that frees the slot, so no copy can start in between.
    const nextSendAt = new Date(done.getTime() + rules.minGapSec * 1000 + Math.floor(random() * (rules.jitterSec * 1000 + 1)));
    const today = dayKey(time, config.timeZone);
    const sentToday = (slot.day === today ? slot.sentToday : 0) + (attempted ? 1 : 0);
    const { modifiedCount } = await releaseSlot({
      day: today, sentToday, nextSendAt,
      ...(outcome.status === 'sent' ? { lastSentAt: outcome.sentAt } : {}),
    });
    if (!modifiedCount) await State.updateOne({ _id: STATE_ID }, { $max: { nextSendAt } }); // the slot lapsed meanwhile; keep the gap anyway
    return { waitMs: POLL_MS, reason: outcome.status, itemId: item._id };
  }

  return { step, recoverInterrupted, owner };
}
