const mongoose = require('mongoose');
const { Schema } = mongoose;
const broadcastSchema = new Schema({
  createdBy: { type: Schema.Types.ObjectId, required: true },
  requestKey: { type: String, required: true }, fingerprint: { type: String, required: true },
  audience: { type: String, required: true }, message: { type: String, required: true },
  channel: { type: String, enum: ['whatsapp', 'email', 'both'] },
  templateId: Schema.Types.ObjectId, origin: { type: String, enum: ['new', 'template'], required: true },
  templatePurpose: { type: String, enum: ['broadcast', 'offer_campaign'], default: 'broadcast' },
  offerSlug: { type: String, trim: true, default: '' },
  packageKey: { type: String, trim: true, default: '' },
  offerEndsAt: { type: String, trim: true, default: '' },
  offerCycle: { type: Number, default: 1 },
  deliveryMode: { type: String, enum: ['only_new', 'ignore_limits'], default: 'only_new' },
  state: { type: String, enum: ['scheduled', 'preparing', 'ready', 'finished', 'cancelled'], default: 'preparing' },
  scheduledAt: Date,
  includeStopFooter: { type: Boolean, default: false },
  repeat: {
    enabled: { type: Boolean, default: false },
    everyDays: { type: Number, default: 2 },
    limitMode: { type: String, enum: ['limited', 'until_stopped'], default: 'limited' },
    maxTimes: { type: Number, default: 3 },
    cycle: { type: Number, default: 1 },
    parentBroadcastId: { type: Schema.Types.ObjectId, default: null },
    stopOn: { type: [String], default: [] },
  },
  excluded: { type: Schema.Types.Mixed, default: undefined },
  total: { type: Number, default: 0 }, finishedAt: Date, acceptanceCompletedAt: Date,
}, { timestamps: true });
broadcastSchema.index({ createdBy: 1, requestKey: 1 }, { unique: true });
broadcastSchema.index({ offerSlug: 1, packageKey: 1, offerCycle: 1, state: 1 });
const recipientSchema = new Schema({
  broadcastId: { type: Schema.Types.ObjectId, required: true },
  leadId: { type: Schema.Types.ObjectId, required: true }, phone: String, email: String, channel: { type: String, enum: ['whatsapp', 'email'], default: 'whatsapp' },
  part: { type: Number, default: 0 }, parts: { type: Number, default: 1 }, emailDraftId: Schema.Types.ObjectId,
  state: { type: String, enum: ['waiting', 'releasing', 'pending', 'sending', 'sent', 'failed', 'skipped', 'expired', 'cancelled'], default: 'waiting' },
  reason: String, queueText: String, queuedAt: Date, sentAt: Date,
}, { timestamps: true });
recipientSchema.index({ broadcastId: 1, channel: 1, phone: 1, email: 1, part: 1 }, { unique: true });
recipientSchema.index({ state: 1, createdAt: 1 });
// Persistent release slot prevents separate dispatchers from feeding different recipients.
const gateSchema = new Schema({ _id: String, recipientId: Schema.Types.ObjectId }, { versionKey: false });
module.exports = {
  Broadcast: mongoose.model('Broadcast', broadcastSchema),
  BroadcastRecipient: mongoose.model('BroadcastRecipient', recipientSchema),
  BroadcastGate: mongoose.model('BroadcastGate', gateSchema),
};
