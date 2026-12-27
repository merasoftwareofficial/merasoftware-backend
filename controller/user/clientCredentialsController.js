const { randomUUID } = require('crypto');
const userModel = require('../../models/userModel');
const CredentialPlatform = require('../../models/credentialPlatformModel');
const ClientCredential = require('../../models/clientCredentialModel');
const ClientWorkHistory = require('../../models/clientWorkHistoryModel');
const OfferReservation = require('../../models/offerReservationModel');
const SetupOption = require('../../models/setupOptionModel');
const OrderProduct = require('../../models/orderProductModel');
const Transaction = require('../../models/transactionModel');
const UploadSubmission = require('../../models/uploadSubmissionModel');
const { encryptSecret, decryptSecret } = require('../../helpers/credentialCrypto');
const { enqueueWhatsApp, normalizePhone } = require('../../helpers/whatsappQueue');
const { sendSystemMail } = require('../../helpers/emailController');
const { compose } = require('../../helpers/emailMarkup');

const DEFAULT_PLATFORMS = [
  'Instagram',
  'Facebook',
  'Google / Gmail',
  'YouTube',
  'Website / WordPress',
  'Hosting / cPanel',
  'Domain Registrar',
];

const DEFAULT_SETUP_OPTIONS = {
  business_category: [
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
  ],
  hosting_provider: [
    'Vercel',
    'Render',
    'Hostinger',
    'cPanel',
    'DigitalOcean',
    'AWS',
    'Cloudflare Pages',
    'Netlify',
  ],
  domain_partner: [
    'GoDaddy',
    'Hostinger',
    'Namecheap',
    'BigRock',
    'Cloudflare',
    'Google Domains / Squarespace',
  ],
};

function requireAdmin(req, res) {
  if (req.userRole !== 'admin') {
    res.status(403).json({ message: 'Forbidden', error: true, success: false });
    return false;
  }
  return true;
}

async function ensureClient(customerId, res) {
  const client = await userModel
    .findOne({ _id: customerId, roles: 'customer' })
    .select('_id name email phone')
    .lean();
  if (!client) {
    res.status(404).json({ message: 'Client not found', error: true, success: false });
    return null;
  }
  return client;
}

function sanitizeSetupData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  Object.entries(raw).forEach(([key, val]) => {
    const k = String(key || '').trim();
    if (!k) return;
    clean[k] = String(val ?? '').trim();
  });
  return clean;
}

function hasAnySetupValue(setupData) {
  return Object.values(setupData || {}).some((val) => String(val || '').trim().length > 0);
}

function parseCredentialPayload(body = {}) {
  const platform = String(body?.platform || '').trim();
  const platformKey = String(body?.platformKey || '').trim();
  const username = String(body?.username || '').trim();
  const password = String(body?.password || '').trim();
  const url = String(body?.url || '').trim();
  const note = String(body?.note || '').trim();
  const extraNote = String(body?.extraNote || '').trim();
  const hostingPassword = String(body?.hostingPassword ?? body?.setupData?.hostingPassword ?? '').trim();
  const setupData = sanitizeSetupData(body?.setupData);
  delete setupData.hostingPassword;

  if (!platform) {
    return { error: 'Platform is required' };
  }
  if (!username && !password && !hostingPassword && !extraNote && !hasAnySetupValue(setupData)) {
    return { error: 'Please enter login credentials or setup details' };
  }

  return {
    data: {
      platform,
      platformKey,
      username,
      encryptedPassword: password ? encryptSecret(password) : '',
      encryptedHostingPassword: hostingPassword ? encryptSecret(hostingPassword) : '',
      url,
      note,
      extraNote,
      setupData,
    },
  };
}

