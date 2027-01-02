const Lead = require('../models/leadModel');
const { EmailDraft, EmailPolicy } = require('../models/emailControlModel');
const { byKey } = require('./emailCatalog');
const { applyDefault, queueMail, recordHistory } = require('./emailController');
const { buildTemplatedMail } = require('./emailTemplates');
const { hasEmail, proposalValues } = require('./leadProposalMessage');
const { readHours } = require('./finalMessage');
const { normalizePhone } = require('./whatsappQueue');
const { hasConfirmedName } = require('./leadName');

// A name guessed from WhatsApp is never used to greet: the message goes without a name until it is confirmed.
const greetingName = lead => (hasConfirmedName(lead) ? lead.name : '');

// Send message on a lead's page: any lead, any stage, as many times as the admin wants. This file only decides which
// actions fit a lead and fills them from the saved lead. Templates, the review popup, sending, the WhatsApp queue and
// History are the normal ones. It sends nothing itself, never changes the stage and never starts the Final Message wait:
// that follows its own FinalMessage rows (helpers/finalMessage.js), and none is made here.
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const latestProposal = lead => [...(lead.proposals || [])].sort((a, b) => b.version - a.version)[0];
const emailOf = lead => (hasEmail(lead) ? lead.email : '');

// Each action this popup offers, in the dropdown's order. Other actions need data a lead doesn't have.
const TYPES = {
  'lead.message': { values: lead => ({ name: greetingName(lead) }) },
  'lead.created': { values: lead => ({ name: greetingName(lead) }) },
  'lead.proposal': {
    fits: lead => !!latestProposal(lead),
    values: lead => proposalValues(lead, latestProposal(lead)),
    requiredLinks: lead => [latestProposal(lead).downloadLink],
  },
  'lead.finalMessage': {
    note: 'This only sends the message. The lead does not move to Not Interested: use Send final message for that.',
    values: async lead => buildTemplatedMail('lead.finalMessage', lead, emailOf(lead), await readHours()).values,
  },
  'project.upgrade.started': {
    fits: lead => Boolean(lead?.convertedToUserId),
    values: lead => ({ name: greetingName(lead) }),
  },
  'project.upgrade.completed': {
    fits: lead => Boolean(lead?.convertedToUserId),
    values: lead => ({ name: greetingName(lead) }),
  },
};

async function typesFor(lead) {
  const keys = Object.keys(TYPES);
  const policies = await EmailPolicy.find({ event: { $in: keys } }).select('event mode migratedToTrailId').lean();
  const policyByEvent = new Map(policies.map(row => [row.event, row]));
  const trailBridge = require('./trailReviewBridge');
  const Trail = require('../models/communicationTrailModel');
  const migratedIds = [...new Set(policies.map(p => p.migratedToTrailId).filter(Boolean).map(String))];
  const trails = migratedIds.length ? await Trail.find({ _id: { $in: migratedIds } }).lean() : [];
  const trailById = new Map(trails.map(t => [String(t._id), t]));
  const off = new Set();
  for (const ev of keys) {
    const policy = policyByEvent.get(ev);
    if (policy?.migratedToTrailId) {
      const trail = trailById.get(String(policy.migratedToTrailId));
      if (!trailBridge.isTrailActiveForAudience(trail, 'client', ev) || trailBridge.actionControlForEvent(trail, ev) === 'off') off.add(ev);
    } else if (policy?.mode === 'off') {
      off.add(ev);
    }
  }
  return Object.entries(TYPES).filter(([, type]) => !type.fits || type.fits(lead)).map(([id, type]) => ({
    id, label: byKey.get(id).label, enabled: !off.has(id), ...(off.has(id) ? { reason: 'Off in Email Templates' } : {}), ...(type.note ? { note: type.note } : {}),
  }));
}

async function liveLead(leadId) {
  return Lead.findOne({ _id: leadId, deletedAt: null }).lean();
}

async function mailFor(event, lead) {
  const type = TYPES[event];
  return { to: hasEmail(lead) ? [lead.email] : [], phone: lead.phone, leadId: lead._id, interactiveReview: true, values: await type.values(lead), requiredLinks: type.requiredLinks?.(lead) };
}

/** The dropdown's list for this lead, read fresh each time. */
async function messageTypes(leadId) {
  const lead = await liveLead(leadId);
  return lead ? typesFor(lead) : [];
}

