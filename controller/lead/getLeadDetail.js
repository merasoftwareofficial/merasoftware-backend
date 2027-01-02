const leadModel = require("../../models/leadModel");
const { inspectLeadClient } = require("../../helpers/leadClientLink");
const { FinalMessage, Queue } = require("../../whatsapp/src/models.js");
const { EmailDraft } = require("../../models/emailControlModel");
const { LABELS, MESSAGES, blockForLead } = require("../../helpers/leadContactBlock");
const { targetsForLead } = require("../../helpers/offerTargets");
const { State, STATE_ID } = require("../../whatsapp/src/models.js");
const { NEGATIVE } = require("../../helpers/leadStatuses");
const { currentStatus, stopOption } = require("../../helpers/finalMessageCycle");
const { startBlocker } = require("../../helpers/finalMessage");
const { workerAlive } = require("../../helpers/whatsappReadiness");

const getLeadDetailController = async (req, res) => {
  try {
    if (req.userRole !== "admin") {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const { leadId } = req.params;

    const lead = await leadModel
      .findOne({ _id: leadId, deletedAt: null })
      .populate("followUps.createdBy", "name email")
      .populate("referredByUserId", "name phone email")
      .lean();

    if (!lead) {
      return res.status(404).json({
        message: "Lead not found",
        error: true,
        success: false,
      });
    }

    const [finalMessage, blocked, offerTargets, clientLink] = await Promise.all([
      FinalMessage.findOne({ leadId: lead._id }).select("status sentAt deadlineAt lastReplyAt lastReplyText replySeenAt decision subjectKind draftId hours stoppedAt stopReason stopSource expiryEnabled expiryQueuedAt originalMessage.id").lean(),
      blockForLead(lead),
      targetsForLead(lead._id),
      inspectLeadClient(lead),
    ]);
    const clientAccount =
      clientLink.status === "active" &&
      clientLink.user &&
      !clientLink.user.isGuest &&
      Array.isArray(clientLink.user.roles) &&
      clientLink.user.roles.includes("customer")
        ? clientLink.user
        : null;
    if (clientLink.status === "trashed") lead.clientInTrash = true;
    // Present the latest delivery result without waiting for the minute job or changing tracking.
    if (finalMessage && ['review', 'queued'].includes(finalMessage.status)) {
      // Every copy (main and alternate number) counts, as the minute job follows them (helpers/finalMessageCopies.js).
      const [copies, draft] = await Promise.all([
        require("../../helpers/finalMessageCopies").originalCopies(finalMessage.draftId),
        EmailDraft.findById(finalMessage.draftId).select('status expiresAt delivery.channels delivery.emailStatus').lean(),
      ]);
      const state = require("../../helpers/finalMessageCopies").copiesState(copies);
      if (state?.status === 'waiting' && state.first.sentAt) {
        finalMessage.status = 'waiting';
        finalMessage.sentAt = state.first.sentAt;
        finalMessage.deadlineAt = new Date(state.first.sentAt.getTime() + finalMessage.hours * 3600000);
      } else if (state?.status === 'queued') finalMessage.status = 'queued';
      else if (state || !draft || draft.status === 'skipped' || draft.expiresAt <= new Date()) finalMessage.status = 'not-sent';
      else if (draft.delivery?.channels && !draft.delivery.channels.includes('whatsapp') && draft.delivery.emailStatus === 'sent') finalMessage.status = 'email-only';
    }
    // What the page may offer comes from here, so a button shows only while it can do its job.
    if (finalMessage) {
      finalMessage.stopLabel = await stopOption(finalMessage);
      if (finalMessage.status === 'waiting') {
        const state = await State.findById(STATE_ID).select('heartbeatAt connection').lean();
        finalMessage.listening = workerAlive(state, new Date()) && state.connection === 'connected';
      }
      delete finalMessage.originalMessage;
    }
    lead.finalMessage = finalMessage;
    lead.finalMessageCanStart = false;
    if (currentStatus(lead) === NEGATIVE && finalMessage?.status !== 'review') {
      // An undecided review whose draft has lapsed reads as not sent here before the minute job records it.
      const blocker = await startBlocker(lead);
      lead.finalMessageCanStart = !blocker || (blocker === 'in-review' && finalMessage?.status === 'not-sent');
    }
    lead.contactBlock = blocked ? { reason: blocked, label: LABELS[blocked], message: MESSAGES[blocked] } : null;
    lead.offerTargets = offerTargets;
    lead.clientAvailable = Boolean(clientAccount);
    // The client account holds the real name, phone and email (Edit Details starts from these, not the lead's copy).
    lead.client = clientAccount ? { name: clientAccount.name || "", email: clientAccount.email || "", phone: clientAccount.phone || "" } : null;
    if (clientAccount?.name && lead.name !== clientAccount.name) {
      lead.name = clientAccount.name;
      lead.nameFromWhatsapp = false;
    }
    lead.serverNow = new Date();
    if (lead.convertedToUserId && lead.status === 'Negative') lead.finalMessageReadiness = await require('../../helpers/clientFinalMessageReadiness').clientStartReadiness(lead);

    return res.json({
      message: "Lead fetched successfully",
      data: lead,
      success: true,
      error: false,
    });
  } catch (error) {
    console.error("Error fetching lead detail:", error);
    return res.status(400).json({
      message: error.message || "Failed to fetch lead",
      error: true,
      success: false,
    });
  }
};

module.exports = getLeadDetailController;