function toCredentialDto(doc) {
  const cleanSetup = doc.setupData && typeof doc.setupData === 'object' ? { ...doc.setupData } : {};
  const decryptedHosting = doc.encryptedHostingPassword ? decryptSecret(doc.encryptedHostingPassword) : '';
  if (decryptedHosting) {
    cleanSetup.hostingPassword = decryptedHosting;
  }
  return {
    id: String(doc._id),
    platform: doc.platform,
    platformKey: doc.platformKey || '',
    username: doc.username || '',
    password: doc.encryptedPassword ? decryptSecret(doc.encryptedPassword) : '',
    url: doc.url || '',
    note: doc.note || '',
    extraNote: doc.extraNote || '',
    setupData: cleanSetup,
    updatedAt: doc.updatedAt,
  };
}

function toHistoryDto(doc) {
  return {
    id: String(doc._id),
    date: doc.date,
    summary: doc.summary,
    createdAt: doc.createdAt,
  };
}

async function ensureDefaultPlatformsSeeded() {
  const count = await CredentialPlatform.countDocuments();
  if (count > 0) return;
  const ops = DEFAULT_PLATFORMS.map((name) => ({
    updateOne: {
      filter: { normalizedName: name.toLowerCase() },
      update: {
        $setOnInsert: {
          name,
          normalizedName: name.toLowerCase(),
          isDefault: true,
        },
      },
      upsert: true,
    },
  }));
  await CredentialPlatform.bulkWrite(ops);
}

// ── Platforms ────────────────────────────────────────────────────────────────

