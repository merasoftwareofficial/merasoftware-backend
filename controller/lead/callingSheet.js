const mongoose = require("mongoose");
const CallingEntry = require("../../models/callingEntryModel");
const leadModel = require("../../models/leadModel");
const userModel = require("../../models/userModel");
const {
  findAccountsByPhone,
  findLeadsByContactNumber,
  normalizeLeadPhone10,
  phoneKey,
} = require("../../helpers/leadPhone");
const { leadStatusLabel } = require("../../helpers/leadStatuses");

const requireAdmin = (req, res) => {
  if (req.userRole === "admin") return true;
  res.status(403).json({ message: "Forbidden", error: true, success: false });
  return false;
};

const cleanText = (value) => String(value || "").trim();

const formatLeadConflict = (lead) => {
  const where = lead.deletedAt
    ? "trash"
    : lead.convertedToUserId
      ? "client"
      : "lead";
  const label = lead.deletedAt
    ? "Trash Lead"
    : lead.convertedToUserId
      ? "Client"
      : "Lead";
  return {
    where,
    label,
    name: lead.name || lead.businessName || lead.phone || "Existing record",
    status: leadStatusLabel(lead.status),
    leadId: lead._id,
    clientId: lead.convertedToUserId || null,
  };
};

const formatAccountConflict = (account) => ({
  where: account.deletedAt ? "trash" : "account",
  label: account.deletedAt ? "Trash Account" : "Client Account",
  name: account.name || account.email || account.phone || "Existing account",
  status: account.deletedAt ? "Trashed" : "Account",
  leadId: null,
  clientId: account._id,
});

const formatEntryConflict = (entry) => ({
  where: "calling_sheet",
  label: "Calling Sheet",
  name: entry.name || entry.businessName || entry.phone || "Pending row",
  status: entry.callInitiatedAt ? "Call Initiated" : "Pending",
  entryId: entry._id,
});

/**
 * Checks a single phone number against Calling Sheet, Leads/Clients (main + alt, including Trash),
 * and customer accounts. Uses normalized `phoneKey` so +91 / 0 / raw 10-digit numbers match identically.
 */
async function findPhoneConflict(rawPhone, { excludeEntryId = null } = {}) {
  const key = phoneKey(rawPhone);
  if (!key) return null;

  const entryFilter = {
    $or: [{ phoneKey: key }, { altPhoneKey: key }],
    ...(excludeEntryId && mongoose.isValidObjectId(excludeEntryId)
      ? { _id: { $ne: excludeEntryId } }
      : {}),
  };
  const existingEntry = await CallingEntry.findOne(entryFilter).lean();
  if (existingEntry) return formatEntryConflict(existingEntry);

  const leads = await findLeadsByContactNumber(rawPhone);
  if (leads.length) {
    const live = leads.find((lead) => !lead.deletedAt) || leads[0];
    return formatLeadConflict(live);
  }

  const accounts = await findAccountsByPhone(rawPhone);
  if (accounts.length) {
    const primary = accounts.find((acc) => !acc.deletedAt && !acc.isGuest)
      || accounts.find((acc) => !acc.deletedAt)
      || accounts[0];
    return formatAccountConflict(primary);
  }

  return null;
}

/**
 * Batch conflict lookup for bulk paste / live multi-number check in 3 parallel queries.
 */
async function buildConflictMap({ excludeEntryId = null } = {}) {
  const [entries, leads, accounts] = await Promise.all([
    CallingEntry.find(
      excludeEntryId && mongoose.isValidObjectId(excludeEntryId)
        ? { _id: { $ne: excludeEntryId } }
        : {}
    )
      .select("name businessName phone phoneKey altPhone altPhoneKey callInitiatedAt")
      .lean(),
    leadModel
      .find({ $or: [{ phone: { $nin: ["", null] } }, { altPhone: { $nin: ["", null] } }] })
      .select("name businessName phone altPhone status deletedAt convertedToUserId updatedAt")
      .sort({ deletedAt: 1, updatedAt: -1 })
      .lean(),
    userModel
      .find({ phone: { $nin: ["", null] } })
      .select("name email phone deletedAt isGuest")
      .lean(),
  ]);

  const byKey = new Map();
  const put = (key, conflict) => {
    if (key && !byKey.has(key)) byKey.set(key, conflict);
  };

  for (const entry of entries) {
    const conflict = formatEntryConflict(entry);
    put(entry.phoneKey || phoneKey(entry.phone), conflict);
    if (entry.altPhoneKey || entry.altPhone) {
      put(entry.altPhoneKey || phoneKey(entry.altPhone), conflict);
    }
  }
  for (const lead of leads) {
    const conflict = formatLeadConflict(lead);
    if (lead.phone) put(phoneKey(lead.phone), conflict);
    if (lead.altPhone) put(phoneKey(lead.altPhone), conflict);
  }
  for (const acc of accounts) {
    if (acc.phone) put(phoneKey(acc.phone), formatAccountConflict(acc));
  }
  return byKey;
}

