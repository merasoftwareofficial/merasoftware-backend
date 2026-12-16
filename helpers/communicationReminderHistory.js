const Run = require('../models/communicationReminderRunModel');
const Rule = require('../models/communicationReminderRuleModel');
const ActionRule = require('../models/communicationActionRuleModel');
const OrderProduct = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const User = require('../models/userModel');
const Lead = require('../models/leadModel');
const { ACTIONS } = require('./actionEvents');

async function reminderHistory({ page = 1, pageSize = 20, view = 'all', source = 'all', now = new Date() } = {}) {
  page = Math.max(1, Math.min(100000, Number.parseInt(page, 10) || 1));
  pageSize = Math.max(1, Math.min(50, Number.parseInt(pageSize, 10) || 20));
  if (!['all', 'upcoming', 'today', 'sent', 'sent_today', 'attention', 'cancelled'].includes(view)) throw new Error('Choose a valid reminder view.');
  if (!['all', 'monthly_package', 'broadcast', 'action'].includes(source)) throw new Error('Choose a valid reminder source.');
  const dayStart = new Date(Math.floor((+now + 19800000) / 86400000) * 86400000 - 19800000);
  const filter = view === 'upcoming' ? { status: 'scheduled', dueAt: { $gt: now } }
    : view === 'today' ? { dueAt: { $gte: dayStart, $lt: new Date(+dayStart + 86400000) } }
    : view === 'sent_today' ? { status: 'sent', sentAt: { $gte: dayStart, $lt: new Date(+dayStart + 86400000) } }
    : view === 'sent' ? { status: 'sent' }
    : view === 'attention' ? { status: { $in: ['failed', 'partial', 'unknown', 'expired'] } }
    : view === 'cancelled' ? { status: 'cancelled' }
    : { status: { $ne: 'cancelled' } };
  if (source !== 'all') filter.source = source;
  const [rows, total] = await Promise.all([
    Run.find(filter).sort({ dueAt: view === 'upcoming' ? 1 : -1, _id: view === 'upcoming' ? 1 : -1 }).skip((page - 1) * pageSize).limit(pageSize)
      .select('ruleId clientId leadId audience source runKind cycle step dueAt sentAt status reason channel channelOutcomes').lean(),
    Run.countDocuments(filter),
  ]);
  const userIds = rows.filter(row => row.source !== 'broadcast' && row.clientId).map(row => row.clientId);
  const leadIds = rows.map(row => (row.source === 'broadcast' ? row.clientId : (!row.clientId ? row.leadId : null))).filter(Boolean);
  const [users, leads, rules, actionRules] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('name email').lean() : [],
    leadIds.length ? Lead.find({ _id: { $in: leadIds } }).select('name email phone').lean() : [],
    Rule.find({ _id: { $in: rows.map(row => row.ruleId) } }).select('name').lean(),
    require('../models/communicationActionRuleModel').find({ _id: { $in: rows.filter(row => row.source === 'action').map(row => row.ruleId) } }).select('name').lean(),
  ]);
  const names = new Map(users.map(user => [String(user._id), user.name || user.email || 'Customer']));
  const leadNames = new Map(leads.map(lead => [String(lead._id), lead.name || lead.email || lead.phone || 'Recipient']));
  const ruleNames = new Map([...rules, ...actionRules].map(rule => [String(rule._id), rule.name]));
  return {
    page,
    pageSize,
    view,
    total,
    rows: rows.map(row => {
      const customer = row.source === 'broadcast'
        ? (leadNames.get(String(row.clientId)) || 'Recipient')
        : (row.clientId ? names.get(String(row.clientId)) : leadNames.get(String(row.leadId))) || 'Customer';
      return {
        ...row,
        audience: row.audience || 'customer',
        customer,
        ruleName: ruleNames.get(String(row.ruleId)) || 'Reminder',
      };
    }),
  };
}
function formatRepeatInfo(rule, step) {
  const repeat = rule?.repeat;
  if (!repeat || !repeat.mode || repeat.mode === 'off') {
    return { isDaily: false, scheduleLabel: `One-time · Step ${(Number(step) || 0) + 1}` };
  }
  const win = repeat.windowStart ? ` · ${repeat.windowStart} IST` : '';
  if (repeat.unit === 'hours') {
    const hrs = Math.max(1, Number(repeat.everyHours || 1));
    return { isDaily: true, scheduleLabel: `Every ${hrs}h${win}` };
  }
  const everyDays = Math.max(1, Number(repeat.everyDays || 1));
  const perDay = Math.max(1, Number(repeat.perDay || 1));
  if (everyDays === 1) {
    return { isDaily: true, scheduleLabel: perDay > 1 ? `Daily (${perDay}×/day)${win}` : `Daily${win}` };
  }
  return { isDaily: true, scheduleLabel: `Every ${everyDays} days${win}` };
}

function sourceFallbackLabel(source) {
  if (source === 'monthly_package') return 'Monthly Package Renewal';
  if (source === 'broadcast') return 'Broadcast / Campaign';
  return 'Automated Message';
}

