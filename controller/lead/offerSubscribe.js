const { requireIntegration } = require("../../helpers/integrationAuth");
const { parsePhone } = require("../../helpers/phoneNumber");
const { subscribePerson } = require("../../helpers/offerOptIn");

const SOURCE = "Website – Offer Subscribe";

const fail = (message, statusCode = 400) => {
  throw Object.assign(new Error(message), { statusCode });
};

async function checkWhatsAppExists(phone) {
  const workerUrl = String(process.env.WHATSAPP_WORKER_URL || "").replace(/\/$/, "");
  const secret = process.env.WHATSAPP_INTERNAL_SECRET || process.env.TOKEN_SECRET_KEY || "";
  if (!workerUrl || !secret) return { checked: false };
  try {
    const response = await fetch(`${workerUrl}/check-number`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-secret": secret },
      body: JSON.stringify({ phone }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return { checked: false };
    return await response.json();
  } catch {
    return { checked: false };
  }
}

/**
 * Public Offer Subscribe from the website (PATCH /api/integration/offer-subscribe).
 * WhatsApp-first: countryCode + phone are mandatory, name and email are optional.
 */
async function integrationOfferSubscribe(req, res) {
  try {
    await requireIntegration(req);
    const body = req.body || {};
    const name = String(body.name || "").trim().replace(/\s+/g, " ");
    const email = String(body.email || "").trim().toLowerCase();

    if (!name || name.length < 2 || name.length > 100) fail("Please enter your name (2–100 characters).");
    if (!/\p{L}.*\p{L}/u.test(name) || /\d/.test(name)) fail("Please enter a valid name.");
    if (email && (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || email.length > 160)) {
      fail("Please enter a valid email address.");
    }
    const phone = parsePhone({ countryCode: body.countryCode || "+91", phone: body.phone });

    const waCheck = await checkWhatsAppExists(phone);
    if (waCheck.checked && !waCheck.exists) {
      fail("This number is not registered on WhatsApp. Please enter an active WhatsApp number.", 400);
    }

    const result = await subscribePerson({
      name,
      phone,
      email,
      source: SOURCE,
      originSurface: "Website",
      sendWelcome: true,
    });

    return res.set("Cache-Control", "no-store").status(200).json({
      success: true,
      error: false,
      message: result.created ? "Offer subscription saved" : "Offer subscription updated",
      data: { subscribed: true, created: result.created },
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
