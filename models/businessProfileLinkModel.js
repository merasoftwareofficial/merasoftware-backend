const mongoose = require('mongoose');

const businessProfileLinkSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      required: true,
      index: true,
    },
    tokenDigest: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    selectedFields: {
      type: [String],
      default: [],
    },
    selectedPlatforms: {
      type: [
        {
          _id: false,
          platformKey: { type: String, required: true, trim: true },
          platformName: { type: String, required: true, trim: true },
          credentialId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'clientCredential',
            default: null,
          },
          selectedFields: { type: [String], default: [] },
          prefillContext: { type: mongoose.Schema.Types.Mixed, default: {} },
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: ['active', 'submitted', 'revoked'],
      default: 'active',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
    },
    submittedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('BusinessProfileLink', businessProfileLinkSchema);
