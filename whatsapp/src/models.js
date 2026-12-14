import mongoose from 'mongoose';

// These collections are the only contract between the WhatsApp worker and the rest of the backend.
// The backend adds rows to whatsapp_queue (helpers/whatsappQueue.js requires this file, so there is
// one schema) and sets paused / logoutRequested on whatsapp_state; the worker does everything else.
export const STATE_ID = 'main';
export const KEEP_FINISHED_DAYS = 30;
export const SLOT_MS = 60_000; // the sending slot lapses this long after its holder last renewed it

export const QUEUE_STATUSES = ['pending', 'paused', 'sending', 'sent', 'failed', 'skipped', 'expired', 'cancelled'];

const queueSchema = new mongoose.Schema({
  channel: { type: String, enum: ['whatsapp', 'email'], default: 'whatsapp' },
  // Country code + number, digits only. A skipped row (no usable phone) or email row has none.
  to: { type: String, match: /^[1-9]\d{9,14}$/, required() { return this.channel !== 'email' && this.status !== 'skipped'; } },
  subject: { type: String, maxlength: 500 },
  text: { type: String, required() { return !this.media?.url; }, maxlength: 60_000 },
  media: { id: String, kind: String, url: String, bytes: Number, format: String, publicId: String, assetId: String },
  linkPreviewUrl: { type: String, maxlength: 2048 },
  event: String, // email action key, e.g. sendProjectCreatedEmail
  application: { type: String, enum: ['website', 'portal'] },
  emailDraftId: mongoose.Schema.Types.ObjectId, // the sent email this WhatsApp copies
  reminderRunId: mongoose.Schema.Types.ObjectId, // new reminder only; survives draft expiry
  offerReminderContext: { type: new mongoose.Schema({ invoiceId: mongoose.Schema.Types.ObjectId, expectedAmount: Number, dueAt: Date, offset: Number }, { _id: false }), default: undefined },
  broadcastRecipientId: mongoose.Schema.Types.ObjectId,
  finalMessageExpiryId: mongoose.Schema.Types.ObjectId, // original draft id: one expiry per cycle
  quotedMessage: { id: String, chat: String, text: String },
  email: { type: String, lowercase: true, trim: true }, // that email's recipient; one row per recipient and number
  alt: Boolean, // the copy to that recipient's alternate number (backend helpers/contactNumbers.js)
  // pending → sending → sent | failed; skipped = no usable phone; expired = waited more than a day.
  status: { type: String, enum: QUEUE_STATUSES, default: 'pending' },
  // 10 = transactional/service/reminders (sent first); 20 = bulk campaign/broadcast.
  priority: { type: Number, default: 10 },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  lastError: String,
  messageId: String,
  source: { type: String, enum: ['manual', 'automated', 'unknown'] },
  sendPhase: { type: String, enum: ['preparing', 'handoff'] },
  attemptMessageId: String,
  messageChat: String,
  sentAt: Date,
  expiresAt: { type: Date, index: { expireAfterSeconds: 0 } }, // set when finished; Mongo deletes the row then
}, { timestamps: true, collection: 'whatsapp_queue' });
queueSchema.index({ status: 1, priority: 1, nextAttemptAt: 1, createdAt: 1 });
queueSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
queueSchema.index({ broadcastRecipientId: 1 }, { unique: true, partialFilterExpression: { broadcastRecipientId: { $type: 'objectId' } } });
// One closure message per cycle and number (a cycle may reach the main and the alternate number).
queueSchema.index({ finalMessageExpiryId: 1, to: 1 }, { unique: true, partialFilterExpression: { finalMessageExpiryId: { $type: 'objectId' } } });
// An email retried or reviewed twice still gives each recipient's number one WhatsApp: the main and the alternate
// number are separate rows. Live databases move to this index with backend scripts/migrateQueueDraftIndex.js.
queueSchema.index({ emailDraftId: 1, email: 1, to: 1 }, { unique: true, partialFilterExpression: { emailDraftId: { $exists: true } } });
// One queued WhatsApp per reminder run and destination number.
queueSchema.index({ reminderRunId: 1, to: 1 }, { unique: true, partialFilterExpression: { reminderRunId: { $type: 'objectId' }, to: { $type: 'string' } } });

