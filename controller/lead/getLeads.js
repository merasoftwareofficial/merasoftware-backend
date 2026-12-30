const leadModel = require("../../models/leadModel");
const { LABELS, contactBlocks, reasonFor } = require("../../helpers/leadContactBlock");
const { leadCategoryConfig } = require("../../helpers/leadStatuses");

const { healOrphanedLeads } = require("../../helpers/leadClientLink");
const { readLeadRemarksSummary } = require("../../helpers/leadRemarks");

const getLeadsController = async (req, res) => {
  try {
    if (req.userRole !== "admin") {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const leads = await leadModel
      .find({ deletedAt: null })
      .select("name nameFromWhatsapp businessName location phone altPhone email source status proposalSentAt offerSubscribedAt convertedToUserId requestedByUserId createdAt updatedAt")
      .sort({ updatedAt: -1 })
      .lean();

    const [, blocks, remarksByLead] = await Promise.all([
      healOrphanedLeads(leads),
      contactBlocks(),
      readLeadRemarksSummary(leads.map((lead) => lead._id)),
    ]);

    return res.json({
      message: "Leads fetched successfully",
      data: leads.map((lead) => {
        const reason = reasonFor(lead, blocks);
        const summary = remarksByLead.get(String(lead._id)) || { remarksCount: 0, hasLeadNotes: false, latestRemark: "" };
        return {
          ...lead,
          remarksCount: summary.remarksCount,
          hasLeadNotes: summary.hasLeadNotes,
          latestRemark: summary.latestRemark,
          ...(reason ? { contactBlock: { reason, label: LABELS[reason] } } : {}),
        };
      }),
      categoryConfig: leadCategoryConfig(),
      success: true,
      error: false,
    });
  } catch (error) {
    console.error("Error fetching leads:", error);
    return res.status(400).json({
      message: error.message || "Failed to fetch leads",
      error: true,
      success: false,
    });
  }
};

module.exports = getLeadsController;
