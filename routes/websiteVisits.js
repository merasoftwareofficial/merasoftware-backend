const express = require('express');
const authToken = require('../middleware/authToken');
const communicationAdmin = require('../middleware/communicationAdmin');
const websiteVisits = require('../helpers/websiteVisits');

const router = express.Router();

// Public website browser tracker endpoint (never cached, lightweight).
router.post('/collect', express.json({ limit: '32kb' }), async (req, res) => {
  try {
    const result = await websiteVisits.recordWebsiteVisit(req);
    return res.status(202).json({ success: true, data: result });
  } catch (error) {
    console.error('[websiteVisits collect]', error.message);
    return res.status(202).json({ success: true, data: { recorded: false } });
  }
});

// Lightweight 1-per-tab-session customer portal ping.
router.post('/portal-ping', authToken, async (req, res) => {
  try {
    const result = await websiteVisits.recordPortalClientPing(req);
    return res.status(202).json({ success: true, data: result });
  } catch (error) {
    console.error('[websiteVisits portal-ping]', error.message);
    return res.status(202).json({ success: true, data: { recorded: false } });
  }
});

// Admin-only report and controls.
router.get('/report', communicationAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const range = ['today', '7d', '30d'].includes(req.query.range) ? req.query.range : 'today';
    const includeStaff = req.query.includeStaff === '1';
    const staffBrowserMarked = req.cookies?.[websiteVisits.STAFF_COOKIE_NAME] === '1';
    const data = await websiteVisits.getReport({ range, includeStaff, staffBrowserMarked });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[websiteVisits report]', error.message);
    return res.status(500).json({ success: false, message: 'Could not load website visit statistics.' });
  }
});

router.get('/detail', communicationAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const kind = ['pages', 'clients', 'locations', 'staff'].includes(req.query.kind) ? req.query.kind : 'pages';
    const range = ['today', '7d', '30d'].includes(req.query.range) ? req.query.range : 'today';
    const key = String(req.query.key || '');
    const data = await websiteVisits.getDetail({ kind, key, range });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[websiteVisits detail]', error.message);
    return res.status(500).json({ success: false, message: 'Could not load visit details.' });
  }
});

router.post('/staff-browser', communicationAdmin, (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const marked = websiteVisits.setStaffBrowserCookie(res, enabled);
  return res.json({ success: true, data: { staffBrowserMarked: marked } });
});

router.post('/ip-exclusion', communicationAdmin, async (req, res) => {
  try {
    const result = await websiteVisits.setIpExclusion({
      ip: req.body?.ip,
      excluded: req.body?.excluded,
      label: req.body?.label,
    });
    return res.json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
});

module.exports = router;