async function upcomingTriggerSchedule({ window = '2d', now = new Date() } = {}) {
  const mode = ['1d', '2d', 'all', 'active_triggers'].includes(window) ? window : '2d';
  const filter = {
    status: { $in: ['scheduled', 'queued'] },
    runKind: { $nin: ['system_action', 'stage_handoff'] },
  };
  if (mode === '1d') filter.dueAt = { $lte: new Date(+now + 86400000) };
  else if (mode === '2d') filter.dueAt = { $lte: new Date(+now + 2 * 86400000) };

  const rows = await Run.find(filter)
    .sort({ dueAt: 1, _id: 1 })
    .limit(500)
    .select('ruleId source action audience step entityId clientId leadId dueAt status channel subject text eventDetails')
    .lean();

  const userIds = rows.filter(r => r.source !== 'broadcast' && r.clientId).map(r => r.clientId);
  const leadIds = rows.map(r => (r.source === 'broadcast' ? r.clientId : (!r.clientId ? r.leadId : null))).filter(Boolean);
  const actionRuleIds = rows.filter(r => r.source === 'action' && r.ruleId).map(r => r.ruleId);
  const otherRuleIds = rows.filter(r => r.source !== 'action' && r.ruleId).map(r => r.ruleId);
  const entityIds = rows.map(r => r.entityId).filter(Boolean);

  const [users, leads, actionRules, otherRules, directOrders, invoices] = await Promise.all([
    userIds.length ? User.find({ _id: { $in: userIds } }).select('name email phone').lean() : [],
    leadIds.length ? Lead.find({ _id: { $in: leadIds } }).select('name email phone').lean() : [],
    actionRuleIds.length ? ActionRule.find({ _id: { $in: actionRuleIds } }).select('name repeat action').lean() : [],
    otherRuleIds.length ? Rule.find({ _id: { $in: otherRuleIds } }).select('name').lean() : [],
    entityIds.length ? OrderProduct.find({ _id: { $in: entityIds } }).select('displayName title startingNodeTitle sale.title').lean() : [],
    entityIds.length ? Invoice.find({ _id: { $in: entityIds } }).select('orderId invoiceNumber').lean() : [],
  ]);

  const directOrderById = new Map(directOrders.map(o => [String(o._id), o]));
  const invoiceById = new Map(invoices.map(inv => [String(inv._id), inv]));
  const missingOrderIds = invoices
    .map(inv => inv.orderId)
    .filter(id => id && !directOrderById.has(String(id)));
  const extraOrders = missingOrderIds.length
    ? await OrderProduct.find({ _id: { $in: missingOrderIds } }).select('displayName title startingNodeTitle sale.title').lean()
    : [];
  const orderById = new Map([...directOrders, ...extraOrders].map(o => [String(o._id), o]));

  const userById = new Map(users.map(u => [String(u._id), u]));
  const leadById = new Map(leads.map(l => [String(l._id), l]));
  const actionRuleById = new Map(actionRules.map(r => [String(r._id), r]));
  const otherRuleById = new Map(otherRules.map(r => [String(r._id), r]));

  const groupsMap = new Map();
  for (const row of rows) {
    const person = row.source === 'broadcast'
      ? leadById.get(String(row.clientId))
      : (row.clientId ? userById.get(String(row.clientId)) : leadById.get(String(row.leadId)));
    const actionRule = row.source === 'action' ? actionRuleById.get(String(row.ruleId)) : null;
    const otherRule = row.source !== 'action' ? otherRuleById.get(String(row.ruleId)) : null;
    const invoice = row.entityId ? invoiceById.get(String(row.entityId)) : null;
    const order = (row.entityId ? orderById.get(String(row.entityId)) : null)
      || (invoice?.orderId ? orderById.get(String(invoice.orderId)) : null);

    const triggerKey = row.action || (row.source === 'monthly_package' ? 'monthly_package' : row.source === 'broadcast' ? 'broadcast' : 'other');
    const triggerLabel = ACTIONS[triggerKey]?.label || sourceFallbackLabel(row.source);
    const trailName = actionRule?.name || otherRule?.name || sourceFallbackLabel(row.source);
    const { isDaily, scheduleLabel } = formatRepeatInfo(actionRule, row.step);
    const projectOrPackage = order?.displayName || order?.title || order?.sale?.title || order?.startingNodeTitle
      || row.eventDetails?.packageName || row.eventDetails?.projectName
      || (invoice?.invoiceNumber ? `Invoice #${invoice.invoiceNumber}` : '—');

    if (!groupsMap.has(triggerKey)) {
      groupsMap.set(triggerKey, { triggerKey, triggerLabel, trailName, users: [] });
    }
    groupsMap.get(triggerKey).users.push({
      id: String(row._id),
      source: row.source,
      status: row.status,
      audience: row.audience || 'customer',
      userName: person?.name || person?.email || person?.phone || 'Recipient',
      phone: person?.phone || person?.email || '—',
      projectOrPackage,
      isDaily,
      scheduleLabel,
      nextSendAt: row.dueAt,
      channel: row.channel || 'whatsapp',
      messagePreview: (row.text || row.subject || '').trim().slice(0, 140) || '—',
    });
  }

  return {
    window: mode,
    generatedAt: now.toISOString(),
    groups: [...groupsMap.values()].filter(g => g.users.length >= 1),
  };
}

module.exports = { reminderHistory, upcomingTriggerSchedule };
