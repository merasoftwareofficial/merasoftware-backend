const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const ActionRule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const OrderProduct = require('../models/orderProductModel');
const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const { nextWindowSlotAfter, parseHHMM, zonedWallTimeToUtc, getZonedParts } = require('./actionRuleWorker');
const { phoneKey } = require('./leadPhone');

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function firstDueAt(sendTime, now = new Date()) {
  const mins = parseHHMM(sendTime);
  const totalMins = mins !== null ? mins : 16 * 60;
  const hour = Math.floor(totalMins / 60);
  const minute = totalMins % 60;
  const parts = getZonedParts(now, 'Asia/Kolkata');
  const todaySlot = zonedWallTimeToUtc(parts.year, parts.month, parts.day, hour, minute, 'Asia/Kolkata');
  if (+todaySlot > +now + 60_000) return todaySlot;
  return nextWindowSlotAfter(+now, 1, 1, sendTime, sendTime, 'Asia/Kolkata');
}

function parseIstDateTime(dateStr, timeStr, { label = 'schedule' } = {}) {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!dateMatch) fail(`Please choose a valid ${label} date.`);
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    fail(`Please choose a valid ${label} date.`);
  }
  const mins = parseHHMM(timeStr);
  if (mins === null) fail(`Please choose a valid ${label} time (IST).`);
  const dueAt = zonedWallTimeToUtc(year, month, day, Math.floor(mins / 60), mins % 60, 'Asia/Kolkata');
  return { dueAt, sendTime: String(timeStr).trim() };
}

function parseScheduledDueAt(scheduledDate, scheduledTime, now = new Date()) {
  const parsed = parseIstDateTime(scheduledDate, scheduledTime, { label: 'schedule' });
  if (+parsed.dueAt <= +now + 30_000) fail('Please choose a future date and time (IST).');
  return parsed;
}

function formatIstShortDate(date) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
  }).format(new Date(date));
}

function formatFollowUpSummary({ everyDays, sendTime, dueAt, repeatEndAt, isSingleScheduled }) {
  if (isSingleScheduled) return formatScheduledSummary(dueAt);
  const base = `Every ${everyDays}d at ${sendTime} IST`;
  return repeatEndAt ? `${base} · Until ${formatIstShortDate(repeatEndAt)}` : base;
}

function formatScheduledSummary(dueAt) {
  const label = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(dueAt));
  return `Once · ${label} IST`;
}

async function resolveTarget({ clientId, leadId, orderId }) {
  let client = null;
  let lead = null;
  let order = null;
  if (clientId && mongoose.Types.ObjectId.isValid(clientId)) {
    client = await User.findById(clientId).select('name email phone deletedAt').lean();
    if (!client || client.deletedAt) fail('Client not found.', 404);
  }
  if (leadId && mongoose.Types.ObjectId.isValid(leadId)) {
    lead = await Lead.findOne({ _id: leadId, deletedAt: null }).select('name email phone convertedToUserId').lean();
    if (!lead) fail('Lead not found.', 404);
    if (!client && lead.convertedToUserId) {
      client = await User.findById(lead.convertedToUserId).select('name email phone deletedAt').lean();
    }
  }
  if (!client && !lead) fail('A valid client or lead is required.');
  const [rawOrderId, rawUpgradeId] = String(orderId || '').split(':');
  if (rawOrderId && mongoose.Types.ObjectId.isValid(rawOrderId)) {
    order = await OrderProduct.findById(rawOrderId).select('displayName title startingNodeTitle sale.title userId').lean();
    if (!order) fail('Selected project or order not found.', 404);
  }
  const upgradeId = rawUpgradeId && mongoose.Types.ObjectId.isValid(rawUpgradeId) ? rawUpgradeId : null;
  const matchKeys = [
    client ? `client:${client._id}` : null,
    lead ? `lead:${lead._id}` : null,
    order ? `order:${order._id}` : null,
  ].filter(Boolean);
  const scopeKeys = order ? [`order:${order._id}`] : matchKeys;
  return { client, lead, order, upgradeId, matchKeys, scopeKeys };
}

