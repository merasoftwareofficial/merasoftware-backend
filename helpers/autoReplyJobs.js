const crypto = require('node:crypto');
const Lead = require('../models/leadModel');
const ActionRule = require('../models/communicationActionRuleModel');
const { AUTO_REPLY_EVENT, FinalMessage, Inbox, Lock, OUR_SIDE_REPLIED, Queue, Rule, State, STATE_ID, finishedExpiry } = require('../whatsapp/src/models.js');
const { enabled: actionRulesEnabled, whatsappAdReceived } = require('./actionEvents');
const { RULE_KEY } = require('../whatsapp/src/autoReplyRules.js');
const { CONTACTED, DEAD, INQUIRY, NEGATIVE } = require('./leadStatuses');
const { clearClientDead, endFinalMessage, findAccountsByPhone, findLeadsByContactNumber, isKnownPerson, liveFirst, phoneKey } = require('./leadPhone');
const { linkPersonLead } = require('./personLead');
const { replyText } = require('./autoReplyContent');
const { comeBackByPhone } = require('./finalMessageComeback');
const { enqueueWhatsApp, normalizePhone } = require('./whatsappQueue');
const { ensureWonLead, isClient } = require('./wonLead');
const { hasConfirmedName } = require('./leadName');
const { guessFromProfileName } = require('./whatsappProfileName');
const { DEFAULT_AD_MESSAGE } = require('../whatsapp/src/autoReplyRules.js');

// Every minute (index.js): turns recognised messages into a lead and a queued reply, as the admin's switches say.
// Never sends: the reply goes into the queue and waits its turn like every other message (whatsapp/src/sender.js).
const LOCK_ID = 'auto-reply-job';
const LOCK_MS = 120_000;
const BATCH = 50;
const SOURCE = 'WhatsApp ad';
const OFF_REASON = 'Not sent: Auto Reply replies were turned off.';
const UNSETTLED = ['pending', 'sending', 'failed']; // a failed reply can still be sent again by hand from Queue History
const TEAM_ROLES = ['admin', 'manager', 'developer'];
const IN_TRANSIT = ['pending', 'sending'];

const readSwitches = async () => {
  const state = await State.findById(STATE_ID).select('autoReply').lean();
  return { recognise: !!state?.autoReply?.recognise, sendReplies: !!state?.autoReply?.sendReplies, addLeads: !!state?.autoReply?.addLeads };
};

/** Turning replies off stops the ones still waiting too. A reply the sender has already claimed is left alone. */
async function cancelWaitingReplies() {
  const { modifiedCount } = await Queue.updateMany({ event: AUTO_REPLY_EVENT, status: 'pending' },
    { $set: { status: 'cancelled', lastError: OFF_REASON, expiresAt: finishedExpiry(new Date()) } });
  return modifiedCount;
}

const inquiryDetails = row => ({ inboxId: row._id, message: row.text, firstAt: row.sentAt, lastAt: row.sentAt, profileName: row.profileName || '' });
const dayLabel = date => new Date(date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });

/** One remark per message, in one write with the lead's change, so a retry after a crash can't add it twice. */
async function addRemark(lead, row, { status = lead.status, cameBackFrom } = {}) {
  const note = `New WhatsApp ad message on ${dayLabel(row.sentAt)}: ${row.text}${cameBackFrom ? `\nCame back from ${cameBackFrom}.` : ''}`;
  const changes = { status };
  if (lead.deletedAt) Object.assign(changes, { deletedAt: null, deletedBy: null });
  if (lead.inquiry) changes['inquiry.lastAt'] = row.sentAt;
  else if (status === INQUIRY) changes.inquiry = inquiryDetails(row);
  const date = new Date();
  await Lead.updateOne({ _id: lead._id, 'followUps.inboxId': { $ne: row._id } },
    { $set: changes, $push: { followUps: { inboxId: row._id, note, badge: status, date, createdAt: date } } });
  await Inbox.updateOne({ _id: row._id }, { $set: { matchedLeadId: lead._id } });
}

