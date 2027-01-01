const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Independent Single Source of Truth (SSOT) library for Automated Message System
 * Templates (`kind: 'template'`), Reminder messages (`kind: 'reminder'`),
 * Manual Lead messages (`kind: 'manual_message'`),
 * Developer Node Comments (`kind: 'node_comment'`), and Node Titles (`kind: 'node_title'`).
 * Completely decoupled from CommunicationTrail lifecycle so deleting a trail never
 * deletes saved templates or saved reminders.
 */
const communicationMessageLibrarySchema = new Schema({
  kind: { type: String, enum: ['template', 'reminder', 'manual_message', 'node_comment', 'node_title'], required: true, index: true },
  audience: { type: String, enum: ['client', 'admin', 'both'], default: 'client', index: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  nameKey: { type: String, required: true, lowercase: true, trim: true },
  channel: { type: String, enum: ['whatsapp', 'email', 'both'], default: 'whatsapp' },
  subject: { type: String, default: '', maxlength: 300 },
  text: { type: String, default: '' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'user', default: null },
}, { timestamps: true });

communicationMessageLibrarySchema.index({ kind: 1, nameKey: 1 }, { unique: true });
communicationMessageLibrarySchema.index({ kind: 1, audience: 1, name: 1 });

module.exports = mongoose.models.CommunicationMessageLibrary
  || mongoose.model('CommunicationMessageLibrary', communicationMessageLibrarySchema);