async function startFollowUp(input = {}, actorId) {
  const channel = ['whatsapp', 'email', 'both'].includes(input.channel) ? input.channel : 'whatsapp';
  const rawSubject = String(input.subject || '').trim();
  const text = String(input.text || '').trim();
  if (!text) fail('Message text is required.');
  if (channel !== 'whatsapp' && !rawSubject) fail('Email subject is required.');
  const subject = rawSubject || 'Follow-up';

  const isScheduledOnce = input.mode === 'scheduled';
  let everyDays = 1;
  let sendTime = '16:00';
  let limitMode = 'limited';
  let maxTimes = 1;
  let repeatRuleMode = 'limited';
  let repeatEndAt = null;
  let dueAt;

  if (isScheduledOnce) {
    const parsed = parseScheduledDueAt(input.scheduledDate, input.scheduledTime);
    dueAt = parsed.dueAt;
    sendTime = parsed.sendTime;
  } else {
    everyDays = Math.max(1, Math.min(90, Number.parseInt(input.everyDays, 10) || 1));
    sendTime = parseHHMM(input.sendTime) !== null ? String(input.sendTime).trim() : '16:00';
    limitMode = input.limitMode === 'limited' ? 'limited' : 'until_stopped';
    dueAt = firstDueAt(sendTime);
    if (limitMode === 'limited' && String(input.endDate || '').trim()) {
      const parsedEnd = parseIstDateTime(input.endDate, sendTime, { label: 'end' });
      if (+parsedEnd.dueAt < +dueAt) {
        fail('End date & time must be on or after the first scheduled send (IST).');
      }
      repeatRuleMode = 'until_due';
      maxTimes = 0;
      repeatEndAt = parsedEnd.dueAt;
    } else if (limitMode === 'limited') {
      repeatRuleMode = 'limited';
      maxTimes = Math.max(1, Math.min(60, Number.parseInt(input.maxTimes, 10) || 5));
    } else {
      repeatRuleMode = 'permanent';
      maxTimes = 0;
    }
  }
  const stopOn = Array.isArray(input.stopOn) ? [...new Set(input.stopOn.map(String).filter(Boolean))] : [];
  const includeStopFooter = Boolean(input.includeStopFooter);

  const { client, lead, order, upgradeId, matchKeys, scopeKeys } = await resolveTarget({
    clientId: input.clientId,
    leadId: input.leadId,
    orderId: input.orderId,
  });
  const customValues = {};
  if (input.customValues && typeof input.customValues === 'object' && !Array.isArray(input.customValues)) {
    for (const [k, v] of Object.entries(input.customValues)) {
      if (typeof v === 'string' && v.trim()) customValues[k] = v.trim();
    }
  }

  const existing = await Run.exists({
    source: 'action',
    action: 'manual.followup',
    status: { $in: ['scheduled', 'queued'] },
    matchKeys: { $in: scopeKeys },
  });
  if (existing) {
    fail('An active follow-up is already running for this client/project. Stop it first before starting another.', 409);
  }

  const projectLabel = order?.displayName || order?.title || order?.sale?.title || order?.startingNodeTitle || '';
  const targetName = client?.name || lead?.name || client?.phone || lead?.phone || 'Client';

  const rule = await ActionRule.create({
    name: `Manual Follow-up: ${targetName}${projectLabel ? ` (${projectLabel})` : ''}`.slice(0, 200),
    purpose: 'manual_followup',
    trailId: null,
    kind: 'reminder',
    startMode: 'event',
    action: 'manual.followup',
    actions: ['manual.followup'],
    audience: 'customer',
    condition: 'anytime',
    conditions: ['anytime'],
    baseDate: 'trigger_date',
    timingMode: 'manual',
    steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel, subject, text }],
    repeat: {
      mode: repeatRuleMode,
      unit: 'days',
      everyDays,
      times: maxTimes,
      perDay: 1,
      windowStart: sendTime,
      windowEnd: sendTime,
      timezoneMode: 'ist',
    },
    stopOn,
    control: 'auto',
    enabled: true,
    activatedAt: new Date(),
    origin: 'new',
    revision: 1,
    createdBy: actorId,
  });

  const run = await Run.create({
    ruleId: rule._id,
    ruleRevision: rule.revision,
    source: 'action',
    action: 'manual.followup',
    audience: 'customer',
    runKind: 'message',
    stopOn,
    matchKeys,
    occurrenceKey: `manual:${rule._id}:${randomUUID().slice(0, 8)}`,
    step: 0,
    entityId: order?._id || client?._id || lead?._id,
    clientId: client?._id || null,
    leadId: lead?._id || null,
    dueAt,
    ...(repeatEndAt ? { repeatEndAt } : {}),
    channel,
    subject,
    text,
    eventDetails: {
      includeStopFooter,
      ...(projectLabel ? { packageName: projectLabel } : {}),
      ...(upgradeId ? { upgradeId } : {}),
      ...(Object.keys(customValues).length ? { customValues } : {}),
    },
    status: 'scheduled',
  });

  return {
    id: String(run._id),
    ruleId: String(rule._id),
    dueAt: run.dueAt,
    summary: formatFollowUpSummary({
      everyDays,
      sendTime,
      dueAt: run.dueAt,
      repeatEndAt,
      isSingleScheduled: repeatRuleMode === 'limited' && maxTimes === 1,
    }),
  };
}