async function reopen(lead, row, cameBackFrom) {
  await endFinalMessage(lead._id);
  // A trashed Matured lead stays Matured: it belongs to a client.
  const status = lead.convertedToUserId ? lead.status : hasConfirmedName(lead) ? CONTACTED : INQUIRY;
  await addRemark(lead, row, { status, cameBackFrom });
}

/** Records the message on this person's one lead. Returns 'created' when a new lead was made, else 'updated'. */
async function recordKnownPerson(row, accounts) {
  // Dead for good after a closure message: they come back first (Neutral, or Inquiry with no name), as from any other
  // message, so the Final Message job and this one agree whichever runs first. The remark below then goes on that lead.
  await comeBackByPhone(row.phone);
  const client = accounts.find(isClient);
  if (client) {
    await addRemark(await ensureWonLead(client), row);
    await clearClientDead({ convertedToUserId: client._id }, { preserveFinalReply: true });
    return 'updated';
  }
  const member = accounts.find(user => !user.deletedAt && !user.isGuest && user.roles?.includes('member'));
  const linked = member ? await Lead.findOne({ reservationUserId: member._id }) : null;
  // Main-number leads first, then a lead that has this number as its alternate: the same person writing from their other phone.
  const byPhone = await findLeadsByContactNumber(row.phone);
  let leads = linked && !byPhone.some(lead => String(lead._id) === String(linked._id)) ? [linked, ...byPhone] : byPhone;
  if (!leads.length && member) {
    // The member's one lead, found by the account's email when not by this number, as signup and reservations find it.
    const { lead, created } = await linkPersonLead(member, { source: SOURCE, fields: { inquiry: inquiryDetails(row) } });
    await addRemark(lead, row);
    if (created) await Inbox.updateOne({ _id: row._id }, { $set: { leadId: lead._id }, $unset: { matchedLeadId: 1 } });
    return created ? 'created' : 'updated';
  }
  // Only a trashed client or a guest holds this number: a lead with one of their emails is still them.
  const emails = accounts.map(user => String(user.email || '').trim().toLowerCase()).filter(Boolean);
  if (!leads.length && emails.length) leads = liveFirst(await Lead.find({ email: { $in: emails }, requestedByUserId: null }).sort({ updatedAt: -1 }));
  const live = leads.filter(lead => !lead.deletedAt);
  const active = live.find(lead => ![NEGATIVE, DEAD].includes(lead.status));
  const chosen = active || live[0] || leads[0];
  if (active) await addRemark(active, row);
  else if (live.length) await reopen(live[0], row, live[0].status);
  else if (leads.length) await reopen(leads[0], row, 'Trash');
  if (chosen) {
    // A client writing from their alternate number: their account was not found by it, so their Dead behaviour ends here.
    if (chosen.convertedToUserId && phoneKey(chosen.phone) !== phoneKey(row.phone)) await clearClientDead({ convertedToUserId: chosen.convertedToUserId }, { preserveFinalReply: true });
    return 'updated';
  }
  await makeLead(row); // no lead by number or email: their account stays as it is
  return 'created';
}

const hasActionReplyRule = async () => (actionRulesEnabled()
  ? Boolean(await ActionRule.exists({ action: 'whatsapp.ad_received', enabled: true, control: 'auto', audience: 'customer' }))
  : false);

/** Someone the business already knows wrote from an ad: their lead notes it and they get the reply, whatever the stage. */
async function processKnownPerson(row, switches, rule) {
  const accounts = await findAccountsByPhone(row.phone);
  if (accounts.some(user => !user.deletedAt && !user.isGuest && user.roles?.some(role => TEAM_ROLES.includes(role)))) return 'team-number';
  const recorded = switches.addLeads ? await recordKnownPerson(row, accounts) : null;
  const client = accounts.find(isClient);
  if (!row.ourSideReplied && actionRulesEnabled()) {
    const saved = await Inbox.findById(row._id).select('leadId matchedLeadId').lean();
    await whatsappAdReceived(row, { leadId: saved?.leadId || saved?.matchedLeadId || null, clientId: client?._id || null });
  }
  const managedByAction = await hasActionReplyRule();
  const replied = !managedByAction && switches.sendReplies && !row.ourSideReplied ? await queueReply(row, rule) : false;
  if (recorded === 'created') return replied ? 'lead-and-reply' : 'lead-only';
  if (recorded) return replied ? 'updated-and-reply' : 'updated-only';
  return replied ? 'reply-only' : 'known-person';
}