const stateSchema = new mongoose.Schema({
  _id: String,
  connection: { type: String, enum: ['disconnected', 'connecting', 'qr', 'connected', 'logged-out'], default: 'disconnected' },
  qr: String, // data: URL image, only while waiting for a scan
  qrAt: Date,
  phone: String, // linked WhatsApp account
  paused: { type: Boolean, default: false },
  logoutRequested: { type: Boolean, default: false },
  reconnectRequested: { type: Boolean, default: false },
  day: String, // YYYY-MM-DD in India time; sentToday belongs to this day (a count to show, not a limit)
  sentToday: { type: Number, default: 0 },
  lastSentAt: Date,
  nextSendAt: Date, // persisted so a restart still waits out the gap
  // The one sending slot (sender.js): only its holder talks to a chat. Taken in the same write that
  // checks the gap, renewed while the message is out, and it lapses SLOT_MS after its holder stops renewing.
  sendingBy: String,
  sendingUntil: Date,
  messageCap: mongoose.Schema.Types.Mixed, // WhatsApp's new-chat quota, as WhatsApp reports it
  settings: mongoose.Schema.Types.Mixed, // the admin's sending rules; checked by settings.js before saving
  // Auto Reply's switches. Never inside `settings`: saving the sending rules replaces that whole field.
  autoReply: {
    recognise: { type: Boolean, default: false },
    sendReplies: { type: Boolean, default: false },
    addLeads: { type: Boolean, default: false },
  },
  // Final Message's wait, in hours. Same reason as autoReply for not being inside `settings`.
  finalMessage: {
    hours: Number,
    ignoredReplies: { type: [String], default: undefined }, // unset = the first list (finalMessageReplies.js); empty = nothing is ignored
  },
  lastError: String,
  waVersion: { type: [Number], default: undefined }, // last WhatsApp Web version that connected cleanly
  heartbeatAt: Date,
}, { timestamps: true, collection: 'whatsapp_state', versionKey: false });

const authSchema = new mongoose.Schema({ _id: String, value: { type: String, required: true } },
  { collection: 'whatsapp_auth', versionKey: false });

const lockSchema = new mongoose.Schema({ _id: String, owner: String, expiresAt: Date, revision: Number },
  { collection: 'whatsapp_locks', versionKey: false });

// Auto Reply: the message to recognise. Stored as rows so more could be added later; the screen offers one.
const ruleSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  message: { type: String, required: true, trim: true, maxlength: 1_000 },
  reply: String, // the owner's reply as a saved message document (helpers/broadcastContent.js); empty = the first reply (helpers/autoReplyContent.js)
}, { timestamps: true, collection: 'whatsapp_auto_reply_rules' });

// Auto Reply: one row per recognised message. A message that matches nothing is never saved.
// new → closed by the backend job (helpers/autoReplyJobs.js); needs-attention = its real number wasn't found.
export const INBOX_STATUSES = ['new', 'needs-attention', 'closed'];
export const AUTO_REPLY_EVENT = 'auto-reply'; // the queue row's event, so a waiting reply can be found and cancelled
export const OUR_SIDE_REPLIED = 'Not sent: a message already went to this person from our side.';
const inboxSchema = new mongoose.Schema({
  messageId: { type: String, required: true, unique: true }, // WhatsApp's id: a repeat delivery can't count twice
  ruleId: mongoose.Schema.Types.ObjectId,
  chat: String,
  phone: { type: String, default: null, match: /^[1-9]\d{9,14}$/ }, // digits with country code; null = not found
  text: String,
  profileName: String, // WhatsApp's display name: a hint only, never the person's real name
  deliveredAs: { type: String, enum: ['notify', 'append'] }, // append = came while the worker was offline
  sentAt: Date,
  adMarker: { externalAdReply: Boolean, ctwaClid: Boolean, conversionSource: String },
  status: { type: String, enum: INBOX_STATUSES, default: 'new' },
  outcome: String, // what the job did, in one word (helpers/autoReplyJobs.js)
  // Decided once and kept, so a job that stops halfway can't mistake the lead it just made for an old contact.
  personKnown: Boolean,
  ourSideReplied: Boolean, // a message went to this person from our side before the auto reply's turn
  leadId: mongoose.Schema.Types.ObjectId, // the lead this message created
  matchedLeadId: mongoose.Schema.Types.ObjectId, // the lead that already existed and got this message's remark
  replyText: String, // exactly what was queued, so a retry after a crash uses the same words
  replyStatus: String, // the queue row's status, copied because queue rows expire after 30 days
}, { timestamps: true, collection: 'whatsapp_inbox' });
inboxSchema.index({ status: 1, createdAt: 1 });
inboxSchema.index({ phone: 1, createdAt: 1 });