async function listPlatforms(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    await ensureDefaultPlatformsSeeded();
    const rows = await CredentialPlatform.find().sort({ isDefault: -1, name: 1 }).lean();
    return res.status(200).json({
      success: true,
      error: false,
      data: rows.map((r) => ({ id: String(r._id), name: r.name, isDefault: Boolean(r.isDefault) })),
    });
  } catch (error) {
    console.error('Error listing credential platforms:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function createPlatform(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, error: true, message: 'Platform name is required' });
    }
    const normalizedName = name.toLowerCase();
    const existing = await CredentialPlatform.findOne({ normalizedName }).lean();
    if (existing) {
      return res.status(200).json({
        success: true,
        error: false,
        duplicate: true,
        data: { id: String(existing._id), name: existing.name, isDefault: Boolean(existing.isDefault) },
      });
    }
    const created = await CredentialPlatform.create({
      name,
      normalizedName,
      isDefault: false,
      createdBy: req.userId || null,
    });
    return res.status(201).json({
      success: true,
      error: false,
      data: { id: String(created._id), name: created.name, isDefault: false },
    });
  } catch (error) {
    console.error('Error creating credential platform:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function renamePlatform(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const { id } = req.params;
    const newName = String(req.body?.name || '').trim();
    if (!newName) {
      return res.status(400).json({ success: false, error: true, message: 'Platform name is required' });
    }
    const target = await CredentialPlatform.findById(id);
    if (!target) {
      return res.status(404).json({ success: false, error: true, message: 'Platform not found' });
    }
    const normalizedName = newName.toLowerCase();
    const conflict = await CredentialPlatform.findOne({
      _id: { $ne: target._id },
      normalizedName,
    }).lean();
    if (conflict) {
      return res.status(409).json({ success: false, error: true, message: `"${conflict.name}" already exists` });
    }
    const oldName = target.name;
    target.name = newName;
    target.normalizedName = normalizedName;
    await target.save();

    if (oldName !== newName) {
      await ClientCredential.updateMany({ platform: oldName }, { $set: { platform: newName } });
    }

    return res.status(200).json({
      success: true,
      error: false,
      data: { id: String(target._id), name: target.name, oldName },
    });
  } catch (error) {
    console.error('Error renaming credential platform:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

// ── Client Vault Credentials ─────────────────────────────────────────────────

async function listClientCredentials(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const rows = await ClientCredential.find({ customerId: client._id })
      .sort({ updatedAt: -1 })
      .lean();
    return res.status(200).json({
      success: true,
      error: false,
      data: rows.map(toCredentialDto),
    });
  } catch (error) {
    console.error('Error listing client credentials:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function createClientCredential(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const parsed = parseCredentialPayload(req.body);
    if (parsed.error) {
      return res.status(400).json({
        success: false,
        error: true,
        message: parsed.error,
      });
    }

    const created = await ClientCredential.create({
      customerId: client._id,
      ...parsed.data,
      updatedBy: req.userId || null,
    });

    return res.status(201).json({
      success: true,
      error: false,
      data: toCredentialDto(created),
    });
  } catch (error) {
    console.error('Error creating client credential:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function updateClientCredential(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const { credentialId } = req.params;
    const parsed = parseCredentialPayload(req.body);
    if (parsed.error) {
      return res.status(400).json({
        success: false,
        error: true,
        message: parsed.error,
      });
    }

    const updated = await ClientCredential.findOneAndUpdate(
      { _id: credentialId, customerId: client._id },
      {
        $set: {
          ...parsed.data,
          updatedBy: req.userId || null,
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ success: false, error: true, message: 'Credential not found' });
    }

    return res.status(200).json({
      success: true,
      error: false,
      data: toCredentialDto(updated),
    });
  } catch (error) {
    console.error('Error updating client credential:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function deleteClientCredential(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const deleted = await ClientCredential.findOneAndDelete({
      _id: req.params.credentialId,
      customerId: client._id,
    });
    if (!deleted) {
      return res.status(404).json({ success: false, error: true, message: 'Credential not found' });
    }
    return res.status(200).json({ success: true, error: false, message: 'Credential deleted' });
  } catch (error) {
    console.error('Error deleting client credential:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function sendClientCredentials(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const channel = ['whatsapp', 'email', 'both'].includes(req.body?.channel)
      ? req.body.channel
      : 'whatsapp';
    const message = String(req.body?.message || '').trim();
    const subject = String(req.body?.subject || '').trim() || 'Your Account Credentials';

    if (!message) {
      return res.status(400).json({ success: false, error: true, message: 'Message text is required' });
    }

    const wantWhatsApp = channel === 'whatsapp' || channel === 'both';
    const wantEmail = channel === 'email' || channel === 'both';

    if (wantWhatsApp && !client.phone && channel === 'whatsapp') {
      return res.status(400).json({ success: false, error: true, message: 'Client phone number not available' });
    }
    if (wantEmail && !client.email && channel === 'email') {
      return res.status(400).json({ success: false, error: true, message: 'Client email not available' });
    }
    if (channel === 'both' && !client.phone && !client.email) {
      return res.status(400).json({ success: false, error: true, message: 'Client phone and email are both missing' });
    }

    const results = { whatsapp: null, email: null };
    const normalizedPhone = client.phone ? normalizePhone(client.phone) : null;

    if (wantWhatsApp && channel === 'whatsapp' && !normalizedPhone) {
      return res.status(400).json({
        success: false,
        error: true,
        message: 'The saved phone number is not a valid mobile number.',
      });
    }

    if (wantWhatsApp && client.phone) {
      const q = await enqueueWhatsApp({
        to: normalizedPhone,
        skipReason: normalizedPhone ? undefined : 'The saved phone number is not a valid mobile number.',
        text: message,
        source: 'manual',
        application: 'portal',
        event: 'reminder.automated',
      });
      results.whatsapp = q?.status === 'skipped' ? 'skipped' : q ? 'queued' : 'skipped';
    }

    if (wantEmail && client.email) {
      const dedupeKey = `admin-cred:${client._id}:${randomUUID()}`;
      results.email = await sendSystemMail(
        'reminder.automated',
        {
          to: client.email,
          subject,
          html: compose(message),
          text: message,
        },
        dedupeKey,
        'admin-credentials',
        { channel: 'email' }
      );
    }

    try {
      await ClientWorkHistory.create({
        customerId: client._id,
        date: new Date().toISOString().slice(0, 10),
        summary: `Sent ${subject} via ${channel.toUpperCase()}`,
        createdBy: req.userId || null,
      });
    } catch {
      // Activity logging must never block credential dispatch
    }

    return res.status(200).json({
      success: true,
      error: false,
      message: 'Credentials message dispatched',
      data: results,
    });
  } catch (error) {
    console.error('Error sending client credentials:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

// ── Client Work History ──────────────────────────────────────────────────────

async function listClientWorkHistory(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const [orders, transactions, uploads, userDoc, credentials, manualLogs, offerReservations] = await Promise.all([
      OrderProduct.find({ userId: client._id, orderVisibility: { $ne: 'deleted' } })
        .populate('productId', 'serviceName productName')
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      Transaction.find({
        userId: client._id,
        status: 'completed',
        paymentMethod: { $nin: ['demo', 'allocation'] },
      })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      UploadSubmission.find({ ownerId: client._id, status: 'succeeded' })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      userModel.findById(client._id).select('documents').lean(),
      ClientCredential.find({ customerId: client._id })
        .sort({ updatedAt: -1 })
        .limit(30)
        .lean(),
      ClientWorkHistory.find({ customerId: client._id })
        .sort({ date: -1, createdAt: -1 })
        .limit(30)
        .lean(),
      OfferReservation.find({ userId: client._id })
        .select('_id offerSlug offerSnapshot.title reservedPrice reservedAt')
        .sort({ reservedAt: -1 })
        .limit(30)
        .lean(),
    ]);

    const timeline = [];
    const toIsoDate = (dt) => {
      const parsed = dt ? new Date(dt) : null;
      return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : '';
    };
    const toTs = (dt) => {
      const parsed = dt ? new Date(dt) : null;
      return parsed && !Number.isNaN(parsed.getTime()) ? parsed.getTime() : 0;
    };

    orders.forEach((order) => {
      const label =
        order.title ||
        order.productId?.serviceName ||
        order.productId?.productName ||
        'Project / Plan';
      const isPlan = Boolean(order.planStatus || order.servicePlanStatus || order.isPlan);
      const kind = isPlan ? 'Plan' : 'Project';
      timeline.push({
        id: `order_start_${order._id}`,
        date: toIsoDate(order.createdAt),
        timestamp: toTs(order.createdAt),
        category: kind,
        summary: `Started ${kind}: ${label}`,
        targetTab: 'projects',
        targetId: String(order._id),
        isPlan,
      });

      if (order.orderVisibility === 'completed' || Number(order.projectProgress) >= 100) {
        const doneAt = order.updatedAt || order.createdAt;
        timeline.push({
          id: `order_done_${order._id}`,
          date: toIsoDate(doneAt),
          timestamp: toTs(doneAt),
          category: kind,
          summary: `Completed ${kind}: ${label}`,
          targetTab: 'projects',
          targetId: String(order._id),
          isPlan,
        });
      }
    });

    transactions.forEach((tx) => {
      const amountText = Number(tx.amount || 0).toLocaleString('en-IN');
      const desc = tx.description ? ` — ${tx.description}` : '';
      timeline.push({
        id: `tx_${tx._id}`,
        date: toIsoDate(tx.createdAt),
        timestamp: toTs(tx.createdAt),
        category: 'Payment',
        summary: `Payment ₹${amountText}${desc}`,
        targetTab: 'payments',
      });
    });

    uploads.forEach((up) => {
      const count = Number(up.completedFiles || up.totalFiles || 0);
      timeline.push({
        id: `upload_${up._id}`,
        date: toIsoDate(up.createdAt),
        timestamp: toTs(up.createdAt),
        category: 'Upload',
        summary: `Client uploaded ${count} file${count === 1 ? '' : 's'}`,
        targetTab: up.orderId ? 'projects' : null,
        targetId: up.orderId ? String(up.orderId) : null,
      });
    });

    (userDoc?.documents || []).forEach((doc, idx) => {
      const docTime = doc.createdAt || doc.uploadedAt || doc.sentAt;
      const docType = doc.type ? `${doc.type}: ` : '';
      timeline.push({
        id: `doc_${doc._id || idx}`,
        date: toIsoDate(docTime),
        timestamp: toTs(docTime),
        category: 'Document',
        summary: `Sent ${docType}${doc.name || 'Document'}`,
        targetTab: 'documents',
      });
    });

    credentials.forEach((cred) => {
      const hasLogin = Boolean(
        cred.username ||
        cred.encryptedPassword ||
        cred.encryptedHostingPassword ||
        cred.setupData?.hostingUsername
      );
      const hasSetup = cred.setupData && Object.values(cred.setupData).some((v) => String(v || '').trim());
      const detail = hasLogin && hasSetup ? 'Login & Setup' : hasLogin ? 'Login' : 'Setup';
      const ts = cred.updatedAt || cred.createdAt;
      timeline.push({
        id: `cred_${cred._id}`,
        date: toIsoDate(ts),
        timestamp: toTs(ts),
        category: 'Setup',
        summary: `Saved ${cred.platform} (${detail})`,
        targetTab: null,
      });
    });

    manualLogs.forEach((entry) => {
      const ts = entry.createdAt || (entry.date ? `${entry.date}T00:00:00Z` : null);
      timeline.push({
        id: `log_${entry._id}`,
        date: entry.date || toIsoDate(entry.createdAt),
        timestamp: toTs(ts),
        category: entry.summary?.startsWith('Sent ') ? 'Setup' : 'Note',
        summary: entry.summary,
        targetTab: null,
      });
    });

    offerReservations.forEach((resRow) => {
      const title = resRow.offerSnapshot?.title || resRow.offerSlug || 'Offer';
      const priceText = Number(resRow.reservedPrice || 0).toLocaleString('en-IN');
      timeline.push({
        id: `offer_${resRow._id}`,
        date: toIsoDate(resRow.reservedAt),
        timestamp: toTs(resRow.reservedAt),
        category: 'Offer',
        summary: `Reserved offer: ${title} (₹${priceText})`,
        targetTab: null,
      });
    });

    timeline.sort((a, b) => b.timestamp - a.timestamp);

    return res.status(200).json({
      success: true,
      error: false,
      data: timeline,
    });
  } catch (error) {
    console.error('Error listing client work history:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function createClientWorkHistory(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const date = String(req.body?.date || '').trim() || new Date().toISOString().slice(0, 10);
    const summary = String(req.body?.summary || '').trim();
    if (!summary) {
      return res.status(400).json({ success: false, error: true, message: 'Summary is required' });
    }

    const created = await ClientWorkHistory.create({
      customerId: client._id,
      date,
      summary,
      createdBy: req.userId || null,
    });

    return res.status(201).json({
      success: true,
      error: false,
      data: toHistoryDto(created),
    });
  } catch (error) {
    console.error('Error creating client work history:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function updateClientWorkHistory(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const summary = String(req.body?.summary || '').trim();
    const date = req.body?.date ? String(req.body.date).trim() : undefined;
    if (!summary) {
      return res.status(400).json({ success: false, error: true, message: 'Summary is required' });
    }

    const patch = { summary };
    if (date) patch.date = date;

    const updated = await ClientWorkHistory.findOneAndUpdate(
      { _id: req.params.entryId, customerId: client._id },
      { $set: patch },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, error: true, message: 'Entry not found' });
    }

    return res.status(200).json({
      success: true,
      error: false,
      data: toHistoryDto(updated),
    });
  } catch (error) {
    console.error('Error updating client work history:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function deleteClientWorkHistory(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await ensureClient(req.params.customerId, res);
    if (!client) return;

    const deleted = await ClientWorkHistory.findOneAndDelete({
      _id: req.params.entryId,
      customerId: client._id,
    });
    if (!deleted) {
      return res.status(404).json({ success: false, error: true, message: 'Entry not found' });
    }
    return res.status(200).json({ success: true, error: false, message: 'Entry deleted' });
  } catch (error) {
    console.error('Error deleting client work history:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

// ── Client Business Profile (Shared Setup Details) ───────────────────────────

async function getClientBusinessProfile(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const client = await userModel
      .findOne({ _id: req.params.customerId, roles: 'customer' })
      .select('_id setupBusinessProfile')
      .lean();
    if (!client) {
      return res.status(404).json({ success: false, error: true, message: 'Client not found' });
    }
    return res.status(200).json({
      success: true,
      error: false,
      data: client.setupBusinessProfile && typeof client.setupBusinessProfile === 'object' ? client.setupBusinessProfile : {},
    });
  } catch (error) {
    console.error('Error loading client business profile:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function updateClientBusinessProfile(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const profile = sanitizeSetupData(req.body?.profile ?? req.body);
    const updated = await userModel
      .findOneAndUpdate(
        { _id: req.params.customerId, roles: 'customer' },
        { $set: { setupBusinessProfile: profile } },
        { new: true }
      )
      .select('_id setupBusinessProfile')
      .lean();
    if (!updated) {
      return res.status(404).json({ success: false, error: true, message: 'Client not found' });
    }
    return res.status(200).json({
      success: true,
      error: false,
      data: updated.setupBusinessProfile || {},
    });
  } catch (error) {
    console.error('Error updating client business profile:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

// ── Database-Backed Setup Options (Categories, Hosting, Domain Partners) ──────

async function ensureDefaultSetupOptionsSeeded() {
  const count = await SetupOption.countDocuments();
  if (count > 0) return;
  const ops = [];
  Object.entries(DEFAULT_SETUP_OPTIONS).forEach(([type, names]) => {
    names.forEach((name) => {
      ops.push({
        updateOne: {
          filter: { type, normalizedName: name.toLowerCase() },
          update: {
            $setOnInsert: {
              type,
              name,
              normalizedName: name.toLowerCase(),
              isDefault: true,
            },
          },
          upsert: true,
        },
      });
    });
  });
  if (ops.length > 0) {
    await SetupOption.bulkWrite(ops);
  }
}

async function listSetupOptions(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    await ensureDefaultSetupOptionsSeeded();
    const filter = req.query?.type ? { type: String(req.query.type).trim() } : {};
    const rows = await SetupOption.find(filter).sort({ isDefault: -1, name: 1 }).lean();
    const grouped = {
      business_category: [],
      hosting_provider: [],
      domain_partner: [],
    };
    rows.forEach((row) => {
      if (grouped[row.type]) {
        grouped[row.type].push(row.name);
      }
    });
    return res.status(200).json({
      success: true,
      error: false,
      data: grouped,
    });
  } catch (error) {
    console.error('Error listing setup options:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

async function createSetupOption(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const type = String(req.body?.type || '').trim();
    const name = String(req.body?.name || '').trim();
    if (!DEFAULT_SETUP_OPTIONS[type]) {
      return res.status(400).json({ success: false, error: true, message: 'Invalid option type' });
    }
    if (!name) {
      return res.status(400).json({ success: false, error: true, message: 'Option name is required' });
    }
    const normalizedName = name.toLowerCase();
    const existing = await SetupOption.findOne({ type, normalizedName }).lean();
    if (existing) {
      return res.status(200).json({
        success: true,
        error: false,
        duplicate: true,
        data: { id: String(existing._id), type: existing.type, name: existing.name },
      });
    }
    const created = await SetupOption.create({
      type,
      name,
      normalizedName,
      isDefault: false,
      createdBy: req.userId || null,
    });
    return res.status(201).json({
      success: true,
      error: false,
      data: { id: String(created._id), type: created.type, name: created.name },
    });
  } catch (error) {
    console.error('Error creating setup option:', error);
    return res.status(500).json({ success: false, error: true, message: error.message });
  }
}

module.exports = {
  listPlatforms,
  createPlatform,
  renamePlatform,
  listSetupOptions,
  createSetupOption,
  listClientCredentials,
  createClientCredential,
  updateClientCredential,
  deleteClientCredential,
  sendClientCredentials,
  getClientBusinessProfile,
  updateClientBusinessProfile,
  listClientWorkHistory,
  createClientWorkHistory,
  updateClientWorkHistory,
  deleteClientWorkHistory,
};
