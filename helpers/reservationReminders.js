const Reservation = require('../models/offerReservationModel');
const User = require('../models/userModel');

// Reminders while a reservation runs (merasoftware/src/docs/reservation-countdown.md, owner decisions 7 and 8 Nov 2026):
//   offer.reservation.dayPassed when the first 24 hours are over (once, see dayPassedDue)
//   offer.reservation.reminder  when 24 hours are left
//   offer.reservation.sixHours  when 6 hours are left
//   offer.reservation.lastHour  when 1 hour is left
// Only for a running reservation the customer has not acted on: no project, no locked price, no start request
// (a request pauses the clock). Only reservations made after this shipped (remindersEnabled).
// Rules:
//   - one key per stage and deadline ("24h:<ISO>"): an extension gets its own reminders, a deadline never one twice
//   - a missed run never sends both: only the stage the time left is in now (1 hour wins)
//   - a stage is skipped when the countdown started too close to it, e.g. a 12-hour reservation gets no
//     24-hour reminder, a 25-hour one neither (it would arrive with the start message)
const HOUR = 3600000;
const STAGES = [
  { key: '1h', before: HOUR, event: 'offer.reservation.lastHour' },
  { key: '6h', before: 6 * HOUR, event: 'offer.reservation.sixHours' },
  { key: '24h', before: 24 * HOUR, event: 'offer.reservation.reminder' },
];
// The first 24 hours are over: once, and only on the countdown the reservation started with (no extension, no
// pause), and only while more than 24 hours + 1 are left, else the 24-hours-left reminder says it (e.g. 48 hours).
const DAY_PASSED = { key: 'day', after: 24 * HOUR, event: 'offer.reservation.dayPassed' };
const enabled = () => process.env.OFFER_RESERVATION_CONFIRMATIONS_ENABLED === 'true';

// When the current countdown started: the hold start (offer expiry or reserve time), or the latest extension.
const countdownStart = row => new Date(Math.max(require('./offerReservations').holdStart(row).getTime(),
  ...(row.extensions || []).map(item => new Date(item.at).getTime()).filter(Number.isFinite)));

function dueStage(row, deadline, now) {
  const left = deadline - now;
  if (left <= 0) return null;
  const stage = STAGES.find(item => left <= item.before);
  if (!stage) return null;
  if (deadline - countdownStart(row) <= stage.before + HOUR) return null;
  return stage;
}

function dayPassedDue(row, deadline, now) {
  if (row.extendedUntil || row.extensions?.length || row.startRequests?.length) return null;
  if (now - require('./offerReservations').holdStart(row) < DAY_PASSED.after) return null;
  return deadline - now > STAGES[STAGES.length - 1].before + HOUR ? DAY_PASSED : null;
}

// Read-only forecast for the admin overview. The worker remains authoritative: an
// extension, new start request, policy switch or downtime can change the outcome.
function upcomingStage(row, now = new Date()) {
  if (!row.remindersEnabled || row.remindersPaused || row.projectId || row.confirmedAt || row.startRequestedAt) return null;
  const { deadlineOf, holdStart } = require('./offerReservations');
  const deadline = deadlineOf(row);
  if (!(deadline > now)) return null;
  const sent = row.remindersSent || [];
  const keyFor = stage => `${stage.key}:${deadline.toISOString()}`;
  const candidates = STAGES.map(stage => ({ stage, at: new Date(deadline.getTime() - stage.before) }))
    .filter(({ stage, at }) => at > now && !sent.includes(keyFor(stage)) && dueStage(row, deadline, at)?.key === stage.key);
  const afterDay = new Date(holdStart(row).getTime() + DAY_PASSED.after);
  if (afterDay > now && !sent.includes(keyFor(DAY_PASSED)) && dayPassedDue(row, deadline, afterDay)) candidates.push({ stage: DAY_PASSED, at: afterDay });
  candidates.sort((a, b) => a.at - b.at);
  return candidates.length ? { event: candidates[0].stage.event, at: candidates[0].at } : null;
}

async function sendDueReminders({ now = new Date(), limit = 50 } = {}) {
  if (!enabled()) return [];
  if (await require('./actionRuleWorker').hasActiveActionRule('reservation.created')) return [];
  const { deadlineOf } = require('./offerReservations');
  const open = { remindersEnabled: true, remindersPaused: { $ne: true }, projectId: null, confirmedAt: null, startRequestedAt: null };
  const soon = new Date(now.getTime() + STAGES[STAGES.length - 1].before);
  const [ending, dayOld] = await Promise.all([
    Reservation.find({ ...open, $or: [{ extendedUntil: null, expiresAt: { $gt: now, $lte: soon } }, { extendedUntil: { $gt: now, $lte: soon } }] })
      .sort({ expiresAt: 1 }).limit(limit).lean(),
    Reservation.find({ ...open, extendedUntil: null, 'extensions.0': { $exists: false }, reservedAt: { $lte: new Date(now.getTime() - DAY_PASSED.after) },
      expiresAt: { $gt: new Date(soon.getTime() + HOUR) }, remindersSent: { $not: /^day:/ } }).sort({ reservedAt: 1 }).limit(limit).lean(),
  ]);
  const due = [...ending.map(row => ({ row, pick: dueStage })), ...dayOld.map(row => ({ row, pick: dayPassedDue }))];
  const results = [];
  for (const { row, pick } of due) {
    const deadline = deadlineOf(row);
    const stage = pick(row, deadline, now);
    if (!stage) continue;
    const key = `${stage.key}:${deadline.toISOString()}`;
    if (row.remindersSent?.includes(key)) continue;
    // Claimed only while the reservation is still untouched by a project or a start request.
    const claimed = await Reservation.updateOne({ _id: row._id, remindersSent: { $ne: key }, remindersEnabled: true, remindersPaused: { $ne: true }, projectId: null, confirmedAt: null, startRequestedAt: null },
      { $addToSet: { remindersSent: key } });
    if (!claimed.modifiedCount) continue;
    try {
      const user = await User.findById(row.userId).lean();
      if (!user || user.isGuest || user.isActive === false || user.deletedAt) { results.push({ id: String(row._id), stage: stage.key, status: 'not-sent' }); continue; }
      const status = await require('./emailController').sendReservationMail(stage.event, { ...row, reminderNow: now }, user,
        `offer-reservation-reminder:${row._id}:${key}`);
      results.push({ id: String(row._id), stage: stage.key, status });
    } catch (error) {
      // Not sent: release the key so the next run tries again (the dedupe key keeps it once-only).
      await Reservation.updateOne({ _id: row._id }, { $pull: { remindersSent: key } });
      results.push({ id: String(row._id), stage: stage.key, failed: error.message });
    }
  }
  return results;
}

module.exports = { sendDueReminders, dueStage, dayPassedDue, upcomingStage, STAGES, DAY_PASSED };
