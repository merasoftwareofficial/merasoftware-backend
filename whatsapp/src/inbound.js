import { isLidUser, isPnUser, jidDecode, normalizeMessageContent } from '@whiskeysockets/baileys';
import { matchesAdMessage } from './autoReplyRules.js';
import { DEFAULT_IGNORED_REPLIES, isIgnoredReply } from './finalMessageReplies.js';
import { AUTO_REPLY_EVENT, FinalMessage as FinalMessageModel, OUR_SIDE_REPLIED, STATE_ID, finishedExpiry } from './models.js';
import { effectiveSettings } from './settings.js';
import stopFinalMessage from '../../helpers/stopFinalMessage.js';
import offerOptOut from '../../helpers/offerOptOut.js';
import manualFollowUps from '../../helpers/manualFollowUps.js';
import offerOptIn from '../../helpers/offerOptIn.js';

const MAX_SAVED_TEXT = 2_000;

export function incomingText(message) {
  const content = normalizeMessageContent(message.message);
  return content?.conversation || content?.extendedTextMessage?.text || '';
}

/** What WhatsApp says about the ad this chat came from, if anything. Only what is needed to decide later. */
function adMarker(message) {
  const context = normalizeMessageContent(message.message)?.extendedTextMessage?.contextInfo;
  return {
    externalAdReply: !!context?.externalAdReply,
    ctwaClid: !!context?.externalAdReply?.ctwaClid,
    conversionSource: context?.conversionSource || null,
  };
}

/** The message's time, or null. WhatsApp gives seconds as a number or a Long. */
export function messageTime(message) {
  const raw = message.messageTimestamp;
  const seconds = Number(typeof raw?.toNumber === 'function' ? raw.toNumber() : raw);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}

const phoneFrom = jid => {
  const digits = isPnUser(jid) ? jidDecode(jid)?.user : null;
  return digits && /^[1-9]\d{9,14}$/.test(digits) ? digits : null;
};

/**
 * The sender's real number. A LID chat is identified by an id that is not a phone number, so its digits
 * are never used: the number comes from the message or from Baileys' LID map, or stays unknown.
 */
export async function senderPhone(key, socket) {
  const direct = phoneFrom(key.remoteJid) || phoneFrom(key.remoteJidAlt);
  if (direct || !isLidUser(key.remoteJid)) return direct;
  const mapped = await socket?.signalRepository?.lidMapping?.getPNForLID(key.remoteJid);
  return phoneFrom(mapped);
}

/**
 * The other person's number in a chat, for a message we sent. In a LID chat WhatsApp's alternate id on our own
 * message can be our own number, so the LID map comes first and our own number is never taken for theirs.
 */
export async function chatPhone(key, socket) {
  const direct = phoneFrom(key.remoteJid);
  if (direct) return direct;
  const mapped = isLidUser(key.remoteJid) ? phoneFrom(await socket?.signalRepository?.lidMapping?.getPNForLID(key.remoteJid)) : null;
  if (mapped) return mapped;
  const alternate = phoneFrom(key.remoteJidAlt);
  const ours = phoneFrom(socket?.user?.id);
  return alternate && alternate !== ours ? alternate : null;
}

// Only a person's text in a normal phone or LID chat. Groups, status, newsletters, bots and our own messages are not.
const isCandidate = message => !!message.key && !message.key.fromMe && !!message.message
  && (isPnUser(message.key.remoteJid) || isLidUser(message.key.remoteJid)) && !!incomingText(message);

// WhatsApp's own housekeeping arrives as messages too; the person wrote nothing.
const NOT_WRITTEN = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'keepInChatMessage', 'pollUpdateMessage']);
// What a person sends in a normal chat. Whether it counts as a reply to the final message is decided in noteFinalMessageReply.
const isPersonReply = message => {
  if (!message.key || message.key.fromMe || !(isPnUser(message.key.remoteJid) || isLidUser(message.key.remoteJid))) return false;
  const content = normalizeMessageContent(message.message);
  return !!content && !content.protocolMessage && Object.keys(content).some(key => !NOT_WRITTEN.has(key));
};
const REPLY_KINDS = { imageMessage: 'Photo', videoMessage: 'Video', audioMessage: 'Voice message', documentMessage: 'File', stickerMessage: 'Sticker', contactMessage: 'Contact', locationMessage: 'Location' };
function replyLabel(message) {
  const content = normalizeMessageContent(message.message);
  if (content?.reactionMessage) return `Reaction ${content.reactionMessage.text || ''}`.trim();
  return incomingText(message) || REPLY_KINDS[Object.keys(content || {}).find(key => REPLY_KINDS[key])] || 'Message';
}

// A real message from our side (our phone or the queue), not a reaction or a delete.
const isOurMessage = message => {
  if (!message.key?.fromMe || !(isPnUser(message.key.remoteJid) || isLidUser(message.key.remoteJid))) return false;
  const content = normalizeMessageContent(message.message);
  return !!content && !content.protocolMessage && !content.reactionMessage;
};

/**
 * Auto Reply's way in. A message that doesn't match is never saved: this number also carries other chats.
 * A match becomes one inbox row, unique on WhatsApp's message id. Nothing here is sent or marked read.
 * Our own messages are read for one thing: an auto reply that hasn't gone yet is not sent. Nothing about them is saved.
 */
