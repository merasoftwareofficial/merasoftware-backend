const mongoose = require('mongoose');

// "Start my project" on a package without a running offer (merasoftware/src/docs/package-offers.md,
// owner decisions 7 Nov 2026). No price is held and nothing expires: the team sets up the project.
// One open request per person and package; a closed one stays as history.
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'user', required: true, immutable: true },
  packageId: { type: String, required: true, immutable: true },
  // 'package' (packageId = package slug/id) or 'plan' (packageId = 'plan:<planObjectId>').
  itemType: { type: String, enum: ['package', 'plan'], default: 'package' },
  // The package or plan as the customer saw it when asking (name, price, choice); updated on repeat buy clicks before abandonment.
  packageSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
  requestedAt: { type: Date, required: true },
  // Relative resume URL (e.g. /package/<id>/customize?pay=... or /plans/<id>?purchase=...) for abandoned checkout recovery.
  resumePath: { type: String, default: '' },
  // Set once when the 5-minute abandoned checkout trigger fires (for kind === 'buy').
  abandonedAt: { type: Date, default: null },
  // Auto-expiry for open buy checkouts (default 7 days from requestedAt).
  expiresAt: { type: Date, default: null },
  // What the person asked for: buy = they started paying on the customize/plan page;
  // callback = they asked the team to contact them (the team and the customer are told).
  kind: { type: String, enum: ['buy', 'callback'], default: 'callback', immutable: true },
  leadId: { type: mongoose.Schema.Types.ObjectId, ref: 'lead', default: null },
  // Messages: sent once (noticesAt), retried after a failure; the team is reminded once a day, at most 3 times (callback only).
  noticesAt: { type: Date, default: null },
  noticeNextAttemptAt: { type: Date, default: null },
  noticeFailure: { type: String, default: '' },
  alerts: { type: Number, default: 0 },
  remindersPaused: { type: Boolean, default: false },
  remindersPauseChangedAt: { type: Date, default: null },
  remindersPauseChangedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'user', default: null },
  // Closed when the team/customer creates a project/plan, closes it by hand, replaces with callback/newer checkout, or it expires.
  closedAt: { type: Date, default: null },
  closedReason: { type: String, enum: ['project_created', 'closed_by_team', 'callback_requested', 'expired', 'replaced', null], default: null },
  closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'user', default: null },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'order', default: null },
  // Auto-delete closed/expired buy checkouts 30 days after closing (never deletes open rows or callback rows).
  cleanupAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ userId: 1, packageId: 1 }, { unique: true, partialFilterExpression: { closedAt: null } });
schema.index({ closedAt: 1, requestedAt: 1 });
schema.index({ kind: 1, closedAt: 1, abandonedAt: 1, requestedAt: 1 });
schema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0, partialFilterExpression: { kind: 'buy', cleanupAt: { $type: 'date' } } });

module.exports = mongoose.models.packageStartRequest || mongoose.model('packageStartRequest', schema);
