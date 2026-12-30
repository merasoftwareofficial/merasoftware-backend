// Safe one-time idempotent migration: moves legacy `lead.notes` into the first
// entry of `lead.followUps` and clears `lead.notes`, preserving `updatedAt`.
// Dry-run by default. Pass `--apply --backup <file>` to commit changes.
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");
const { DEFAULT_LEAD_STATUS } = require("../helpers/leadStatuses");

async function migrateLeadNotesToFollowUp(db, { apply = false, backupFile } = {}) {
  const leads = db.collection("leads");
  const candidates = await leads.find(
    { notes: { $type: "string", $regex: /\S/ } },
    { projection: { name: 1, status: 1, notes: 1, followUps: 1, createdAt: 1, createdBy: 1 } }
  ).toArray();

  const summary = {
    totalCandidates: candidates.length,
    prependedFollowUp: 0,
    deduplicatedOnlyCleared: 0,
    applied: false,
  };

  if (!candidates.length) return summary;

  if (apply) {
    if (!backupFile) throw new Error("Refusing to apply migration without --backup <file>");
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.writeFileSync(backupFile, JSON.stringify(candidates, null, 2), "utf8");
  }

  for (const lead of candidates) {
    const cleanNote = String(lead.notes || "").trim();
    const existingFollowUps = Array.isArray(lead.followUps) ? lead.followUps : [];
    const firstExisting = existingFollowUps[0];
    const isDuplicateFirst = Boolean(firstExisting && String(firstExisting.note || "").trim() === cleanNote);

    if (isDuplicateFirst) {
      summary.deduplicatedOnlyCleared += 1;
      if (apply) {
        await leads.updateOne({ _id: lead._id }, { $set: { notes: "" } });
      }
      continue;
    }

    summary.prependedFollowUp += 1;
    if (apply) {
      const createdAt = lead.createdAt || new Date();
      const firstEntry = {
        _id: new mongoose.Types.ObjectId(),
        note: cleanNote,
        badge: existingFollowUps.length === 0 ? (lead.status || DEFAULT_LEAD_STATUS) : DEFAULT_LEAD_STATUS,
        attachment: null,
        date: createdAt,
        createdAt,
        ...(lead.createdBy ? { createdBy: lead.createdBy } : {}),
      };
      await leads.updateOne(
        { _id: lead._id },
        {
          $set: {
            notes: "",
            followUps: [firstEntry, ...existingFollowUps],
          },
        }
      );
    }
  }

  summary.applied = Boolean(apply);
  return summary;
}

if (require.main === module) {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const backupIdx = args.indexOf("--backup");
  const backupFile = backupIdx >= 0 ? args[backupIdx + 1] : "";

  (async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    const result = await migrateLeadNotesToFollowUp(mongoose.connection.db, { apply, backupFile });
    console.log(JSON.stringify(result, null, 2));
    await mongoose.disconnect();
  })().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { migrateLeadNotesToFollowUp };
