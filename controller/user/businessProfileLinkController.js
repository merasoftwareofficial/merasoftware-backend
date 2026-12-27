const crypto = require('crypto');
const userModel = require('../../models/userModel');
const BusinessProfileLink = require('../../models/businessProfileLinkModel');
const ClientCredential = require('../../models/clientCredentialModel');
const SetupOption = require('../../models/setupOptionModel');
const ClientWorkHistory = require('../../models/clientWorkHistoryModel');
const AdminSettings = require('../../models/adminSettingsModel');
const { encryptSecret } = require('../../helpers/credentialCrypto');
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

const DEFAULT_HOSTING_PROVIDERS = [
  'Vercel',
  'Render',
  'Hostinger',
  'cPanel',
  'DigitalOcean',
  'AWS',
  'Cloudflare Pages',
  'Netlify',
];

const DEFAULT_DOMAIN_PARTNERS = [
  'GoDaddy',
  'Hostinger',
  'Namecheap',
  'BigRock',
  'Cloudflare',
  'Google Domains / Squarespace',
];

const NO_USERNAME_PARTNERS = new Set([
  'hostinger',
  'cloudflare',
  'google domains / squarespace',
]);

const CRED_FIELD_KEYS = new Set(['cred.username', 'cred.password', 'cred.loginUrl', 'cred.note', 'cred.extraNote']);
const SETUP_KEY_RE = /^setup\.([a-zA-Z0-9_]+)$/;
const SAFE_PREFILL_KEYS = [
  'domainOwnership',
  'domainPartner',
  'domainPartnerChoice',
  'domainPartnerCustom',
  'domainUrl',
  'domainEmail',
  'domainNote',
  'hostingOwnership',
  'hostingProvider',
  'hostingUrl',
  'hostingEmail',
  'hostingUsername',
  'hostingNote',
  'loginUrl',
  'username',
  'note',
  'extraNote',
];

function sanitizePlatformSelectedFields(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  raw.forEach((item) => {
    const key = String(item || '').trim();
    if (!key || seen.has(key)) return;
    if (CRED_FIELD_KEYS.has(key) || SETUP_KEY_RE.test(key)) {
      seen.add(key);
      out.push(key);
    }
  });
  return out;
}

function sanitizePrefillContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  SAFE_PREFILL_KEYS.forEach((key) => {
    const val = String(raw[key] ?? '').trim();
    if (val) clean[key] = val;
  });
  return clean;
}

function sanitizeSelectedPlatforms(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  raw.forEach((item) => {
    const platformKey = String(item?.platformKey || '').trim();
    const platformName = String(item?.platformName || '').trim();
    if (!platformKey || !platformName || seen.has(platformKey)) return;
    const selectedFields = sanitizePlatformSelectedFields(item?.selectedFields);
    if (selectedFields.length === 0) return;
    seen.add(platformKey);
    out.push({
      platformKey,
      platformName,
      credentialId: item?.credentialId || null,
      selectedFields,
      prefillContext: sanitizePrefillContext(item?.prefillContext),
    });
  });
  return out;
}

function findMatchingCredential(credentials, entry) {
  if (!Array.isArray(credentials) || credentials.length === 0) return null;
  if (entry.credentialId) {
    const byId = credentials.find((c) => String(c._id) === String(entry.credentialId));
    if (byId) return byId;
  }
  const byKey = credentials.find((c) => String(c.platformKey || '').trim() === entry.platformKey);
  if (byKey) return byKey;
  const targetName = entry.platformName.toLowerCase();
  return credentials.find((c) => String(c.platform || '').trim().toLowerCase() === targetName) || null;
}

function buildCurrentPlatformValues(credential, prefillContext, selectedFields) {
  const values = {};
  const setup = credential?.setupData && typeof credential.setupData === 'object' ? credential.setupData : {};
  const ctx = prefillContext && typeof prefillContext === 'object' ? prefillContext : {};

  selectedFields.forEach((fieldKey) => {
    if (fieldKey === 'cred.password' || fieldKey === 'setup.hostingPassword') return;
    if (fieldKey === 'cred.username') {
      values[fieldKey] = String(credential?.username || ctx.username || '').trim();
      return;
    }
    if (fieldKey === 'cred.loginUrl') {
      values[fieldKey] = String(credential?.url || ctx.loginUrl || '').trim();
      return;
    }
    if (fieldKey === 'cred.note') {
      values[fieldKey] = String(credential?.note || ctx.note || '').trim();
      return;
    }
    if (fieldKey === 'cred.extraNote') {
      values[fieldKey] = String(credential?.extraNote || ctx.extraNote || '').trim();
      return;
    }
    const match = fieldKey.match(SETUP_KEY_RE);
    if (match) {
      values[fieldKey] = String(setup[match[1]] || ctx[match[1]] || '').trim();
    }
  });

  return values;
}

