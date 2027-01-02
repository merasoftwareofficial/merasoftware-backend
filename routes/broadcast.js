const express = require('express');
const communicationAdmin = require('../middleware/communicationAdmin');
const { CATALOG, audience, listSubscribers } = require('../helpers/broadcastAudience');
const { FIELDS, content, render, composition, compositionParts, compositionHtml } = require('../helpers/broadcastContent');
const service = require('../helpers/broadcastService');
const { stoppedReason } = require('../helpers/whatsappReadiness');
const { State, STATE_ID } = require('../whatsapp/src/models.js');
const router = express.Router();
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const handle = fn => async (req, res) => {
  try { res.json({ success: true, data: await fn(req) }); }
  catch (error) { res.status(error.status || 400).json({ success: false, message: error.message }); }
};
// Library deletion is server-to-server and uses the existing website assertion verification.
router.post('/media/retire', handle(async req => {
  const claims = require('../helpers/websiteEmailAccess').verifyWebsiteAccess(req);
  if (claims?.access !== 'admin') throw Object.assign(new Error('Website admin assertion required.'), { status: 403 });
  return require('../helpers/broadcastMedia').retireMedia(req.body.id);
}));
router.post('/offer-unsubscribe', handle(async req => {
  const claims = require('../helpers/websiteEmailAccess').verifyWebsiteAccess(req);
  if (!['admin', 'intake'].includes(claims?.access)) throw Object.assign(new Error('Website assertion required.'), { status: 403 });
  return require('../helpers/offerOptOut').unsubscribeByToken(req.body?.token);
}));
router.get('/offer-subscribe-link', handle(async req => {
  const claims = require('../helpers/websiteEmailAccess').verifyWebsiteAccess(req);
  if (!['admin', 'intake'].includes(claims?.access)) throw Object.assign(new Error('Website assertion required.'), { status: 403 });
  return require('../helpers/offerOptIn').previewSubscribeToken(req.query?.token);
}));
router.post('/offer-subscribe-link', handle(async req => {
  const claims = require('../helpers/websiteEmailAccess').verifyWebsiteAccess(req);
  if (!['admin', 'intake'].includes(claims?.access)) throw Object.assign(new Error('Website assertion required.'), { status: 403 });
  return require('../helpers/offerOptIn').subscribeByToken(req.body?.token);
}));
router.post('/offer-subscribe-me', require('../middleware/authToken'), handle(req => require('../helpers/offerOptIn').subscribeUser(req.userId)));
router.use(communicationAdmin);
router.use((req, res, next) => {
  try {
    if (req.body) delete req.body.mediaLocked;
    if (req.body?.media) {
      const verified = require('../helpers/broadcastMedia').verifyMedia(req.body.mediaToken);
      if (verified.id !== req.body.media.id) throw new Error('Media identity changed.');
      req.body.media = verified;
      delete req.body.mediaToken;
    }
    next();
  } catch (error) { res.status(400).json({ success: false, message: error.message }); }
});
router.get('/audiences', handle(async req => {
  const channel = req.query.channel || 'whatsapp';
  require('../helpers/reviewDelivery').channelsFor(channel);
  const blocks = await require('../helpers/leadContactBlock').campaignOptOutBlocks();
  const summarize = counts => ({
    count: counts.count, total: counts.total, excluded: counts.excluded,
    whatsappCount: counts.recipients.filter(row => row.channel !== 'email').length,
    emailCount: counts.recipients.filter(row => row.channel === 'email').length,
  });
  const selected = typeof req.query.selected === 'string' && req.query.selected.trim()
    ? summarize(await audience(req.query.selected, { channel, blocks }))
    : null;
  return { channel, selected, groups: await Promise.all(CATALOG.map(async group => ({
    ...group, ...summarize(await audience(group.id, { channel, blocks })),
  }))), defaultChannel: await require('../helpers/reviewDelivery').actionChannel('broadcast.manual'), fields: FIELDS,
  jobsEnabled: process.env.CAMPAIGN_SYSTEM === 'true', stopped: stoppedReason(await State.findById(STATE_ID).lean()) }; }));
router.get('/templates', handle(req => service.listTemplates(req.query.purpose)));
router.post('/templates', handle(req => service.saveTemplate(req.body, req.userId, undefined, req.body?.purpose || req.query.purpose)));
router.put('/templates/:id', handle(req => service.saveTemplate(req.body, req.userId, req.params.id, req.body?.purpose || req.query.purpose)));
router.delete('/templates/:id', handle(async req => { await service.deleteTemplate(req.params.id, req.query.purpose); return { deleted: true }; }));
router.get('/auto-publish-settings', handle(() => service.getAutoPublishSettings()));
router.put('/auto-publish-settings', handle(req => service.saveAutoPublishSettings(req.body)));
router.get('/frequency-settings', handle(() => service.getFrequencySettings()));
router.put('/frequency-settings', handle(req => service.saveFrequencySettings(req.body)));
router.post('/eligibility', handle(req => service.previewEligibility(req.body)));
router.get('/opt-out-settings', handle(() => require('../helpers/offerOptOut').getOptOutSettings()));
router.put('/opt-out-settings', handle(req => require('../helpers/offerOptOut').saveOptOutSettings(req.body)));
router.get('/opt-in-settings', handle(() => require('../helpers/offerOptIn').getOptInSettings()));
router.put('/opt-in-settings', handle(req => require('../helpers/offerOptIn').saveOptInSettings(req.body)));
const triggerDispatchNow = result => {
  if (result && !result.skipped && result.state === 'preparing' && process.env.CAMPAIGN_SYSTEM === 'true') {
    setImmediate(() => require('../helpers/broadcastJobs').dispatch().catch(error => console.error('[broadcast immediate]', error.message)));
  }
  return result;
};
router.post('/auto-publish', handle(async req => triggerDispatchNow(await service.autoPublishOffer(req.body, req.userId))));
router.post('/preview', handle(req => {
  if (req.body.version === 2) {
    const value = composition(req.body), values = { name: FIELDS[0].sample };
    return { html: compositionHtml(value, values), parts: compositionParts(value, values).map(part => ({ ...part, html: render(part.media ? value.caption : value.doc, values, { html: true }) })), subject: value.subject };
  }
  const doc = content(req.body.doc), values = { name: FIELDS[0].sample };
  return { text: render(doc, values), html: render(doc, values, { html: true }) };
}));
router.get('/subscribers', handle(req => listSubscribers(req.query.group, { channel: req.query.channel || 'whatsapp', q: req.query.q, page: req.query.page })));
router.post('/test-send', handle(req => service.testSend(req.body, req.userId)));
router.post('/send', handle(async req => triggerDispatchNow(await service.submit(req.body, req.userId))));
router.get('/history', handle(() => service.history()));
router.post('/history/:id/retry-email', handle(req => service.retryEmail(req.params.id)));
router.post('/history/:id/cancel', handle(req => service.cancelScheduled(req.params.id)));
router.get('/history/:id/recipients', handle(req => service.recipients(req.params.id, req.query.page)));
module.exports = router;
