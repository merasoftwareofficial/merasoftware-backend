const userModel = require('../models/userModel');
const leadModel = require('../models/leadModel');
const { Queue, finishedExpiry } = require('../whatsapp/src/models.js');

// Owner rule (27 Oct 2026): no WhatsApp is ever sent directly. Every one, automatic or typed by an
// admin, is added here with enqueueWhatsApp and waits its turn; the worker (whatsapp/src/sender.js) is
// the only code that talks to a chat, one message at a time. tests/whatsappQueue.test.js checks both.
// Owner rule: every email that is really sent also goes out on WhatsApp, with the same text.
const NO_PHONE = 'No phone number is saved for this email address.';
const BAD_PHONE = 'The saved phone number is not a valid mobile number.';
const ANY_CASE = { locale: 'en', strength: 2 }; // emails are unique but not always stored lower-case
const MAX_TEXT = 60_000;

/**
 * Worldwide phone normalization (SSOT):
 * - Explicit country code (+ or 00): uses that country code (+91 still validates 10-digit Indian mobile).
 * - No country code (10 digits [6-9] or leading 0 + 10 digits): defaults to India (91...).
 * - Bare international with country code (no +): accepts 12–15 digits (non-91) and valid 11-digit country codes
 *   (e.g. Canada/US 1[2-9]..., Australia 61..., Malaysia 60..., NZ 64..., Russia 7..., Europe/Americas 2–5...),
 *   while rejecting Indian 11-digit typos such as 98765432101.
 */
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[\s\-().]/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `91${digits.slice(1)}`;
  if (/^(\+|00)?91[6-9]\d{9}$/.test(digits)) return digits.replace(/^(\+|00)/, '');
  // Explicit international country code (+ or 00): any valid E.164 length (8–15 digits); invalid +91 stays null.
  if (/^(\+|00)(?!91)[1-9]\d{7,14}$/.test(digits)) return digits.replace(/^(\+|00)/, '');
  // Bare international with country code (no +): 12–15 digits (non-91) or valid 11-digit international codes.
  if (/^(?!91)[1-9]\d{11,14}$/.test(digits)) return digits;
  if (/^(?:1[2-9]|[2-5]\d|6[014]|7\d|8[1246]|9[024])\d{9}$/.test(digits)) return digits;
  return null;
}

/**
 * Validates an already-normalized E.164 digit string (such as draft.whatsappTo or recipient.phone)
 * without re-applying the default-India 10-digit rule (so 10-digit international numbers like Singapore 65... stay intact).
 */
function normalizeStoredPhone(raw) {
  const digits = String(raw || '').replace(/[\s\-().]/g, '');
  if (/^[1-9]\d{7,14}$/.test(digits)) return normalizePhone(`+${digits}`);
  return normalizePhone(raw);
}

/** The phone saved with this email: the user account first (active before deleted), then the newest lead. */
async function savedPhoneFor(email) {
  const withPhone = { email, phone: { $nin: [null, ''] } };
  const user = await userModel.findOne(withPhone).collation(ANY_CASE).sort({ deletedAt: 1 }).select('phone').lean();
  if (user) return user.phone;
  const lead = await leadModel.findOne(withPhone).collation(ANY_CASE).sort({ deletedAt: 1, updatedAt: -1 }).select('phone').lean();
  return lead?.phone || null;
}

/**
 * The WhatsApp rows of an admin address on team mail (emailCatalog.js isAdminRecipientEvent): the numbers saved in
 * Admin → Settings (helpers/teamContacts.js), the second as an extra row (alt), as an alternate number is.
 * null when that admin saved no number: the address then keeps its account phone (savedPhoneFor).
 */
async function teamPhoneRows(draft, email, { forceTeam = false } = {}) {
  if (!forceTeam && !require('./emailCatalog').isAdminRecipientEvent(draft.event)) return null;
  const numbers = await require('./teamContacts').teamNumbersFor(email);
  return numbers && numbers.map((number, index) => ({ email, phone: normalizePhone(number), saved: number, ...(index ? { alt: true } : {}) }));
}

