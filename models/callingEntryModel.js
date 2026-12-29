const mongoose = require("mongoose");

const callingEntrySchema = new mongoose.Schema({
  name: {
    type: String,
    default: "",
    trim: true,
  },
  businessName: {
    type: String,
    default: "",
    trim: true,
  },
  phone: {
    type: String,
    required: true,
    trim: true,
  },
  phoneKey: {
    type: String,
    required: true,
    index: true,
  },
  altPhone: {
    type: String,
    default: "",
    trim: true,
  },
  altPhoneKey: {
    type: String,
    default: "",
    index: true,
  },
  location: {
    type: String,
    default: "",
    trim: true,
  },
  source: {
    type: String,
    default: "Outbound Call",
    trim: true,
  },
  note: {
    type: String,
    default: "",
    trim: true,
  },
  callInitiatedAt: {
    type: Date,
    default: null,
  },
  callRequestedAt: {
    type: Date,
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "user",
    default: null,
  },
}, {
  timestamps: true,
});

callingEntrySchema.index({ createdAt: -1 });

module.exports = mongoose.model("callingEntry", callingEntrySchema);
