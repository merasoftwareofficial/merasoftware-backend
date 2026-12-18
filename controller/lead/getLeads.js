const leadModel = require("../../models/leadModel");
const { LABELS, contactBlocks, reasonFor } = require("../../helpers/leadContactBlock");
const { leadCategoryConfig } = require("../../helpers/leadStatuses");

const { healOrphanedLeads } = require("../../helpers/leadClientLink");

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
      .select("name nameFromWhatsapp businessName phone altPhone email source status proposalSentAt offerSubscribedAt convertedToUserId requestedByUserId createdAt updatedAt")
      .sort({ updatedAt: -1 })
      .lean();

    const [, blocks] = await Promise.all([
      healOrphanedLeads(leads),
      contactBlocks(),
    ]);

    return res.json({
      message: "Leads fetched successfully",
      data: leads.map((lead) => {
        const reason = reasonFor(lead, blocks);
        return reason ? { ...lead, contactBlock: { reason, label: LABELS[reason] } } : lead;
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
