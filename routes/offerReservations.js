const router = require('express').Router();
const { reserveOffer, listReservations, extendReservation, deleteReservations, reservationView } = require('../helpers/offerReservations');
const User = require('../models/userModel');
const wrap = handler => async (req, res) => {
  try { return res.json({ success: true, error: false, data: await handler(req) }); }
  catch (error) { return res.status(error.statusCode || 500).json({ success: false, error: true, message: error.message }); }
};
// State-changing calls come only from our own website/portal forms as JSON.
const sameSiteJson = req => {
  if (!req.is('application/json') || (req.get('origin') && !require('../config/allowedOrigins').isAllowedOrigin(req.get('origin')))) throw Object.assign(new Error('Use the reservation form from the website or portal'), { statusCode: 403 });
};
const adminOnly = async req => {
  const actor = await User.findById(req.userId).lean();
  if (req.userRole !== 'admin' || !actor?.roles?.includes('admin') || actor.isActive === false || actor.deletedAt) throw Object.assign(new Error('Current portal admin access required'), { statusCode: 403 });
};
router.get('/', wrap(async req => ({ ...await listReservations(req.userId), enabled: process.env.OFFER_RESERVATIONS_ENABLED === 'true' })));
router.post('/', wrap(async req => {
  sameSiteJson(req);
  const result = await reserveOffer({ userId: req.userId, offerSlug: req.body?.offerSlug, quoteKey: req.body?.quoteKey,
    countryCode: req.body?.countryCode, phone: req.body?.phone });
  setImmediate(() => require('../helpers/offerReservationConfirmation').drainReservationConfirmations().catch(error => console.error('[reservation confirmation]', error.message)));
  return result;
}));
router.get('/user/:userId', wrap(async req => {
  await adminOnly(req);
  const Reservation = require('../models/offerReservationModel');
  const list = await listReservations(req.params.userId);
  const [rows, deletedRows] = await Promise.all([
    Reservation.find({ userId: req.params.userId, deletedAt: null }).lean(),
    Reservation.find({ userId: req.params.userId, deletedAt: { $ne: null } }).sort({ deletedAt: -1 }).lean(),
  ]);
  // Admins also see the saved snapshot, extension audit and what happened after the deadline.
  return {
    ...list,
    reservations: list.reservations.map(view => {
      const row = rows.find(item => String(item._id) === view.id);
      return { ...view, offerSnapshot: row?.offerSnapshot, extensions: row?.extensions || [], releases: row?.releases || [], resolutionNote: row?.resolution?.note || '' };
    }),
    deletedReservations: deletedRows.map(row => ({
      ...reservationView(row, Date.now(), false),
      deletedAt: row.deletedAt,
      offerSnapshot: row.offerSnapshot,
    })),
  };
}));
router.post('/delete', wrap(async req => {
  sameSiteJson(req); await adminOnly(req);
  return deleteReservations({ ids: req.body?.ids, actorId: req.userId });
}));
router.post('/:id/extend', wrap(async req => {
  sameSiteJson(req); await adminOnly(req);
  return extendReservation({ reservationId: req.params.id, actorId: req.userId, until: req.body?.until, reason: req.body?.reason });
}));
// "Start my project": the owner of the reservation (member or client) asks the team to set up the project.
router.post('/:id/start', wrap(async req => {
  sameSiteJson(req);
  const start = require('../helpers/reservationStart');
  const result = await start.requestProjectStart({ reservationId: req.params.id, userId: req.userId });
  if (result.requested) setImmediate(() => start.deliverStartNotices({ reservationId: req.params.id }).catch(error => console.error('[reservation start notices]', error.message)));
  return result;
}));
router.post('/:id/force-apply/preview', wrap(async req => {
  sameSiteJson(req); await adminOnly(req);
  return require('../helpers/reservationRepricing').forceApplyPreview({ reservationId: req.params.id, orderId: req.body?.orderId, actorId: req.userId });
}));
router.post('/:id/force-apply', wrap(async req => {
  sameSiteJson(req); await adminOnly(req);
  return require('../helpers/reservationRepricing').forceApplyReservation({ reservationId: req.params.id, orderId: req.body?.orderId, actorId: req.userId,
    reason: req.body?.reason, confirmSlug: req.body?.confirmSlug, expectedRevision: req.body?.expectedRevision, previewToken: req.body?.previewToken });
}));
module.exports = router;
