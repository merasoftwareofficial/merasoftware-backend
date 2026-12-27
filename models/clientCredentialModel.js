const mongoose = require('mongoose');

const clientCredentialSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      required: true,
      index: true,
    },
    platform: {
      type: String,
      required: true,
      trim: true,
    },
    platformKey: {
      type: String,
      default: '',
      trim: true,
    },
    username: {
      type: String,
      default: '',
      trim: true,
    },
    encryptedPassword: {
      type: String,
      default: '',
    },
    encryptedHostingPassword: {
      type: String,
      default: '',
    },
    url: {
      type: String,
      default: '',
      trim: true,
    },
    note: {
      type: String,
      default: '',
      trim: true,
    },
    extraNote: {
      type: String,
      default: '',
      trim: true,
    },
    setupData: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
    },
  },
  { timestamps: true }
);

clientCredentialSchema.index({ customerId: 1, updatedAt: -1 });

const clientCredentialModel =
  mongoose.models.clientCredential ||
  mongoose.model('clientCredential', clientCredentialSchema);

module.exports = clientCredentialModel;