function syncPlatformValuesToBusinessProfile(mergedProfile, platformKey, setupData) {
  const fillIfEmpty = (profileKey, val) => {
    const clean = String(val || '').trim();
    if (clean && !String(mergedProfile[profileKey] || '').trim()) {
      mergedProfile[profileKey] = clean;
    }
  };
  if (platformKey === 'website_hosting') {
    fillIfEmpty('website', setupData.domainUrl);
    fillIfEmpty('businessEmail', setupData.domainEmail || setupData.hostingEmail);
  }
  if (platformKey === 'google_business') {
    fillIfEmpty('businessEmail', setupData.linkedGoogleEmail);
  }
  if (platformKey === 'facebook') {
    fillIfEmpty('phone', setupData.linkedWhatsApp);
  }
  if (platformKey === 'youtube') {
    fillIfEmpty('businessEmail', setupData.linkedGoogleAccount);
    fillIfEmpty('phone', setupData.verificationPhone);
  }
  if (platformKey === 'instagram' || platformKey === 'x_twitter') {
    fillIfEmpty('shortBio', setupData.bioOverride);
  }
}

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
    const selectedPlatforms = sanitizeSelectedPlatforms(req.body?.selectedPlatforms);
    if (selectedFields.length === 0 && selectedPlatforms.length === 0) {
      return res.status(400).json({
        success: false,
        error: true,
        message: 'Please select at least one Business Profile or Platform field to include in the form',
      });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const tokenDigest = digestProfileToken(token);
    const created = await BusinessProfileLink.create({
      customerId: client._id,
      tokenDigest,
      selectedFields,
      selectedPlatforms,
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
        selectedPlatforms: created.selectedPlatforms || [],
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
      .select('_id selectedFields selectedPlatforms status submittedAt expiresAt createdAt')
      .lean();

    return res.status(200).json({
      success: true,
      error: false,
      data: rows.map((r) => ({
        id: r._id,
        selectedFields: r.selectedFields || [],
        selectedPlatforms: (r.selectedPlatforms || []).map((p) => ({
          platformKey: p.platformKey,
          platformName: p.platformName,
          selectedFieldsCount: Array.isArray(p.selectedFields) ? p.selectedFields.length : 0,
        })),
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

    const linkPlatforms = Array.isArray(link.selectedPlatforms) ? link.selectedPlatforms : [];
    const hasWebsitePlatform = linkPlatforms.some((p) => p.platformKey === 'website_hosting');
    const [settings, credentials, dbCats, hostingRows, partnerRows] = await Promise.all([
      AdminSettings.getSettings(),
      linkPlatforms.length > 0
        ? ClientCredential.find({ customerId: client._id }).sort({ updatedAt: -1 }).lean()
        : Promise.resolve([]),
      link.selectedFields.includes('category')
        ? SetupOption.find({ type: 'business_category' }).sort({ name: 1 }).select('name').lean()
        : Promise.resolve([]),
      hasWebsitePlatform
        ? SetupOption.find({ type: 'hosting_provider' }).sort({ name: 1 }).select('name').lean()
        : Promise.resolve([]),
      hasWebsitePlatform
        ? SetupOption.find({ type: 'domain_partner' }).sort({ name: 1 }).select('name').lean()
        : Promise.resolve([]),
    ]);

    const currentValues = pickAllowedProfileFields(client.setupBusinessProfile, link.selectedFields);
    const categoryOptions = link.selectedFields.includes('category')
      ? dbCats.length ? dbCats.map((c) => c.name) : DEFAULT_CATEGORIES
      : [];
    const hostingOptions = hostingRows.length ? hostingRows.map((r) => r.name) : DEFAULT_HOSTING_PROVIDERS;
    const domainPartnerOptions = Array.from(
      new Set([...DEFAULT_DOMAIN_PARTNERS, ...partnerRows.map((r) => r.name)])
    );

    const selectedPlatforms = linkPlatforms.map((entry) => {
      const matched = findMatchingCredential(credentials, entry);
      return {
        platformKey: entry.platformKey,
        platformName: entry.platformName,
        selectedFields: entry.selectedFields || [],
        prefillContext: entry.prefillContext || {},
        currentValues: buildCurrentPlatformValues(matched, entry.prefillContext, entry.selectedFields || []),
        passwordFlags: {
          hasPassword: Boolean(matched?.encryptedPassword),
          hasHostingPassword: Boolean(matched?.encryptedHostingPassword),
        },
      };
    });

    return res.status(200).json({
      success: true,
      error: false,
      data: {
        alreadySubmitted: false,
        clientName: client.businessName || client.name || 'Client',
        selectedFields: link.selectedFields,
        selectedPlatforms,
        currentValues,
        categoryOptions,
        hostingOptions,
        domainPartnerOptions,
        fieldLabels: settings?.businessProfileFieldLabels || {},
        platformFieldLabels: settings?.platformFieldLabels || {},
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
    const incomingPlatformValues =
      req.body?.platformValues && typeof req.body.platformValues === 'object' ? req.body.platformValues : {};

    const client = await userModel.findById(link.customerId).select('_id setupBusinessProfile').lean();
    if (!client) {
      return res.status(404).json({ success: false, error: true, message: 'Client record not found' });
    }

    const existingProfile =
      client.setupBusinessProfile && typeof client.setupBusinessProfile === 'object'
        ? client.setupBusinessProfile
        : {};
    const mergedProfile = { ...existingProfile, ...incoming };

    const linkPlatforms = Array.isArray(link.selectedPlatforms) ? link.selectedPlatforms : [];
    const existingCreds =
      linkPlatforms.length > 0
        ? await ClientCredential.find({ customerId: client._id }).sort({ updatedAt: -1 }).lean()
        : [];

    let platformTotalCount = 0;
    let platformFilledCount = 0;
    const savedPlatformNames = [];
    const updatedLinkPlatforms = [];

    for (const entry of linkPlatforms) {
      const pFields = Array.isArray(entry.selectedFields) ? entry.selectedFields : [];
      platformTotalCount += pFields.length;

      const rawVals =
        incomingPlatformValues[entry.platformKey] && typeof incomingPlatformValues[entry.platformKey] === 'object'
          ? incomingPlatformValues[entry.platformKey]
          : {};
      const existingCred = findMatchingCredential(existingCreds, entry);

      const hasAnyNewInput = pFields.some((fk) => String(rawVals[fk] ?? '').trim() !== '');

      const ctx = entry.prefillContext && typeof entry.prefillContext === 'object' ? entry.prefillContext : {};
      let username = existingCred ? String(existingCred.username || '') : String(ctx.username || '');
      let url = existingCred ? String(existingCred.url || '') : String(ctx.loginUrl || '');
      let note = existingCred ? String(existingCred.note || '') : String(ctx.note || '');
      let extraNote = existingCred ? String(existingCred.extraNote || '') : String(ctx.extraNote || '');
      let encryptedPassword = existingCred ? String(existingCred.encryptedPassword || '') : '';
      let encryptedHostingPassword = existingCred ? String(existingCred.encryptedHostingPassword || '') : '';
      const setupData =
        existingCred?.setupData && typeof existingCred.setupData === 'object' ? { ...existingCred.setupData } : {};

      if (!existingCred) {
        Object.entries(ctx).forEach(([k, v]) => {
          if (k !== 'loginUrl' && k !== 'username' && k !== 'note' && k !== 'extraNote' && String(v || '').trim()) {
            setupData[k] = String(v).trim();
          }
        });
      }

      pFields.forEach((fk) => {
        if (!(fk in rawVals)) return;
        const val = String(rawVals[fk] ?? '').trim();
        if (fk === 'cred.username') {
          username = val;
        } else if (fk === 'cred.loginUrl') {
          url = val;
        } else if (fk === 'cred.note') {
          note = val;
        } else if (fk === 'cred.extraNote') {
          extraNote = val;
        } else if (fk === 'cred.password') {
          if (val) encryptedPassword = encryptSecret(val);
        } else if (fk === 'setup.hostingPassword') {
          if (val) encryptedHostingPassword = encryptSecret(val);
        } else {
          const match = fk.match(SETUP_KEY_RE);
          if (match) setupData[match[1]] = val;
        }
      });

      if (entry.platformKey === 'website_hosting') {
        if (setupData.domainPartnerChoice === 'Other' && setupData.domainPartnerCustom) {
          setupData.domainPartner = String(setupData.domainPartnerCustom).trim();
        } else if (setupData.domainPartnerChoice && setupData.domainPartnerChoice !== 'Other') {
          setupData.domainPartner = String(setupData.domainPartnerChoice).trim();
        }
        if (setupData.domainOwnership === 'agency') {
          username = '';
          encryptedPassword = '';
          url = '';
          note = '';
          delete setupData.domainPartnerChoice;
          delete setupData.domainPartnerCustom;
          delete setupData.domainEmail;
        } else if (
          setupData.domainPartner &&
          NO_USERNAME_PARTNERS.has(String(setupData.domainPartner).toLowerCase()) &&
          !username &&
          setupData.domainEmail
        ) {
          username = String(setupData.domainEmail).trim();
        }
        if (setupData.hostingOwnership === 'agency') {
          setupData.hostingUsername = '';
          encryptedHostingPassword = '';
        }
      }
      delete setupData.hostingPassword;

      let credIdForEntry = existingCred?._id || entry.credentialId || null;
      if (hasAnyNewInput || existingCred) {
        if (existingCred) {
          await ClientCredential.updateOne(
            { _id: existingCred._id, customerId: client._id },
            {
              $set: {
                username,
                encryptedPassword,
                encryptedHostingPassword,
                url,
                note,
                extraNote,
                setupData,
              },
            }
          );
        } else {
          const createdCred = await ClientCredential.create({
            customerId: client._id,
            platform: entry.platformName,
            platformKey: entry.platformKey,
            username,
            encryptedPassword,
            encryptedHostingPassword,
            url,
            note,
            extraNote,
            setupData,
          });
          credIdForEntry = createdCred._id;
        }
        savedPlatformNames.push(entry.platformName);
        syncPlatformValuesToBusinessProfile(mergedProfile, entry.platformKey, setupData);
      }

      platformFilledCount += pFields.filter((fk) => {
        if (fk === 'cred.username') return Boolean(String(username || '').trim());
        if (fk === 'cred.password') return Boolean(encryptedPassword);
        if (fk === 'cred.loginUrl') return Boolean(String(url || '').trim());
        if (fk === 'cred.note') return Boolean(String(note || '').trim());
        if (fk === 'cred.extraNote') return Boolean(String(extraNote || '').trim());
        if (fk === 'setup.hostingPassword') return Boolean(encryptedHostingPassword);
        const match = fk.match(SETUP_KEY_RE);
        if (match) return Boolean(String(setupData[match[1]] || '').trim());
        return false;
      }).length;

      updatedLinkPlatforms.push({
        ...entry,
        credentialId: credIdForEntry,
      });
    }

    await userModel.updateOne(
      { _id: client._id },
      { $set: { setupBusinessProfile: mergedProfile } }
    );

    const profileTotalCount = link.selectedFields.length;
    const profileFilledCount = link.selectedFields.filter(
      (k) => String(mergedProfile[k] || '').trim() !== ''
    ).length;

    const totalCount = profileTotalCount + platformTotalCount;
    const filledCount = profileFilledCount + platformFilledCount;
    const pendingCount = Math.max(0, totalCount - filledCount);
    const allCompleted = totalCount > 0 && pendingCount === 0;

    const linkSet = {};
    if (linkPlatforms.length > 0) {
      linkSet.selectedPlatforms = updatedLinkPlatforms;
    }
    if (allCompleted) {
      linkSet.status = 'submitted';
      linkSet.submittedAt = now;
    }
    if (Object.keys(linkSet).length > 0) {
      const linkUpdate = await BusinessProfileLink.updateOne(
        { _id: link._id, status: 'active' },
        { $set: linkSet }
      );
      if (allCompleted && Number(linkUpdate?.modifiedCount || 0) > 0) {
        await require('../../helpers/actionEvents')
          .clientFormLinkSubmitted(client, link, {
            originSurface: 'Client',
            platforms: savedPlatformNames,
          })
          .catch((err) => console.error('[action client.form_link_submitted]', err.message));
      }
    }

    const platformSummaryNote = savedPlatformNames.length > 0 ? ` + ${savedPlatformNames.join(', ')}` : '';
    try {
      await ClientWorkHistory.create({
        customerId: client._id,
        date: now.toISOString().slice(0, 10),
        summary: allCompleted
          ? `Client completed Form Link (${filledCount}/${totalCount} fields${platformSummaryNote})`
          : `Client saved partial Form Link (${filledCount}/${totalCount} fields${platformSummaryNote})`,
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
