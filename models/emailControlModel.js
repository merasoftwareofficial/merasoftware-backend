const mongoose = require('mongoose');
const { Schema } = mongoose;
const offerReminderContextSchema = new Schema({ invoiceId: Schema.Types.ObjectId, expectedAmount: Number, dueAt: Date, offset: Number }, { _id: false });
const templateSchema = new Schema({
  legacySourceId: { type: Schema.Types.ObjectId, unique: true, sparse: true },
  event: { type: String, required: true, index: true },
  name: { type: String, required: true },
  subject: { type: String, required: true },
  text: { type: String, required: true },
  // The editable copy of an action's built-in wording (helpers/emailTemplates.js). One per
  // action; it can be reset to the original but never removed.
  system: { type: Boolean, default: false },
  migratedToTrailId: { type: Schema.Types.ObjectId, ref: 'CommunicationTrail', default: null },
}, { timestamps: true });
templateSchema.index({ event: 1, system: 1 }, { unique: true, partialFilterExpression: { system: true } });
const policySchema = new Schema({
  event: { type: String, required: true, unique: true },
  // review/off for actions an admin performs; auto/off for customer-started mail (emailCatalog.js).
  mode: { type: String, enum: ['review', 'auto', 'off'], default: 'review' },
  defaultTemplate: { type: Schema.Types.ObjectId, default: null },
  // "Send via" for this action; empty = emailCatalog.js defaultChannel. Read only through channelFor().
  channel: { type: String, enum: ['email', 'whatsapp', 'both'] },
  offerPublishRule: { type: String, enum: ['offer_or_universal', 'force_universal'], default: 'offer_or_universal' },
  optOutTrigger: { type: String, trim: true, default: 'STOP' },
  optOutWhatsAppText: { type: String, trim: true, default: 'Reply {{trigger}} to unsubscribe from future offers.' },
  optOutEmailText: { type: String, trim: true, default: 'No longer want to receive offer updates?' },
  optOutConfirmText: { type: String, trim: true, default: 'You have been unsubscribed from future offer updates.' },
  optInTrigger: { type: String, trim: true, default: 'OFFERS' },
  optInWelcomeText: { type: String, trim: true, default: 'You are now subscribed to MeraSoftware offer updates! Reply {{stopTrigger}} anytime to unsubscribe.' },
  optInInviteText: { type: String, trim: true, default: 'Want exclusive offers? Reply {{trigger}} or tap here to subscribe: {{url}}' },
  frequencyEnabled: { type: Boolean, default: true },
  maxPerOffer: { type: Number, default: 1 },
  minGapDays: { type: Number, default: 7 },
  migratedToTrailId: { type: Schema.Types.ObjectId, ref: 'CommunicationTrail', default: null },
}, { timestamps: true });
const draftSchema = new Schema({
  event: { type: String, required: true },
  actor: { type: Schema.Types.ObjectId, default: null, index: true },
  application: { type: String, enum: ['website', 'portal'], index: true },
  dedupeKey: { type: String, unique: true, sparse: true },
  reference: { subscriberId: String, tokenHash: String },
  requiredLinks: [String],
  baseSubject: String,
  baseText: String,
  values: { type: Map, of: String },
  // Sections the action built itself (refund tables); templates place them by {{key}}.
  blocks: { type: Map, of: new Schema({ html: String, text: String }, { _id: false }) },
  source: String,
  to: [String],
  subject: String,
  // `text` is the reviewable template text; `plain` is the plain-text part that is sent.
  text: String,
  plain: String,
  html: String,
  attachments: [{ _id: false, filename: String, content: String }],
  headers: { type: Map, of: String },
  status: { type: String, enum: ['staged', 'pending', 'sending', 'sent', 'queued', 'skipped', 'failed'], default: 'staged', index: true },
  providerId: String,
  failure: String,
  sentAt: Date,
  sender: String,
  templateName: String,
  sourceTemplateId: Schema.Types.ObjectId,
  whatsappTo: String,
  delivery: {
    channels: { type: [String], default: undefined },
    subject: String, text: String,
    recipients: [{ _id: false, email: String, phone: String, alt: Boolean }], // alt: that recipient's alternate number
    emailStatus: String, whatsappStatus: String, failure: String,
    lockOwner: String, lockUntil: Date, lockedAt: Date,
  },
  attemptCount: { type: Number, default: 0 },
  lastAttemptAt: Date,
  attempts: [{ _id: false, at: Date, status: String, failure: String }],
  reminderInvoice: Schema.Types.ObjectId,
  // Only new configurable reminder drafts carry this; legacy messages are unchanged.
  reminderRunId: Schema.Types.ObjectId,
  // Set when this draft belongs to an Automated Message System trail (SSOT review & template sync).
  trailId: { type: Schema.Types.ObjectId, ref: 'CommunicationTrail', default: null },
  trailAudience: { type: String, enum: ['client', 'admin'], default: null },
  trailTrigger: { type: String, default: null },
  offerReminderContext: { type: offerReminderContextSchema, default: undefined },
  // Set only by Send message on a lead's page (helpers/leadMessage.js).
  leadId: Schema.Types.ObjectId,
  // Set only by Send Upgrade on a project's page (helpers/complimentaryUpgrade.js).
  orderId: Schema.Types.ObjectId,
  // No worker drains drafts. Expired mail can never become sendable again.
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { timestamps: true });
// Small permanent audit records; draft content and attachments still expire.
const historySchema = new Schema({
  dedupeKey: { type: String, unique: true, sparse: true },
  draftId: { type: Schema.Types.ObjectId, required: true, unique: true },
  application: { type: String, enum: ['website', 'portal'], required: true, index: true },
  event: String, actor: Schema.Types.ObjectId, decidedBy: Schema.Types.ObjectId,
  to: [String], whatsappTo: String, subject: String, status: String, providerId: String, failure: String,
  expiresAt: Date, sentAt: Date,
  source: String, sender: String, templateName: String,
  trailId: { type: Schema.Types.ObjectId, ref: 'CommunicationTrail', default: null },
  trailTrigger: { type: String, default: null },
  delivery: Schema.Types.Mixed,
  offerReminderContext: { type: offerReminderContextSchema, default: undefined },
  attemptCount: { type: Number, default: 0 }, lastAttemptAt: Date,
  attempts: [{ _id: false, at: Date, status: String, failure: String }],
}, { timestamps: true });
historySchema.index({ application: 1, status: 1, sentAt: -1 });
historySchema.index({ application: 1, status: 1, lastAttemptAt: -1 });
// Personal review selections only. Never store rendered customer messages here.
const reviewPreferenceSchema = new Schema({
  actor: { type: Schema.Types.ObjectId, required: true },
  application: { type: String, enum: ['website', 'portal'], required: true },
  event: { type: String, required: true },
  channel: { type: String, enum: ['email', 'whatsapp', 'both'] },
  templateId: { type: Schema.Types.ObjectId, default: null },
}, { timestamps: true });
reviewPreferenceSchema.index({ actor: 1, application: 1, event: 1 }, { unique: true });
module.exports = {
  EmailReviewPreference: mongoose.model('EmailReviewPreference', reviewPreferenceSchema),
  EmailTemplate: mongoose.model('EmailTemplate', templateSchema),
  EmailPolicy: mongoose.model('EmailPolicy', policySchema),
  EmailDraft: mongoose.model('EmailDraft', draftSchema),
  EmailHistory: mongoose.model('EmailHistory', historySchema),
};
