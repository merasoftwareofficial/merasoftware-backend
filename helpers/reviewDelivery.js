const { randomUUID } = require('node:crypto');
const { EmailDraft, EmailPolicy, EmailHistory } = require('../models/emailControlModel');
const { normalizePhone, normalizeStoredPhone, savedPhoneFor, teamPhoneRows, enqueueWhatsAppForEmail } = require('./whatsappQueue');
const { channelFor, isAdminRecipientEvent } = require('./emailCatalog');
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

async function availability(draft) {
  const emails = draft.to || [];
  const email = emails.length > 0 && emails.every(value => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value));
  let isAdminRun = false;
  if (draft.reminderRunId) {
    const run = await require('../models/communicationReminderRunModel').findById(draft.reminderRunId).select('source audience').lean();
    isAdminRun = run?.audience === 'admin';
    if (run?.source === 'broadcast') {
      const result = await require('./communicationReminderEligibility').maySendReminder(draft.reminderRunId);
      if (!result.allowed) fail(result.reason);
      const recipients = result.candidate.phones.map((phone, index) => ({ ...(emails[0] ? { email: emails[0] } : {}), phone, ...(index ? { alt: true } : {}) }));
      return choicesFor(draft, { email: email && result.candidate.emails.includes(emails[0]), whatsapp: recipients.length > 0, recipients });
    }
  }
  // Team mail to the admins: the numbers saved in Admin → Settings, and WhatsApp goes to every admin that has one
  // (an admin without a number still gets the email). Everyone else: each recipient must have a number.
  const team = isAdminRun || draft.trailAudience === 'admin' || isAdminRecipientEvent(draft.event);
  if (team && emails.length) {
    const rows = (await Promise.all(emails.map(async address => await teamPhoneRows(draft, address, { forceTeam: team })
      || [{ email: address, phone: normalizePhone(await savedPhoneFor(address)) }]))).flat();
    return choicesFor(draft, { email, whatsapp: rows.some(row => row.phone), recipients: rows });
  }
  const recipients = emails.length
    ? await Promise.all(emails.map(async address => ({
      email: address,
      phone: emails.length === 1 && draft.whatsappTo
        ? normalizeStoredPhone(draft.whatsappTo)
        : normalizePhone(await savedPhoneFor(address)),
    })))
    : [{ phone: normalizeStoredPhone(draft.whatsappTo) }];
  // Each recipient's alternate number too, as its own row (helpers/contactNumbers.js); never for security messages.
  const all = recipients.every(row => row.phone) ? await require('./contactNumbers').withAltNumbers(draft, recipients) : recipients;
  return choicesFor(draft, { email, whatsapp: recipients.length > 0 && recipients.every(row => row.phone), recipients: all });
}
async function choicesFor(draft, { email, whatsapp: reachable, recipients: all }) {
  const whatsapp = !draft.event?.startsWith('website.subscription.') && process.env.ENABLE_WHATSAPP === 'true' && reachable;
  const phoneReason = process.env.ENABLE_WHATSAPP !== 'true' ? 'WhatsApp is off on the server.' : 'A valid saved phone number is missing.';
  return {
    choices: [
      { id: 'email', label: 'Email', enabled: !!email, reason: email ? '' : 'A valid email address is missing.' },
      { id: 'whatsapp', label: 'WhatsApp', enabled: !!whatsapp, reason: whatsapp ? '' : phoneReason },
      { id: 'both', label: 'Both', enabled: !!email && !!whatsapp, reason: !email ? 'A valid email address is missing.' : !whatsapp ? phoneReason : '' },
    ],
    // The review opens on the action's own "Send via"; the reviewer may change it for this message.
    defaultChannel: draft.event ? await actionChannel(draft.event, draft) : email && whatsapp ? 'both' : email ? 'email' : 'whatsapp',
    recipients: all,
  };
}
// The action's "Send via" (emailCatalog.js channelFor): every send without an explicit choice uses it.
async function actionChannel(event, draft = null) {
  if (draft?.trailId) {
    const trailChannel = await require('./trailReviewBridge').trailChannelForDraft(draft);
    if (trailChannel) return trailChannel;
  }
  if (process.env.ACTION_RULES_ENABLED === 'true' && process.env.ACTION_RULES_LEGACY_ENABLED === 'true' && event) {
    const ActionRule = require('../models/communicationActionRuleModel');
    const rule = await ActionRule.findOne({ migratedFrom: `template:${event}` }).select('steps.channel').lean();
    if (rule?.steps?.[0]?.channel) return channelFor(event, { channel: rule.steps[0].channel });
  }
  return channelFor(event, await EmailPolicy.findOne({ event }).select('channel').lean());
}
function channelsFor(selection) {
  if (!['email', 'whatsapp', 'both'].includes(selection)) fail('Choose Email, WhatsApp or Both.', 400);
  return selection === 'both' ? ['email', 'whatsapp'] : [selection];
}
const selectionFor = channels => channels.length === 2 ? 'both' : channels[0];