export function createInbound({ Inbox, Queue, Rule, State, FinalMessage = FinalMessageModel, logger, now = () => new Date() }) {
  // Final Message's way in, apart from Auto Reply's switches. Saved only on a number that was sent the final message, nothing for any other chat.
  async function noteFinalMessageReply(message, socket) {
    const phone = await senderPhone(message.key, socket).catch(() => null);
    if (!phone) return;
    // Only while a reply is being waited for: once it came, or the message didn't go, this person's chat is left alone.
    // Any number of the cycle: its main, its alternate, or one a copy went to (backend helpers/finalMessageCopies.js).
    const waited = { $or: [{ phone }, { altPhone: phone }, { 'sends.phone': phone }], status: { $in: ['review', 'queued', 'waiting', 'dead'] } };
    if (!await FinalMessage.exists(waited)) return;
    const at = messageTime(message) || now();
    const text = incomingText(message);
    const state = await State.findById(STATE_ID).select('finalMessage').lean();
    const ignored = !!normalizeMessageContent(message.message)?.reactionMessage || (!!text && isIgnoredReply(text, state?.finalMessage?.ignoredReplies ?? DEFAULT_IGNORED_REPLIES));
    // Kept apart: an "ok" after a real reply must not hide it. The newest of each wins, so an old message arriving after a restart can't hide a newer one, and the job compares its time with the send.
    const [time, label] = ignored ? ['lastIgnoredAt', 'lastIgnoredText'] : ['lastReplyAt', 'lastReplyText'];
    await FinalMessage.updateMany({ $and: [waited, { $or: [{ [time]: null }, { [time]: { $lt: at } }] }] },
      { $set: { [time]: at, [label]: replyLabel(message).slice(0, MAX_SAVED_TEXT) } });
  }

  async function ourSideReplied(message, socket) {
    const phone = await chatPhone(message.key, socket);
    const at = messageTime(message);
    if (!phone || !at) return;
    // Only what came before this message: an old message of ours arriving after a restart cancels nothing newer.
    const rows = await Inbox.find({ phone, sentAt: { $lte: at }, $or: [{ status: 'new' }, { replyStatus: 'pending' }] }).select('_id status').lean();
    for (const row of rows) {
      if (row.status === 'new') {
        await Inbox.updateOne({ _id: row._id, status: 'new' }, { $set: { ourSideReplied: true } });
        continue;
      }
      // Compare-and-set: the auto reply's own send is already 'sending' here, so it can't cancel itself.
      const { modifiedCount } = await Queue.updateOne({ _id: row._id, event: AUTO_REPLY_EVENT, status: 'pending' },
        { $set: { status: 'cancelled', lastError: OUR_SIDE_REPLIED, expiresAt: finishedExpiry(now()) } });
      if (modifiedCount) await Inbox.updateOne({ _id: row._id }, { $set: { ourSideReplied: true, replyStatus: 'cancelled' } });
    }
  }

  async function handle({ messages = [], type }, socket) {
    for (const message of messages.filter(isPersonReply)) {
      await noteFinalMessageReply(message, socket).catch(error => logger.error({ err: error }, 'Final Message could not note a reply'));
    }
    const candidates = messages.filter(isCandidate);
    const ours = messages.filter(isOurMessage);
    for (const message of ours) {
      if (!incomingText(message) && !Object.keys(normalizeMessageContent(message.message) || {}).some(key => REPLY_KINDS[key])) continue;
      const phone = await chatPhone(message.key, socket).catch(() => null);
      if (phone) await stopFinalMessage.noteOutgoing(phone, message.key.id, messageTime(message)).catch(error => logger.error({ err: error }, 'Final Message could not check our outgoing message'));
    }
    if (!candidates.length && !ours.length) return;
    const oldestOptOut = now().getTime() - 24 * 3_600_000;
    for (const message of candidates) {
      const sentAt = messageTime(message);
      if (sentAt ? sentAt.getTime() < oldestOptOut : type !== 'notify') continue;
      const phone = await senderPhone(message.key, socket).catch(() => null);
      if (phone) {
        const text = incomingText(message);
        await offerOptOut.handleInboundStop(text, phone).catch(error => logger.error({ err: error }, 'Offer opt-out check failed'));
        await offerOptIn.handleInboundStart(text, phone).catch(error => logger.error({ err: error }, 'Offer opt-in check failed'));
        await manualFollowUps.handleInboundWhatsAppReply(phone).catch(error => logger.error({ err: error }, 'Manual follow-up reply stop check failed'));
      }
    }
    const state = await State.findById(STATE_ID).select('autoReply settings').lean();
    if (!state?.autoReply?.recognise) return;
    for (const message of ours) {
      await ourSideReplied(message, socket).catch(error => logger.error({ err: error }, 'Auto Reply could not check our own message'));
    }
    if (!candidates.length) return;
    const rules = await Rule.find().sort({ createdAt: 1 }).lean();
    const oldest = now().getTime() - effectiveSettings(state.settings).maxAgeHours * 3_600_000;
    for (const message of candidates) {
      try {
        const sentAt = messageTime(message);
        // `append` is also how a message that came while the worker was offline arrives, so old ones are dropped by age.
        if (sentAt ? sentAt.getTime() < oldest : type !== 'notify') continue;
        const text = incomingText(message);
        const rule = rules.find(row => matchesAdMessage(text, row.message));
        if (!rule) continue;
        const phone = await senderPhone(message.key, socket).catch(() => null);
        await Inbox.create({
          messageId: message.key.id, ruleId: rule._id, chat: message.key.remoteJid, phone,
          text: text.slice(0, MAX_SAVED_TEXT), profileName: message.pushName || null, deliveredAs: type, sentAt: sentAt || now(),
          adMarker: adMarker(message), status: phone ? 'new' : 'needs-attention',
        });
        if (!phone) logger.warn('Auto Reply: a matching message arrived but its phone number could not be found.');
      } catch (error) {
        if (error.code !== 11000) logger.error({ err: error }, 'Auto Reply could not save a matching message'); // 11000: delivered twice
      }
    }
  }
  return { handle };
}
