require('dotenv').config();
const mongoose = require('mongoose');
const Run = require('../models/communicationReminderRunModel');
const Rule = require('../models/communicationActionRuleModel');
const { Queue, finishedExpiry } = require('../whatsapp/src/models.js');

/**
 * Finds and optionally cancels duplicate or superseded-revision scheduled reminder runs
 * and their pending WhatsApp queue entries. Defaults to `dryRun = true`.
 */
async function cleanupDuplicateReminderRuns({ dryRun = true } = {}) {
  const scheduled = await Run.find({ source: 'action', status: 'scheduled' })
    .select('_id ruleId ruleRevision occurrenceKey entityId matchKeys dueAt createdAt')
    .sort({ dueAt: 1, createdAt: 1 })
    .lean();

  const ruleIds = [...new Set(scheduled.map(r => String(r.ruleId)))];
  const rules = ruleIds.length
    ? await Rule.find({ _id: { $in: ruleIds } }).select('_id revision enabled control').lean()
    : [];
  const ruleMap = new Map(rules.map(r => [String(r._id), r]));

  const toCancel = new Map();
  const activeByRuleEntity = new Map();
  const realOrdersByRule = new Set();

  for (const run of scheduled) {
    const rule = ruleMap.get(String(run.ruleId));
    if (!rule || !rule.enabled || !['auto', 'review'].includes(rule.control)) {
      toCancel.set(String(run._id), 'Cleanup: rule is missing or disabled.');
      continue;
    }
    if (Number.isInteger(run.ruleRevision) && Number.isInteger(rule.revision) && run.ruleRevision !== rule.revision) {
      toCancel.set(String(run._id), 'Cleanup: superseded rule revision.');
      continue;
    }
    if (!String(run.occurrenceKey || '').startsWith('projected:')) {
      for (const mk of run.matchKeys || []) {
        if (String(mk).startsWith('order:')) {
          realOrdersByRule.add(`${run.ruleId}:${String(mk).slice(6)}`);
        }
      }
    }
  }

  for (const run of scheduled) {
    if (toCancel.has(String(run._id))) continue;
    const isProjected = String(run.occurrenceKey || '').startsWith('projected:');
    if (isProjected && realOrdersByRule.has(`${run.ruleId}:${run.entityId}`)) {
      toCancel.set(String(run._id), 'Cleanup: projected run superseded by real order/invoice run.');
      continue;
    }
    const key = `${run.ruleId}:${run.entityId}`;
    const keptOcc = activeByRuleEntity.get(key);
    if (!keptOcc) {
      activeByRuleEntity.set(key, run.occurrenceKey);
      continue;
    }
    if (keptOcc !== run.occurrenceKey) {
      toCancel.set(String(run._id), 'Cleanup: duplicate active occurrence for same rule and entity.');
    }
  }

  const cancelIds = [...toCancel.keys()];
  let cancelledRuns = 0;
  let cancelledQueue = 0;

  if (!dryRun && cancelIds.length) {
    for (const [id, reason] of toCancel.entries()) {
      const res = await Run.updateOne({ _id: id, status: 'scheduled' }, { $set: { status: 'cancelled', reason } });
      cancelledRuns += res.modifiedCount || 0;
    }
    const qRes = await Queue.updateMany(
      { reminderRunId: { $in: cancelIds }, status: 'pending' },
      { $set: { status: 'cancelled', lastError: 'Cleanup: duplicate reminder run.', expiresAt: finishedExpiry(new Date()) } },
    );
    cancelledQueue = qRes.modifiedCount || 0;
  }

  return {
    dryRun,
    scannedScheduled: scheduled.length,
    duplicateCount: cancelIds.length,
    cancelledRuns,
    cancelledQueue,
    samples: [...toCancel.entries()].slice(0, 20).map(([runId, reason]) => ({ runId, reason })),
  };
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGO_URI is required.');
    process.exit(1);
  }
  mongoose.connect(uri)
    .then(() => cleanupDuplicateReminderRuns({ dryRun: !apply }))
    .then(report => {
      console.log(JSON.stringify(report, null, 2));
      return mongoose.disconnect();
    })
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { cleanupDuplicateReminderRuns };
