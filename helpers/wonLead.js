const leadModel = require("../models/leadModel");
const { CONTACTED } = require("./leadStatuses");
const { findLeadsByContactNumber, findLeadsByPhone, liveFirst, phoneKey } = require("./leadPhone");
const { hasConfirmedName } = require("./leadName");
const { readLeadRemarksSummary } = require("./leadRemarks");

// Every client has a Won lead, so a campaign to Won leads reaches all of them.
// A lead conversion makes its own (controller/lead/convertLead.js); this covers the other ways to become a client.
const SOURCE = "Client account";

const isClient = (user) => Boolean(user) && !user.isGuest && !user.deletedAt && (user.roles || []).includes("customer");

/**
 * The lead that is this person and no client's yet: the lead their website account already owns, else by phone first
 * (the phone is the person), else by email. A live one before a trashed one: a trashed lead is still this person.
 * A client's own project requests are not, nor a lead another account owns.
 */
async function findOpenLeadFor(user) {
  const open = { convertedToUserId: null, requestedByUserId: null };
  if (user._id) {
    const [linked] = liveFirst(await leadModel.find({ ...open, reservationUserId: user._id }));
    if (linked) return linked;
    open.reservationUserId = { $in: [null, user._id] };
  }
  const [byPhone] = liveFirst(await findLeadsByPhone(user.phone, open));
  if (byPhone) return byPhone;
  const email = String(user.email || "").trim().toLowerCase();
  const [byEmail] = email ? liveFirst(await leadModel.find({ ...open, email }).sort({ updatedAt: -1 })) : [];
  if (byEmail) return byEmail;
  // A lead with this number as its alternate is still this person (owner, 7 Nov 2026).
  return liveFirst(await findLeadsByContactNumber(user.phone, open))[0] || null;
}

// A client's lead is the oldest one converted to them, a live one before a trashed one.
// Every reader picks it this way, so the page, the messages and the offers all use the same lead.
const CLIENT_LEAD_ORDER = { deletedAt: 1, createdAt: 1, _id: 1 };

/** This client's lead (a query: add .lean() where a plain object is enough). Trashed ones only when asked. */
function clientLeadFor(userId, { includeTrashed = false, select } = {}) {
  const query = leadModel.findOne({ convertedToUserId: userId, ...(includeTrashed ? {} : { deletedAt: null }) }).sort(CLIENT_LEAD_ORDER);
  return select ? query.select(select) : query;
}

const createWonLead = (user, createdBy) => leadModel.create({
  name: user.name || user.email,
  email: String(user.email || "").trim().toLowerCase(),
  phone: user.phone || "",
  source: SOURCE,
  status: CONTACTED,
  convertedToUserId: user._id,
  createdBy: createdBy || undefined,
});

/** Makes sure this client has a Won lead: the existing one, their open lead, or a new one. */
async function ensureWonLead(user, createdBy) {
  if (!isClient(user)) return null;
  // A trashed one counts too: the client already has a lead, it only needs restoring.
  const existing = await clientLeadFor(user._id, { includeTrashed: true });
  if (existing) return existing;
  const open = await findOpenLeadFor(user);
  if (!open) return createWonLead(user, createdBy);
  if (open.deletedAt) open.set({ deletedAt: null, deletedBy: null });
  // Found by email or alternate number: the account's phone becomes the main one, as syncClientLeads keeps it; the old one the alternate.
  const phone = String(user.phone || "").trim();
  if (phone && phoneKey(open.phone) !== phoneKey(phone)) {
    const earlier = String(open.phone || "").trim();
    const alternateFree = !open.altPhone || phoneKey(open.altPhone) === phoneKey(phone);
    if (alternateFree) open.altPhone = earlier;
    else if (earlier) open.followUps.push({ note: `Became a client. Earlier phone: ${earlier}`, badge: open.status, date: new Date(), createdAt: new Date() });
    open.phone = phone;
  }
  open.convertedToUserId = user._id;
  open.status = CONTACTED;
  const accountName = String(user.name || "").trim();
  const earlierName = String(open.name || "").trim();
  if (accountName && (!hasConfirmedName(open) || earlierName.toLowerCase() !== accountName.toLowerCase())) {
    if (hasConfirmedName(open) && earlierName) {
      open.followUps.push({ note: `Client account linked. Earlier saved name: ${earlierName}`, badge: open.status, date: new Date(), createdAt: new Date() });
    }
    open.name = accountName;
    open.nameFromWhatsapp = false;
  } else if (!hasConfirmedName(open)) {
    open.name = user.email || open.name;
    open.nameFromWhatsapp = false;
  }
  return open.save();
}

/**
 * A client's account and their Won lead hold the same name, phone and email: the lead's copy drives
 * WhatsApp, final messages and the lead page. Call after the account changed anywhere (portal
 * Settings, a partner's edit), in the same transaction. An empty value leaves the lead's copy as it is.
 */
async function syncClientLeads(user, { session } = {}) {
  if (!user?._id) return;
  const name = String(user.name || "").trim();
  const phone = String(user.phone || "").trim();
  const email = String(user.email || "").trim().toLowerCase();
  const changes = { ...(name ? { name, nameFromWhatsapp: false } : {}), ...(phone ? { phone } : {}), ...(email ? { email } : {}) };
  if (!Object.keys(changes).length) return;
  await leadModel.updateMany({ convertedToUserId: user._id }, { $set: changes }, { session });
}

/** Business name, alternate number, and unified category for these clients, from each one's lead (picked as clientLeadFor picks it). */
async function clientLeadExtras(userIds) {
  const leads = await leadModel
    .find({ convertedToUserId: { $in: userIds }, deletedAt: null })
    .sort(CLIENT_LEAD_ORDER)
    .select("convertedToUserId businessName altPhone status")
    .lean();
  const primaryLeads = [];
  const seenUsers = new Set();
  for (const lead of leads) {
    const key = String(lead.convertedToUserId);
    if (!seenUsers.has(key)) {
      seenUsers.add(key);
      primaryLeads.push(lead);
    }
  }
  const remarksByLead = await readLeadRemarksSummary(primaryLeads.map((lead) => lead._id));
  const extras = new Map();
  for (const lead of primaryLeads) {
    const key = String(lead.convertedToUserId);
    const summary = remarksByLead.get(String(lead._id)) || { remarksCount: 0, hasLeadNotes: false, latestRemark: "" };
    extras.set(key, {
      businessName: lead.businessName || "",
      altPhone: lead.altPhone || "",
      category: lead.status || CONTACTED,
      leadId: String(lead._id),
      remarksCount: summary.remarksCount,
      hasLeadNotes: summary.hasLeadNotes,
      latestRemark: summary.latestRemark,
    });
  }
  return extras;
}

module.exports = { SOURCE, CLIENT_LEAD_ORDER, isClient, findOpenLeadFor, clientLeadFor, createWonLead, ensureWonLead, syncClientLeads, clientLeadExtras };
