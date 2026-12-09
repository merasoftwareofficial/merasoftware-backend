const leadModel = require("../../models/leadModel");
const { prepare, sendDirectLeadMessage, getClientOrdersForLead, getSystemMessageOptions, saveSystemMessageOption } = require("../../helpers/leadMessage");
const { MESSAGES, blockForLead } = require("../../helpers/leadContactBlock");

const reply = (res, status, message, extra = {}) => res.status(status).json({ message, error: status >= 400, success: status < 400, ...extra });

// The lead page's Send message: supports direct inline send (no popup) or legacy review popup prepare.
const leadMessageController = async (req, res) => {
  try {
    if (req.userRole !== "admin") return reply(res, 403, "Forbidden");
    const lead = await leadModel.findOne({ _id: req.params.leadId, deletedAt: null }).lean();
    if (!lead) return reply(res, 404, "Lead not found");
    const blocked = await blockForLead(lead);
    if (blocked) return reply(res, 409, MESSAGES[blocked]);
    if (req.body?.direct === true) {
      const data = await sendDirectLeadMessage(lead, req.body, req.userId);
      return reply(res, 200, "Message sent", { data });
    }
    return await prepare(lead)
      ? reply(res, 200, "Message prepared")
      : reply(res, 409, "No message could be prepared: check this lead's WhatsApp number and email, and that a message type is On in Email Templates.");
  } catch (error) {
    console.error("Error preparing the lead message:", error);
    return reply(res, error.status || 400, error.message || "Failed to send the message");
  }
};

leadMessageController.optionsController = async (req, res) => {
  try {
    if (req.userRole !== "admin") return reply(res, 403, "Forbidden");
    const lead = await leadModel.findOne({ _id: req.params.leadId, deletedAt: null }).lean();
    if (!lead) return reply(res, 404, "Lead not found");
    const [data, clientOrders] = await Promise.all([
      getSystemMessageOptions(lead),
      getClientOrdersForLead(lead),
    ]);
    return reply(res, 200, "System message options", { data, clientOrders });
  } catch (error) {
    return reply(res, error.status || 400, error.message || "Could not load system messages");
  }
};

leadMessageController.saveOptionController = async (req, res) => {
  try {
    if (req.userRole !== "admin") return reply(res, 403, "Forbidden");
    const lead = await leadModel.findOne({ _id: req.params.leadId, deletedAt: null }).lean();
    if (!lead) return reply(res, 404, "Lead not found");
    const data = await saveSystemMessageOption(lead, req.params.event, req.body || {});
    return reply(res, 200, "System message saved", { data });
  } catch (error) {
    return reply(res, error.status || 400, error.message || "Could not save system message");
  }
};

module.exports = leadMessageController;