// Final Message: one row per lead, kept for good so the message never goes twice.
// review → queued → waiting → replied | dead (a late reply: dead → replied). The rest end it:
// not-sent = Don't Send, expired or failed, may be sent again; email-only = no WhatsApp reply to wait for; stopped = the admin moved the lead,
// or the person wrote after the closure message and came back (stopSource 'came-back').
export const FINAL_MESSAGE_STATUSES = ['review', 'queued', 'waiting', 'replied', 'dead', 'not-sent', 'email-only', 'stopped'];
const finalMessageSchema = new mongoose.Schema({
  leadId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  subjectKind: { type: String, enum: ['lead', 'client'], default: 'lead' },
  clientId: mongoose.Schema.Types.ObjectId,
  behaviourRevision: Number,
  episodeId: String,
  episodeHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
  phone: { type: String, default: null, index: true }, // the main number, digits with country code; replies from it are noted below
  // The alternate number this cycle also goes to (backend helpers/finalMessageCopies.js), chosen when it is prepared.
  altPhone: { type: String, default: null, index: true },
  // Every copy of the first message that went: replies from, closure to and echoes of each are matched per number.
  sends: { type: [{ _id: false, phone: String, id: String, chat: String, text: String, sentAt: Date }], default: undefined },
  draftId: mongoose.Schema.Types.ObjectId, // the reviewed message; its queue row has this as emailDraftId
  hours: Number, // the wait this message promised, whatever the setting becomes later
  status: { type: String, enum: FINAL_MESSAGE_STATUSES, default: 'review' },
  sentAt: Date,
  deadlineAt: Date,
  cycleStartedAt: Date,
  expiryEnabled: Boolean, // opt in at preparation; never send for historical cycles
  expiryQueuedAt: Date, // permanent marker, even after queue retention deletes the copy
  // When the first closure copy went, copied from the queue (backend helpers/finalMessageComeback.js), which forgets it after 30 days.
  // From then on the person is Dead for good, and any message they send brings them back as an Inquiry.
  expirySentAt: Date,
  cameBackAt: Date, // the message after the closure that brought them back; stopSource is then 'came-back'
  cameBackText: String,
  originalMessage: { id: String, chat: String, text: String },
  stoppedAt: Date,
  stopReason: String,
  stoppedBy: mongoose.Schema.Types.ObjectId,
  stopSource: { type: String, enum: ['admin', 'outgoing', 'status-change', 'came-back'] },
  sendRevision: { type: Number, default: 0 },
  outboundChecks: { type: [{ _id: false, id: String, at: Date, source: { type: String, enum: ['unknown'] } }], default: undefined },
  // Written by the worker (inbound.js), acted on by the backend job (helpers/finalMessageJobs.js).
  lastReplyAt: Date,
  lastReplyText: String,
  replySeenAt: Date, // when the job acted on the reply
  // A listed word, an emoji or a reaction: not a reply, the wait goes on. Shown on the lead's timeline only.
  lastIgnoredAt: Date,
  lastIgnoredText: String,
  ignoredNotedAt: Date,
  // The admin's answer to a real reply. Unset = it is in the Needs decision list.
  decision: { type: String, enum: ['interested', 'dead', 'keep'] },
  decidedAt: Date,
  decidedBy: mongoose.Schema.Types.ObjectId,
}, { timestamps: true, collection: 'whatsapp_final_messages' });
finalMessageSchema.index({ status: 1, deadlineAt: 1 });

export const Rule = mongoose.models.WhatsappAutoReplyRule || mongoose.model('WhatsappAutoReplyRule', ruleSchema);
// Sender bookkeeping, not another queue. No TTL: a delayed own-message echo must retain its
// provenance even after the temporary email draft and finished queue row have been deleted.
const outgoingAttemptSchema = new mongoose.Schema({
  _id: String, // Baileys message ID, allocated and committed before transport.send
  queueId: mongoose.Schema.Types.ObjectId,
  to: String,
  source: { type: String, enum: ['manual', 'automated', 'unknown'], required: true },
  cycleDraftId: mongoose.Schema.Types.ObjectId,
  phase: { type: String, enum: ['preparing', 'handoff', 'sent', 'failed', 'cancelled'], required: true },
  resultMessageId: String,
  handedOffAt: Date,
}, { timestamps: true, collection: 'whatsapp_outgoing_attempts' });
outgoingAttemptSchema.index({ to: 1, resultMessageId: 1 });
outgoingAttemptSchema.index({ to: 1, createdAt: 1, source: 1, phase: 1 });
export const OutgoingAttempt = mongoose.models.WhatsappOutgoingAttempt || mongoose.model('WhatsappOutgoingAttempt', outgoingAttemptSchema);
export const FinalMessage = mongoose.models.WhatsappFinalMessage || mongoose.model('WhatsappFinalMessage', finalMessageSchema);
export const Inbox = mongoose.models.WhatsappInbox || mongoose.model('WhatsappInbox', inboxSchema);
export const Queue = mongoose.models.WhatsappQueue || mongoose.model('WhatsappQueue', queueSchema);
export const State = mongoose.models.WhatsappState || mongoose.model('WhatsappState', stateSchema);
export const Auth = mongoose.models.WhatsappAuth || mongoose.model('WhatsappAuth', authSchema);
export const Lock = mongoose.models.WhatsappLock || mongoose.model('WhatsappLock', lockSchema);

export function finishedExpiry(now) {
  return new Date(now.getTime() + KEEP_FINISHED_DAYS * 24 * 60 * 60_000);
}
