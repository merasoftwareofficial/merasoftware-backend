const { Broadcast, BroadcastRecipient } = require('../models/broadcastModel');
const { EmailPolicy } = require('../models/emailControlModel');

const FREQUENCY_EVENT = 'offer.frequency_limits';

function clampInt(value, min, max, fallback) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizePackageKey(input) {
  if (typeof input === 'string' && input.trim()) {
    return input.trim().toLowerCase().slice(0, 200);
  }
  if (!input || typeof input !== 'object') return '';
  if (typeof input.packageKey === 'string' && input.packageKey.trim()) {
    return input.packageKey.trim().toLowerCase().slice(0, 200);
  }
  const ids = [];
  if (typeof input.packageId === 'string' && input.packageId.trim()) {
    ids.push(input.packageId.trim().toLowerCase());
  }
  if (Array.isArray(input.packageIds)) {
    for (const id of input.packageIds) {
      if (typeof id === 'string' && id.trim()) ids.push(id.trim().toLowerCase());
    }
  }
  const unique = [...new Set(ids)].sort();
  return unique.join('+').slice(0, 200);
}

async function getFrequencySettings() {
  const policy = await EmailPolicy.findOne({ event: FREQUENCY_EVENT }).lean();
  return {
    enabled: policy ? policy.frequencyEnabled !== false : true,
    maxPerOffer: clampInt(policy?.maxPerOffer, 1, 10, 1),
    minGapDays: clampInt(policy?.minGapDays, 0, 90, 7),
  };
}

async function saveFrequencySettings(input) {
  const enabled = input?.enabled !== false;
  const maxPerOffer = clampInt(input?.maxPerOffer, 1, 10, 1);
  const minGapDays = clampInt(input?.minGapDays, 0, 90, 7);
  await EmailPolicy.findOneAndUpdate(
    { event: FREQUENCY_EVENT },
    { $set: { frequencyEnabled: enabled, maxPerOffer, minGapDays } },
    { upsert: true, new: true }
  );
  return { enabled, maxPerOffer, minGapDays };
}

async function resolveOfferCycle({ offerSlug = '', packageKey = '', offerEndsAt = '', reboot = false } = {}) {
  const cleanSlug = String(offerSlug || '').trim().toLowerCase();
  const cleanPkg = normalizePackageKey(packageKey);
  if (!cleanSlug) {
    return { activeCycle: 1, nextCycle: 1, isExtendedOffer: false, priorCycleSentCount: 0 };
  }

  const runs = await Broadcast.find({
    offerSlug: cleanSlug,
    packageKey: cleanPkg,
    state: { $ne: 'cancelled' },
  }).select('_id offerCycle offerEndsAt').lean();

  if (!runs.length) {
    return { activeCycle: 1, nextCycle: 1, isExtendedOffer: false, priorCycleSentCount: 0 };
  }

  let activeCycle = 1;
  for (const run of runs) {
    const c = Number(run.offerCycle) || 1;
    if (c > activeCycle) activeCycle = c;
  }

  const cycleRuns = runs.filter(r => (Number(r.offerCycle) || 1) === activeCycle);
  const cycleRunIds = cycleRuns.map(r => r._id);

  let isExtendedOffer = false;
  const currentEndsMs = offerEndsAt ? Date.parse(offerEndsAt) : Number.NaN;
  if (Number.isFinite(currentEndsMs)) {
    for (const run of cycleRuns) {
      const prevMs = run.offerEndsAt ? Date.parse(run.offerEndsAt) : Number.NaN;
      if (Number.isFinite(prevMs) && currentEndsMs > prevMs + 60_000) {
        isExtendedOffer = true;
        break;
      }
    }
  }

  let priorCycleSentCount = 0;
  if (cycleRunIds.length) {
    const sentLeads = await BroadcastRecipient.distinct('leadId', {
      broadcastId: { $in: cycleRunIds },
      state: 'sent',
    });
    priorCycleSentCount = sentLeads.length;
  }

  const nextCycle = reboot ? activeCycle + 1 : activeCycle;
  return { activeCycle, nextCycle, isExtendedOffer, priorCycleSentCount };
}

/**
 * Filters candidate recipients by:
 * 1) Same Offer (+ Package + Cycle) limit — counting distinct { broadcastId, leadId } with state === 'sent'
 * 2) Minimum gap days since the recipient's last 'sent' campaign message (any broadcast)
 */
