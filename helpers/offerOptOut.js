const { createHmac } = require('node:crypto');
const jwt = require('jsonwebtoken');
const Lead = require('../models/leadModel');
const Target = require('../models/offerTargetModel');
const { EmailPolicy } = require('../models/emailControlModel');
const { UNSUBSCRIBED } = require('./leadStatuses');
const { phoneKey, leadPhoneKeys } = require('./leadPhone');
const { sessionSecret } = require('./sessionToken');
const { enqueueWhatsApp } = require('./whatsappQueue');

const OPT_OUT_EVENT = 'offer.opt_out';
const DEFAULTS = {
  trigger: 'STOP',
  whatsappText: 'Reply {{trigger}} to unsubscribe from future offers.',
  emailText: 'No longer want to receive offer updates?',
  confirmText: 'You have been unsubscribed from future offer updates.',
};

const signingKey = () => createHmac('sha256', sessionSecret()).update('offer-unsubscribe-v1').digest('hex');
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const websiteOrigin = () => (process.env.WEBSITE_URL || 'https://merasoftware.com').replace(/\/$/, '');

async function getOptOutSettings() {
  const policy = await EmailPolicy.findOne({ event: OPT_OUT_EVENT }).lean();
  return {
    trigger: String(policy?.optOutTrigger || DEFAULTS.trigger).trim() || DEFAULTS.trigger,
    whatsappText: String(policy?.optOutWhatsAppText || DEFAULTS.whatsappText).trim() || DEFAULTS.whatsappText,
    emailText: String(policy?.optOutEmailText || DEFAULTS.emailText).trim() || DEFAULTS.emailText,
    confirmText: String(policy?.optOutConfirmText || DEFAULTS.confirmText).trim() || DEFAULTS.confirmText,
  };
}

async function saveOptOutSettings(input) {
  const trigger = String(input?.trigger || '').normalize('NFC').trim().replace(/\s+/g, '');
  if (!trigger || trigger.length > 40) {
    throw Object.assign(new Error('Trigger word must be 1–40 characters with no spaces.'), { status: 400 });
  }
  const whatsappText = String(input?.whatsappText || '').normalize('NFC').trim();
  const emailText = String(input?.emailText || '').normalize('NFC').trim();
  const confirmText = String(input?.confirmText || '').normalize('NFC').trim();
  if (!whatsappText || whatsappText.length > 300) {
    throw Object.assign(new Error('WhatsApp footer text must be 1–300 characters.'), { status: 400 });
  }
  if (!emailText || emailText.length > 300) {
    throw Object.assign(new Error('Email footer text must be 1–300 characters.'), { status: 400 });
  }
  if (!confirmText || confirmText.length > 300) {
    throw Object.assign(new Error('Confirmation reply must be 1–300 characters.'), { status: 400 });
  }
  await EmailPolicy.findOneAndUpdate(
    { event: OPT_OUT_EVENT },
    {
      $set: {
        mode: 'auto',
        optOutTrigger: trigger,
        optOutWhatsAppText: whatsappText,
        optOutEmailText: emailText,
        optOutConfirmText: confirmText,
      },
    },
    { upsert: true, new: true }
  );
  return { trigger, whatsappText, emailText, confirmText };
}

function isStandaloneTrigger(text, trigger) {
  const cleanText = String(text || '').normalize('NFC').trim().toLowerCase();
  const cleanTrigger = String(trigger || '').normalize('NFC').trim().toLowerCase();
  return Boolean(cleanText && cleanTrigger && cleanText === cleanTrigger);
}

function formatWhatsAppFooter(settings) {
  const trigger = settings?.trigger || DEFAULTS.trigger;
  const tpl = settings?.whatsappText || DEFAULTS.whatsappText;
  return tpl.includes('{{trigger}}') ? tpl.split('{{trigger}}').join(trigger) : `${tpl} (${trigger})`;
}

function appendWhatsAppFooter(text, footer, maxLen = 60000) {
  const cleanFooter = String(footer || '').trim();
  if (!cleanFooter) return String(text || '');
  const base = String(text || '').trim();
  if (!base) return cleanFooter.slice(0, maxLen);
  const sep = '\n\n';
  if (base.length + sep.length + cleanFooter.length <= maxLen) return `${base}${sep}${cleanFooter}`;
  const budget = Math.max(0, maxLen - sep.length - cleanFooter.length - 3);
  return budget > 0 ? `${base.slice(0, budget).trimEnd()}...${sep}${cleanFooter}` : cleanFooter.slice(0, maxLen);
}

function createUnsubscribeToken(leadId, email) {
  return jwt.sign(
    { leadId: String(leadId), email: String(email || '').trim().toLowerCase(), purpose: 'offer_unsubscribe' },
    signingKey(),
    { algorithm: 'HS256', expiresIn: '90d' }
  );
}