async function makeLead(row, options = {}) {
  // A crash after the create and before the row closed: this row's lead already exists.
  const existing = await Lead.findOne({ 'inquiry.inboxId': row._id }).select('_id').lean();
  const confirmedName = String(options.confirmedName || '').trim();
  // The profile name is only a guess: it may fill the name and/or business name, and the lead stays Inquiry.
  const guess = confirmedName ? {} : guessFromProfileName(row.profileName);
  const lead = existing || await Lead.create({
    phone: `+${row.phone}`, status: INQUIRY, source: SOURCE,
    ...(confirmedName ? { name: confirmedName } : guess.name ? { name: guess.name, nameFromWhatsapp: true } : {}),
    ...(guess.businessName ? { businessName: guess.businessName } : {}),
    inquiry: inquiryDetails(row),
  });
  await Inbox.updateOne({ _id: row._id }, { $set: { leadId: lead._id } });
  return lead._id;
}

async function queueReply(row, rule) {
  // One reply at a time: a second message while the first reply still waits adds no second one.
  const replyWaiting = await Queue.exists({ _id: { $ne: row._id }, to: row.phone, event: AUTO_REPLY_EVENT, status: { $in: IN_TRANSIT } });
  if (replyWaiting) return false;
  const text = row.replyText || replyText(rule);
  // Saved first, so a crash retries with the same words and our own message can find it.
  await Inbox.updateOne({ _id: row._id }, { $set: { replyText: text, replyStatus: 'pending' } });
  try {
    await enqueueWhatsApp({ _id: row._id, to: row.phone, text, event: AUTO_REPLY_EVENT, application: 'website' });
  } catch (error) { if (error.code !== 11000) throw error; }
  return true;
}

async function processRow(row, switches, rule, options = {}) {
  if (!switches.recognise) return 'switched-off';
  let known = row.personKnown;
  // Only "known" is kept: a lead added since this row was first read (a retry) makes the person known now,
  // unless it is this row's own lead, which makeLead finds again.
  if (known !== true && !(await Lead.exists({ 'inquiry.inboxId': row._id }))) {
    known = await isKnownPerson(row.phone);
    await Inbox.updateOne({ _id: row._id }, { $set: { personKnown: known } });
  }
  if (known) return processKnownPerson(row, switches, rule);
  const lead = switches.addLeads ? await makeLead(row, options) : null;
  if (lead && !row.ourSideReplied && actionRulesEnabled()) {
    await whatsappAdReceived(row, { leadId: lead });
  }
  const managedByAction = await hasActionReplyRule();
  // A message from our side stops the reply, not the lead: the person still wrote in.
  const replied = !managedByAction && switches.sendReplies && !row.ourSideReplied ? await queueReply(row, rule) : false;
  if (lead && replied) return 'lead-and-reply';
  if (lead) return 'lead-only';
  if (replied) return 'reply-only';
  return 'detected-only';
}

/**
 * Runs the full Auto Reply workflow (Lead create/update + Trail/Auto-Reply queue) on a phone number
 * triggered manually by an admin (e.g. for unique Instagram/post/video WhatsApp inquiries).
 */
