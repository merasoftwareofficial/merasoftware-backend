const mongoose = require('mongoose');
const Order = require('../models/orderProductModel');
require('../models/productModel');
const User = require('../models/userModel');
const { queueMail } = require('./emailController');
const { buildTemplatedMail } = require('./emailTemplates');
const { isProjectOrder, isCancelled } = require('./orderStatusEngine');

const WORK_TYPES = ['ui', 'backend', 'ui_and_backend'];
const WORK_TYPE_LABELS = {
  ui: 'UI',
  backend: 'Backend',
  ui_and_backend: 'UI & Backend',
};
const MAX_TARGET_MS = 5 * 365 * 86400000;

const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

const parseExpectedCompletionDate = (rawValue, now = new Date()) => {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') return null;
  const parsed = new Date(rawValue);
  if (!Number.isFinite(parsed.getTime())) {
    fail('Enter a valid expected completion date and time.', 400);
  }
  const nowMs = now.getTime();
  if (parsed.getTime() <= nowMs) {
    fail('Expected completion date and time must be in the future.', 400);
  }
  if (parsed.getTime() > nowMs + MAX_TARGET_MS) {
    fail('Expected completion date and time cannot be more than 5 years ahead.', 400);
  }
  return parsed;
};

const parseServiceLines = (rawText) => {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) fail('Add at least one service or change (one per line).', 400);
  if (lines.length > 50) fail('Keep the services list within 50 lines.', 400);
  return lines.map((line) => line.slice(0, 500));
};

const formatWorkType = (workType) => WORK_TYPE_LABELS[workType] || 'UI & Backend';

const formatDuration = (startedAt, completedAt = new Date()) => {
  if (!startedAt) return '';
  const ms = Math.max(0, new Date(completedAt).getTime() - new Date(startedAt).getTime());
  const totalMinutes = Math.floor(ms / 60000);
  if (totalMinutes < 1) return 'Less than a minute';
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
  return parts.join(' ') || 'Less than a minute';
};

const formatServicesList = (services = []) => (
  Array.isArray(services) ? services.map((line) => `• ${line}`).join('\n') : ''
);

const loadProjectOrder = (id) => Order.findById(id).populate('productId', 'serviceName category');

async function prepareUpgradeMail(event, customer, order, upgrade) {
  const mail = buildTemplatedMail(event, customer, order, upgrade);
  if (!mail) return false;
  const result = await queueMail(event, { ...mail, orderId: order._id });
  return Boolean(result?.draftId);
}

/** Start a new complimentary upgrade on a completed one-time project (no invoice/bill). */
async function startUpgrade(orderId, { workType, servicesText, expectedCompletionDate } = {}, actorId = null) {
  if (!WORK_TYPES.includes(workType)) fail('Choose UI, Backend, or UI & Backend.', 400);
  const services = parseServiceLines(servicesText);
  const now = new Date();
  const parsedCompletionDate = parseExpectedCompletionDate(expectedCompletionDate, now);

  const order = await loadProjectOrder(orderId);
  if (!order) fail('Project not found', 404);
  if (!isProjectOrder(order) || isCancelled(order) || Number(order.projectProgress) < 100) {
    fail('Complimentary upgrades can only be started on a completed project.');
  }
  const existing = Array.isArray(order.complimentaryUpgrades) ? order.complimentaryUpgrades : [];
  if (existing.some((item) => item.status === 'in_progress')) {
    fail('A complimentary upgrade is already in progress on this project. Complete it before starting another.');
  }

  const customer = await User.findById(order.userId).select('name email phone isActive deletedAt').lean();
  if (!customer || customer.isActive === false || customer.deletedAt) {
    fail('This project has no active customer to message.');
  }

  const upgrade = {
    _id: new mongoose.Types.ObjectId(),
    upgradeNumber: existing.length + 1,
    workType,
    services,
    status: 'in_progress',
    expectedCompletionDate: parsedCompletionDate,
    startedAt: now,
    completedAt: null,
    startedBy: actorId || null,
    completedBy: null,
  };

  order.complimentaryUpgrades.push(upgrade);
  order.lastUpdated = now;
  await order.save();

  const savedUpgrade = order.complimentaryUpgrades[order.complimentaryUpgrades.length - 1].toObject();
  const mailPrepared = await prepareUpgradeMail('project.upgrade.started', customer, order.toObject(), savedUpgrade);

  const actions = require('./actionEvents');
  await actions.projectUpgradeStarted(order, savedUpgrade).catch((err) => console.error('[action project.upgrade_started]', err.message));
  await actions.projectUpgraded(order, 'started', savedUpgrade).catch((err) => console.error('[action project.upgraded]', err.message));

  return { order: order.toObject(), upgrade: savedUpgrade, mailPrepared };
}

/** Complete an in-progress complimentary upgrade (auto duration, no bill). */
async function completeUpgrade(orderId, upgradeId, actorId = null) {
  const order = await loadProjectOrder(orderId);
  if (!order) fail('Project not found', 404);
  const upgrade = order.complimentaryUpgrades?.id(upgradeId);
  if (!upgrade) fail('Complimentary upgrade not found', 404);
  if (upgrade.status === 'completed') fail('This complimentary upgrade is already completed.');

  const now = new Date();
  upgrade.status = 'completed';
  upgrade.completedAt = now;
  upgrade.completedBy = actorId || null;
  order.lastUpdated = now;
  await order.save();

  const { completeProjectUploadsOnFinish } = require('./uploadStatus');
  await completeProjectUploadsOnFinish(order._id, actorId, {
    upgradeId: upgrade._id,
    note: 'Complimentary upgrade completed',
  });

  const savedUpgrade = upgrade.toObject();
  const customer = await User.findById(order.userId).select('name email phone isActive deletedAt').lean();
  const mailPrepared = (customer && customer.isActive !== false && !customer.deletedAt)
    ? await prepareUpgradeMail('project.upgrade.completed', customer, order.toObject(), savedUpgrade)
    : false;

  const actions = require('./actionEvents');
  await actions.projectUpgradeCompleted(order, savedUpgrade).catch((err) => console.error('[action project.upgrade_completed]', err.message));
  await actions.projectUpgraded(order, 'completed', savedUpgrade).catch((err) => console.error('[action project.upgraded]', err.message));

  return { order: order.toObject(), upgrade: savedUpgrade, mailPrepared };
}

module.exports = {
  WORK_TYPES,
  WORK_TYPE_LABELS,
  parseServiceLines,
  formatWorkType,
  formatDuration,
  formatServicesList,
  startUpgrade,
  completeUpgrade,
};