const listEntries = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const entries = await CallingEntry.find({}).sort({ createdAt: -1 }).lean();
    return res.json({ success: true, error: false, data: entries });
  } catch (error) {
    return res.status(500).json({ success: false, error: true, message: error.message || "Failed to load calling sheet" });
  }
};

const checkPhones = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
    const excludeEntryId = req.body?.excludeEntryId || null;
    if (!phones.length) {
      return res.json({ success: true, error: false, data: { results: {} } });
    }
    if (phones.length === 1) {
      const raw = String(phones[0] || "");
      const conflict = await findPhoneConflict(raw, { excludeEntryId });
      return res.json({ success: true, error: false, data: { results: { [raw]: conflict } } });
    }
    const conflictMap = await buildConflictMap({ excludeEntryId });
    const results = {};
    for (const rawPhone of phones.slice(0, 200)) {
      const raw = String(rawPhone || "");
      const key = phoneKey(raw);
      results[raw] = key ? (conflictMap.get(key) || null) : null;
    }
    return res.json({ success: true, error: false, data: { results } });
  } catch (error) {
    return res.status(500).json({ success: false, error: true, message: error.message || "Phone check failed" });
  }
};

/**
 * Single SSOT phone & altPhone resolution + duplicate conflict check shared by createEntry and updateEntry.
 * When `currentEntry` is passed, unedited phone/altPhone values are preserved without re-validating legacy lengths.
 */
async function resolveValidatedPhones({ rawPhone, rawAltPhone, currentEntry = null }) {
  let phone = currentEntry ? currentEntry.phone : "";
  if (!currentEntry || rawPhone !== undefined) {
    const phoneResult = normalizeLeadPhone10(rawPhone);
    if (phoneResult.error) return { status: 400, message: phoneResult.error };
    phone = phoneResult.phone;
  }

  let altPhone = currentEntry ? currentEntry.altPhone : "";
  if (!currentEntry || rawAltPhone !== undefined) {
    const cleanedAlt = cleanText(rawAltPhone);
    if (!cleanedAlt) {
      altPhone = "";
    } else {
      const altResult = normalizeLeadPhone10(cleanedAlt);
      if (altResult.error) {
        return { status: 400, message: altResult.error.replace("Phone number", "Alternate number") };
      }
      altPhone = altResult.phone;
    }
  }

  const key = phoneKey(phone);
  const altKey = altPhone ? phoneKey(altPhone) : "";

  if (!phone || !key) return { status: 400, message: "Please provide a valid phone number" };
  if (altPhone && !altKey) return { status: 400, message: "Please provide a valid alternate number" };
  if (altKey && altKey === key) return { status: 400, message: "Phone and alternate number cannot be the same" };

  const excludeEntryId = currentEntry ? currentEntry._id : null;
  if (!currentEntry || key !== currentEntry.phoneKey) {
    const phoneConflict = await findPhoneConflict(phone, { excludeEntryId });
    if (phoneConflict) {
      return {
        status: 409,
        message: `Already in ${phoneConflict.label}: ${phoneConflict.name}`,
        conflict: phoneConflict,
      };
    }
  }

  if (altPhone && (!currentEntry || altKey !== currentEntry.altPhoneKey)) {
    const altConflict = await findPhoneConflict(altPhone, { excludeEntryId });
    if (altConflict) {
      return {
        status: 409,
        message: `Alternate number already in ${altConflict.label}: ${altConflict.name}`,
        conflict: altConflict,
      };
    }
  }

  return { phone, key, altPhone, altKey };
}

