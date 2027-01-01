const mongoose = require('mongoose');

const websiteVisitDailySchema = new mongoose.Schema(
  {
    dayKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    totalPublicVisits: { type: Number, default: 0 },
    newVisitors: { type: Number, default: 0 },
    returningVisitors: { type: Number, default: 0 },
    clientVisits: { type: Number, default: 0 },
    staffVisits: { type: Number, default: 0 },
    portalClientVisits: { type: Number, default: 0 },
    mainClicks: { type: Number, default: 0 },
    // Keyed objects with safe alphanumeric/base64url keys (never raw dots/$).
    pages: { type: mongoose.Schema.Types.Mixed, default: {} },
    sections: { type: mongoose.Schema.Types.Mixed, default: {} },
    locations: { type: mongoose.Schema.Types.Mixed, default: {} },
    clients: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

module.exports = mongoose.model('website_visit_daily', websiteVisitDailySchema);