/** Prepares the review in the current request, so the portal opens the popup. Returns false when nothing could be prepared. */
async function prepare(lead) {
  const first = (await typesFor(lead)).find(type => type.enabled);
  if (!first) return false;
  const { draftId } = await queueMail(first.id, await mailFor(first.id, lead));
  await require('./actionEvents').leadMessageSent(lead).catch(err => console.error('[action lead.message]', err.message));
  return !!draftId;
}

// Reuse the final-message templates as an ordinary reviewed message: no FinalMessage row or timer.
async function prepareNotNow(lead) {
  // A status change can be saved while an earlier Negative send is still in flight.
  // Do not start a new review until the previous tracked cycle has settled.
  const result = await require('./finalMessageCycle').reconcileCycle(lead._id);
  if (result === 'pending') fail('The previous final message is still being sent. Try again after it finishes.');
  await require('./leadContactBlock').assertMayContact(lead);
  const type = (await typesFor(lead)).find(item => item.id === 'lead.finalMessage');
  if (!type?.enabled) return false;
  const { draftId } = await queueMail(type.id, await mailFor(type.id, lead));
  return Boolean(draftId);
}

/** The first dropdown. Only an untouched draft moves; values and contacts always come from the saved lead. */
async function changeMessageType(draftId, event, actor) {
  const draft = await EmailDraft.findOne({ _id: draftId, leadId: { $ne: null } }).select('leadId').lean();
  if (!draft) fail('This message is no longer available.', 404);
  const lead = await liveLead(draft.leadId);
  if (!lead) fail('This lead is no longer available.', 404);
  const type = (await typesFor(lead)).find(row => row.id === event);
  if (!type) fail('Choose a message type for this lead.', 400);
  if (!type.enabled) fail(`${type.label} is Off in Email Templates.`);
  const mail = await mailFor(event, lead);
  const content = await applyDefault(event, mail, mail.values);
  if (!content) fail(`${type.label} is Off in Email Templates.`);
  const moved = await EmailDraft.findOneAndUpdate({ _id: draftId, status: 'pending', attemptCount: 0, 'delivery.lockedAt': null }, { $set: {
    event, values: mail.values, requiredLinks: mail.requiredLinks || [], to: mail.to, whatsappTo: normalizePhone(mail.phone),
    subject: content.subject, text: content.text, plain: content.plain, html: content.html,
    templateName: content.templateName, sourceTemplateId: content.sourceTemplateId,
    trailId: content.trailId || null, trailAudience: content.trailAudience || null,
  } }, { new: true });
  if (!moved) fail('This message has already been decided.');
  await recordHistory(moved, actor);
}

const CHANNEL_WORDS = { email: 'Email sent', whatsapp: 'WhatsApp queued' };

function formatManualFollowUpNote({ channels, subject, body }) {
  const channelWords = (channels?.length ? channels : ['whatsapp']).map(ch => CHANNEL_WORDS[ch] || ch).join(', ');
  const cleanSubject = channels?.includes('email') && subject ? String(subject).trim() : '';
  const cleanBody = String(body || '').trim();
  const parts = [`Manual message (${channelWords}):`];
  if (cleanSubject) parts.push(`Subject: ${cleanSubject}`);
  if (cleanBody) parts.push(cleanBody);
  return parts.join('\n\n');
}

/** One line on the lead's timeline after a send. Retries can't add it twice; the stage is untouched. */
async function recordOnTimeline(draftId) {
  const draft = await EmailDraft.findById(draftId).select('leadId event actor delivery subject text plain').lean();
  if (!draft?.leadId) return;
  const lead = await Lead.findById(draft.leadId).select('status').lean();
  if (!lead) return;
  const channelsList = draft.delivery?.channels?.length ? draft.delivery.channels : ['email'];
  const channels = channelsList.map(channel => CHANNEL_WORDS[channel]).join(', ');
  const note = draft.event === 'reminder.automated'
    ? formatManualFollowUpNote({
      channels: channelsList,
      subject: draft.delivery?.subject || draft.subject,
      body: draft.plain || draft.delivery?.text || draft.text,
    })
    : `Message: ${byKey.get(draft.event)?.label || draft.event}. ${channels}.`;
  const now = new Date();
  await Lead.updateOne({ _id: lead._id, 'followUps.messageDraftId': { $ne: draft._id } }, { $push: { followUps: {
    messageDraftId: draft._id, note, badge: lead.status, date: now, createdAt: now, createdBy: draft.actor,
  } } });
}