async function deliver({ draft, actor, decision, sendEmail, recordHistory, reviewedMail, validateContent }) {
  if (draft.trailId) {
    await require('./trailReviewBridge').assertTrailEnabled(draft.trailId);
  } else {
    const migratedRule = process.env.ACTION_RULES_ENABLED === 'true' && process.env.ACTION_RULES_LEGACY_ENABLED === 'true' && draft.event
      ? await require('../models/communicationActionRuleModel').findOne({ migratedFrom: `template:${draft.event}` }).select('enabled control').lean()
      : null;
    if (migratedRule) {
      if (!migratedRule.enabled || migratedRule.control === 'off') fail('Messages for this action are Off.');
    } else if (draft.event !== 'reminder.automated') {
      const policy = await EmailPolicy.findOne({ event: draft.event }).lean();
      if (policy?.mode === 'off') fail('Messages for this action are Off.');
    }
  }
  if (draft.status === 'staged' || draft.status === 'skipped') fail('Draft is unavailable.');
  if (draft.event.startsWith('website.subscription.') && decision.channels !== 'email') fail('Subscription confirmation requires email.');
  const owner = randomUUID(), now = new Date();
  const claim = await EmailDraft.findOneAndUpdate({ _id: draft._id,
    $or: [{ 'delivery.lockUntil': null }, { 'delivery.lockUntil': { $lte: now } }],
  }, { $set: { 'delivery.lockOwner': owner, 'delivery.lockUntil': new Date(now.getTime() + 120000) } }, { new: true });
  if (!claim) fail('This message is being processed. Please wait.');
  const renew = setInterval(() => EmailDraft.updateOne({ _id: draft._id, 'delivery.lockOwner': owner }, { $set: { 'delivery.lockUntil': new Date(Date.now() + 120000) } }).catch(() => {}), 30000);
  renew.unref?.();
  try {
    let current = claim.toObject();
    if (!current.delivery?.channels?.length) {
      if (current.status !== 'pending' || current.attemptCount) fail('The first send attempt already locked this message.');
      const available = await availability(current);
      const channels = channelsFor(decision.channels);
      if (!available.choices.find(row => row.id === decision.channels)?.enabled) fail(available.choices.find(row => row.id === decision.channels)?.reason || 'Channel unavailable.');
      const effectiveSubject = String(decision.subject || '').trim()
        || (decision.channels === 'whatsapp' ? (current.subject || require('./actionEvents').ACTIONS?.[current.trailTrigger]?.label || 'Message') : '');
      validateContent(effectiveSubject, decision.text);
      const { withRequiredLinks } = require('./emailMarkup');
      const frozen = reviewedMail(current, withRequiredLinks(decision.text, current.requiredLinks, current.values));
      const selected = decision.templateId && decision.templateId !== 'current'
        ? (current.trailId
          ? await require('./trailReviewBridge').resolveTrailTemplate(current.trailId, current.trailAudience, decision.templateId, current.event, current.trailTrigger)
          : await require('./emailTemplates').resolveTemplate(current.event, decision.templateId))
        : null;
      await EmailDraft.updateOne({ _id: current._id, 'delivery.lockOwner': owner }, { $set: {
        subject: effectiveSubject, ...frozen,
        ...(selected ? { sourceTemplateId: selected._id, templateName: selected.name } : {}),
        'delivery.channels': channels, 'delivery.subject': effectiveSubject, 'delivery.text': frozen.text,
        'delivery.recipients': available.recipients.filter(row => row.phone), 'delivery.lockedAt': now,
        'delivery.emailStatus': channels.includes('email') ? 'pending' : 'not-selected',
        'delivery.whatsappStatus': channels.includes('whatsapp') ? 'pending' : 'not-selected',
      } });
      current = (await EmailDraft.findById(current._id)).toObject();
    } else if (decision.channels && decision.channels !== selectionFor(current.delivery.channels)) {
      fail('The first send attempt locked the selected channels. Retry the original selection.');
    }
    const delivery = current.delivery;
    const errors = [];
    if (delivery.channels.includes('email') && !['sent', 'queued'].includes(delivery.emailStatus)) {
      const accepted = current.providerId || await EmailHistory.exists({ draftId: current._id, status: 'sent', providerId: { $nin: [null, ''] } });
      if (accepted) {
        delivery.emailStatus = 'sent';
      } else if (current.fromActionRule) {
        try {
          await require('./whatsappQueue').enqueueEmailForDraft({ ...current, subject: delivery.subject });
          delivery.emailStatus = 'queued';
        } catch (error) {
          delivery.emailStatus = 'failed';
          errors.push(error.message);
        }
      } else {
        try {
          await sendEmail({ choice: 'send', subject: delivery.subject, text: delivery.text });
          delivery.emailStatus = 'sent';
        } catch (error) {
          const recorded = await EmailHistory.exists({ draftId: current._id, status: 'sent', providerId: { $nin: [null, ''] } });
          if (recorded) delivery.emailStatus = 'sent';
          else { delivery.emailStatus = 'failed'; errors.push(error.message); }
        }
      }
      await EmailDraft.updateOne({ _id: current._id, 'delivery.lockOwner': owner }, { $set: { 'delivery.emailStatus': delivery.emailStatus } });
    }
    if (delivery.channels.includes('whatsapp') && delivery.whatsappStatus !== 'queued') {
      try {
        if (current.reminderRunId) {
          const eligibility = await require('./communicationReminderEligibility').maySendReminder(current.reminderRunId);
          if (!eligibility.allowed) throw new Error(`Reminder not queued: ${eligibility.reason}`);
        }
        if (!await require('./reservationReminderEligibility').maySendReservationReminder(current)) throw new Error('Reservation reminder is no longer eligible.');
        if (!await require('./packageStartReminderEligibility').maySendPackageStartReminder(current)) throw new Error('Package request reminder is no longer eligible.');
        if (!await require('./offerPaymentReminderEligibility').maySendOfferPaymentReminder(current)) throw new Error('Offer payment reminder is no longer eligible.');
        await enqueueWhatsAppForEmail({ ...current, subject: delivery.subject }, { recipients: delivery.recipients, strict: true });
        delivery.whatsappStatus = 'queued';
      } catch (error) { delivery.whatsappStatus = 'failed'; errors.push(error.message); }
    }
    const status = errors.length ? 'failed' : (delivery.channels.includes('email') && delivery.emailStatus === 'sent') ? 'sent' : 'queued';
    // Same rule as the email path: once the provider accepted the mail, a failed result write is
    // logged and repaired from the audit row (emailOutbox.reconcileSent), never reported as a failed send.
    const accepted = delivery.emailStatus === 'sent';
    const tolerate = error => { if (!accepted) throw error; console.error('[email] Delivered; could not record the result:', error.message); };
    await EmailDraft.updateOne({ _id: current._id, 'delivery.lockOwner': owner }, { $set: { status, failure: errors.join(' '), 'delivery.whatsappStatus': delivery.whatsappStatus, 'delivery.failure': errors.join(' ') } }).catch(tolerate);
    const result = await EmailDraft.findById(current._id);
    await recordHistory(result, actor, true).catch(tolerate);
    return { status, sentAt: result.sentAt, event: result.event, reference: result.reference,
      delivery: { channels: delivery.channels, email: delivery.emailStatus, whatsapp: delivery.whatsappStatus, failure: errors.join(' ') } };
  } finally {
    clearInterval(renew);
    await EmailDraft.updateOne({ _id: draft._id, 'delivery.lockOwner': owner }, { $unset: { 'delivery.lockOwner': 1, 'delivery.lockUntil': 1 } });
  }
}
module.exports = { availability, actionChannel, deliver, selectionFor, channelsFor };
