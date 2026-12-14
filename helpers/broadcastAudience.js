const Lead = require('../models/leadModel');
const Target = require('../models/offerTargetModel');
const { CONTACTED, WON, PROPOSAL_SENT, OFFER_SUBSCRIPTION, PROPOSAL_GROUP_STATUSES, MARKETABLE_CLIENT_BEHAVIOURS, LEAD_CATEGORIES, CLIENT_BEHAVIOURS, NO_MARKETING_STATUSES, leadStatusLabel } = require('./leadStatuses');
const { normalizePhone } = require('./whatsappQueue');
const { fail } = require('./broadcastContent');
const { contactBlocks } = require('./leadContactBlock');
const { hasConfirmedName } = require('./leadName');
const { altSendingEnabled, usableAlt } = require('./contactNumbers');
// Legacy audience IDs remain readable for accepted runs and older clients. New UI uses CATALOG.
const GROUPS = [...LEAD_CATEGORIES.filter(value => !NO_MARKETING_STATUSES.includes(value)), WON, PROPOSAL_SENT].map(id => ({ id, label: leadStatusLabel(id) }));
const CATALOG = [...LEAD_CATEGORIES.map(value => ({ id: `leads:${value}`, label: leadStatusLabel(value), kind: 'leads', blocked: NO_MARKETING_STATUSES.includes(value) })), { id: `leads:${PROPOSAL_SENT}`, label: PROPOSAL_SENT, kind: 'leads', blocked: false }, ...CLIENT_BEHAVIOURS.map(value => ({ id: `clients:${value}`, label: leadStatusLabel(value), kind: 'clients', blocked: !MARKETABLE_CLIENT_BEHAVIOURS.includes(value) }))];
function parseGroups(input) {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
  const groups = [...new Set(raw.map(item => String(item || '').trim()).filter(Boolean))];
  if (!groups.length) fail('Choose a lead group.');
  return groups;
}
function normalizeAudience(input) {
  return parseGroups(input).join(',');
}
function singleGroupQuery(group) {
  if (typeof group === 'string' && group.includes(':')) {
    const descriptor = CATALOG.find(row => row.id === group);
    if (!descriptor) fail('Choose a valid audience.');
    const value = group.slice(group.indexOf(':') + 1);
    if (value === OFFER_SUBSCRIPTION && descriptor.kind === 'leads') {
      return {
        deletedAt: null,
        requestedByUserId: null,
        $or: [
          { convertedToUserId: null, status: OFFER_SUBSCRIPTION },
          { convertedToUserId: null, offerSubscribedAt: { $ne: null }, status: { $nin: NO_MARKETING_STATUSES } },
          { convertedToUserId: { $ne: null }, status: WON, offerSubscribedAt: { $ne: null }, clientBehaviour: { $in: MARKETABLE_CLIENT_BEHAVIOURS } },
        ],
      };
    }
    return { deletedAt: null, requestedByUserId: null, ...(descriptor.kind === 'clients' ? { status: WON, convertedToUserId: { $ne: null }, clientBehaviour: value === CONTACTED ? { $in: MARKETABLE_CLIENT_BEHAVIOURS } : value } : { convertedToUserId: null, ...(value === PROPOSAL_SENT ? { status: { $in: PROPOSAL_GROUP_STATUSES }, proposalSentAt: { $ne: null } } : { status: value }) }) };
  }
  if (!GROUPS.some(row => row.id === group)) fail('Choose a lead group.');
  return { deletedAt: null, ...(group === PROPOSAL_SENT
    ? { status: { $in: PROPOSAL_GROUP_STATUSES }, proposalSentAt: { $ne: null } }
    : group === OFFER_SUBSCRIPTION
    ? { $or: [{ status: OFFER_SUBSCRIPTION }, { offerSubscribedAt: { $ne: null }, status: { $nin: NO_MARKETING_STATUSES } }] }
    // Matured: only Neutral clients. Not Now, Unhappy, Negative and Dead clients are not marketed to (owner, 8 Nov 2026).
    : group === WON ? { status: WON, clientBehaviour: { $in: MARKETABLE_CLIENT_BEHAVIOURS } }
    : { status: group }) };
}
const OFFER_TARGETS_PREFIX = 'offer_targets:';
const validOfferSlug = slug => /^[a-z0-9][a-z0-9-]{0,119}$/i.test(String(slug || ''));
function parseOfferTargetSlug(group) {
  if (typeof group !== 'string' || !group.startsWith(OFFER_TARGETS_PREFIX)) return null;
  const slug = group.slice(OFFER_TARGETS_PREFIX.length).trim();
  if (!validOfferSlug(slug)) fail('Choose a valid offer target audience.');
  return slug;
}
function groupQuery(input) {
  const groups = parseGroups(input);
  return groups.length === 1 ? singleGroupQuery(groups[0]) : { $or: groups.map(singleGroupQuery) };
}
async function resolveSingleGroupQuery(group) {
  const slug = parseOfferTargetSlug(group);
  if (slug !== null) {
    const rows = await Target.find({ offerSlug: slug }).select('leadId').lean();
    return { deletedAt: null, requestedByUserId: null, _id: { $in: rows.map(row => row.leadId) } };
  }
  return singleGroupQuery(group);
}
async function resolveGroupQuery(input) {
  const groups = parseGroups(input);
  if (groups.length === 1) return resolveSingleGroupQuery(groups[0]);
  return { $or: await Promise.all(groups.map(resolveSingleGroupQuery)) };
}
function resolveRecipientName(lead, { userName = '', fallback = '' } = {}) {
  if (hasConfirmedName(lead)) return String(lead.name).trim();
  const accountName = String(userName || '').trim();
  if (accountName) return accountName;
  return fallback;
}
// `noName` always counts them, so the admin sees how many such a message would skip.
async function audience(groupInput, { requireName = false, channel = 'whatsapp', blocks: knownBlocks } = {}) {
  const groups = parseGroups(groupInput);
  const descriptors = groups.map(g => CATALOG.find(row => row.id === g)).filter(Boolean);
  const activeGroups = groups.length > 1 ? groups.filter(g => !CATALOG.find(row => row.id === g)?.blocked) : groups;
  const query = await resolveGroupQuery(activeGroups.length ? activeGroups : groups);
  const [leads, blocks] = await Promise.all([Lead.find(query).select('_id name nameFromWhatsapp phone altPhone email status proposalSentAt convertedToUserId clientBehaviour').sort({ _id: 1 }).lean(), knownBlocks ? Promise.resolve(knownBlocks) : contactBlocks()]);
  const phones = new Set(), emails = new Set(), recipients = [];
  const allBlocked = descriptors.length === groups.length && descriptors.every(d => d.blocked);
  const hasClients = descriptors.some(d => d.kind === 'clients') || leads.some(row => Boolean(row.convertedToUserId));
  const clientRows = hasClients ? await require('../models/userModel').find({ _id: { $in: leads.map(row => row.convertedToUserId).filter(Boolean) }, roles: 'customer', deletedAt: null, isActive: { $ne: false }, isGuest: { $ne: true } }).select('_id name').lean() : null;
  const clientIds = clientRows ? new Set(clientRows.map(row => String(row._id))) : null;
  const clientNames = clientRows ? new Map(clientRows.map(row => [String(row._id), String(row.name || '').trim()])) : null;
  const excluded = { invalidPhone: 0, duplicatePhone: 0, noName: 0, doNotDisturb: 0, ...(channel !== 'whatsapp' ? { invalidEmail: 0, duplicateEmail: 0 } : {}) };
  for (const lead of leads) {
    const isClientLead = Boolean(lead.convertedToUserId);
    if (allBlocked || (isClientLead && clientIds && !clientIds.has(String(lead.convertedToUserId)))) { excluded.doNotDisturb++; continue; }
    const numberKeys = [normalizePhone(lead.phone), usableAlt(lead.altPhone, lead.phone)].filter(Boolean);
    if (numberKeys.some(number => blocks.has(number))) { excluded.doNotDisturb++; continue; }
    const clientName = isClientLead && clientNames ? clientNames.get(String(lead.convertedToUserId)) || '' : '';
    const resolvedName = resolveRecipientName(lead, { userName: clientName });
    const hasName = Boolean(resolvedName);
    let countedName = false;
    const allowNamedDestination = () => {
      if (!hasName && !countedName) { excluded.noName++; countedName = true; }
      return !requireName || hasName;
    };
    if (channel !== 'whatsapp') {
      const email = String(lead.email || '').trim().toLowerCase();
      if (!require('./emailValidator').isAccountEmail(email)) excluded.invalidEmail++;
      else if (emails.has(email)) excluded.duplicateEmail++;
      else if (allowNamedDestination()) { emails.add(email); recipients.push({ leadId: lead._id, email, channel: 'email', name: resolvedName }); }
      if (channel === 'email') continue;
    }
    const phone = normalizePhone(lead.phone);
    if (!phone) { excluded.invalidPhone++; continue; }
    if (blocks.has(phone)) { excluded.doNotDisturb++; continue; }
    if (phones.has(phone)) { excluded.duplicatePhone++; continue; }
    if (!allowNamedDestination()) continue;
    phones.add(phone);
    recipients.push({ leadId: lead._id, phone, name: resolvedName });
    // The lead's alternate number gets its own copy, unless it is blocked or another lead already has it.
    const alt = altSendingEnabled() ? usableAlt(lead.altPhone, lead.phone) : null;
    if (alt && !blocks.has(alt) && !phones.has(alt)) {
      phones.add(alt);
      recipients.push({ leadId: lead._id, phone: alt, name: resolvedName });
    }
  }
  return { recipients, total: leads.length, count: recipients.length, excluded };
}
// `blocks`: an already-read contactBlocks() map, for a caller that checks many recipients in one pass (the
// follow-up planner). Without it every check reads the current blocks, as a send does.
async function eligible(groupInput, recipient, { requireName = false, blocks: knownBlocks } = {}) {
  const groups = parseGroups(groupInput).filter(g => !CATALOG.find(row => row.id === g)?.blocked);
  if (!groups.length) return null;
  const query = await resolveGroupQuery(groups);
  const lead = await Lead.findOne({ $and: [query, { _id: recipient.leadId }] }).select('name nameFromWhatsapp phone altPhone email convertedToUserId').lean();
  if (!lead) return null;
  let clientUser = null;
  if (lead.convertedToUserId) {
    clientUser = await require('../models/userModel').findOne({ _id: lead.convertedToUserId, roles: 'customer', deletedAt: null, isActive: { $ne: false }, isGuest: { $ne: true } }).select('_id name').lean();
    if (!clientUser) return null;
  }
  const resolvedName = resolveRecipientName(lead, { userName: clientUser?.name });
  if (requireName && !resolvedName) return null;
  const enrichedLead = { ...lead, resolvedName };
  if (recipient.channel === 'email') {
    if (String(lead.email || '').trim().toLowerCase() !== recipient.email) return null;
    const blocks = knownBlocks || await contactBlocks();
    return [normalizePhone(lead.phone), usableAlt(lead.altPhone, lead.phone)].some(number => number && blocks.has(number)) ? null : enrichedLead;
  }
  // The number must still be this lead's: its main number, or its alternate while alternate sending is on.
  const main = normalizePhone(lead.phone);
  if (recipient.phone !== main && !(altSendingEnabled() && main && usableAlt(lead.altPhone, lead.phone) === recipient.phone)) return null;
  return (knownBlocks || await contactBlocks()).has(recipient.phone) ? null : enrichedLead;
}
async function listSubscribers(groupInput = 'leads:OfferSubscription', { channel = 'whatsapp', q = '', page = 1, limit = 25 } = {}) {
  const groups = parseGroups(groupInput || 'leads:OfferSubscription');
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
  const safePage = Math.max(1, Number(page) || 1);
  const query = await resolveGroupQuery(groups);
  const search = String(q || '').trim().toLowerCase();
  const [leads, blocks] = await Promise.all([
    Lead.find(query)
      .select('_id name nameFromWhatsapp phone altPhone email status clientBehaviour convertedToUserId offerSubscribedAt createdAt')
      .sort({ offerSubscribedAt: -1, createdAt: -1, _id: -1 })
      .lean(),
    contactBlocks(),
  ]);
  const clientRows = leads.some(r => r.convertedToUserId)
    ? await require('../models/userModel').find({ _id: { $in: leads.map(r => r.convertedToUserId).filter(Boolean) }, roles: 'customer', deletedAt: null, isActive: { $ne: false }, isGuest: { $ne: true } }).select('_id name').lean()
    : null;
  const clientIds = clientRows ? new Set(clientRows.map(r => String(r._id))) : null;
  const clientNames = clientRows ? new Map(clientRows.map(r => [String(r._id), String(r.name || '').trim()])) : null;
  const { isAccountEmail } = require('./emailValidator');
  const rows = [];
  for (const lead of leads) {
    const isClientLead = Boolean(lead.convertedToUserId);
    const activeClient = !isClientLead || (clientIds && clientIds.has(String(lead.convertedToUserId)));
    const clientName = isClientLead && clientNames ? clientNames.get(String(lead.convertedToUserId)) || '' : '';
    const confirmedName = resolveRecipientName(lead, { userName: clientName });
    const displayName = confirmedName || lead.nameFromWhatsapp || '';
    const phone = normalizePhone(lead.phone);
    const alt = altSendingEnabled() ? usableAlt(lead.altPhone, lead.phone) : null;
    const email = String(lead.email || '').trim().toLowerCase();
    const validEmail = isAccountEmail(email);
    const phoneBlocked = Boolean((phone && blocks.has(phone)) || (alt && blocks.has(alt)));
    if (search) {
      const hay = [displayName, lead.phone, lead.altPhone, email].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(search)) continue;
    }
    let eligibility = 'Eligible';
    let eligible = true;
    if (!activeClient) { eligible = false; eligibility = 'Inactive client'; }
    else if (phoneBlocked) { eligible = false; eligibility = 'Blocked / opted out'; }
    else if (channel === 'whatsapp' && !phone) { eligible = false; eligibility = 'Missing phone'; }
    else if (channel === 'email' && !validEmail) { eligible = false; eligibility = 'Missing email'; }
    else if (channel === 'both' && !phone && !validEmail) { eligible = false; eligibility = 'Missing phone & email'; }
    rows.push({
      leadId: String(lead._id),
      name: displayName,
      nameConfirmed: Boolean(confirmedName),
      kind: isClientLead ? 'Client' : 'Lead',
      status: isClientLead ? leadStatusLabel(lead.clientBehaviour || 'Contacted') : leadStatusLabel(lead.status),
      phone: lead.phone || '',
      altPhone: lead.altPhone || '',
      email: validEmail ? email : (lead.email || ''),
      offerSubscribedAt: lead.offerSubscribedAt || null,
      eligible,
      eligibility,
    });
  }
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const items = rows.slice((clampedPage - 1) * safeLimit, clampedPage * safeLimit);
  return { items, total, page: clampedPage, totalPages, limit: safeLimit, group: groups.join(','), channel };
}
module.exports = { GROUPS, CATALOG, parseGroups, normalizeAudience, groupQuery, audience, eligible, listSubscribers, resolveRecipientName };
