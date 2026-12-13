const User = require('../models/userModel');
const CommunicationActionRule = require('../models/communicationActionRuleModel');
const { EmailDraft, EmailHistory, EmailPolicy } = require('../models/emailControlModel');
const { queueMail, registerReviewDraft } = require('./emailController');
const { buildTemplatedMail } = require('./emailTemplates');
const { getOrderDisplayName } = require('./orderPresentation');

// A saved node is the business event. Retrying its message never repeats the node mutation.
async function prepareNodeMessage(req, order, node) {
  const dedupeKey = `project-node:${order._id}:${node.nodeId}`;
  const trailHandlesStep = await CommunicationActionRule.exists({
    trailId: { $ne: null },
    startMode: { $in: [null, 'event'] },
    $or: [{ action: 'project.step_updated' }, { actions: 'project.step_updated' }],
    enabled: true,
    control: { $in: ['auto', 'review'] },
  });
  if (trailHandlesStep || await EmailPolicy.exists({ event: 'sendProjectUpdateEmail', mode: 'off' })) return { emailStatus: 'disabled-or-unavailable' };
  if (node.status !== 'active' || !node.visibleToClient || node.editedAt || node.cumulativeProgress <= 0 || !order.projectRuns.some(run => run.runId === node.runId && run.status === 'active')) return { emailStatus: 'not-available' };
  const existing = await EmailDraft.findOne({ dedupeKey }).lean();
  if (existing) {
    if (registerReviewDraft(existing)) return {};
    return { emailStatus: existing.expiresAt <= new Date() ? 'expired' : existing.status };
  }
  if (await EmailHistory.exists({ dedupeKey })) return { emailStatus: 'already-processed' };
  const customer = await User.findById(order.userId).select('name email phone isActive deletedAt').lean();
  if (!customer || customer.isActive === false || customer.deletedAt) return { emailStatus: 'no-recipient' };
  const mail = buildTemplatedMail('sendProjectUpdateEmail', customer, {
    projectName: getOrderDisplayName(order), checkpointName: node.title,
    projectProgress: node.cumulativeProgress, portalUrl: process.env.FORNTEND_URL ? `${process.env.FORNTEND_URL.replace(/\/$/, '')}/project-details/${order._id}` : '',
  });
  if (!mail) return { emailStatus: 'no-recipient' };
  const result = await queueMail('sendProjectUpdateEmail', { ...mail, dedupeKey });
  const latestMsg = Array.isArray(order.messages)
    ? [...order.messages].reverse().find(m => m?.nodeId && String(m.nodeId) === String(node.nodeId))?.message || ''
    : '';
  await require('./actionEvents').projectStepUpdated(order, node, { messageText: latestMsg }).catch(err => console.error('[action project.step_updated]', err.message));
  return result.queued ? {} : { emailStatus: 'disabled-or-unavailable' };
}

async function safePrepareNodeMessage(req, order, node) {
  try { return await prepareNodeMessage(req, order, node); }
  catch (error) {
    console.error('[project-node] Message preparation failed:', error.message);
    req.emailPreparationFailed = true;
    return { emailStatus: 'unavailable' };
  }
}
module.exports = { safePrepareNodeMessage };
