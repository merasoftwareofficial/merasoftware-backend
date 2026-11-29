const express = require('express');
const mongoose = require('mongoose');
const authToken = require('../middleware/authToken');
const User = require('../models/userModel');
const PaymentRejectionReason = require('../models/paymentRejectionReasonModel');

const router = express.Router();

router.use(authToken);
router.use(async (req, res, next) => {
  try {
    const user = await User.findById(req.userId).select('roles isGuest isActive deletedAt').lean();
    if (!user || !user.roles?.includes('admin') || user.isGuest || user.isActive === false || user.deletedAt) {
      return res.status(403).json({ success: false, error: true, message: 'Admin access required' });
    }
    return next();
  } catch (error) {
    return res.status(500).json({ success: false, error: true, message: error.message || 'Authorization failed' });
  }
});

router.get('/', async (_req, res) => {
  try {
    const rows = await PaymentRejectionReason.find({})
      .select('_id name text updatedAt')
      .sort({ name: 1 })
      .lean();
    return res.json({ success: true, error: false, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, error: true, message: error.message || 'Failed to load saved reasons' });
  }
});

router.post('/', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: true, message: 'Name is required (1–100 characters)' });
    }
    if (!text || text.length > 1000) {
      return res.status(400).json({ success: false, error: true, message: 'Reason text is required (1–1000 characters)' });
    }
    const nameKey = name.toLowerCase();
    const created = await PaymentRejectionReason.create({
      name,
      nameKey,
      text,
      createdBy: req.userId,
      updatedBy: req.userId,
    });
    return res.status(201).json({
      success: true,
      error: false,
      data: { _id: created._id, name: created.name, text: created.text, updatedAt: created.updatedAt },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, error: true, message: 'A saved reason with this name already exists' });
    }
    return res.status(500).json({ success: false, error: true, message: error.message || 'Failed to save reason' });
  }
});

router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: true, message: 'Invalid reason ID' });
    }
    const name = String(req.body?.name || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: true, message: 'Name is required (1–100 characters)' });
    }
    if (!text || text.length > 1000) {
      return res.status(400).json({ success: false, error: true, message: 'Reason text is required (1–1000 characters)' });
    }
    const updated = await PaymentRejectionReason.findByIdAndUpdate(
      req.params.id,
      { $set: { name, nameKey: name.toLowerCase(), text, updatedBy: req.userId } },
      { new: true, runValidators: true },
    ).select('_id name text updatedAt').lean();
    if (!updated) {
      return res.status(404).json({ success: false, error: true, message: 'Saved reason not found' });
    }
    return res.json({ success: true, error: false, data: updated });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, error: true, message: 'A saved reason with this name already exists' });
    }
    return res.status(500).json({ success: false, error: true, message: error.message || 'Failed to update reason' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: true, message: 'Invalid reason ID' });
    }
    const deleted = await PaymentRejectionReason.findByIdAndDelete(req.params.id).lean();
    if (!deleted) {
      return res.status(404).json({ success: false, error: true, message: 'Saved reason not found' });
    }
    return res.json({ success: true, error: false, data: { deleted: String(deleted._id) } });
  } catch (error) {
    return res.status(500).json({ success: false, error: true, message: error.message || 'Failed to delete reason' });
  }
});

module.exports = router;
