// Safe one-time migration to unify Lead & Client categories under `lead.status`.
// Dry run by default. Apply requires --apply --maintenance --backup <file>.
const fs = require('node:fs');
const mongoose = require('mongoose');
const { FinalMessage } = require('../whatsapp/src/models');
const { normalizePhone } = require('../helpers/whatsappQueue');

const RETIRED_TO_NEUTRAL = ['Active', 'Positive'];
const RETIRED_TO_NOT_NOW = ['Lazy', 'Tough', 'Unhappy'];
const RETIRED_ALL = [...RETIRED_TO_NEUTRAL, ...RETIRED_TO_NOT_NOW];

function resolveClientUnifiedStatus(clientBehaviour) {
  if (!clientBehaviour || ['Inquiry', ...RETIRED_TO_NEUTRAL].includes(clientBehaviour)) return 'Contacted';
  if (RETIRED_TO_NOT_NOW.includes(clientBehaviour)) return 'NotNow';
  return clientBehaviour;
}

function resolveLeadUnifiedStatus(status) {
  if (RETIRED_TO_NEUTRAL.includes(status)) return 'Contacted';
  if (RETIRED_TO_NOT_NOW.includes(status)) return 'NotNow';
  return status || 'Contacted';
}

async function migrateUnifiedLeadCategory(db, { apply = false, backupFile, maintenance = false } = {}) {
  const leads = db.collection('leads');
  const offerTargets = db.collection('offertargets');
  const cycles = db.collection(FinalMessage.collection.name);

  const leadFilter = {
    $or: [
      { status: { $in: ['Won', ...RETIRED_ALL] } },
      { clientBehaviour: { $exists: true } },
      { offerSubscribedAt: { $ne: null }, status: { $in: ['Won', 'Contacted', ...RETIRED_TO_NEUTRAL] } },
    ],
  };

  const candidates = await leads.find(leadFilter, {
    projection: {
      status: 1,
      clientBehaviour: 1,
      clientBehaviourRevision: 1,
      offerSubscribedAt: 1,
      convertedToUserId: 1,
      deletedAt: 1,
      updatedAt: 1,
      phone: 1,
      altPhone: 1,
    },
  }).toArray();

  const positiveTargets = await offerTargets.find({ stage: 'Positive' }, { projection: { _id: 1, stage: 1 } }).toArray();

  const activeCycles = await cycles.find({
    $or: [
      { status: { $in: ['review', 'queued', 'waiting'] } },
      { status: 'replied', decision: null },
      { status: 'dead', expiryEnabled: true, expirySentAt: null },
    ],
  }).toArray();

  const items = candidates.map((lead) => {
    const numbers = new Set([lead.phone, lead.altPhone].map(normalizePhone).filter(Boolean));
    const active = activeCycles.some((row) =>
      String(row.leadId) === String(lead._id) ||
      [row.phone, row.altPhone, ...(row.sends || []).map((s) => s.phone)]
        .map(normalizePhone)
        .some((n) => n && numbers.has(n))
    );
    return { ...lead, blocked: Boolean(active) };
  });

  if (!apply) {
    return {
      applied: false,
      leadCandidates: items.length,
      blockedByActiveCycle: items.filter((x) => x.blocked).length,
      offerTargetCandidates: positiveTargets.length,
    };
  }

  if (!maintenance) throw new Error('Apply requires --maintenance with all lead and messaging writers stopped.');
  if (!backupFile) throw new Error('Apply requires --backup <file>.');

  fs.writeFileSync(backupFile, JSON.stringify({ leads: items, offerTargets: positiveTargets }), { flag: 'wx' });

  let leadsChanged = 0;
  let leadsSkipped = 0;
  for (const item of items) {
    if (item.blocked) { leadsSkipped++; continue; }
    const baseStatus = item.convertedToUserId || item.status === 'Won'
      ? resolveClientUnifiedStatus(item.clientBehaviour)
      : resolveLeadUnifiedStatus(item.status);
    const nextStatus = item.offerSubscribedAt && baseStatus === 'Contacted'
      ? 'OfferSubscription'
      : baseStatus;

    const update = { $set: { status: nextStatus } };
    if (Object.prototype.hasOwnProperty.call(item, 'clientBehaviour')) {
      update.$unset = { clientBehaviour: '' };
    }
    const guard = {
      _id: item._id,
      status: item.status,
      updatedAt: item.updatedAt ?? null,
    };
    const res = await leads.updateOne(guard, update);
    if (res.modifiedCount) leadsChanged++;
    else leadsSkipped++;
  }

  let targetsChanged = 0;
  if (positiveTargets.length) {
    const targetRes = await offerTargets.updateMany({ stage: 'Positive' }, { $set: { stage: 'Contacted' } });
    targetsChanged = targetRes.modifiedCount || 0;
  }

  return {
    applied: true,
    leadsChanged,
    leadsSkipped,
    targetsChanged,
    backupFile,
  };
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI explicitly.');
  const args = process.argv.slice(2);
  const backupIdx = args.indexOf('--backup');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  try {
    const result = await migrateUnifiedLeadCategory(mongoose.connection.db, {
      apply: args.includes('--apply'),
      maintenance: args.includes('--maintenance'),
      backupFile: backupIdx < 0 ? null : args[backupIdx + 1],
    });
    console.log(JSON.stringify(result));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { migrateUnifiedLeadCategory, resolveClientUnifiedStatus, resolveLeadUnifiedStatus };
