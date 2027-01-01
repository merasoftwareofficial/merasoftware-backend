const mongoose = require('mongoose');

const softwareLicenseSchema = new mongoose.Schema(
  {
    licenseKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
    },
    product: {
      type: String,
      default: 'schedule-run-full',
      trim: true,
    },
    customerLabel: {
      type: String,
      default: '',
      trim: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    status: {
      type: String,
      enum: ['unused', 'active', 'revoked'],
      default: 'unused',
      index: true,
    },
    activatedMachineId: {
      type: String,
      default: '',
      trim: true,
      uppercase: true,
    },
    activatedAt: {
      type: Date,
      default: null,
    },
    lastVerifiedAt: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('softwareLicense', softwareLicenseSchema);