function verifyUnsubscribeToken(token) {
  const claims = jwt.verify(String(token || ''), signingKey(), { algorithms: ['HS256'] });
  if (claims?.purpose !== 'offer_unsubscribe' || !claims?.leadId) {
    throw Object.assign(new Error('Invalid unsubscribe link.'), { status: 400 });
  }
  return claims;
}

function buildUnsubscribeUrl(leadId, email) {
  const token = createUnsubscribeToken(leadId, email);
  return `${websiteOrigin()}/unsubscribe?token=${encodeURIComponent(token)}`;
}

function formatEmailFooter(settings, url) {
  const label = settings?.emailText || DEFAULTS.emailText;
  return {
    plain: `\n\n---\n${label} ${url}`,
    html: `<hr style="margin-top:24px;border:none;border-top:1px solid #e2e8f0"><p style="font-size:12px;color:#64748b;margin-top:12px">${escapeHtml(label)} <a href="${escapeHtml(url)}" style="color:#2563eb;text-decoration:underline">Unsubscribe</a></p>`,
  };
}

async function unsubscribeLeadDocs(leads) {
  const clientIds = [];
  const leadIds = [];
  let alreadyUnsubscribed = 0;
  for (const row of leads) {
    if (row.convertedToUserId) {
      if (row.clientBehaviour === UNSUBSCRIBED && !row.offerSubscribedAt) alreadyUnsubscribed += 1;
      else clientIds.push(row._id);
    } else {
      if (row.status === UNSUBSCRIBED && !row.offerSubscribedAt) alreadyUnsubscribed += 1;
      else leadIds.push(row._id);
    }
  }
  if (clientIds.length) {
    await Lead.updateMany(
      { _id: { $in: clientIds } },
      { $set: { clientBehaviour: UNSUBSCRIBED, offerSubscribedAt: null } }
    );
  }
  if (leadIds.length) {
    await Lead.updateMany(
      { _id: { $in: leadIds } },
      { $set: { status: UNSUBSCRIBED, offerSubscribedAt: null } }
    );
  }
  const allLeadIds = leads.map(row => row._id).filter(Boolean);
  if (allLeadIds.length) {
    await Target.deleteMany({ leadId: { $in: allLeadIds } });
  }
  return { unsubscribedCount: clientIds.length + leadIds.length, alreadyUnsubscribed };
}

async function unsubscribeByPhone(phone) {
  const targetKey = phoneKey(phone);
  if (!targetKey) return { unsubscribedCount: 0, alreadyUnsubscribed: 0 };
  const candidates = await Lead.find({
    deletedAt: null,
    $or: [{ phone: { $nin: ['', null] } }, { altPhone: { $nin: ['', null] } }],
  }).select('_id phone altPhone status clientBehaviour convertedToUserId offerSubscribedAt').lean();
  const matched = candidates.filter(lead => leadPhoneKeys(lead).includes(targetKey));
  return unsubscribeLeadDocs(matched);
}

async function unsubscribeByToken(token) {
  const claims = verifyUnsubscribeToken(token);
  const lead = await Lead.findOne({ _id: claims.leadId, deletedAt: null })
    .select('_id email phone altPhone status clientBehaviour convertedToUserId offerSubscribedAt')
    .lean();
  if (!lead) return { unsubscribedCount: 0, alreadyUnsubscribed: 0, found: false };
  const email = String(claims.email || lead.email || '').trim().toLowerCase();
  const extra = email
    ? await Lead.find({ deletedAt: null, email }).select('_id status clientBehaviour convertedToUserId offerSubscribedAt').lean()
    : [];
  const byId = new Map();
  for (const row of [lead, ...extra]) byId.set(String(row._id), row);
  const res = await unsubscribeLeadDocs(Array.from(byId.values()));
  return { ...res, found: true };
}

async function handleInboundStop(text, phone) {
  if (!phone) return { matched: false };
  const settings = await getOptOutSettings();
  if (!isStandaloneTrigger(text, settings.trigger)) return { matched: false };
  const result = await unsubscribeByPhone(phone);
  if (result.unsubscribedCount > 0 || result.alreadyUnsubscribed > 0) {
    await enqueueWhatsApp({
      to: phone,
      text: settings.confirmText,
      event: 'offer.opt_out.confirm',
      application: 'website',
    }).catch(() => {});
  }
  return { matched: true, ...result };
}

module.exports = {
  getOptOutSettings,
  saveOptOutSettings,
  isStandaloneTrigger,
  formatWhatsAppFooter,
  appendWhatsAppFooter,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  buildUnsubscribeUrl,
  formatEmailFooter,
  unsubscribeByPhone,
  unsubscribeByToken,
  handleInboundStop,
};
