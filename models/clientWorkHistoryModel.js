const mongoose = require('mongoose');

const clientWorkHistorySchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      required: true,
      index: true,
    },
    date: {
      type: String,
      required: true,
      trim: true,
    },
    summary: {
      type: String,
      required: true,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
    },
  },
  { timestamps: true }
);

clientWorkHistorySchema.index({ customerId: 1, date: -1, createdAt: -1 });

const clientWorkHistoryModel =
  mongoose.models.clientWorkHistory ||
  mongoose.model('clientWorkHistory', clientWorkHistorySchema);

module.exports = clientWorkHistoryModel;
