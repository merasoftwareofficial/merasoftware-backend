const { createHmac } = require('node:crypto');
const jwt = require('jsonwebtoken');
const Lead = require('../models/leadModel');
const { EmailPolicy } = require('../models/emailControlModel');
const {
  DEAD,
  DEFAULT_CLIENT_BEHAVIOUR,
  MARKETABLE_CLIENT_BEHAVIOURS,
  NEGATIVE,
  NOT_NOW,
  OFFER_SUBSCRIPTION,
  UNHAPPY,
  UNSUBSCRIBED,
} = require('./leadStatuses');
const { endFinalMessage, findPersonLead, takeRequest } = require('./leadPhone');
const { sessionSecret } = require('./sessionToken');
const { enqueueWhatsApp } = require('./whatsappQueue');
const { getOptOutSettings, isStandaloneTrigger } = require('./offerOptOut');

const OPT_IN_EVENT = 'offer.opt_in';
const DEFAULT_SOURCE = 'Website – Offer Subscribe';
const FOLLOW_UP_NOTE = 'Subscribed for upcoming offers';

const DEFAULTS = {
  trigger: 'OFFERS',
  welcomeText: 'You are now subscribed to MeraSoftware offer updates! Reply {{stopTrigger}} anytime to unsubscribe.',
  inviteText: 'Want exclusive offers? Reply {{trigger}} or tap here to subscribe: {{url}}',
};

const signingKey = () => createHmac('sha256', sessionSecret()).update('offer-subscribe-v1').digest('hex');
const websiteOrigin = () => (process.env.WEBSITE_URL || 'https://merasoftware.com').replace(/\/$/, '');

async function getOptInSettings() {
  const policy = await EmailPolicy.findOne({ event: OPT_IN_EVENT }).lean();
  return {
    trigger: String(policy?.optInTrigger || DEFAULTS.trigger).trim() || DEFAULTS.trigger,
    welcomeText: String(policy?.optInWelcomeText || DEFAULTS.welcomeText).trim() || DEFAULTS.welcomeText,
    inviteText: String(policy?.optInInviteText || DEFAULTS.inviteText).trim() || DEFAULTS.inviteText,
  };
}

async function saveOptInSettings(input) {
  const trigger = String(input?.trigger || '').normalize('NFC').trim().replace(/\s+/g, '');
  if (!trigger || trigger.length > 40) {
    throw Object.assign(new Error('Subscribe trigger word must be 1–40 characters with no spaces.'), { status: 400 });
  }
  const welcomeText = String(input?.welcomeText || '').normalize('NFC').trim();
  const inviteText = String(input?.inviteText || '').normalize('NFC').trim();
  if (!welcomeText || welcomeText.length > 400) {
    throw Object.assign(new Error('Welcome message must be 1–400 characters.'), { status: 400 });
  }
  if (!inviteText || inviteText.length > 400) {
    throw Object.assign(new Error('Invite message must be 1–400 characters.'), { status: 400 });
  }
  await EmailPolicy.findOneAndUpdate(
    { event: OPT_IN_EVENT },
    {
      $set: {
        mode: 'auto',
        optInTrigger: trigger,
        optInWelcomeText: welcomeText,
        optInInviteText: inviteText,
      },
    },
    { upsert: true, new: true }
  );
  return { trigger, welcomeText, inviteText };
}

function formatWelcomeText(settings, stopTrigger) {
  const tpl = settings?.welcomeText || DEFAULTS.welcomeText;
  return tpl.split('{{stopTrigger}}').join(stopTrigger || 'STOP');
}

function createSubscribeToken(lead) {
  return jwt.sign(
    {
      leadId: String(lead._id),
      name: String(lead.name || '').trim(),
      phone: String(lead.phone || '').trim(),
      email: String(lead.email || '').trim().toLowerCase(),
      purpose: 'offer_subscribe',
    },
    signingKey(),
    { algorithm: 'HS256', expiresIn: '90d' }
  );
}

