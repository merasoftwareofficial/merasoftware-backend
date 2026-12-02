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
    username: {
      type: String,
      required: true,
      trim: true,
    },
    encryptedPassword: {
      type: String,
      required: true,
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
