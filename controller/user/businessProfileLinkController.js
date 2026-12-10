const crypto = require('crypto');
const userModel = require('../../models/userModel');
const BusinessProfileLink = require('../../models/businessProfileLinkModel');
const SetupOption = require('../../models/setupOptionModel');
const ClientWorkHistory = require('../../models/clientWorkHistoryModel');
const AdminSettings = require('../../models/adminSettingsModel');
const {
  sanitizeSelectedFields,
  pickAllowedProfileFields,
  digestProfileToken,
  sanitizeBusinessProfileFieldLabels,
  sanitizePlatformFieldLabels,
  sanitizeBusinessProfileSchema,
  getEffectiveBusinessProfileSchema,
  getAllowedFieldKeys,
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

    const settings = await AdminSettings.getSettings();
    const selectedFields = sanitizeSelectedFields(req.body?.selectedFields, getAllowedFieldKeys(settings));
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
    const settings = await AdminSettings.getSettings();

    return res.status(200).json({
      success: true,
      error: false,
      data: {
        alreadySubmitted: false,
        clientName: client.businessName || client.name || 'Client',
        selectedFields: link.selectedFields,
        currentValues,
        categoryOptions,
        fieldLabels: settings?.businessProfileFieldLabels || {},
        sections: getEffectiveBusinessProfileSchema(settings),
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

    const link = await BusinessProfileLink.findOne({ tokenDigest }).lean();
    if (!link) {
      return res.status(404).json({ success: false, error: true, message: 'Form link not found or invalid' });
    }
    if (link.status === 'submitted') {
      return res.status(409).json({ success: false, error: true, message: 'This form has already been submitted' });
    }
    if (link.status === 'revoked' || (link.expiresAt && new Date(link.expiresAt).getTime() < now.getTime())) {
      return res.status(410).json({ success: false, error: true, message: 'This form link has expired or been disabled' });
    }

    const incoming = pickAllowedProfileFields(req.body?.values ?? req.body, link.selectedFields);
    const client = await userModel.findById(link.customerId).select('_id setupBusinessProfile').lean();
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

    const totalCount = link.selectedFields.length;
    const filledCount = link.selectedFields.filter(
      (k) => String(mergedProfile[k] || '').trim() !== ''
    ).length;
    const pendingCount = Math.max(0, totalCount - filledCount);
    const allCompleted = totalCount > 0 && pendingCount === 0;

    if (allCompleted) {
      await BusinessProfileLink.updateOne(
        { _id: link._id, status: 'active' },
        { $set: { status: 'submitted', submittedAt: now } }
      );
    }

    try {
      await ClientWorkHistory.create({
        customerId: client._id,
        date: now.toISOString().slice(0, 10),
        summary: allCompleted
          ? `Client completed Business Profile form (${filledCount}/${totalCount} fields)`
          : `Client saved partial Business Profile form (${filledCount}/${totalCount} fields)`,
        createdBy: null,
      });
    } catch {
      // Activity logging must never block form submission
    }

    return res.status(200).json({
      success: true,
      error: false,
      message: allCompleted
        ? 'All business details saved successfully'
        : `Progress saved (${filledCount} of ${totalCount} fields completed)`,
      data: {
        submittedAt: allCompleted ? now : null,
        allCompleted,
        filledCount,
        totalCount,
        pendingCount,
      },
    });
  } catch (error) {
    console.error('Error submitting public business profile form:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function getFieldLabels(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const settings = await AdminSettings.getSettings();
    return res.status(200).json({
      success: true,
      error: false,
      data: {
        businessProfileFieldLabels:
          settings?.businessProfileFieldLabels && typeof settings.businessProfileFieldLabels === 'object'
            ? settings.businessProfileFieldLabels
            : {},
        businessProfileSchema: getEffectiveBusinessProfileSchema(settings),
        platformFieldLabels:
          settings?.platformFieldLabels && typeof settings.platformFieldLabels === 'object'
            ? settings.platformFieldLabels
            : {},
      },
    });
  } catch (error) {
    console.error('Error loading field labels:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function updateFieldLabels(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const settings = await AdminSettings.getSettings();
    const updateDoc = {};

    if (req.body?.businessProfileFieldLabels !== undefined) {
      updateDoc.businessProfileFieldLabels = sanitizeBusinessProfileFieldLabels(req.body.businessProfileFieldLabels);
    }

    if (req.body?.businessProfileSchema !== undefined) {
      const sanitizedSchema = sanitizeBusinessProfileSchema(req.body.businessProfileSchema);
      if (sanitizedSchema) {
        updateDoc.businessProfileSchema = sanitizedSchema;
      }
    }

    if (req.body?.platformFieldLabels !== undefined) {
      const platformKey = String(req.body?.platformKey || '').trim();
      const existingPlatform =
        settings?.platformFieldLabels && typeof settings.platformFieldLabels === 'object'
          ? { ...settings.platformFieldLabels }
          : {};
      if (platformKey) {
        Object.keys(existingPlatform).forEach((k) => {
          if (k.startsWith(`${platformKey}.`)) delete existingPlatform[k];
        });
        const scopedIncoming = sanitizePlatformFieldLabels(req.body.platformFieldLabels, platformKey);
        updateDoc.platformFieldLabels = { ...existingPlatform, ...scopedIncoming };
      } else {
        updateDoc.platformFieldLabels = sanitizePlatformFieldLabels(req.body.platformFieldLabels);
      }
    }

    if (Object.keys(updateDoc).length === 0) {
      return res.status(400).json({ success: false, error: true, message: 'No field labels provided' });
    }

    const updated = await AdminSettings.findByIdAndUpdate(
      settings._id,
      { $set: updateDoc },
      { new: true }
    ).lean();

    return res.status(200).json({
      success: true,
      error: false,
      data: {
        businessProfileFieldLabels: updated?.businessProfileFieldLabels || {},
        businessProfileSchema: getEffectiveBusinessProfileSchema(updated),
        platformFieldLabels: updated?.platformFieldLabels || {},
      },
    });
  } catch (error) {
    console.error('Error updating field labels:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

module.exports = {
  createBusinessProfileLink,
  listBusinessProfileLinks,
  revokeBusinessProfileLink,
  getPublicBusinessProfileForm,
  submitPublicBusinessProfileForm,
  getFieldLabels,
  updateFieldLabels,
};
