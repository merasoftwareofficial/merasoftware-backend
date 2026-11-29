const mongoose = require('mongoose');

const paymentRejectionReasonSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  nameKey: { type: String, required: true, unique: true, lowercase: true, trim: true },
  text: { type: String, required: true, trim: true, maxlength: 1000 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'user', default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'user', default: null },
}, { timestamps: true });

paymentRejectionReasonSchema.index({ name: 1 });

module.exports = mongoose.models.PaymentRejectionReason
  || mongoose.model('PaymentRejectionReason', paymentRejectionReasonSchema);