const createEntry = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const resolved = await resolveValidatedPhones({
      rawPhone: req.body?.phone,
      rawAltPhone: req.body?.altPhone,
    });
    if (resolved.status) {
      return res.status(resolved.status).json({
        success: false,
        error: true,
        message: resolved.message,
        ...(resolved.conflict ? { conflict: resolved.conflict } : {}),
      });
    }

    const entry = await CallingEntry.create({
      name: cleanText(req.body?.name),
      businessName: cleanText(req.body?.businessName),
      phone: resolved.phone,
      phoneKey: resolved.key,
      altPhone: resolved.altPhone,
      altPhoneKey: resolved.altKey,
      location: cleanText(req.body?.location),
      source: cleanText(req.body?.source) || "Outbound Call",
      note: cleanText(req.body?.note),
      createdBy: req.userId,
    });

    return res.status(201).json({ success: true, error: false, message: "Added to calling sheet", data: entry });
  } catch (error) {
    return res.status(400).json({ success: false, error: true, message: error.message || "Failed to add entry" });
  }
};

const updateEntry = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { entryId } = req.params;
    if (!mongoose.isValidObjectId(entryId)) {
      return res.status(400).json({ success: false, error: true, message: "Invalid entry id" });
    }
    const entry = await CallingEntry.findById(entryId);
    if (!entry) {
      return res.status(404).json({ success: false, error: true, message: "Calling entry not found" });
    }

    const action = req.body?.action;
    if (action === "initiateCall") {
      entry.callInitiatedAt = new Date();
      if (req.body?.sendToPhone) {
        entry.callRequestedAt = new Date();
      }
      await entry.save();
      return res.json({ success: true, error: false, message: "Call initiated", data: entry });
    }

    if (action === "clearCallRequest") {
      entry.callRequestedAt = null;
      await entry.save();
      return res.json({ success: true, error: false, data: entry });
    }

    if (action === "clearCallInitiated") {
      entry.callInitiatedAt = null;
      entry.callRequestedAt = null;
      await entry.save();
      return res.json({ success: true, error: false, data: entry });
    }

    const resolved = await resolveValidatedPhones({
      rawPhone: req.body?.phone,
      rawAltPhone: req.body?.altPhone,
      currentEntry: entry,
    });
    if (resolved.status) {
      return res.status(resolved.status).json({
        success: false,
        error: true,
        message: resolved.message,
        ...(resolved.conflict ? { conflict: resolved.conflict } : {}),
      });
    }

    const { phone: nextPhone, key: nextKey, altPhone: nextAltPhone, altKey: nextAltKey } = resolved;

    if (req.body?.name !== undefined) entry.name = cleanText(req.body.name);
    if (req.body?.businessName !== undefined) entry.businessName = cleanText(req.body.businessName);
    entry.phone = nextPhone;
    entry.phoneKey = nextKey;
    entry.altPhone = nextAltPhone;
    entry.altPhoneKey = nextAltKey;
    if (req.body?.location !== undefined) entry.location = cleanText(req.body.location);
    if (req.body?.source !== undefined) entry.source = cleanText(req.body.source) || "Outbound Call";
    if (req.body?.note !== undefined) entry.note = cleanText(req.body.note);

    await entry.save();
    return res.json({ success: true, error: false, message: "Updated", data: entry });
  } catch (error) {
    return res.status(400).json({ success: false, error: true, message: error.message || "Failed to update entry" });
  }
};

const deleteEntry = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { entryId } = req.params;
    if (!mongoose.isValidObjectId(entryId)) {
      return res.status(400).json({ success: false, error: true, message: "Invalid entry id" });
    }
    const deleted = await CallingEntry.findByIdAndDelete(entryId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: true, message: "Calling entry not found" });
    }
    return res.json({ success: true, error: false, message: "Removed from calling sheet" });
  } catch (error) {
    return res.status(400).json({ success: false, error: true, message: error.message || "Failed to remove entry" });
  }
};

const bulkDeleteEntries = async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const validIds = [...new Set(rawIds.map((id) => String(id || "").trim()).filter((id) => mongoose.isValidObjectId(id)))];
    if (!validIds.length) {
      return res.status(400).json({ success: false, error: true, message: "No valid entries selected" });
    }
    const result = await CallingEntry.deleteMany({ _id: { $in: validIds } });
    return res.json({
      success: true,
      error: false,
      message: `${result.deletedCount || 0} removed from calling sheet`,
      data: { deletedCount: result.deletedCount || 0 },
    });
  } catch (error) {
    return res.status(400).json({ success: false, error: true, message: error.message || "Failed to remove selected entries" });
  }
};

module.exports = {
  listEntries,
  checkPhones,
  createEntry,
  updateEntry,
  deleteEntry,
  bulkDeleteEntries,
};
