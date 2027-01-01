const SoftwareLicense = require('../../models/softwareLicenseModel');
const { generateLicenseKey, signLicenseProof } = require('../../helpers/softwareLicenseSigning');

function requireAdmin(req, res) {
  if (req.userRole !== 'admin') {
    res.status(403).json({
      message: 'Admin access required.',
      error: true,
      success: false,
    });
    return false;
  }
  return true;
}

async function listLicenses(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const filter = {};
    if (req.query.status && ['unused', 'active', 'revoked'].includes(req.query.status)) {
      filter.status = req.query.status;
    }
    const items = await SoftwareLicense.find(filter)
      .sort({ createdAt: -1 })
      .lean();
    res.json({ success: true, error: false, data: items });
  } catch (err) {
    console.error('listLicenses error:', err);
    res.status(500).json({ message: err.message || 'Failed to load licenses.', error: true, success: false });
  }
}

async function createLicenses(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const count = Math.min(Math.max(parseInt(req.body?.count, 10) || 1, 1), 25);
    const customerLabel = String(req.body?.customerLabel || '').trim();
    const notes = String(req.body?.notes || '').trim();
    const product = String(req.body?.product || 'schedule-run-full').trim() || 'schedule-run-full';

    const created = [];
    for (let i = 0; i < count; i += 1) {
      let key = '';
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = generateLicenseKey('SR');
        const exists = await SoftwareLicense.exists({ licenseKey: candidate });
        if (!exists) {
          key = candidate;
          break;
        }
      }
      if (!key) throw new Error('Could not generate a unique license key.');

      const doc = await SoftwareLicense.create({
        licenseKey: key,
        product,
        customerLabel,
        notes,
        status: 'unused',
        createdBy: req.userId || null,
      });
      created.push(doc.toObject());
    }

    res.status(201).json({
      success: true,
      error: false,
      message: created.length === 1 ? 'License key created.' : `${created.length} license keys created.`,
      data: created,
    });
  } catch (err) {
    console.error('createLicenses error:', err);
    res.status(500).json({ message: err.message || 'Failed to create license key.', error: true, success: false });
  }
}

async function resetLicense(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const updated = await SoftwareLicense.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          status: 'unused',
          activatedMachineId: '',
          activatedAt: null,
          lastVerifiedAt: null,
        },
      },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ message: 'License key not found.', error: true, success: false });
    }
    res.json({ success: true, error: false, message: 'License key reset for new PC.', data: updated });
  } catch (err) {
    console.error('resetLicense error:', err);
    res.status(500).json({ message: err.message || 'Failed to reset license key.', error: true, success: false });
  }
}

async function revokeLicense(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const updated = await SoftwareLicense.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'revoked' } },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ message: 'License key not found.', error: true, success: false });
    }
    res.json({ success: true, error: false, message: 'License key revoked.', data: updated });
  } catch (err) {
    console.error('revokeLicense error:', err);
    res.status(500).json({ message: err.message || 'Failed to revoke license key.', error: true, success: false });
  }
}

async function deleteLicense(req, res) {
  try {
    if (!requireAdmin(req, res)) return;
    const removed = await SoftwareLicense.findByIdAndDelete(req.params.id).lean();
    if (!removed) {
      return res.status(404).json({ message: 'License key not found.', error: true, success: false });
    }
    res.json({ success: true, error: false, message: 'License key deleted.' });
  } catch (err) {
    console.error('deleteLicense error:', err);
    res.status(500).json({ message: err.message || 'Failed to delete license key.', error: true, success: false });
  }
}

async function activateLicense(req, res) {
  try {
    const licenseKey = String(req.body?.licenseKey || '').trim().toUpperCase();
    const machineId = String(req.body?.machineId || '').trim().toUpperCase();
    const product = String(req.body?.product || 'schedule-run-full').trim() || 'schedule-run-full';

    if (!licenseKey || !machineId) {
      return res.status(400).json({
        success: false,
        error: true,
        message: 'License key and Machine ID are required.',
      });
    }

    const existing = await SoftwareLicense.findOne({ licenseKey, product });
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: true,
        message: 'Invalid license key.',
      });
    }

    if (existing.status === 'revoked') {
      return res.status(403).json({
        success: false,
        error: true,
        message: 'This license key has been revoked.',
      });
    }

    const now = new Date();
    let activeDoc = existing;

    if (existing.status === 'unused') {
      const bound = await SoftwareLicense.findOneAndUpdate(
        { _id: existing._id, status: 'unused' },
        {
          $set: {
            status: 'active',
            activatedMachineId: machineId,
            activatedAt: now,
            lastVerifiedAt: now,
          },
        },
        { new: true }
      );
      if (!bound) {
        return res.status(409).json({
          success: false,
          error: true,
          message: 'License key was just activated on another PC.',
        });
      }
      activeDoc = bound;
    } else if (existing.status === 'active') {
      if (existing.activatedMachineId !== machineId) {
        return res.status(403).json({
          success: false,
          error: true,
          message: 'License key is already activated on another PC.',
        });
      }
      activeDoc = await SoftwareLicense.findByIdAndUpdate(
        existing._id,
        { $set: { lastVerifiedAt: now } },
        { new: true }
      );
    }

    const proof = signLicenseProof({
      product: activeDoc.product,
      licenseKey: activeDoc.licenseKey,
      machineId: activeDoc.activatedMachineId,
      activatedAt: activeDoc.activatedAt || now,
    });

    res.json({
      success: true,
      error: false,
      message: 'License activated successfully.',
      proof,
    });
  } catch (err) {
    console.error('activateLicense error:', err);
    res.status(500).json({
      success: false,
      error: true,
      message: err.message || 'License activation failed.',
    });
  }
}

module.exports = {
  listLicenses,
  createLicenses,
  resetLicense,
  revokeLicense,
  deleteLicense,
  activateLicense,
};
