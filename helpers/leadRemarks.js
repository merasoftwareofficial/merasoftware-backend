const mongoose = require("mongoose");
const leadModel = require("../models/leadModel");

const hasTrimmedTextExpr = (fieldPath) => ({
  $cond: [
    { $eq: [{ $type: fieldPath }, "string"] },
    { $gt: [{ $strLenCP: { $trim: { input: fieldPath } } }, 0] },
    false,
  ],
});

/**
 * Reads lightweight follow-up remark counts and initial-note presence flags
 * for one or more leads without shipping full `followUps` or text payloads
 * onto directory list endpoints.
 *
 * @param {Array<string|import("mongoose").Types.ObjectId>} leadIds
 * @returns {Promise<Map<string, { remarksCount: number, hasLeadNotes: boolean }>>}
 */
async function readLeadRemarksSummary(leadIds = []) {
  const map = new Map();
  const ids = [];
  const seen = new Set();

  for (const rawId of leadIds) {
    const str = String(rawId || "").trim();
    if (!str || seen.has(str) || !mongoose.Types.ObjectId.isValid(str)) continue;
    seen.add(str);
    ids.push(new mongoose.Types.ObjectId(str));
  }

  if (!ids.length) return map;

  const rows = await leadModel.aggregate([
    { $match: { _id: { $in: ids } } },
    {
      $project: {
        remarksCount: {
          $cond: [
            { $isArray: "$followUps" },
            { $size: "$followUps" },
            0,
          ],
        },
        hasNotes: hasTrimmedTextExpr("$notes"),
        hasInquiry: hasTrimmedTextExpr("$inquiry.message"),
      },
    },
  ]);

  for (const row of rows) {
    map.set(String(row._id), {
      remarksCount: Number(row.remarksCount || 0),
      hasLeadNotes: Boolean(row.hasNotes || row.hasInquiry),
    });
  }

  return map;
}

module.exports = { readLeadRemarksSummary };
