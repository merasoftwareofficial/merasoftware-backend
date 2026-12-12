const leadModel = require("../../models/leadModel");
const { requireIntegration } = require("../../helpers/integrationAuth");
const { parsePhone } = require("../../helpers/phoneNumber");
const { findPersonLead, takeRequest } = require("../../helpers/leadPhone");
const { DEFAULT_CLIENT_BEHAVIOUR, OFFER_SUBSCRIPTION, UNSUBSCRIBED } = require("../../helpers/leadStatuses");

const SOURCE = "Website – Offer Subscribe";
const FOLLOW_UP_NOTE = "Subscribed for upcoming offers from the website";

const fail = (message, statusCode = 400) => {
  throw Object.assign(new Error(message), { statusCode });
};

/**
 * Public Offer Subscribe popup from the website (PATCH /api/integration/offer-subscribe).
 * Reuses findPersonLead + takeRequest (helpers/leadPhone.js) so an existing person (even Negative/Dead/Trash)
 * is revived/updated with the Offer Subscribed badge instead of creating a duplicate lead.
 */
async function integrationOfferSubscribe(req, res) {
  try {
    await requireIntegration(req);
    const body = req.body || {};
    const name = String(body.name || "").trim().replace(/\s+/g, " ");
    const email = String(body.email || "").trim().toLowerCase();

    if (name.length < 2 || name.length > 100) fail("Please enter your name.");
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || email.length > 160) {
      fail("Please enter a valid email address.");
    }
    const phone = parsePhone({ countryCode: body.countryCode || "+91", phone: body.phone });
    const contact = { name, email, phone };

    const found = await findPersonLead(contact);
    if (found) {
      const { lead: known, matchedBy } = found;
      for (const extra of await takeRequest(known, contact, matchedBy)) {
        known.followUps.push({ note: extra, badge: known.status });
      }
      if (known.convertedToUserId && known.clientBehaviour === UNSUBSCRIBED) {
        known.clientBehaviour = DEFAULT_CLIENT_BEHAVIOUR;
      } else if (!known.convertedToUserId && known.status === UNSUBSCRIBED) {
        known.status = OFFER_SUBSCRIPTION;
      }
      if (!known.offerSubscribedAt) known.offerSubscribedAt = new Date();
      known.followUps.push({ note: FOLLOW_UP_NOTE, badge: known.status });
      await known.save();
      await require("../../helpers/actionEvents").subscriptionUpdated(known, { created: false, originSurface: "Website" }).catch((err) => console.error("[action subscription.updated]", err.message));
      return res.set("Cache-Control", "no-store").status(200).json({
        success: true,
        error: false,
        message: "Offer subscription updated",
        data: { subscribed: true, created: false },
      });
    }

    const createdLead = await leadModel.create({
      name,
      email,
      phone,
      source: SOURCE,
      status: OFFER_SUBSCRIPTION,
      offerSubscribedAt: new Date(),
      notes: FOLLOW_UP_NOTE,
      followUps: [{ note: FOLLOW_UP_NOTE, badge: OFFER_SUBSCRIPTION }],
    });
    await require("../../helpers/actionEvents").subscriptionUpdated(createdLead, { created: true, originSurface: "Website" }).catch((err) => console.error("[action subscription.updated]", err.message));

    return res.set("Cache-Control", "no-store").status(200).json({
      success: true,
      error: false,
      message: "Offer subscription saved",
      data: { subscribed: true, created: true },
    });
  } catch (error) {
    if (!error.statusCode) console.error("Error handling offer subscribe:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      error: true,
      message: error.statusCode ? error.message : "Could not save your subscription. Please try again.",
    });
  }
}

module.exports = { integrationOfferSubscribe };