async function getActiveForTarget({ clientId, leadId, orderId }) {
  const keys = [
    orderId && mongoose.Types.ObjectId.isValid(orderId) ? `order:${orderId}` : null,
    clientId && mongoose.Types.ObjectId.isValid(clientId) ? `client:${clientId}` : null,
    leadId && mongoose.Types.ObjectId.isValid(leadId) ? `lead:${leadId}` : null,
  ].filter(Boolean);
  if (!keys.length) return { activeRule: null };
  const run = await Run.findOne({
    source: 'action',
    action: 'manual.followup',
    status: { $in: ['scheduled', 'queued'] },
    matchKeys: { $in: keys },
  }).sort({ dueAt: 1 }).lean();
  if (!run) return { activeRule: null };
  const rule = await ActionRule.findById(run.ruleId).select('repeat').lean();
  const everyDays = Math.max(1, Number(rule?.repeat?.everyDays || 1));
  const sendTime = rule?.repeat?.windowStart || '16:00';
  const isSingleScheduled = rule?.repeat?.mode === 'limited' && Number(rule?.repeat?.times) === 1;
  return {
    activeRule: {
      id: String(run._id),
      ruleId: String(run.ruleId),
      dueAt: run.dueAt,
      summary: formatFollowUpSummary({
        everyDays,
        sendTime,
        dueAt: run.dueAt,
        repeatEndAt: run.repeatEndAt,
        isSingleScheduled,
      }),
    },
  };
}

async function stopForTarget({ runId, clientId, leadId }) {
  if (runId && mongoose.Types.ObjectId.isValid(runId)) {
    const updated = await Run.findOneAndUpdate(
      { _id: runId, source: 'action', action: 'manual.followup', status: 'scheduled' },
      { $set: { status: 'cancelled', reason: 'Stopped by admin.' } },
      { new: true },
    ).lean();
    if (!updated) fail('Active follow-up not found.', 404);
    await ActionRule.updateOne({ _id: updated.ruleId, purpose: 'manual_followup' }, { $set: { enabled: false } });
    return { stopped: true };
  }
  const keys = [
    clientId && mongoose.Types.ObjectId.isValid(clientId) ? `client:${clientId}` : null,
    leadId && mongoose.Types.ObjectId.isValid(leadId) ? `lead:${leadId}` : null,
  ].filter(Boolean);
  if (!keys.length) fail('Target is required.');
  const runs = await Run.find({
    source: 'action',
    action: 'manual.followup',
    status: 'scheduled',
    matchKeys: { $in: keys },
  }).select('_id ruleId').lean();
  if (!runs.length) return { stopped: false };
  await Run.updateMany(
    { _id: { $in: runs.map(r => r._id) } },
    { $set: { status: 'cancelled', reason: 'Stopped by admin.' } },
  );
  await ActionRule.updateMany(
    { _id: { $in: runs.map(r => r.ruleId) }, purpose: 'manual_followup' },
    { $set: { enabled: false } },
  );
  return { stopped: true };
}

async function handleInboundWhatsAppReply(phone) {
  const key = phoneKey(phone);
  if (!key) return { stoppedCount: 0 };
  const suffix = key.slice(-10);
  const regex = new RegExp(`${suffix}$`);
  const [users, leads] = await Promise.all([
    User.find({ phone: regex }).select('_id').lean(),
    Lead.find({ phone: regex, deletedAt: null }).select('_id').lean(),
  ]);
  const matchKeys = [
    ...users.map(u => `client:${u._id}`),
    ...leads.map(l => `lead:${l._id}`),
  ];
  if (!matchKeys.length) return { stoppedCount: 0 };
  const runs = await Run.find({
    source: 'action',
    status: { $in: ['scheduled', 'queued'] },
    stopOn: 'whatsapp.reply',
    matchKeys: { $in: matchKeys },
  }).select('_id ruleId').lean();
  if (!runs.length) return { stoppedCount: 0 };
  const res = await Run.updateMany(
    { _id: { $in: runs.map(r => r._id) } },
    { $set: { status: 'cancelled', reason: 'Stopped automatically on WhatsApp reply.' } },
  );
  await ActionRule.updateMany(
    { _id: { $in: runs.map(r => r.ruleId) }, purpose: 'manual_followup' },
    { $set: { enabled: false } },
  );
  return { stoppedCount: res.modifiedCount || 0 };
}

module.exports = {
  startFollowUp,
  getActiveForTarget,
  stopForTarget,
  handleInboundWhatsAppReply,
};
