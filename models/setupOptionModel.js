const mongoose = require('mongoose');

const setupOptionSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: ['business_category', 'hosting_provider', 'domain_partner'],
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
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

setupOptionSchema.index({ type: 1, normalizedName: 1 }, { unique: true });

const setupOptionModel =
  mongoose.models.setupOption ||
  mongoose.model('setupOption', setupOptionSchema);

module.exports = setupOptionModel;