/** The email as WhatsApp text: its subject in bold on the first line (except `reminder.automated`, which sends the user's message box as-is), then the email's own text (preserving WhatsApp *bold* when **bold** markup was used). */
function messageText(draft) {
  const subject = draft?.event === 'reminder.automated'
    ? ''
    : String(draft?.subject || '').replace(/\*/g, '').trim();
  const raw = String(draft?.text || '');
  let body;
  if (/\*\*(.+?)\*\*/.test(raw) || /^##\s+/m.test(raw)) {
    const { protect, restore } = require('./emailMarkup');
    body = restore(
      protect(raw)
        .replace(/^##\s+(.+)$/gm, '*$1*')
        .replace(/\*\*(.+?)\*\*/g, '*$1*'),
    );
  } else {
    body = draft.plain || raw;
  }
  return `${subject ? `*${subject}*\n\n` : ''}${body}`.slice(0, MAX_TEXT);
}

/**
 * The only way into the WhatsApp queue. A row without a usable number is stored as 'skipped' with
 * the reason, so the admin page shows why nothing went. Throws on a database error (11000 = already queued).
 */
async function enqueueWhatsApp({ to, text, skipReason, ...fields }, { session } = {}) {
  if (fields.media) fields.media = require('./broadcastMedia').validateMedia(fields.media);
  const row = to
    ? { status: 'pending', to }
    : { status: 'skipped', lastError: skipReason || NO_PHONE, expiresAt: finishedExpiry(new Date()) };
  const data = { source: ['lead.message', 'lead.proposal'].includes(fields.event) ? 'manual' : 'automated', ...fields, text: String(text || '').slice(0, MAX_TEXT), ...row };
  return session ? (await Queue.create([data], { session }))[0] : Queue.create(data);
}

/**
 * Queues one WhatsApp per recipient of a sent email. A recipient without a usable phone gets a
 * 'skipped' row with the reason, so the admin page shows why nothing went. Off unless ENABLE_WHATSAPP.
 */
async function enqueueWhatsAppForEmail(draft, { recipients, strict = false } = {}) {
  if (process.env.ENABLE_WHATSAPP !== 'true') {
    if (strict) throw new Error('WhatsApp is turned off.');
    return;
  }
  const text = messageText(draft);
  const source = draft.leadId ? 'manual' : 'automated';
  let targets = recipients;
  if (!targets) {
    // An automatic send: each recipient's saved number, then their alternate number (helpers/contactNumbers.js).
    // An admin on team mail gets the numbers saved in Admin → Settings instead.
    const team = [];
    const main = (await Promise.all((draft.to || []).map(async email => {
      const rows = await teamPhoneRows(draft, email);
      if (rows) { team.push(...rows); return null; }
      const saved = await savedPhoneFor(email);
      return { email, phone: normalizePhone(saved), saved };
    }))).filter(Boolean);
    targets = [...team, ...await require('./contactNumbers').withAltNumbers(draft, main)];
  }
  const failures = [];
  for (const target of targets) {
    const { email } = target;
    try {
      const alreadyNormalized = Boolean(recipients || target.alt);
      const saved = alreadyNormalized ? target.phone : target.saved;
      // A retry may meet a changed saved number: this recipient's main (or alternate) copy is queued once.
      const sameCopy = { channel: { $ne: 'email' }, emailDraftId: draft._id, email: email ? String(email).trim().toLowerCase() : null, alt: target.alt ? true : { $ne: true } };
      if (await Queue.exists(sameCopy)) continue;
      const to = alreadyNormalized ? normalizeStoredPhone(saved) : normalizePhone(saved);
      // Safety net for automated reminders: never queue a second active message with identical number and text.
      if (draft.reminderRunId && to && await Queue.exists({ channel: { $ne: 'email' }, to, text, reminderRunId: { $type: 'objectId' }, status: { $in: ['pending', 'sending'] } })) continue;
      await enqueueWhatsApp({ to, skipReason: saved ? BAD_PHONE : NO_PHONE,
        emailDraftId: draft._id, email, event: draft.event, application: draft.application, text,
        source, ...(draft.reminderRunId ? { reminderRunId: draft.reminderRunId } : {}), ...(draft.offerReminderContext ? { offerReminderContext: draft.offerReminderContext } : {}), ...(target.alt ? { alt: true } : {}) });
    } catch (error) {
      // 11000: this recipient is already queued. Any other error loses only this recipient's copy.
      if (error.code !== 11000) {
        failures.push(error);
        console.error(`[whatsapp] Could not queue the WhatsApp copy of ${draft.event}:`, error.message);
      }
    }
  }
  if (strict && failures.length) throw failures[0];
}

async function enqueueEmailForDraft(draft) {
  const recipients = [...new Set((draft.to || []).map(e => String(e || '').trim().toLowerCase()).filter(Boolean))];
  if (!recipients.length) throw new Error('No email recipient.');
  const text = messageText(draft);
  const subject = String(draft.delivery?.subject || draft.subject || '').trim();
  const source = draft.leadId ? 'manual' : 'automated';
  return Queue.create({
    channel: 'email',
    status: 'pending',
    email: recipients[0],
    emailDraftId: draft._id,
    event: draft.event,
    application: draft.application,
    subject,
    text: String(text || subject || 'Email').slice(0, MAX_TEXT),
    source,
    ...(draft.reminderRunId ? { reminderRunId: draft.reminderRunId } : {}),
    ...(draft.offerReminderContext ? { offerReminderContext: draft.offerReminderContext } : {}),
  });
}

// Compatibility for queues created before provenance was stored. Missing temporary lead drafts
// are unknown, never silently reclassified as automatic. New queue rows need no draft lookup.
async function queueSource(item) {
  if (item.source) return item.source;
  if (item.event === 'lead.message') return 'manual';
  if (item.event === 'lead.finalMessage' || item.finalMessageExpiryId) return 'automated';
  if (item.emailDraftId) {
    const draft = await require('../models/emailControlModel').EmailDraft.findById(item.emailDraftId).select('leadId').lean();
    if (!draft) return 'unknown';
    if (draft.leadId) return 'manual';
  }
  return item.event && !item.event.startsWith('lead.') ? 'automated' : 'unknown';
}
module.exports = { enqueueWhatsApp, enqueueWhatsAppForEmail, enqueueEmailForDraft, normalizePhone, normalizeStoredPhone, savedPhoneFor, teamPhoneRows, messageText, queueSource };
