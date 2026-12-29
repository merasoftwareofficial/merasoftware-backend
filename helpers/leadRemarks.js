const mongoose = require("mongoose");
const leadModel = require("../models/leadModel");

const hasTrimmedTextExpr = (fieldPath) => ({
  $cond: [
    { $eq: [{ $type: fieldPath }, "string"] },
    { $gt: [{ $strLenCP: { $trim: { input: fieldPath } } }, 0] },
    false,
  ],
});

const MAX_REMARK_PREVIEW_CHARS = 240;

const trimPreview = (value) => {
  if (typeof value !== "string") return "";
  const compact = value.trim();
  if (!compact) return "";
  return compact.length > MAX_REMARK_PREVIEW_CHARS
    ? `${compact.slice(0, MAX_REMARK_PREVIEW_CHARS - 1).trimEnd()}…`
    : compact;
};

/**
 * Reads lightweight follow-up remark counts, initial-note presence flags, and
 * a capped latest remark preview for one or more leads without shipping full
 * `followUps` payloads onto directory list endpoints.
 *
 * @param {Array<string|import("mongoose").Types.ObjectId>} leadIds
 * @returns {Promise<Map<string, { remarksCount: number, hasLeadNotes: boolean, latestRemark: string }>>}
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
        lastFollowUpNote: {
          $let: {
            vars: {
              lastItem: {
                $arrayElemAt: [
                  { $ifNull: ["$followUps", []] },
                  -1,
                ],
              },
            },
            in: "$$lastItem.note",
          },
        },
        notes: 1,
        inquiryMessage: "$inquiry.message",
      },
    },
  ]);

  for (const row of rows) {
    const latestRemark = trimPreview(row.lastFollowUpNote)
      || trimPreview(row.notes)
      || trimPreview(row.inquiryMessage);
    map.set(String(row._id), {
      remarksCount: Number(row.remarksCount || 0),
      hasLeadNotes: Boolean(row.hasNotes || row.hasInquiry),
      latestRemark,
    });
  }

  return map;
}

module.exports = { readLeadRemarksSummary };
