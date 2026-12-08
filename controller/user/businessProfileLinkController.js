const crypto = require('crypto');
const userModel = require('../../models/userModel');
const BusinessProfileLink = require('../../models/businessProfileLinkModel');
const SetupOption = require('../../models/setupOptionModel');
const ClientWorkHistory = require('../../models/clientWorkHistoryModel');
const {
  sanitizeSelectedFields,
  pickAllowedProfileFields,
  digestProfileToken,
} = require('../../helpers/businessProfileFields');

const DEFAULT_CATEGORIES = [
  'Dental Clinic',
  'Healthcare / Clinic',
  'Salon & Spa',
  'Real Estate',
  'Education / Coaching',
  'Restaurant / Cafe',
  'Retail / Boutique',
  'IT / Software',
  'Fitness / Gym',
  'CA / Legal / Consulting',
  'E-Commerce',
  'Digital Agency',
];

function requireAdmin(req, res) {
  if (req.userRole !== 'admin') {
    res.status(403).json({ message: 'Forbidden', error: true, success: false });
    return false;
  }
  return true;
}

async function createBusinessProfileLink(req, res) {
  try {
    if (!requireAdmin(req, res)) return;

    const client = await userModel
      .findOne({ _id: req.params.customerId, roles: 'customer' })
      .select('_id name businessName')
      .lean();
    if (!client) {
      return res.status(404).json({ success: false, error: true, message: 'Client not found' });
    }

    const selectedFields = sanitizeSelectedFields(req.body?.selectedFields);
    if (selectedFields.length === 0) {
      return res.status(400).json({
        success: false,
        error: true,
        message: 'Please select at least one field to include in the form',
      });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const tokenDigest = digestProfileToken(token);
    const created = await BusinessProfileLink.create({
      customerId: client._id,
      tokenDigest,
      selectedFields,
      status: 'active',
      createdBy: req.userId || null,
    });

    return res.status(201).json({
      success: true,
      error: false,
      data: {
        id: created._id,
        token,
        selectedFields: created.selectedFields,
        status: created.status,
        expiresAt: created.expiresAt,
        createdAt: created.createdAt,
      },
    });
  } catch (error) {
    console.error('Error creating business profile link:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function listBusinessProfileLinks(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const rows = await BusinessProfileLink.find({ customerId: req.params.customerId })
      .sort({ createdAt: -1 })
      .limit(15)
      .select('_id selectedFields status submittedAt expiresAt createdAt')
      .lean();

    return res.status(200).json({
      success: true,
      error: false,
      data: rows.map((r) => ({
        id: r._id,
        selectedFields: r.selectedFields || [],
        status: r.status,
        submittedAt: r.submittedAt,
        expiresAt: r.expiresAt,
        createdAt: r.createdAt,
      })),
    });
  } catch (error) {
    console.error('Error listing business profile links:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function revokeBusinessProfileLink(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const updated = await BusinessProfileLink.findOneAndUpdate(
      { _id: req.params.linkId, customerId: req.params.customerId, status: 'active' },
      { $set: { status: 'revoked' } },
      { new: true }
    ).lean();
    if (!updated) {
      return res.status(404).json({ success: false, error: true, message: 'Active link not found' });
    }
    return res.status(200).json({ success: true, error: false, message: 'Link revoked' });
  } catch (error) {
    console.error('Error revoking business profile link:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function getPublicBusinessProfileForm(req, res) {
  try {
    const token = String(req.params.token || '').trim();
    if (!token) {
      return res.status(400).json({ success: false, error: true, message: 'Invalid form link' });
    }
    const link = await BusinessProfileLink.findOne({ tokenDigest: digestProfileToken(token) }).lean();
    if (!link) {
      return res.status(404).json({ success: false, error: true, message: 'Form link not found or invalid' });
    }
    if (link.status === 'submitted') {
      return res.status(200).json({
        success: true,
        error: false,
        data: { alreadySubmitted: true, submittedAt: link.submittedAt },
      });
    }
    if (link.status === 'revoked') {
      return res.status(410).json({ success: false, error: true, message: 'This form link has been disabled by admin' });
    }
    if (link.expiresAt && new Date(link.expiresAt).getTime() < Date.now()) {
      return res.status(410).json({ success: false, error: true, message: 'This form link has expired' });
    }

    const client = await userModel
      .findById(link.customerId)
      .select('name businessName setupBusinessProfile')
      .lean();
    if (!client) {
      return res.status(404).json({ success: false, error: true, message: 'Client record not found' });
    }

    const currentValues = pickAllowedProfileFields(client.setupBusinessProfile, link.selectedFields);
    let categoryOptions = [];
    if (link.selectedFields.includes('category')) {
      const dbCats = await SetupOption.find({ type: 'business_category' }).sort({ name: 1 }).select('name').lean();
      categoryOptions = dbCats.length ? dbCats.map((c) => c.name) : DEFAULT_CATEGORIES;
    }

    return res.status(200).json({
      success: true,
      error: false,
      data: {
        alreadySubmitted: false,
        clientName: client.businessName || client.name || 'Client',
        selectedFields: link.selectedFields,
        currentValues,
        categoryOptions,
      },
    });
  } catch (error) {
    console.error('Error loading public business profile form:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function submitPublicBusinessProfileForm(req, res) {
  try {
    const token = String(req.params.token || '').trim();
    if (!token) {
      return res.status(400).json({ success: false, error: true, message: 'Invalid form link' });
    }
    const tokenDigest = digestProfileToken(token);
    const now = new Date();

    // Atomically reserve active link so concurrent submissions cannot race
    const reserved = await BusinessProfileLink.findOneAndUpdate(
      {
        tokenDigest,
        status: 'active',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      { $set: { status: 'submitted', submittedAt: now } },
      { new: false }
    ).lean();

    if (!reserved) {
      const existing = await BusinessProfileLink.findOne({ tokenDigest }).select('status expiresAt').lean();
      if (!existing) {
        return res.status(404).json({ success: false, error: true, message: 'Form link not found or invalid' });
      }
      if (existing.status === 'submitted') {
        return res.status(409).json({ success: false, error: true, message: 'This form has already been submitted' });
      }
      return res.status(410).json({ success: false, error: true, message: 'This form link has expired or been revoked' });
    }

    const incoming = pickAllowedProfileFields(req.body?.values ?? req.body, reserved.selectedFields);
    const client = await userModel.findById(reserved.customerId).select('_id setupBusinessProfile').lean();
    if (!client) {
      return res.status(404).json({ success: false, error: true, message: 'Client record not found' });
    }

    const existingProfile =
      client.setupBusinessProfile && typeof client.setupBusinessProfile === 'object'
        ? client.setupBusinessProfile
        : {};
    const mergedProfile = { ...existingProfile, ...incoming };

    await userModel.updateOne(
      { _id: client._id },
      { $set: { setupBusinessProfile: mergedProfile } }
    );

    const filledCount = Object.values(incoming).filter((v) => String(v || '').trim() !== '').length;
    try {
      await ClientWorkHistory.create({
        customerId: client._id,
        date: now.toISOString().slice(0, 10),
        summary: `Client submitted Business Profile form (${filledCount} field${filledCount === 1 ? '' : 's'} updated)`,
        createdBy: null,
      });
    } catch {
      // Activity logging must never block form submission
    }

    return res.status(200).json({
      success: true,
      error: false,
      message: 'Business details saved successfully',
      data: { submittedAt: now, updatedFieldsCount: filledCount },
    });
  } catch (error) {
    console.error('Error submitting public business profile form:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

module.exports = {
  createBusinessProfileLink,
  listBusinessProfileLinks,
  revokeBusinessProfileLink,
  getPublicBusinessProfileForm,
  submitPublicBusinessProfileForm,
};