async function getClientOrdersForLead(lead) {
  if (!lead?.convertedToUserId) return [];
  const User = require('../models/userModel');
  const Order = require('../models/orderProductModel');
  const Invoice = require('../models/invoiceModel');
  const { buildActionMessageValues } = require('./actionRuleWorker');
  const [clientDoc, orders] = await Promise.all([
    User.findById(lead.convertedToUserId).select('name email phone').lean(),
    Order.find({
      userId: lead.convertedToUserId,
      orderVisibility: { $ne: 'cancelled' },
      status: { $ne: 'cancelled' },
    }).sort({ createdAt: -1 }).lean(),
  ]);
  if (!orders.length) return [];
  const orderIds = orders.map(o => o._id);
  const invoices = await Invoice.find({
    orderId: { $in: orderIds },
    status: { $ne: 'cancelled' },
  }).sort({ createdAt: -1 }).lean();
  const invByOrder = new Map();
  for (const inv of invoices) {
    const k = String(inv.orderId);
    const existing = invByOrder.get(k);
    if (!existing) {
      invByOrder.set(k, inv);
    } else if (existing.status === 'paid' && inv.status !== 'paid') {
      invByOrder.set(k, inv);
    }
  }
  const items = [];
  for (const order of orders) {
    const inv = invByOrder.get(String(order._id)) || null;
    const richValues = buildActionMessageValues({
      client: clientDoc || lead,
      order,
      invoice: inv,
      action: 'lead.message',
    });
    const label = order?.orderItems?.[0]?.name || order?.servicePlanSnapshot?.serviceName || (order.isServicePlan ? 'Service Plan' : 'Project');
    const st = order.isServicePlan ? (order.servicePlanStatus || order.status) : order.status;
    items.push({
      id: String(order._id),
      label: st ? `${label} (${st})` : label,
      isServicePlan: Boolean(order.isServicePlan),
      status: st || '',
      values: { ...richValues, name: greetingName(lead) || clientDoc?.name || '' },
    });
    if (!order.isServicePlan && Array.isArray(order.complimentaryUpgrades) && order.complimentaryUpgrades.length) {
      const { formatWorkType } = require('./complimentaryUpgrade');
      const sortedUpgrades = [...order.complimentaryUpgrades].sort((a, b) => {
        if (a.status === 'in_progress' && b.status !== 'in_progress') return -1;
        if (b.status === 'in_progress' && a.status !== 'in_progress') return 1;
        return new Date(b.startedAt || 0) - new Date(a.startedAt || 0);
      });
      for (const upg of sortedUpgrades) {
        const upgValues = buildActionMessageValues({
          client: clientDoc || lead,
          order,
          invoice: inv,
          action: upg.status === 'completed' ? 'project.upgrade_completed' : 'project.upgrade_started',
          event: { details: { upgradeId: String(upg._id) } },
        });
        const statusWord = upg.status === 'completed' ? 'Completed' : 'In Progress';
        const dateWord = upg.startedAt ? new Date(upg.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
        items.push({
          id: `${order._id}:${upg._id}`,
          label: `${label} — Complimentary Upgrade #${upg.upgradeNumber} (${formatWorkType(upg.workType)} · ${statusWord}${dateWord ? ` · ${dateWord}` : ''})`,
          isServicePlan: false,
          isComplimentaryUpgrade: true,
          status: upg.status,
          values: { ...upgValues, name: greetingName(lead) || clientDoc?.name || '' },
        });
      }
    }
  }
  return items;
}

async function notifyAdminOfManualLeadMessage({ lead, channel, subject, renderedBody, actorId }) {
  try {
    const { teamContacts } = require('./teamContacts');
    const contacts = await teamContacts();
    const adminEmails = [...new Set(contacts.map(row => row.email).filter(Boolean))];
    const hasWhatsApp = contacts.some(row => Array.isArray(row.numbers) && row.numbers.length > 0);
    if (!adminEmails.length || !hasWhatsApp) {
      return { notified: false, notice: 'Admin WhatsApp number not configured in Settings' };
    }
    let actorName = '';
    if (actorId) {
      const User = require('../models/userModel');
      const actor = await User.findById(actorId).select('name').lean().catch(() => null);
      actorName = String(actor?.name || '').trim();
    }
    const displayName = lead.name || (lead.nameFromWhatsapp ? '(Unconfirmed WhatsApp name)' : 'Unnamed Lead');
    const channelLabel = channel === 'both' ? 'WhatsApp + Email' : channel === 'email' ? 'Email' : 'WhatsApp';
    const lines = [
      'Manual message sent to Lead/Client:',
      `Name: ${displayName}`,
      ...(lead.businessName ? [`Business: ${lead.businessName}`] : []),
      ...(lead.phone ? [`Phone: ${lead.phone}`] : []),
      `Channel: ${channelLabel}`,
      ...(actorName ? [`Sent by: ${actorName}`] : []),
      ...(channel !== 'whatsapp' && subject ? [`Subject: ${subject}`] : []),
      '',
      'Message:',
      String(renderedBody || '').trim(),
    ];
    const adminDedupeKey = `lead-direct-admin:${String(lead._id)}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const { sendSystemMail } = require('./emailController');
    const adminStatus = await sendSystemMail(
      'reminder.automated',
      {
        reviewed: true,
        trailAudience: 'admin',
        to: adminEmails,
        subject: `Manual message sent: ${displayName}`,
        text: lines.join('\n'),
        values: {},
      },
      adminDedupeKey,
      '/admin/leads/notify-admin',
      { channel: 'whatsapp' },
    );
    if (adminStatus === 'sent') return { notified: true, notice: 'Admin notified on WhatsApp' };
    return { notified: false, notice: 'Admin WhatsApp alert could not be queued' };
  } catch {
    return { notified: false, notice: 'Admin WhatsApp alert could not be queued' };
  }
}

async function sendDirectLeadMessage(lead, { channel = 'whatsapp', subject = '', text = '', event = 'lead.message', orderId = null, customValues = null, skipMissing = false, includeStopFooter = false, notifyAdmin = false } = {}, actorId = null) {
  const cleanText = String(text || '').trim();
  if (!cleanText) fail('Please write a message first.', 400);
  const cleanChannel = ['whatsapp', 'email', 'both'].includes(channel) ? channel : 'whatsapp';
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (cleanChannel !== 'whatsapp' && !cleanSubject) fail('Please enter an email subject.', 400);

  const { buildActionMessageValues, normalizePlaceholders } = require('./actionRuleWorker');
  const normalizedText = normalizePlaceholders(cleanText);
  const normalizedSubject = normalizePlaceholders(cleanSubject);

  const type = TYPES[event] || TYPES['lead.message'];
  let values = type ? await type.values(lead) : { name: greetingName(lead) };
  if (lead.convertedToUserId) {
    const User = require('../models/userModel');
    const Order = require('../models/orderProductModel');
    const Invoice = require('../models/invoiceModel');
    const [rawOrderId, rawUpgradeId] = String(orderId || '').split(':');
    const orderQuery = rawOrderId
      ? { _id: rawOrderId, userId: lead.convertedToUserId, orderVisibility: { $ne: 'cancelled' }, status: { $ne: 'cancelled' } }
      : { userId: lead.convertedToUserId, orderVisibility: { $ne: 'cancelled' }, status: { $ne: 'cancelled' } };
    const needsCredentials = /clientCredentials/i.test(`${normalizedSubject} ${normalizedText}`);
    const [clientDoc, order] = await Promise.all([
      User.findById(lead.convertedToUserId).select('name email phone').lean(),
      Order.findOne(orderQuery).sort({ createdAt: -1 }).lean(),
    ]);
    const invFilter = order
      ? { orderId: order._id, status: { $ne: 'cancelled' } }
      : { userId: lead.convertedToUserId, status: { $ne: 'cancelled' } };
    const orderInvoices = await Invoice.find(invFilter).sort({ createdAt: -1 }).lean();
    const invoice = orderInvoices.find(inv => inv.status !== 'paid') || orderInvoices[0] || null;
    const clientCredentials = needsCredentials
      ? await require('./clientCredentialsFormatter').resolveClientCredentialsText(clientDoc || lead)
      : '';
    const richValues = buildActionMessageValues({
      client: clientDoc || lead,
      order: order || null,
      invoice: invoice || null,
      action: event,
      clientCredentials,
      ...(rawUpgradeId ? { event: { details: { upgradeId: rawUpgradeId } } } : {}),
    });
    values = { ...values, ...richValues, name: greetingName(lead) || clientDoc?.name || '' };
  } else {
    const baseValues = buildActionMessageValues({ client: lead, order: null, invoice: null, action: event });
    values = { ...values, ...baseValues, name: greetingName(lead) || '' };
  }

  if (customValues && typeof customValues === 'object' && !Array.isArray(customValues)) {
    for (const [k, v] of Object.entries(customValues)) {
      if (typeof v === 'string' && v.trim()) values[k] = v.trim();
    }
  }

  if (skipMissing) {
    if (!String(values.package || '').trim()) values.package = 'your package';
    if (!String(values.packageName || '').trim()) values.packageName = 'your package';
    if (!String(values.plan || '').trim()) values.plan = 'your plan';
    if (!String(values.planName || '').trim()) values.planName = 'your plan';
    if (!String(values.project || '').trim()) values.project = 'your project';
  }

  const { placeholders } = require('./emailMarkup');
  const missing = placeholders(normalizedText).filter(k => k !== 'name' && !String(values[k] ?? '').trim());
  if (missing.length && !skipMissing) {
    fail(`Missing values for ${missing.map(k => `{{${k}}}`).join(', ')} on this lead. Edit or remove those placeholders before sending.`, 400);
  }

  const requiredLinks = type?.requiredLinks ? type.requiredLinks(lead) : [];
  const to = emailOf(lead) ? [emailOf(lead)] : [];
  if (cleanChannel === 'email' && !to.length) fail('Lead has no valid email address.', 409);
  if (cleanChannel === 'whatsapp' && !lead.phone) fail('Lead has no WhatsApp number.', 409);

  let finalText = normalizedText;
  if (includeStopFooter) {
    const { getOptOutSettings, formatWhatsAppFooter, appendWhatsAppFooter } = require('./offerOptOut');
    const optSettings = await getOptOutSettings();
    finalText = appendWhatsAppFooter(finalText, formatWhatsAppFooter(optSettings));
  }

  const dedupeKey = `lead-direct:${String(lead._id)}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const { sendSystemMail } = require('./emailController');
  const effectiveSubject = normalizedSubject || byKey.get(event)?.label || 'Message';
  const status = await sendSystemMail(
    'reminder.automated',
    {
      reviewed: true,
      to,
      phone: lead.phone,
      leadId: lead._id,
      subject: effectiveSubject,
      text: finalText,
      values,
      requiredLinks,
    },
    dedupeKey,
    '/admin/leads',
    { channel: cleanChannel },
  );
  if (status === 'not-sent') fail('This lead cannot be reached on the selected channel.', 409);

  const { compose, render } = require('./emailMarkup');
  const sentDraft = await EmailDraft.findOne({ dedupeKey }).select('_id plain delivery text subject').lean();
  const renderedBody = String(
    sentDraft?.plain
    || sentDraft?.delivery?.text
    || sentDraft?.text
    || compose(render(finalText, values)).text
    || '',
  ).trim();

  let credited = false;
  if (sentDraft?._id && actorId) {
    const upd = await Lead.updateOne(
      { _id: lead._id, 'followUps.messageDraftId': sentDraft._id },
      { $set: { 'followUps.$.createdBy': actorId } },
    );
    credited = Boolean(upd.matchedCount);
  }
  const alreadyLogged = credited || (sentDraft?._id && await Lead.exists({ _id: lead._id, 'followUps.messageDraftId': sentDraft._id }));
  if (!alreadyLogged) {
    const now = new Date();
    const channelsList = cleanChannel === 'both' ? ['email', 'whatsapp'] : [cleanChannel];
    const note = formatManualFollowUpNote({ channels: channelsList, subject: effectiveSubject, body: renderedBody });
    await Lead.updateOne(
      { _id: lead._id },
      {
        $push: {
          followUps: {
            ...(sentDraft?._id ? { messageDraftId: sentDraft._id } : {}),
            note,
            badge: lead.status,
            date: now,
            createdAt: now,
            createdBy: actorId || undefined,
          },
        },
      },
    );
  }

  let adminResult = null;
  if (notifyAdmin === true) {
    adminResult = await notifyAdminOfManualLeadMessage({
      lead,
      channel: cleanChannel,
      subject: effectiveSubject,
      renderedBody,
      actorId,
    });
  }

  return {
    status,
    channel: cleanChannel,
    ...(adminResult ? { adminNotified: adminResult.notified, adminNotice: adminResult.notice } : {}),
  };
}

async function resolveEditableSystemOption(event, typeMeta) {
  const { EmailTemplate } = require('../models/emailControlModel');
  const { systemTemplate } = require('./emailTemplates');
  const trailBridge = require('./trailReviewBridge');
  const { channelFor } = require('./emailCatalog');

  const active = await trailBridge.activeTrailForEvent(event).catch(() => ({ migrated: false }));
  if (active?.migrated && active.trail && trailBridge.isTrailActiveForAudience(active.trail, active.audience, event)) {
    const tpl = await trailBridge.resolveTrailTemplate(active.trail._id, active.audience, null, event).catch(() => null);
    if (tpl) {
      const ch = await trailBridge.trailChannelForDraft({
        trailId: active.trail._id,
        trailAudience: active.audience,
        event,
        sourceTemplateId: tpl._id,
      }).catch(() => null);
      return {
        id: event,
        label: typeMeta.label,
        note: typeMeta.note || '',
        channel: ['whatsapp', 'email', 'both'].includes(ch) ? ch : 'whatsapp',
        subject: String(tpl.subject || ''),
        text: String(tpl.text || ''),
        templateId: String(tpl._id),
        templateName: tpl.name || typeMeta.label,
        trailId: String(active.trail._id),
        trailAudience: active.audience || 'client',
        system: false,
      };
    }
  }

  const policy = await EmailPolicy.findOne({ event }).lean();
  const chosen = policy?.defaultTemplate ? await EmailTemplate.findOne({ _id: policy.defaultTemplate, event }).lean() : null;
  const tpl = chosen || await systemTemplate(event).catch(() => null);
  if (!tpl) return null;
  const ch = ['whatsapp', 'email', 'both'].includes(policy?.channel) ? policy.channel : (channelFor(event) || 'whatsapp');
  return {
    id: event,
    label: typeMeta.label,
    note: typeMeta.note || '',
    channel: ch,
    subject: String(tpl.subject || ''),
    text: String(tpl.text || ''),
    templateId: String(tpl._id),
    templateName: tpl.name || typeMeta.label,
    trailId: null,
    trailAudience: null,
    system: Boolean(tpl.system),
  };
}

async function getSystemMessageOptions(lead) {
  const eligible = Object.entries(TYPES)
    .filter(([, type]) => !type.fits || type.fits(lead))
    .map(([id, type]) => ({
      id,
      label: byKey.get(id)?.label || id,
      note: type.note || '',
    }));
  const resolved = await Promise.all(eligible.map(t => resolveEditableSystemOption(t.id, t).catch(() => null)));
  return resolved.filter(Boolean);
}

async function saveSystemMessageOption(lead, event, { name, channel, subject, text } = {}) {
  const type = TYPES[event];
  if (!type) fail('Unknown system message.', 404);
  if (type.fits && !type.fits(lead)) fail('This system message is not available for this lead.', 400);

  const cleanText = String(text || '').trim();
  if (!cleanText) fail('Please write a message first.', 400);
  const cleanChannel = ['whatsapp', 'email', 'both'].includes(channel) ? channel : 'whatsapp';
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (cleanChannel !== 'whatsapp' && !cleanSubject) fail('Please enter an email subject.', 400);

  const meta = { id: event, label: byKey.get(event)?.label || event, note: type.note || '' };
  const current = await resolveEditableSystemOption(event, meta);
  if (!current) fail('System message template not found.', 404);

  const nextName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : current.templateName;

  if (current.trailId) {
    await require('./trailReviewBridge').updateTrailTemplate({
      trailId: current.trailId,
      trailAudience: current.trailAudience || 'client',
      templateId: current.templateId,
      event,
      name: nextName,
      channel: cleanChannel,
      subject: cleanSubject || current.subject || meta.label,
      text: cleanText,
    });
  } else {
    const { EmailTemplate } = require('../models/emailControlModel');
    const setFields = {
      subject: cleanSubject || current.subject || meta.label,
      text: cleanText,
      ...(!current.system && nextName ? { name: nextName } : {}),
    };
    await EmailTemplate.updateOne({ _id: current.templateId }, { $set: setFields });
    await EmailPolicy.findOneAndUpdate(
      { event },
      { $set: { channel: cleanChannel } },
      { upsert: true },
    );
  }

  return resolveEditableSystemOption(event, meta);
}

module.exports = {
  prepare,
  prepareNotNow,
  messageTypes,
  changeMessageType,
  recordOnTimeline,
  sendDirectLeadMessage,
  getClientOrdersForLead,
  getSystemMessageOptions,
  saveSystemMessageOption,
};