async function triggerManualAutoReply({ phone: rawPhone, name = '', note = '' } = {}) {
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    throw Object.assign(new Error('Please enter a valid WhatsApp phone number (e.g. 9876543210 or +1...).'), { status: 400 });
  }
  const accounts = await findAccountsByPhone(phone);
  const teamContacts = await require('./teamContacts').teamContacts().catch(() => []);
  const isTeamContactNumber = teamContacts.some(c => (c.numbers || []).some(n => normalizePhone(n) === phone));
  if (isTeamContactNumber || accounts.some(user => !user.deletedAt && !user.isGuest && user.roles?.some(role => TEAM_ROLES.includes(role)))) {
    throw Object.assign(new Error('This number belongs to a team member.'), { status: 400 });
  }

  const rule = await Rule.findOneAndUpdate(
    { key: RULE_KEY },
    { $setOnInsert: { key: RULE_KEY, message: DEFAULT_AD_MESSAGE } },
    { upsert: true, new: true },
  ).lean();

  const cleanName = String(name || '').trim().slice(0, 120);
  const cleanNote = String(note || '').trim().slice(0, 1000) || 'Manual Auto Reply triggered by admin';
  const sentAt = new Date();
  const row = (await Inbox.create({
    messageId: `manual:${crypto.randomUUID()}`,
    ruleId: rule._id,
    chat: `${phone}@s.whatsapp.net`,
    phone,
    text: cleanNote,
    profileName: cleanName || null,
    deliveredAs: 'notify',
    sentAt,
    status: 'new',
  })).toObject();

  const outcome = await processRow(row, { recognise: true, sendReplies: true, addLeads: true }, rule, { confirmedName: cleanName });
  await Inbox.updateOne({ _id: row._id }, { $set: { status: 'closed', outcome } });
  const saved = await Inbox.findById(row._id).select('leadId matchedLeadId replyStatus').lean();
  const managedByTrail = await hasActionReplyRule();
  return {
    outcome,
    phone: `+${phone}`,
    leadId: saved?.leadId || saved?.matchedLeadId || null,
    replyQueued: outcome.includes('reply'),
    managedByTrail,
  };
}

/** Copies each reply's result from the queue, which forgets it after 30 days. */
async function copyReplyResults() {
  for (const row of await Inbox.find({ replyStatus: { $in: UNSETTLED } }).select('_id').lean()) {
    const queued = await Queue.findById(row._id).select('status').lean();
    // No queue row: a crash before it was added is finished by processRow; only a closed row has lost its reply.
    if (queued) await Inbox.updateOne({ _id: row._id }, { $set: { replyStatus: queued.status } });
    else await Inbox.updateOne({ _id: row._id, status: 'closed' }, { $set: { replyStatus: 'expired' } });
  }
}

async function processInbox() {
  if (process.env.ENABLE_WHATSAPP !== 'true') return { reason: 'disabled', closed: 0 };
  if (!await Inbox.exists({ $or: [{ status: 'new' }, { replyStatus: { $in: UNSETTLED } }] })) return { reason: 'done', closed: 0 };
  const owner = crypto.randomUUID();
  const time = new Date();
  try {
    await Lock.updateOne({ _id: LOCK_ID, $or: [{ expiresAt: { $lte: time } }, { owner }] }, { $set: { owner, expiresAt: new Date(time.getTime() + LOCK_MS) } }, { upsert: true });
  } catch (error) { if (error.code === 11000) return { reason: 'busy', closed: 0 }; throw error; }
  let closed = 0;
  try {
    for (const { _id } of await Inbox.find({ status: 'new' }).sort({ createdAt: 1 }).limit(BATCH).select('_id').lean()) {
      try {
        // Read fresh for each row: the admin's switch or our own message may have just changed things.
        const [row, state, rule] = await Promise.all([Inbox.findById(_id).lean(), readSwitches(), Rule.findOne({ key: RULE_KEY }).lean()]);
        const outcome = await processRow(row, state, rule);
        await Inbox.updateOne({ _id, status: 'new' }, { $set: { status: 'closed', outcome } });
        closed += 1;
        // Either of these can happen while the reply is on its way into the queue, too late for the check above.
        const [after, now] = await Promise.all([Inbox.findById(_id).select('ourSideReplied replyStatus').lean(), readSwitches()]);
        if (after.replyStatus === 'pending' && (after.ourSideReplied || !now.sendReplies || !now.recognise)) {
          await Queue.updateOne({ _id, status: 'pending' }, { $set: { status: 'cancelled', lastError: after.ourSideReplied ? OUR_SIDE_REPLIED : OFF_REASON, expiresAt: finishedExpiry(new Date()) } });
        }
      } catch (error) {
        console.error('[auto reply] could not process a message, will try again:', error.message); // the row stays new
      }
    }
    await copyReplyResults();
    return { reason: 'done', closed };
  } finally {
    await Lock.updateOne({ _id: LOCK_ID, owner }, { $set: { expiresAt: new Date(0) } });
  }
}

module.exports = { processInbox, cancelWaitingReplies, triggerManualAutoReply, SOURCE };
