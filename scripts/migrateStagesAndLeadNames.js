// One-time migration for stage rename/migration, single-stage subscription SSOT, and lead/account name sync.
// Dry run by default. Apply requires --apply --backup <file>.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');

async function runMigration(db, { apply = false, backupFile = null } = {}) {
  const leadsCol = db.collection('leads');
  const usersCol = db.collection('users');
  const rulesCol = db.collection('communicationactionrules');

  // 1. Leads currently in NotInterested -> Dead (and historical NotInterested follow-up badges -> Dead)
  const notInterestedLeads = await leadsCol.find(
    { $or: [{ status: 'NotInterested' }, { 'followUps.badge': 'NotInterested' }] },
    { projection: { _id: 1, name: 1, status: 1, followUps: 1, deletedAt: 1 } },
  ).toArray();

  // 2. Single-stage Subscribed SSOT:
  //    - Contacted/null with offerSubscribedAt -> OfferSubscription
  //    - Other statuses with leftover offerSubscribedAt -> clear offerSubscribedAt
  const subscribedStuckInOngoing = await leadsCol.find(
    { offerSubscribedAt: { $ne: null }, status: { $in: ['Contacted', null] } },
    { projection: { _id: 1, name: 1, status: 1, offerSubscribedAt: 1, convertedToUserId: 1 } },
  ).toArray();

  const leftoverSubscribedTimestamp = await leadsCol.find(
    { offerSubscribedAt: { $ne: null }, status: { $nin: ['Contacted', null, 'OfferSubscription'] } },
    { projection: { _id: 1, name: 1, status: 1, offerSubscribedAt: 1, convertedToUserId: 1 } },
  ).toArray();

  // 3. Lead name out of sync with linked user account (client or website member)
  const linkedLeads = await leadsCol.find(
    { deletedAt: null, $or: [{ convertedToUserId: { $ne: null } }, { reservationUserId: { $ne: null } }] },
    { projection: { _id: 1, name: 1, status: 1, nameFromWhatsapp: 1, email: 1, phone: 1, convertedToUserId: 1, reservationUserId: 1 } },
  ).toArray();

  const userIds = [...new Set(linkedLeads.map(l => String(l.convertedToUserId || l.reservationUserId)).filter(id => mongoose.isValidObjectId(id)))].map(id => new mongoose.Types.ObjectId(id));
  const users = userIds.length
    ? await usersCol.find({ _id: { $in: userIds }, deletedAt: null, isGuest: { $ne: true } }, { projection: { _id: 1, name: 1, email: 1, roles: 1 } }).toArray()
    : [];
  const userById = new Map(users.map(u => [String(u._id), u]));

  const nameMismatches = [];
  for (const lead of linkedLeads) {
    const uid = String(lead.convertedToUserId || lead.reservationUserId || '');
    const user = userById.get(uid);
    if (!user) continue;
    const userName = String(user.name || '').trim();
    const leadName = String(lead.name || '').trim();
    if (userName && (leadName !== userName || lead.nameFromWhatsapp)) {
      nameMismatches.push({
        leadId: lead._id,
        userId: user._id,
        isClient: Boolean(lead.convertedToUserId),
        leadName,
        leadStatus: lead.status || 'Contacted',
        userName,
        nameFromWhatsapp: Boolean(lead.nameFromWhatsapp),
        email: user.email,
      });
    }
  }

  // Also check if any communication action rules reference NotInterested
  const rulesWithNotInterested = await rulesCol.find(
    { 'doAlso.stage': 'NotInterested' },
    { projection: { _id: 1, action: 1, doAlso: 1 } },
  ).toArray();

  const summary = {
    applied: false,
    notInterestedLeadsCount: notInterestedLeads.length,
    notInterestedStatusCount: notInterestedLeads.filter(l => l.status === 'NotInterested').length,
    subscribedStuckInOngoingCount: subscribedStuckInOngoing.length,
    leftoverSubscribedTimestampCount: leftoverSubscribedTimestamp.length,
    nameMismatchesCount: nameMismatches.length,
    nameMismatchesPreview: nameMismatches.map(m => ({
      leadId: String(m.leadId),
      isClient: m.isClient,
      leadName: m.leadName,
      userName: m.userName,
      email: m.email,
    })),
    rulesWithNotInterestedCount: rulesWithNotInterested.length,
  };

  if (!apply) return summary;
  if (!backupFile) throw new Error('Apply requires --backup <file>.');

  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(
    backupFile,
    JSON.stringify({
      createdAt: new Date().toISOString(),
      notInterestedLeads,
      subscribedStuckInOngoing,
      leftoverSubscribedTimestamp,
      nameMismatches,
      rulesWithNotInterested,
    }, null, 2),
    { flag: 'wx' },
  );

  const now = new Date();
  let migratedToDead = 0;
  let badgesUpdated = 0;
  for (const lead of notInterestedLeads) {
    const hasOldBadge = Array.isArray(lead.followUps) && lead.followUps.some(f => f?.badge === 'NotInterested');
    if (hasOldBadge) {
      await leadsCol.updateOne(
        { _id: lead._id },
        { $set: { 'followUps.$[elem].badge': 'Dead' } },
        { arrayFilters: [{ 'elem.badge': 'NotInterested' }] },
      );
      badgesUpdated++;
    }
    if (lead.status === 'NotInterested') {
      await leadsCol.updateOne(
        { _id: lead._id, status: 'NotInterested' },
        {
          $set: { status: 'Dead' },
          $push: {
            followUps: {
              note: 'Migrated from earlier Not Interested stage.',
              badge: 'Dead',
              date: now,
              createdAt: now,
            },
          },
        },
      );
      migratedToDead++;
    }
  }

  let promotedSubscribed = 0;
  if (subscribedStuckInOngoing.length) {
    const res = await leadsCol.updateMany(
      { _id: { $in: subscribedStuckInOngoing.map(l => l._id) }, status: { $in: ['Contacted', null] }, offerSubscribedAt: { $ne: null } },
      { $set: { status: 'OfferSubscription' } },
    );
    promotedSubscribed = res.modifiedCount || 0;
  }

  let clearedTimestamp = 0;
  if (leftoverSubscribedTimestamp.length) {
    const res = await leadsCol.updateMany(
      { _id: { $in: leftoverSubscribedTimestamp.map(l => l._id) }, status: { $nin: ['Contacted', null, 'OfferSubscription'] } },
      { $set: { offerSubscribedAt: null } },
    );
    clearedTimestamp = res.modifiedCount || 0;
  }

  let namesSynced = 0;
  for (const m of nameMismatches) {
    const update = { $set: { name: m.userName, nameFromWhatsapp: false } };
    if (m.leadName && !m.nameFromWhatsapp && m.leadName.toLowerCase() !== m.userName.toLowerCase()) {
      update.$push = {
        followUps: {
          note: `Name synced from account (${m.userName}). Earlier saved name: ${m.leadName}`,
          badge: m.leadStatus,
          date: now,
          createdAt: now,
        },
      };
    }
    const res = await leadsCol.updateOne({ _id: m.leadId }, update);
    if (res.modifiedCount) namesSynced++;
  }

  let rulesUpdated = 0;
  if (rulesWithNotInterested.length) {
    const res = await rulesCol.updateMany(
      { 'doAlso.stage': 'NotInterested' },
      { $set: { 'doAlso.$[elem].stage': 'Dead' } },
      { arrayFilters: [{ 'elem.stage': 'NotInterested' }] },
    );
    rulesUpdated = res.modifiedCount || 0;
  }

  return {
    ...summary,
    applied: true,
    migratedToDead,
    badgesUpdated,
    promotedSubscribed,
    clearedTimestamp,
    namesSynced,
    rulesUpdated,
    backupFile,
  };
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set.');
  const args = process.argv.slice(2);
  const backupIdx = args.indexOf('--backup');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  try {
    const result = await runMigration(mongoose.connection.db, {
      apply: args.includes('--apply'),
      backupFile: backupIdx < 0 ? null : args[backupIdx + 1],
    });
    console.log(JSON.stringify(result, null, 2));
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

module.exports = { runMigration };
