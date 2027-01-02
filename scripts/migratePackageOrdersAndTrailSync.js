// Safe one-time migration to link Manveer Singh's November package order and Kanwardeep Singh's retired package ID
// to "All in One Startup Package" (preserving original price, date/time, items, and offer details), stamp
// trailBlockId on existing compiled reminder rules, and run trail sync.
// Dry run by default. Apply requires --apply --backup <file>.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { readPackages } = require('../helpers/salesPackages');
const { syncActiveOrdersAndInvoices } = require('../helpers/actionRuleWorker');

const MANVEER_ORDER_ID = '6af5d0066b921eea6c0080de';
const KANWAR_ORDER_ID = '6af4638174355c9b0042e6c4';
const TARGET_PKG_ID = 'all-in-one-startup-package-2';
const TRAIL_ID = '6b1648a8a922dee348666b4a';

async function runMigration(db, { apply = false, backupFile = null } = {}) {
  const ordersCol = db.collection('orders');
  const resCol = db.collection('offerreservations');
  const rulesCol = db.collection('communicationactionrules');
  const trailsCol = db.collection('communicationtrails');

  const pkgs = await readPackages();
  const targetPkg = pkgs.find(p => p.id === TARGET_PKG_ID);
  if (!targetPkg) throw new Error(`Target package ${TARGET_PKG_ID} not found.`);

  const [manveerOrder, kanwarOrder, trail, trailRules] = await Promise.all([
    ordersCol.findOne({ _id: new mongoose.Types.ObjectId(MANVEER_ORDER_ID) }),
    ordersCol.findOne({ _id: new mongoose.Types.ObjectId(KANWAR_ORDER_ID) }),
    trailsCol.findOne({ _id: new mongoose.Types.ObjectId(TRAIL_ID) }),
    rulesCol.find({ trailId: new mongoose.Types.ObjectId(TRAIL_ID), kind: 'reminder' }).sort({ stageId: 1, _id: 1 }).toArray(),
  ]);

  const manveerRes = manveerOrder?.offerReservationId
    ? await resCol.findOne({ _id: new mongoose.Types.ObjectId(String(manveerOrder.offerReservationId)) })
    : null;

  const needsManveerUpdate = Boolean(manveerOrder && !manveerOrder.projectSnapshot?.salesAgreement?.package?.id);
  const needsKanwarUpdate = Boolean(kanwarOrder && kanwarOrder.projectSnapshot?.salesAgreement?.package?.id === 'all-in-one-startup-package');

  // Map existing reminder rules in the trail to stable trailBlockIds matching compileReminders
  const blockUpdates = [];
  if (trail && trailRules.length) {
    const stage0Reminders = (trail.reminders || []).filter(r => Array.isArray(r.clientSteps) && r.clientSteps.some(st => st.text));
    const stage0Rules = trailRules.filter(r => (r.stageId || 0) === 0 && r.audience === 'customer');
    stage0Rules.forEach((rule, idx) => {
      const rem = stage0Reminders[idx];
      if (!rem) return;
      const blockId = `0:${rem.id ?? idx}:customer`;
      if (rule.trailBlockId !== blockId) {
        blockUpdates.push({ ruleId: rule._id, trailBlockId: blockId });
      }
    });
    for (const st of (trail.stages || [])) {
      const stReminders = (st.reminders || []).filter(r => Array.isArray(r.clientSteps) && r.clientSteps.some(s => s.text));
      const stRules = trailRules.filter(r => Number(r.stageId) === Number(st.id) && r.audience === 'customer');
      stRules.forEach((rule, idx) => {
        const rem = stReminders[idx];
        if (!rem) return;
        const blockId = `${st.id}:${rem.id ?? idx}:customer`;
        if (rule.trailBlockId !== blockId) {
          blockUpdates.push({ ruleId: rule._id, trailBlockId: blockId });
        }
      });
    }
  }

  const summary = {
    applied: false,
    needsManveerUpdate,
    needsKanwarUpdate,
    blockUpdatesCount: blockUpdates.length,
    targetPackageRules: {
      id: targetPkg.id,
      inactivityDeactivateDays: targetPkg.inactivityDeactivateDays,
      inactivityCondition: targetPkg.inactivityCondition,
      inactivityCountdownDays: targetPkg.inactivityCountdownDays,
    },
  };

  if (!apply) return summary;
  if (!backupFile) throw new Error('Apply requires --backup <file>.');

  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(
    backupFile,
    JSON.stringify({
      createdAt: new Date().toISOString(),
      manveerOrder,
      kanwarOrder,
      trailRules,
    }, null, 2),
    { flag: 'wx' },
  );

  if (needsManveerUpdate) {
    const offerSnap = manveerRes?.offerSnapshot || null;
    const regularPrice = Number(offerSnap?.mainPrice || 20000);
    const finalPrice = Number(manveerOrder.totalAmount || offerSnap?.offerPrice || 2099);
    const offerDiscount = Math.max(0, regularPrice - finalPrice);
    const agreement = {
      version: 2,
      agreedAt: manveerOrder.createdAt,
      currency: 'INR',
      package: {
        id: targetPkg.id,
        name: targetPkg.name,
        category: targetPkg.category,
        description: targetPkg.description || '',
        linkedPlanIds: targetPkg.linkedPlanIds || [],
        billing: targetPkg.billing || 'one_time',
        portalUploads: targetPkg.portalUploads !== false,
        paymentOptions: targetPkg.paymentOptions || ['full'],
        inclusions: Array.isArray(targetPkg.inclusions) ? [...targetPkg.inclusions] : [],
        terms: Array.isArray(targetPkg.terms) ? [...targetPkg.terms] : [],
        inactivityDeactivateDays: Number(targetPkg.inactivityDeactivateDays || 60),
        inactivityCondition: targetPkg.inactivityCondition || 'incomplete',
        inactivityCountdownDays: Number(targetPkg.inactivityCountdownDays ?? 15),
        ...(targetPkg.pricing ? { pricing: JSON.parse(JSON.stringify(targetPkg.pricing)) } : {}),
      },
      regularPrice,
      offerDiscount,
      packagePrice: finalPrice,
      offerScopeExtra: 0,
      extrasTotal: 0,
      priceAdjustment: 0,
      finalPrice,
      scope: Array.isArray(targetPkg.inclusions) ? [...targetPkg.inclusions] : [],
      terms: Array.isArray(offerSnap?.resolvedTerms) ? [...offerSnap.resolvedTerms] : (Array.isArray(targetPkg.terms) ? [...targetPkg.terms] : []),
      baseTerms: Array.isArray(targetPkg.terms) ? [...targetPkg.terms] : [],
      extras: [],
      ...(offerSnap ? {
        offer: {
          slug: offerSnap.slug,
          title: offerSnap.title,
          endsAt: offerSnap.endsAt,
          pricingRule: offerSnap.pricingRule,
          mainPrice: offerSnap.mainPrice,
          offerPrice: offerSnap.offerPrice,
          terms: offerSnap.resolvedTerms || [],
          appliedAt: manveerRes?.reservedAt || manveerOrder.createdAt,
        },
      } : {}),
    };
    await ordersCol.updateOne(
      { _id: manveerOrder._id },
      { $set: { 'projectSnapshot.salesAgreement': agreement } },
    );
  }

  if (needsKanwarUpdate) {
    await ordersCol.updateOne(
      { _id: kanwarOrder._id },
      { $set: { 'projectSnapshot.salesAgreement.package.id': TARGET_PKG_ID } },
    );
  }

  for (const upd of blockUpdates) {
    await rulesCol.updateOne(
      { _id: upd.ruleId },
      { $set: { trailBlockId: upd.trailBlockId } },
    );
  }

  const syncReport = await syncActiveOrdersAndInvoices({ dryRun: false, trailId: new mongoose.Types.ObjectId(TRAIL_ID) });

  return {
    ...summary,
    applied: true,
    syncReport: {
      checkedOrders: syncReport.checkedOrders,
      matchedCount: syncReport.matchedCount,
      scheduledCount: syncReport.scheduledCount,
      byTrigger: syncReport.byTrigger,
      deactivationMatches: (syncReport.items || []).filter(i => ['6af5d0066b921eea6c0080de', '6af4638174355c9b0042e6c4', '6b23f7e3d89a6072bd2dd4f1', '6b352bf91e954f58146c21a6'].includes(i.entityId)),
    },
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
