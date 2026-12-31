const leadModel = require("../../models/leadModel");
const userModel = require("../../models/userModel");
const AdminSettings = require("../../models/adminSettingsModel");
const { creditWalletInstant } = require("../../helpers/transactionService");
const { findLeadsByContactNumber, normalizeLeadPhone10, phoneKey } = require("../../helpers/leadPhone");
const { isAccountEmail } = require("../../helpers/emailValidator");
const { memberOnPhone } = require("../../helpers/personLead");
const { DEFAULT_LEAD_STATUS, NEW_LEAD_WELCOME_STATUSES, OFFER_SUBSCRIPTION, SELECTABLE_LEAD_STATUSES } = require("../../helpers/leadStatuses");

const createLeadController = async (req, res) => {
  try {
    if (req.userRole !== "admin") {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const { name, phone, email, source, status, notes, referredByUserId, businessName, location, altPhone, callingEntryId } = req.body;

    const cleanName = (name || "").trim();
    const rawPhone = (phone || "").trim();
    const cleanEmail = (email || "").trim().toLowerCase();
    // Optional extras. The alternate number is also checked below: no other lead may hold either number.
    const cleanBusinessName = String(businessName || "").trim();
    const cleanLocation = String(location || "").trim();
    const rawAltPhone = String(altPhone || "").trim();
    const cleanNotes = String(notes || "").trim();
    const requestedStatus = String(status || "").trim();

    if (requestedStatus && !SELECTABLE_LEAD_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({
        message: "Please select a valid category",
        error: true,
        success: false,
      });
    }
    const leadStatus = requestedStatus || DEFAULT_LEAD_STATUS;

    // Only meaningful when Source = "Reference" and an existing customer was
    // matched/selected in the Add Lead form. Validated here so a stale/tampered
    // id can never silently link to the wrong (or no) customer.
    let cleanReferredByUserId = null;
    if (referredByUserId) {
      const referrer = await userModel.findById(referredByUserId).select("_id");
      if (!referrer) {
        return res.status(400).json({
          message: "Selected reference customer not found",
          error: true,
          success: false,
        });
      }
      cleanReferredByUserId = referrer._id;
    }

    const phoneResult = normalizeLeadPhone10(rawPhone);
    if (phoneResult.error) {
      return res.status(400).json({
        message: phoneResult.error,
        error: true,
        success: false,
      });
    }
    const cleanPhone = phoneResult.phone;

    let cleanAltPhone = "";
    if (rawAltPhone) {
      const altResult = normalizeLeadPhone10(rawAltPhone);
      if (altResult.error) {
        return res.status(400).json({
          message: altResult.error.replace("Phone number", "Alternate number"),
          error: true,
          success: false,
        });
      }
      cleanAltPhone = altResult.phone;
    }

    // Same rule as Edit Lead (updateLead.js "editDetails"): an email that is there must be a real address.
    if (cleanEmail && !isAccountEmail(cleanEmail)) {
      return res.status(400).json({
        message: "Please provide a valid email address",
        error: true,
        success: false,
      });
    }

    if (cleanAltPhone && phoneKey(cleanAltPhone) === phoneKey(cleanPhone)) {
      return res.status(400).json({
        message: "The alternate number is the same as the phone number",
        error: true,
        success: false,
      });
    }

    // Duplicate guard within leads only (phone or email match)
    const duplicateOr = [];
    if (cleanEmail) duplicateOr.push({ email: cleanEmail });
    if (cleanPhone) duplicateOr.push({ phone: cleanPhone });

    if (duplicateOr.length) {
      const existingLead = await leadModel.findOne({ $or: duplicateOr }).lean();
      // A number counts whether another lead has it as its phone or its alternate, and both numbers here are checked.
      const numberTaken = (await findLeadsByContactNumber(cleanPhone)).length
        || (cleanAltPhone && (await findLeadsByContactNumber(cleanAltPhone)).length);
      if (existingLead || numberTaken) {
        return res.status(409).json({
          message: "A lead with this phone or email already exists",
          error: true,
          success: false,
        });
      }
    }

    // One main phone = one person: a website member on this number gets this lead as their one lead.
    const { member, conflict } = await memberOnPhone(cleanPhone);
    if (conflict) return res.status(409).json({ message: conflict, error: true, success: false });

    const now = new Date();
    const displayLabel = cleanName || cleanBusinessName || cleanPhone;
    const greetingLabel = cleanName || cleanBusinessName || "";

    const lead = new leadModel({
      ...(member ? { reservationUserId: member._id } : {}),
      name: cleanName,
      businessName: cleanBusinessName,
      location: cleanLocation,
      phone: cleanPhone,
      altPhone: cleanAltPhone,
      email: cleanEmail,
      source: (source || "").trim(),
      status: leadStatus,
      ...(leadStatus === OFFER_SUBSCRIPTION ? { offerSubscribedAt: now } : {}),
      notes: "",
      ...(cleanNotes ? {
        followUps: [{
          note: cleanNotes,
          badge: leadStatus,
          date: now,
          createdBy: req.userId,
          createdAt: now,
        }],
      } : {}),
      referredByUserId: cleanReferredByUserId,
      createdBy: req.userId,
    });

    const savedLead = await lead.save();

    if (callingEntryId && require("mongoose").isValidObjectId(callingEntryId)) {
      await require("../../models/callingEntryModel")
        .deleteOne({ _id: callingEntryId })
        .catch((err) => console.error("[callingSheet cleanup]", err.message));
    }

    // Reference reward: credited instantly on link (not on conversion), no cap
    // on repeat references — confirmed with the user. Deterministic
    // transactionId keyed on the lead keeps this idempotent against retries.
    // Isolated in its own try/catch: the lead is already saved by this point,
    // so a reward-credit failure (rare DB glitch) must never turn into a false
    // "lead not created" error for the admin — it's logged for follow-up instead.
    if (cleanReferredByUserId) {
      try {
        const settings = await AdminSettings.getSettings();
        const rewardAmount = settings.leadReferralRewardAmount;

        if (rewardAmount > 0) {
          // Not using userModel.referrals[] here: that array's userId is typed
          // (and used elsewhere) as a real converted user, never a raw lead —
          // pushing a leadId into it would corrupt that shape. The credited
          // transaction (referredBy field, see transactionService.js) plus
          // lead.referredByUserId together are the full audit trail here.
          await creditWalletInstant({
            userId: cleanReferredByUserId,
            transactionId: `LEADREF-${savedLead._id}`,
            amount: rewardAmount,
            paymentMethod: "reward",
            description: `Reward for referring lead: ${displayLabel}`,
            actorId: req.userId,
          });
        }
      } catch (rewardError) {
        console.error(
          `Lead ${savedLead._id} created, but reference reward credit failed for user ${cleanReferredByUserId}:`,
          rewardError
        );
      }
    }

    const allowWelcome = NEW_LEAD_WELCOME_STATUSES.includes(leadStatus);

    // The lead is saved regardless of the mail choice. Delivery happens only
    // after a successful response and an explicit, reviewed Send Mail decision,
    // and only for welcome-eligible initial stages (Neutral / Subscribed).
    if (allowWelcome && (cleanEmail || req.body.emailReview?.channels === 'whatsapp') && req.body.emailReview?.choice === 'send') {
      try {
        const { queueMail } = require('../../helpers/emailController');
        const { reviewTextFromEditor, reviewSubjectFromEditor } = require('../../helpers/emailTemplates');
        const { resolveTemplateForEvent } = require('../../helpers/trailReviewBridge');
        // The popup sends the editor's document; the send decision after the response reads this text.
        const text = reviewTextFromEditor('lead.created', req.body.emailReview, { name: greetingLabel }, {});
        const subject = reviewSubjectFromEditor('lead.created', req.body.emailReview, { name: greetingLabel });
        const original = req.body.emailReview.templateId && req.body.emailReview.templateId !== 'current'
          ? await resolveTemplateForEvent('lead.created', req.body.emailReview.templateId, req.body.emailReview.trailId, req.body.emailReview.trailAudience)
          : null;
        req.body.emailReview = { ...req.body.emailReview, text, subject };
        await queueMail('lead.created', {
          to: cleanEmail ? [cleanEmail] : [], phone: cleanPhone, leadId: savedLead._id, subject, text, reviewed: true, sourceTemplateId: original?._id,
          ...(req.body.emailReview.trailId ? { trailId: req.body.emailReview.trailId, trailAudience: req.body.emailReview.trailAudience || 'client' } : {}),
        }, { name: greetingLabel });
      } catch (mailError) {
        console.error('Lead saved; email draft unavailable:', mailError.message);
        req.emailPreparationFailed = true;
      }
    } else if (allowWelcome && req.body.emailReview?.choice === 'skip') {
      try {
        const scope = require('../../helpers/emailController').getActiveRequestScope?.();
        const trailBridge = require('../../helpers/trailReviewBridge');
        if (scope && !scope.system) {
          let skipTrailId = req.body.emailReview?.trailId || null;
          if (!skipTrailId) {
            const { migrated, trail, audience } = await trailBridge.activeTrailForEvent('lead.created');
            if (migrated && trailBridge.isTrailActiveForAudience(trail, audience) && trailBridge.actionControlForEvent(trail, 'lead.created') === 'review') skipTrailId = trail._id;
          }
          if (skipTrailId) {
            const key = trailBridge.trailSyncKey(skipTrailId, req.body.emailReview?.trailAudience || 'client');
            scope.syncReviewedTrails = [...new Set([...(scope.syncReviewedTrails || []), key])];
          }
        }
      } catch { /* ignore */ }
    }

    if (allowWelcome) {
      await require('../../helpers/actionEvents').leadCreated(savedLead).catch(err => console.error('[action lead.created]', err.message));
    }

    return res.status(201).json({
      message: "Lead created successfully",
      data: savedLead,
      success: true,
      error: false,
    });
  } catch (error) {
    console.error("Error creating lead:", error);
    return res.status(400).json({
      message: error.message || "Failed to create lead",
      error: true,
      success: false,
    });
  }
};

module.exports = createLeadController;