async function filterEligibleRecipients(recipients, {
  offerSlug = '',
  packageKey = '',
  offerCycle = 1,
  offerEndsAt = '',
  templateId = null,
  fingerprint = '',
  deliveryMode = 'only_new',
  frequencySettings = null,
  reboot = false,
  now = new Date(),
} = {}) {
  const list = Array.isArray(recipients) ? recipients : [];
  const settings = frequencySettings || await getFrequencySettings();
  const cleanSlug = String(offerSlug || '').trim().toLowerCase();
  const cleanPkg = normalizePackageKey(packageKey);
  const cycleInfo = await resolveOfferCycle({
    offerSlug: cleanSlug,
    packageKey: cleanPkg,
    offerEndsAt,
    reboot,
  });
  const effectiveCycle = Number.isFinite(Number(offerCycle)) && Number(offerCycle) > 1
    ? Number(offerCycle)
    : cycleInfo.nextCycle;

  if (!list.length || deliveryMode === 'ignore_limits' || !settings.enabled) {
    return {
      eligible: list,
      skippedAlreadySent: 0,
      skippedGap: 0,
      totalBeforeFilter: list.length,
      ...cycleInfo,
      effectiveCycle,
    };
  }

  const leadIds = [...new Set(list.map(r => r.leadId).filter(Boolean))];
  if (!leadIds.length) {
    return {
      eligible: list,
      skippedAlreadySent: 0,
      skippedGap: 0,
      totalBeforeFilter: list.length,
      ...cycleInfo,
      effectiveCycle,
    };
  }

  // 1) Find matching prior broadcasts for Same Offer (+ Package + Cycle), or template/fingerprint fallback.
  let matchingQuery = null;
  if (cleanSlug) {
    matchingQuery = { offerSlug: cleanSlug, packageKey: cleanPkg, offerCycle: effectiveCycle, state: { $ne: 'cancelled' } };
  } else if (templateId) {
    matchingQuery = { templateId, offerSlug: '', state: { $ne: 'cancelled' } };
  } else if (fingerprint) {
    matchingQuery = { fingerprint, offerSlug: '', state: { $ne: 'cancelled' } };
  }

  const priorBroadcastIds = matchingQuery
    ? (await Broadcast.find(matchingQuery).select('_id').lean()).map(r => r._id)
    : [];

  const offerSentCounts = new Map();
  if (priorBroadcastIds.length) {
    // Group by { broadcastId, leadId } so multi-part messages or altPhone rows count as 1 send.
    const grouped = await BroadcastRecipient.aggregate([
      { $match: { broadcastId: { $in: priorBroadcastIds }, leadId: { $in: leadIds }, state: 'sent' } },
      { $group: { _id: { broadcastId: '$broadcastId', leadId: '$leadId' } } },
      { $group: { _id: '$_id.leadId', count: { $sum: 1 } } },
    ]);
    for (const row of grouped) {
      offerSentCounts.set(String(row._id), row.count);
    }
  }

  // 2) Check minimum gap days across ANY sent campaign for remaining leads.
  const recentLeadIds = new Set();
  if (settings.minGapDays > 0) {
    const cutoff = new Date(now.getTime() - settings.minGapDays * 86400000);
    const recentRows = await BroadcastRecipient.distinct('leadId', {
      leadId: { $in: leadIds },
      state: 'sent',
      sentAt: { $gte: cutoff },
    });
    for (const id of recentRows) recentLeadIds.add(String(id));
  }

  const eligible = [];
  let skippedAlreadySent = 0;
  let skippedGap = 0;

  for (const row of list) {
    const lid = String(row.leadId || '');
    const sentCount = offerSentCounts.get(lid) || 0;
    if (sentCount >= settings.maxPerOffer) {
      skippedAlreadySent++;
      continue;
    }
    if (settings.minGapDays > 0 && recentLeadIds.has(lid)) {
      skippedGap++;
      continue;
    }
    eligible.push(row);
  }

  return {
    eligible,
    skippedAlreadySent,
    skippedGap,
    totalBeforeFilter: list.length,
    ...cycleInfo,
    effectiveCycle,
  };
}

module.exports = {
  normalizePackageKey,
  getFrequencySettings,
  saveFrequencySettings,
  resolveOfferCycle,
  filterEligibleRecipients,
};
