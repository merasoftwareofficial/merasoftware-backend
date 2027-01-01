const mongoose = require('mongoose');

const websiteVisitIpRuleSchema = new mongoose.Schema(
  {
    ip: { type: String, required: true, unique: true, index: true },
    excluded: { type: Boolean, default: false, index: true },
    label: { type: String, default: '' },
    location: { type: String, default: '' },
    geoCheckedAt: { type: Date, default: null },
    // Manual staff exclusion rules keep geoExpiresAt: null so they never auto-delete.
    geoExpiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

websiteVisitIpRuleSchema.index(
  { geoExpiresAt: 1 },
  { expireAfterSeconds: 0, partialFilterExpression: { geoExpiresAt: { $type: 'date' } } }
);

module.exports = mongoose.model('website_visit_ip_rule', websiteVisitIpRuleSchema);
