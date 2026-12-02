const mongoose = require('mongoose');

const credentialPlatformSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
    },
  },
  { timestamps: true }
);

const credentialPlatformModel =
  mongoose.models.credentialPlatform ||
  mongoose.model('credentialPlatform', credentialPlatformSchema);

module.exports = credentialPlatformModel;