function verifySubscribeToken(token) {
  const claims = jwt.verify(String(token || ''), signingKey(), { algorithms: ['HS256'] });
  if (claims?.purpose !== 'offer_subscribe' || !claims?.leadId) {
    throw Object.assign(new Error('Invalid or expired subscribe link.'), { status: 400 });
  }
  return claims;
}

function buildSubscribeUrl(lead) {
  return `${websiteOrigin()}/subscribe-offers?token=${encodeURIComponent(createSubscribeToken(lead))}`;
}

async function getOfferSubscribeInvite(lead) {
  const settings = await getOptInSettings();
  const url = buildSubscribeUrl(lead);
  return settings.inviteText
    .split('{{trigger}}').join(settings.trigger)
    .split('{{url}}').join(url);
}

async function sendWelcomeWhatsApp(phone) {
  if (!phone) return;
  const [optIn, optOut] = await Promise.all([getOptInSettings(), getOptOutSettings()]);
  await enqueueWhatsApp({
    to: phone,
    text: formatWelcomeText(optIn, optOut.trigger),
    event: 'offer.subscribe.welcome',
    application: 'website',
  }).catch(() => {});
}

async function subscribePerson({ name = '', phone = '', email = '', source = DEFAULT_SOURCE, originSurface = 'Website', sendWelcome = true, knownLead = null }) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPhone = String(phone || '').trim();
  const contact = {
    ...(cleanName ? { name: cleanName } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(cleanPhone ? { phone: cleanPhone } : {}),
  };

  const found = knownLead || await findPersonLead(contact);
  if (found) {
    const { lead: known, matchedBy } = found;
    for (const extra of await takeRequest(known, { name: cleanName, email: cleanEmail, phone: cleanPhone }, matchedBy)) {
      known.followUps.push({ note: extra, badge: known.status });
    }
    if (known.convertedToUserId) {
      if (!MARKETABLE_CLIENT_BEHAVIOURS.includes(known.clientBehaviour)) {
        if ([DEAD, NEGATIVE].includes(known.clientBehaviour)) await endFinalMessage(known._id);
        known.clientBehaviour = DEFAULT_CLIENT_BEHAVIOUR;
      }
    } else if (
      [UNSUBSCRIBED, NOT_NOW, UNHAPPY, DEAD, NEGATIVE].includes(known.status) ||
      !String(known.name || '').trim()
    ) {
      if ([DEAD, NEGATIVE].includes(known.status)) await endFinalMessage(known._id);
      known.status = OFFER_SUBSCRIPTION;
    }
    if (!known.offerSubscribedAt) known.offerSubscribedAt = new Date();
    known.followUps.push({ note: FOLLOW_UP_NOTE, badge: known.status });
    await known.save();
    await require('./actionEvents').subscriptionUpdated(known, { created: false, originSurface }).catch(err => console.error('[action subscription.updated]', err.message));
    if (sendWelcome && (cleanPhone || known.phone)) await sendWelcomeWhatsApp(cleanPhone || known.phone);
    return { subscribed: true, created: false, lead: known };
  }

  const createdLead = await Lead.create({
    ...(cleanName ? { name: cleanName } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(cleanPhone ? { phone: cleanPhone } : {}),
    source,
    status: OFFER_SUBSCRIPTION,
    offerSubscribedAt: new Date(),
    notes: FOLLOW_UP_NOTE,
    followUps: [{ note: FOLLOW_UP_NOTE, badge: OFFER_SUBSCRIPTION }],
  });
  await require('./actionEvents').subscriptionUpdated(createdLead, { created: true, originSurface }).catch(err => console.error('[action subscription.updated]', err.message));
  if (sendWelcome && cleanPhone) await sendWelcomeWhatsApp(cleanPhone);
  return { subscribed: true, created: true, lead: createdLead };
}

async function previewSubscribeToken(token) {
  const claims = verifySubscribeToken(token);
  const lead = await Lead.findOne({ _id: claims.leadId, deletedAt: null })
    .select('name phone email offerSubscribedAt status clientBehaviour convertedToUserId')
    .lean();
  if (!lead) throw Object.assign(new Error('Subscriber record not found.'), { status: 404 });
  const isUnsubscribed = lead.convertedToUserId ? lead.clientBehaviour === UNSUBSCRIBED : lead.status === UNSUBSCRIBED;
  return {
    name: lead.name || claims.name || '',
    phone: lead.phone || claims.phone || '',
    email: lead.email || claims.email || '',
    alreadySubscribed: Boolean(lead.offerSubscribedAt) && !isUnsubscribed,
  };
}

async function subscribeByToken(token) {
  const claims = verifySubscribeToken(token);
  const lead = await Lead.findOne({ _id: claims.leadId, deletedAt: null });
  if (!lead) throw Object.assign(new Error('Subscriber record not found.'), { status: 404 });
  if (lead.convertedToUserId) {
    if (!MARKETABLE_CLIENT_BEHAVIOURS.includes(lead.clientBehaviour)) {
      if ([DEAD, NEGATIVE].includes(lead.clientBehaviour)) await endFinalMessage(lead._id);
      lead.clientBehaviour = DEFAULT_CLIENT_BEHAVIOUR;
    }
  } else if ([UNSUBSCRIBED, NOT_NOW, UNHAPPY, DEAD, NEGATIVE].includes(lead.status)) {
    if ([DEAD, NEGATIVE].includes(lead.status)) await endFinalMessage(lead._id);
    lead.status = OFFER_SUBSCRIPTION;
  }
  if (!lead.offerSubscribedAt) lead.offerSubscribedAt = new Date();
  lead.followUps.push({ note: `${FOLLOW_UP_NOTE} (1-tap link)`, badge: lead.status });
  await lead.save();
  await require('./actionEvents').subscriptionUpdated(lead, { created: false, originSurface: 'Website' }).catch(err => console.error('[action subscription.updated]', err.message));
  if (lead.phone) await sendWelcomeWhatsApp(lead.phone);
  return { subscribed: true, name: lead.name || '', phone: lead.phone || '' };
}

async function subscribeUser(userId) {
  const userModel = require('../models/userModel');
  const user = await userModel.findById(userId).select('name email phone roles isGuest deletedAt').lean();
  if (!user || user.deletedAt || user.isGuest) {
    throw Object.assign(new Error('Sign in to subscribe with your account.'), { status: 401 });
  }
  let linked = await Lead.findOne({
    deletedAt: null,
    requestedByUserId: null,
    $or: [{ convertedToUserId: user._id }, { reservationUserId: user._id }],
  }).sort({ updatedAt: -1 });
  if (!linked && !(user.roles || []).includes('customer') && String(user.phone || '').trim()) {
    const linkedRes = await require('./personLead').linkPersonLead(user);
    linked = linkedRes?.lead || null;
  }
  const effectivePhone = String(linked?.phone || user.phone || '').trim();
  if (!effectivePhone) {
    return { subscribed: false, needsPhone: true };
  }
  const result = await subscribePerson({
    name: user.name || '',
    phone: effectivePhone,
    email: user.email || '',
    source: DEFAULT_SOURCE,
    originSurface: 'Website',
    sendWelcome: true,
    ...(linked ? { knownLead: { lead: linked, matchedBy: 'phone' } } : {}),
  });
  return { subscribed: true, created: result.created, phone: result.lead?.phone || effectivePhone };
}

async function handleInboundStart(text, phone) {
  if (!phone) return { matched: false };
  const settings = await getOptInSettings();
  if (!isStandaloneTrigger(text, settings.trigger)) return { matched: false };
  const result = await subscribePerson({
    phone,
    source: 'WhatsApp – Offer Subscribe',
    originSurface: 'WhatsApp',
    sendWelcome: true,
  });
  return { matched: true, created: result.created };
}

module.exports = {
  getOptInSettings,
  saveOptInSettings,
  createSubscribeToken,
  verifySubscribeToken,
  buildSubscribeUrl,
  getOfferSubscribeInvite,
  subscribePerson,
  subscribeUser,
  previewSubscribeToken,
  subscribeByToken,
  handleInboundStart,
};
