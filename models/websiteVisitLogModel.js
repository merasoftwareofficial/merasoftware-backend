const mongoose = require('mongoose');

const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;

const websiteVisitLogSchema = new mongoose.Schema(
  {
    dayKey: { type: String, required: true, index: true },
    ip: { type: String, required: true, index: true },
    actorType: {
      type: String,
      enum: ['new_ip', 'repeat_ip', 'client', 'staff'],
      required: true,
      index: true,
    },
    excluded: { type: Boolean, default: false, index: true },
    isPortal: { type: Boolean, default: false },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'user',
      default: null,
      index: true,
    },
    clientName: { type: String, default: '' },
    businessName: { type: String, default: '' },
    location: { type: String, default: 'Unknown' },
    source: { type: String, default: 'Direct' },
    locationKey: { type: String, default: '' },
    pages: {
      type: [
        {
          _id: false,
          key: { type: String, required: true },
          title: { type: String, required: true },
          path: { type: String, required: true },
          views: { type: Number, default: 1 },
          staySec: { type: Number, default: 0 },
        },
      ],
      default: [],
    },
    sections: { type: [String], default: [] },
    clicks: {
      type: [
        {
          _id: false,
          key: { type: String, required: true },
          label: { type: String, required: true },
          pageKey: { type: String, default: 'home' },
          count: { type: Number, default: 1 },
        },
      ],
      default: [],
    },
    lastPath: { type: String, default: '/' },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: THIRTY_DAYS_SECONDS,
    },
  },
  { versionKey: false }
);

websiteVisitLogSchema.index({ ip: 1, createdAt: -1 });
websiteVisitLogSchema.index({ dayKey: 1, actorType: 1, createdAt: -1 });
websiteVisitLogSchema.index({ 'pages.key': 1, createdAt: -1 });

module.exports = mongoose.model('website_visit_log', websiteVisitLogSchema);
