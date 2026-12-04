// One-time cleanup: release locked UPI reference keys on transactions belonging to projects/plans
// that were deleted before deleteOrder.js started unsetting paymentEvidence.upiReferenceKey.
//
// SAFE BY DEFAULT: dry-run unless --apply is passed. Dry-run only reads and prints what
// would be released — no writes.
//
// Scope (never touches wallet deposits, active projects, or cancelled-but-not-deleted projects):
//   1. UPI transactions with deletedProjectName != null that still carry paymentEvidence.upiReferenceKey
//   2. Pre-snapshot orphaned UPI transactions with orderId != null whose order no longer exists
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });

const transactionModel = require("../models/transactionModel");
const orderModel = require("../models/orderProductModel");
const connectDB = require("../config/db");

const APPLY = process.argv.includes("--apply");

const releaseDeletedProjectUpiReferences = async () => {
  try {
    await connectDB();
    console.log("Connected to MongoDB");
    console.log(
      APPLY
        ? "APPLY mode — will release locked UPI references on deleted-project transactions"
        : "DRY RUN — no writes will be made (pass --apply to apply changes)"
    );

    const snapshotDeleted = await transactionModel
      .find({
        paymentMethod: "upi",
        deletedProjectName: { $ne: null },
        "paymentEvidence.upiReferenceKey": { $exists: true, $type: "string" },
      })
      .select("transactionId orderId upiTransactionId deletedProjectName deletedProjectType paymentEvidence.upiReferenceKey createdAt")
      .lean();

    const candidateOrphans = await transactionModel
      .find({
        paymentMethod: "upi",
        deletedProjectName: null,
        orderId: { $ne: null },
        $or: [
          { "paymentEvidence.upiReferenceKey": { $exists: true, $type: "string" } },
          { upiTransactionId: { $nin: [null, ""] } },
        ],
      })
      .select("transactionId orderId upiTransactionId paymentEvidence.upiReferenceKey createdAt")
      .lean();

    let orphanedDeleted = [];
    if (candidateOrphans.length > 0) {
      const orderIds = [...new Set(candidateOrphans.map((t) => String(t.orderId)))];
      const existingOrders = await orderModel.find({ _id: { $in: orderIds } }).select("_id").lean();
      const existingSet = new Set(existingOrders.map((o) => String(o._id)));
      orphanedDeleted = candidateOrphans.filter((t) => !existingSet.has(String(t.orderId)));
    }

    console.log(`\nSummary:`);
    console.log(`  1. Deleted projects (with snapshot) still holding upiReferenceKey: ${snapshotDeleted.length}`);
    console.log(`  2. Pre-snapshot deleted projects (missing order) with UPI reference: ${orphanedDeleted.length}`);

    if (snapshotDeleted.length > 0) {
      console.log("\nSnapshot-deleted transactions:");
      for (const t of snapshotDeleted) {
        console.log(`  - ${t.transactionId} | project: ${t.deletedProjectName} | upi: ${t.paymentEvidence?.upiReferenceKey || t.upiTransactionId}`);
      }
    }

    if (orphanedDeleted.length > 0) {
      console.log("\nPre-snapshot orphaned transactions:");
      for (const t of orphanedDeleted) {
        console.log(`  - ${t.transactionId} | missing orderId: ${t.orderId} | upi: ${t.paymentEvidence?.upiReferenceKey || t.upiTransactionId}`);
      }
    }

    if (snapshotDeleted.length === 0 && orphanedDeleted.length === 0) {
      console.log("\nNothing to release. All deleted-project UPI references are already clean.");
      process.exit(0);
    }

    if (!APPLY) {
      console.log("\nDry run complete. Re-run with --apply to release these UPI references.");
      process.exit(0);
    }

    let releasedSnapshotCount = 0;
    if (snapshotDeleted.length > 0) {
      const res1 = await transactionModel.updateMany(
        { _id: { $in: snapshotDeleted.map((t) => t._id) } },
        { $unset: { "paymentEvidence.upiReferenceKey": 1 } }
      );
      releasedSnapshotCount = res1.modifiedCount || 0;
    }

    let releasedOrphanCount = 0;
    if (orphanedDeleted.length > 0) {
      const res2 = await transactionModel.updateMany(
        { _id: { $in: orphanedDeleted.map((t) => t._id) } },
        {
          $set: { deletedProjectName: "Deleted Project" },
          $unset: { "paymentEvidence.upiReferenceKey": 1 },
        }
      );
      releasedOrphanCount = res2.modifiedCount || 0;
    }

    console.log(`\nReleased ${releasedSnapshotCount + releasedOrphanCount} transaction(s) (${releasedSnapshotCount} snapshot-deleted, ${releasedOrphanCount} pre-snapshot).`);
    process.exit(0);
  } catch (error) {
    console.error("Error releasing deleted-project UPI references:", error);
    process.exit(1);
  }
};

releaseDeletedProjectUpiReferences();
