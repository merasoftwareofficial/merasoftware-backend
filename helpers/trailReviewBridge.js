const mongoose = require('mongoose');
const Trail = require('../models/communicationTrailModel');
const Rule = require('../models/communicationActionRuleModel');
const { EmailPolicy } = require('../models/emailControlModel');
const { byKey, isAdminRecipientEvent, isCustomerTriggered, isAutomaticEvent, channelFor } = require('./emailCatalog');
const { resolveActionControls, normalizeMessageBlock, defaultTemplateOf } = require('./communicationTrails');
const { templateWithDocs } = require('./emailTemplates');

const HEX24_RE = /^[a-f\d]{24}$/i;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

let cachedTriggersByEvent = null;
function triggersForEvent(event) {
  if (!event || event === 'reminder.automated') return [];
  if (!cachedTriggersByEvent) {
    const map = new Map();
    const add = (ev, trig) => {
      if (!ev || !trig) return;
      const list = map.get(ev) || [];
      if (!list.includes(trig)) list.push(trig);
      map.set(ev, list);
    };
    try {
      const { LEGACY_EVENTS_BY_TRIGGER } = require('./legacyMigrationBridge');
      for (const [trig, events] of Object.entries(LEGACY_EVENTS_BY_TRIGGER || {})) {
        for (const ev of (events || [])) add(ev, trig);
      }
    } catch (_) {
      // legacyMigrationBridge may be removed in Phase 4 — fallback cleanly.
    }
    try {
      const { TRIGGER_BY_ACTION_ID } = require('./actionEvents');
      for (const [ev, trig] of Object.entries(TRIGGER_BY_ACTION_ID || {})) add(ev, trig);
    } catch (_) {}
    cachedTriggersByEvent = map;
  }
  return cachedTriggersByEvent.get(event) || [];
}

function stageTriggersOf(st) {
  if (!st || typeof st !== 'object') return [];
  if (Array.isArray(st.triggers) && st.triggers.length) return st.triggers.filter(Boolean);
  return st.trigger ? [st.trigger] : [];
}

function instantHasTemplateId(instant, wantedId) {
  if (!instant || !wantedId) return false;
  for (const aud of ['client', 'admin']) {
    const block = normalizeMessageBlock(instant[aud]);
    if (block.templates.some(t => String(t.id).toLowerCase() === wantedId)) return true;
  }
  return false;
}

function resolveStageInstant(trail, { event, templateId, trailTrigger } = {}) {
  const rootTriggers = Array.isArray(trail?.triggers) ? trail.triggers : [];
  const stages = Array.isArray(trail?.stages) ? trail.stages : [];
  const wantedId = templateId ? String(templateId).trim().toLowerCase() : '';

  if (wantedId) {
    if (instantHasTemplateId(trail?.instant, wantedId)) {
      return { instant: trail?.instant || {}, stageIndex: -1, stageTriggers: rootTriggers };
    }
    for (let i = 0; i < stages.length; i++) {
      if (instantHasTemplateId(stages[i]?.instant, wantedId)) {
        return { instant: stages[i]?.instant || {}, stageIndex: i, stageTriggers: stageTriggersOf(stages[i]) };
      }
    }
  }

  const candidateTriggers = [];
  if (trailTrigger && typeof trailTrigger === 'string') candidateTriggers.push(trailTrigger.trim());
  for (const t of triggersForEvent(event)) {
    if (!candidateTriggers.includes(t)) candidateTriggers.push(t);
  }

  if (candidateTriggers.length) {
    if (candidateTriggers.some(t => rootTriggers.includes(t))) {
      return { instant: trail?.instant || {}, stageIndex: -1, stageTriggers: rootTriggers };
    }
    for (let i = 0; i < stages.length; i++) {
      const stTrigs = stageTriggersOf(stages[i]);
      if (candidateTriggers.some(t => stTrigs.includes(t))) {
        return { instant: stages[i]?.instant || {}, stageIndex: i, stageTriggers: stTrigs };
      }
    }
  }

  return { instant: trail?.instant || {}, stageIndex: -1, stageTriggers: rootTriggers };
}

function writeStageInstant(trail, stageIndex, aud, nextBlock) {
  if (stageIndex >= 0 && Array.isArray(trail.stages) && trail.stages[stageIndex]) {
    const st = trail.stages[stageIndex];
    trail.stages[stageIndex] = { ...st, instant: { ...(st.instant || {}), [aud]: nextBlock } };
    trail.markModified('stages');
  } else {
    trail.instant = { ...(trail.instant || {}), [aud]: nextBlock };
    trail.markModified('instant');
  }
}

function audienceForEvent(event, override) {
  if (override === 'admin' || override === 'client') return override;
  return (isAdminRecipientEvent(event) || byKey.get(event)?.audience === 'team') ? 'admin' : 'client';
}

function safeSubject(subject, event, fallbackName) {
  const clean = String(subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (clean) return clean;
  const label = byKey.get(event)?.label || fallbackName || 'Notification';
  return String(label).replace(/[\r\n]+/g, ' ').trim().slice(0, 300) || 'Notification';
}

function trailSyncKey(trailId, audience) {
  return `${String(trailId)}:${audience === 'admin' ? 'admin' : 'customer'}`;
}

function actionControlForEvent(trail, event) {
  if (!trail || !trail.enabled || trail.control === 'off') return 'off';
  const controls = resolveActionControls(trail);
  return isAutomaticEvent(event) ? controls.user : controls.admin;
}

function isTrailActiveForAudience(trail, audience, event, trailTrigger) {
  if (!trail || !trail.enabled || trail.control === 'off') return false;
  const { instant } = resolveStageInstant(trail, { event, trailTrigger });
  const aud = instant?.audience || 'off';
  if (aud !== 'both' && aud !== audience) return false;
  const def = defaultTemplateOf(instant?.[audience]);
  return Boolean(String(def?.text || '').trim());
}

async function activeTrailForEvent(event) {
  const audience = audienceForEvent(event);
  if (!event || event === 'reminder.automated') return { migrated: false, trail: null, audience };
  const policy = await EmailPolicy.findOne({ event }).select('migratedToTrailId').lean();
  if (!policy?.migratedToTrailId) return { migrated: false, trail: null, audience };
  const trail = await Trail.findById(policy.migratedToTrailId).lean();
  return { migrated: true, trail: trail || null, audience };
}

async function resolveMailTrail(event, mail = {}, scope = null) {
  if (!event || event === 'reminder.automated') return { migrated: false };
  const { migrated, trail, audience } = await activeTrailForEvent(event);
  if (!migrated) return { migrated: false };
  if (!isTrailActiveForAudience(trail, audience, event)) {
    return { migrated: true, action: 'suppress', trail, audience };
  }
  const actorControl = actionControlForEvent(trail, event);
  if (actorControl === 'off' && !mail?.reviewed && !mail?.interactiveReview) {
    return { migrated: true, action: 'suppress', trail, audience };
  }
  const interactive = Boolean(
    mail?.reviewed
    || mail?.interactiveReview
    || (actorControl === 'review' && scope && !scope.system && !isCustomerTriggered(event)),
  );
  if (interactive) {
    return {
      migrated: true,
      action: 'stage',
      trail,
      audience,
      syncKey: trailSyncKey(trail._id, audience),
    };
  }
  if (process.env.ACTION_RULES_ENABLED === 'true') {
    return { migrated: true, action: 'worker', trail, audience };
  }
  return { migrated: true, action: 'suppress', trail, audience };
}

function toReviewTemplate(tpl, event, trailUpdatedAt) {
  const idStr = HEX24_RE.test(String(tpl?.id || '')) ? String(tpl.id).toLowerCase() : new mongoose.Types.ObjectId().toString();
  return {
    _id: new mongoose.Types.ObjectId(idStr),
    event: event || 'reminder.automated',
    name: String(tpl?.name || 'Default').trim() || 'Default',
    subject: safeSubject(tpl?.subject, event, tpl?.name),
    text: String(tpl?.text || ''),
    channel: ['whatsapp', 'email', 'both'].includes(tpl?.channel) ? tpl.channel : 'whatsapp',
    isDefault: Boolean(tpl?.isDefault),
    system: false,
    updatedAt: trailUpdatedAt || new Date(),
  };
}

async function resolveTrailTemplate(trailId, audience, templateId, event, trailTrigger) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Automated message trail not found', 404);
  const trail = await Trail.findById(trailId).select('triggers instant stages updatedAt').lean();
  if (!trail) throw fail('Automated message trail not found', 404);
  const aud = audience === 'admin' ? 'admin' : 'client';
  const { instant } = resolveStageInstant(trail, { event, templateId, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  let chosen;
  if (templateId) {
    const wanted = String(templateId).trim().toLowerCase();
    chosen = block.templates.find(t => String(t.id).toLowerCase() === wanted);
    if (!chosen) throw fail('Choose a template for this action', 400);
  } else {
    chosen = block.templates.find(t => t.isDefault) || block.templates[0];
  }
  if (!chosen || !String(chosen.text || '').trim()) throw fail('Choose a template for this action', 400);
  return toReviewTemplate(chosen, event, trail.updatedAt);
}

async function resolveTemplateForEvent(event, templateId, trailId, trailAudience, trailTrigger) {
  if (trailId && mongoose.isValidObjectId(trailId)) {
    return resolveTrailTemplate(trailId, audienceForEvent(event, trailAudience), templateId, event, trailTrigger);
  }
  const { migrated, trail, audience } = await activeTrailForEvent(event);
  if (migrated && trail && isTrailActiveForAudience(trail, audience, event)) {
    return resolveTrailTemplate(trail._id, audience, templateId, event, trailTrigger);
  }
  return require('./emailTemplates').resolveTemplate(event, templateId);
}

async function trailTemplateOptions(trailId, audience, event, trailTrigger) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) return [];
  const trail = await Trail.findById(trailId).select('triggers instant stages').lean();
  if (!trail) return [];
  const aud = audience === 'admin' ? 'admin' : 'client';
  const { instant } = resolveStageInstant(trail, { event, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  return block.templates
    .filter(t => String(t.text || '').trim())
    .map(t => ({ id: String(t.id), name: t.name, system: false }));
}

async function hasTrailTemplate(event, templateId) {
  if (!templateId || !HEX24_RE.test(String(templateId))) return false;
  const { migrated, trail, audience } = await activeTrailForEvent(event);
  if (!migrated || !trail) return false;
  const { instant } = resolveStageInstant(trail, { event, templateId });
  const block = normalizeMessageBlock(instant?.[audience]);
  const wanted = String(templateId).trim().toLowerCase();
  return block.templates.some(t => String(t.id).toLowerCase() === wanted);
}

async function trailChannelForDraft(draft) {
  if (!draft?.trailId || !mongoose.isValidObjectId(draft.trailId)) return null;
  const trail = await Trail.findById(draft.trailId).select('triggers instant stages').lean();
  if (!trail) return null;
  const aud = audienceForEvent(draft.event, draft.trailAudience);
  const { instant } = resolveStageInstant(trail, { event: draft.event, templateId: draft.sourceTemplateId, trailTrigger: draft.trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  const wanted = draft.sourceTemplateId ? String(draft.sourceTemplateId).toLowerCase() : '';
  const tpl = (wanted && block.templates.find(t => String(t.id).toLowerCase() === wanted))
    || block.templates.find(t => t.isDefault)
    || block.templates[0];
  const ch = tpl?.channel || 'whatsapp';
  return byKey.has(draft.event) ? channelFor(draft.event, { channel: ch }) : ch;
}

async function assertTrailEnabled(trailId) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Messages for this action are Off.', 409);
  const trail = await Trail.findById(trailId).select('enabled control').lean();
  if (!trail || !trail.enabled || trail.control === 'off') {
    throw fail('Messages for this action are Off.', 409);
  }
  return trail;
}

function checkExpectedUpdatedAt(trail, expectedUpdatedAt) {
  if (!expectedUpdatedAt) return;
  const expected = new Date(expectedUpdatedAt).getTime();
  const actual = trail.updatedAt ? new Date(trail.updatedAt).getTime() : 0;
  if (Number.isFinite(expected) && actual && Math.abs(actual - expected) > 1000) {
    throw fail('This template changed elsewhere. Reload it before saving.', 409);
  }
}

// Non-destructive sync: updates ONLY the matching stage's compiled Instant `kind: 'template'` rule wording
// without touching other stages or cancelling any active scheduled `kind: 'reminder'` runs.
async function syncDefaultTemplateRule(trail, audience, defTpl, stageTriggers) {
  const ruleAudience = audience === 'admin' ? 'admin' : 'customer';
  const subject = defTpl.channel === 'whatsapp' ? '' : safeSubject(defTpl.subject, '', defTpl.name);
  const filter = {
    trailId: trail._id,
    kind: 'template',
    audience: ruleAudience,
    ...(Array.isArray(stageTriggers) && stageTriggers.length ? { action: { $in: stageTriggers } } : {}),
  };
  await Rule.updateMany(
    filter,
    { $set: { 'steps.0.channel': defTpl.channel, 'steps.0.subject': subject, 'steps.0.text': defTpl.text } },
  );
}

async function createTrailTemplate({ trailId, trailAudience, trailTrigger, event, sourceTemplateId, name, subject, text }) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Automated message trail not found', 404);
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw fail('Template name is required (up to 100 characters)', 400);
  const trail = await Trail.findById(trailId);
  if (!trail) throw fail('Automated message trail not found', 404);
  const aud = audienceForEvent(event, trailAudience);
  const { instant, stageIndex } = resolveStageInstant(trail, { event, templateId: sourceTemplateId, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  const src = sourceTemplateId
    ? block.templates.find(t => String(t.id).toLowerCase() === String(sourceTemplateId).toLowerCase())
    : block.templates.find(t => t.isDefault);
  const newId = new mongoose.Types.ObjectId().toString();
  const newTpl = {
    id: newId,
    name: name.trim().slice(0, 100),
    channel: src?.channel || block.channel || 'whatsapp',
    subject: String(subject || '').trim().slice(0, 300),
    text: String(text || '').trim(),
    isDefault: block.templates.length === 0,
  };
  const nextBlock = normalizeMessageBlock({ ...block, templates: [...block.templates, newTpl] });
  writeStageInstant(trail, stageIndex, aud, nextBlock);
  await trail.save();
  const saved = nextBlock.templates.find(t => t.id === newId) || newTpl;
  await require('./communicationMessageLibrary').createLibraryItem({
    id: saved.id,
    kind: 'template',
    audience: aud,
    name: saved.name,
    channel: saved.channel,
    subject: saved.subject,
    text: saved.text,
  }, trail.createdBy).catch(() => null);
  return templateWithDocs(toReviewTemplate(saved, event, trail.updatedAt));
}

async function updateTrailTemplate({ trailId, trailAudience, trailTrigger, templateId, event, name, channel, subject, text, expectedUpdatedAt }) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Automated message trail not found', 404);
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw fail('Template name is required (up to 100 characters)', 400);
  const trail = await Trail.findById(trailId);
  if (!trail) throw fail('Automated message trail not found', 404);
  checkExpectedUpdatedAt(trail, expectedUpdatedAt);
  const aud = audienceForEvent(event, trailAudience);
  const { instant, stageIndex, stageTriggers } = resolveStageInstant(trail, { event, templateId, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  const wanted = String(templateId || '').trim().toLowerCase();
  const idx = block.templates.findIndex(t => String(t.id).toLowerCase() === wanted);
  if (idx < 0) throw fail('Template not found', 404);
  const validChannel = ['whatsapp', 'email', 'both'].includes(channel) ? channel : null;
  const nextTemplates = block.templates.map((t, i) => (i === idx ? {
    ...t,
    name: name.trim().slice(0, 100),
    ...(validChannel ? { channel: validChannel } : {}),
    subject: String(subject || '').trim().slice(0, 300),
    text: String(text || '').trim(),
  } : t));
  const nextBlock = normalizeMessageBlock({ ...block, templates: nextTemplates });
  writeStageInstant(trail, stageIndex, aud, nextBlock);
  await trail.save();
  const updated = nextBlock.templates[idx];
  if (updated.isDefault) await syncDefaultTemplateRule(trail, aud, updated, stageTriggers);
  await require('./communicationMessageLibrary').updateLibraryItem(updated.id, {
    name: updated.name,
    channel: updated.channel,
    subject: updated.subject,
    text: updated.text,
  }).catch(() => null);
  return templateWithDocs(toReviewTemplate(updated, event, trail.updatedAt));
}

async function renameTrailTemplate({ trailId, trailAudience, trailTrigger, templateId, event, name, expectedUpdatedAt }) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Automated message trail not found', 404);
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw fail('Template name is required (up to 100 characters)', 400);
  const trail = await Trail.findById(trailId);
  if (!trail) throw fail('Automated message trail not found', 404);
  checkExpectedUpdatedAt(trail, expectedUpdatedAt);
  const aud = audienceForEvent(event, trailAudience);
  const { instant, stageIndex } = resolveStageInstant(trail, { event, templateId, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  const wanted = String(templateId || '').trim().toLowerCase();
  const idx = block.templates.findIndex(t => String(t.id).toLowerCase() === wanted);
  if (idx < 0) throw fail('Template not found', 404);
  const nextTemplates = block.templates.map((t, i) => (i === idx ? { ...t, name: name.trim().slice(0, 100) } : t));
  const nextBlock = normalizeMessageBlock({ ...block, templates: nextTemplates });
  writeStageInstant(trail, stageIndex, aud, nextBlock);
  await trail.save();
  const renamed = nextBlock.templates[idx];
  await require('./communicationMessageLibrary').updateLibraryItem(renamed.id, { name: renamed.name }).catch(() => null);
  return templateWithDocs(toReviewTemplate(renamed, event, trail.updatedAt));
}

async function deleteTrailTemplate({ trailId, trailAudience, trailTrigger, event, templateId, replacementTemplateId, expectedUpdatedAt }) {
  if (!trailId || !mongoose.isValidObjectId(trailId)) throw fail('Automated message trail not found', 404);
  const trail = await Trail.findById(trailId);
  if (!trail) throw fail('Automated message trail not found', 404);
  checkExpectedUpdatedAt(trail, expectedUpdatedAt);
  const aud = audienceForEvent(event, trailAudience);
  const { instant, stageIndex, stageTriggers } = resolveStageInstant(trail, { event, templateId, trailTrigger });
  const block = normalizeMessageBlock(instant?.[aud]);
  const wanted = String(templateId || '').trim().toLowerCase();
  const target = block.templates.find(t => String(t.id).toLowerCase() === wanted);
  if (!target) throw fail('Template not found', 404);
  if (block.templates.length <= 1) throw fail('Cannot delete the last remaining template on this trail.', 400);
  const remaining = block.templates.filter(t => String(t.id).toLowerCase() !== wanted);
  if (target.isDefault) {
    const repId = String(replacementTemplateId || '').trim().toLowerCase();
    const rep = remaining.find(t => String(t.id).toLowerCase() === repId);
    if (!rep) throw fail('Choose a replacement default for this action before deleting.', 400);
    remaining.forEach(t => { t.isDefault = String(t.id).toLowerCase() === repId; });
  }
  const nextBlock = normalizeMessageBlock({ ...block, templates: remaining });
  writeStageInstant(trail, stageIndex, aud, nextBlock);
  await trail.save();
  if (target.isDefault) {
    const nextDef = nextBlock.templates.find(t => t.isDefault) || nextBlock.templates[0];
    if (nextDef) await syncDefaultTemplateRule(trail, aud, nextDef, stageTriggers);
  }
  return { deleted: String(templateId) };
}

async function stageSyncAdminTrailPopups(scope) {
  if (!scope || scope.system || !scope.req?.userId || !Array.isArray(scope.emittedEventKeys) || !scope.emittedEventKeys.length) {
    return 0;
  }
  const Event = require('../models/communicationActionEventModel');
  const { EmailDraft } = require('../models/emailControlModel');
  const User = require('../models/userModel');
  const Lead = require('../models/leadModel');
  const { ACTIONS } = require('./actionEvents');
  const { render, compose } = require('./emailMarkup');
  const { normalizePhone } = require('./whatsappQueue');
  const { teamContacts } = require('./teamContacts');
  const {
    activeRuleFilter,
    resolveEventContext,
    ruleConditionsOf,
    ruleMatchesContext,
    filterOverriddenRules,
    buildActionMessageValues,
    normalizePlaceholders,
  } = require('./actionRuleWorker');

  const events = await Event.find({
    key: { $in: scope.emittedEventKeys },
    'details.originSurface': 'Admin',
  }).lean();
  if (!events.length) return 0;

  let stagedCount = 0;
  const source = `${scope.req.method} ${String(scope.req.originalUrl || '').split('?')[0]}`;

  for (const event of events) {
    // Add Lead opens a pre-save review popup before POST /admin/leads; never open a duplicate second popup.
    if (event.action === 'lead.created' && scope.req.body?.emailReview) continue;

    const rules = await Rule.find({
      ...activeRuleFilter(),
      trailId: { $ne: null },
      kind: 'template',
      control: 'review',
      enabled: true,
      startMode: { $in: [null, 'event'] },
      $or: [{ action: event.action }, { actions: event.action }],
    }).lean();
    if (!rules.length) continue;

    const needsPendingCheck = rules.some(r => ruleConditionsOf(r).some(c => ['unpaid', 'pending_approval', 'installment_due'].includes(c)));
    const needsUploadCheck = rules.some(r => ruleConditionsOf(r).includes('upload_pending'));
    const ctx = await resolveEventContext(event, { needsPendingCheck, needsUploadCheck });
    const alreadySynced = Array.isArray(scope.syncReviewedTrails) ? scope.syncReviewedTrails : [];

    const eligible = [];
    for (const rule of rules) {
      const audKey = `${String(rule.trailId)}:${rule.audience || 'customer'}`;
      if (alreadySynced.includes(audKey) || alreadySynced.includes(String(rule.trailId))) continue;
      if (!event.clientId && !event.leadId && rule.audience !== 'admin') continue;
      if (!ruleMatchesContext(rule, ctx)) continue;
      eligible.push(rule);
    }
    const winners = filterOverriddenRules(eligible);
    if (!winners.length) continue;

    const trailIds = [...new Set(winners.map(r => String(r.trailId)))];
    const trails = await Trail.find({ _id: { $in: trailIds } }).select('triggers instant stages').lean();
    const trailById = new Map(trails.map(t => [String(t._id), t]));

    let loadedClient = undefined;
    let loadedLead = undefined;
    let loadedContacts = undefined;

    for (const rule of winners) {
      const isAdmin = rule.audience === 'admin';
      const trailAudience = isAdmin ? 'admin' : 'client';
      let client = null;
      let contacts = null;

      if (isAdmin) {
        if (loadedContacts === undefined) loadedContacts = await teamContacts();
        contacts = loadedContacts;
        if (!contacts?.length) continue;
        client = { name: 'Admin', email: '', phone: '' };
      } else if (event.clientId) {
        if (loadedClient === undefined) {
          loadedClient = await User.findById(event.clientId).select('name email phone isActive isGuest deletedAt').lean();
        }
        if (!loadedClient || loadedClient.isActive === false || loadedClient.isGuest || loadedClient.deletedAt) continue;
        client = loadedClient;
      } else if (event.leadId) {
        if (loadedLead === undefined) {
          loadedLead = await Lead.findById(event.leadId).select('name email phone status convertedToUserId deletedAt').lean();
        }
        if (!loadedLead || loadedLead.deletedAt || loadedLead.convertedToUserId) continue;
        client = { name: loadedLead.name || 'Customer', email: loadedLead.email || '', phone: loadedLead.phone || '' };
      } else {
        continue;
      }

      const to = isAdmin
        ? (contacts || []).map(c => c.email).filter(Boolean)
        : (client.email ? [client.email] : []);
      const rawPhone = isAdmin
        ? ((contacts || []).flatMap(c => c.numbers || [])[0] || '')
        : (client.phone || '');
      const whatsappTo = normalizePhone(rawPhone);
      if (!to.length && !whatsappTo) continue;

      const trail = trailById.get(String(rule.trailId));
      const { instant } = trail ? resolveStageInstant(trail, { trailTrigger: event.action }) : { instant: {} };
      const block = normalizeMessageBlock(instant?.[trailAudience]);
      const defTpl = block.templates.find(t => t.isDefault) || block.templates[0];
      const step = rule.steps?.[0] || {};
      const rawText = String(defTpl?.text || step.text || '').trim();
      if (!rawText) continue;

      const rawSubject = String(defTpl?.subject || step.subject || '').trim();
      const needsCredentials = /clientCredentials/i.test(`${rawText} ${rawSubject}`);
      const clientCredentials = needsCredentials
        ? await require('./clientCredentialsFormatter').resolveClientCredentialsText(client)
        : '';
      const values = buildActionMessageValues({ client, invoice: ctx.invoice, order: ctx.order, event, action: event.action, clientCredentials });
      const normalizedText = normalizePlaceholders(rawText);
      const renderedText = render(normalizedText, values, {});
      const renderedMail = compose(renderedText, {});
      const renderedSubject = rawSubject
        ? render(normalizePlaceholders(rawSubject), values, {}, { plain: true }).replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
        : '';
      const subject = renderedSubject || ACTIONS[event.action]?.label || 'Notification';
      const dedupeKey = `sync-trail:${String(rule.trailId)}:${trailAudience}:${event.key}`;

      let draft;
      try {
        draft = await EmailDraft.create({
          event: 'reminder.automated',
          actor: scope.req.userId,
          source,
          application: 'portal',
          dedupeKey,
          baseSubject: subject,
          baseText: renderedText,
          values,
          to,
          whatsappTo,
          subject,
          text: renderedText,
          plain: renderedMail.text,
          html: renderedMail.html,
          templateName: defTpl?.name || 'Default',
          sourceTemplateId: defTpl?.id && HEX24_RE.test(defTpl.id) ? new mongoose.Types.ObjectId(defTpl.id) : undefined,
          trailId: rule.trailId,
          trailAudience,
          trailTrigger: event.action,
          expiresAt: new Date(Date.now() + 23 * 60 * 60 * 1000),
        });
      } catch (err) {
        if (err.code === 11000) continue;
        throw err;
      }

      scope.ids.push(draft._id);
      const syncKey = trailSyncKey(rule.trailId, trailAudience);
      scope.syncReviewedTrails = [...new Set([...(scope.syncReviewedTrails || []), syncKey])];
      stagedCount++;
    }
  }
  return stagedCount;
}

async function enrichControlRows(rows = [], policies = []) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const { ACTIONS } = require('./actionEvents');
  const policyByEvent = new Map((policies || []).map(p => [p.event, p]));
  const trailIds = [...new Set(rows.map(r => (r?.trailId ? String(r.trailId) : '')).filter(id => HEX24_RE.test(id)))];
  const trails = trailIds.length
    ? await Trail.find({ _id: { $in: trailIds } }).select('triggers instant stages').lean()
    : [];
  const trailById = new Map(trails.map(t => [String(t._id), t]));

  return rows.map(row => {
    let plannedChannel = null;
    if (Array.isArray(row?.delivery?.channels) && row.delivery.channels.length) {
      plannedChannel = row.delivery.channels.length >= 2 ? 'both' : row.delivery.channels[0];
    } else if (row?.trailId && trailById.has(String(row.trailId))) {
      const trail = trailById.get(String(row.trailId));
      const aud = audienceForEvent(row.event, row.trailAudience);
      const { instant } = resolveStageInstant(trail, { event: row.event, templateId: row.sourceTemplateId, trailTrigger: row.trailTrigger });
      const block = normalizeMessageBlock(instant?.[aud]);
      const wanted = row.sourceTemplateId ? String(row.sourceTemplateId).toLowerCase() : '';
      const tpl = (wanted && block.templates.find(t => String(t.id).toLowerCase() === wanted))
        || block.templates.find(t => t.isDefault)
        || block.templates[0];
      plannedChannel = tpl?.channel || 'whatsapp';
    } else if (row?.event) {
      plannedChannel = channelFor(row.event, policyByEvent.get(row.event));
    }

    const triggerLabel = (row?.trailTrigger && ACTIONS[row.trailTrigger]?.label)
      || (row?.event && row.event !== 'reminder.automated' && byKey.get(row.event)?.label)
      || (row?.event === 'reminder.automated' ? 'Automated message' : row?.event || '');

    return {
      ...row,
      ...(plannedChannel ? { plannedChannel } : {}),
      ...(triggerLabel ? { triggerLabel } : {}),
    };
  });
}

module.exports = {
  resolveStageInstant,
  audienceForEvent,
  safeSubject,
  trailSyncKey,
  actionControlForEvent,
  isTrailActiveForAudience,
  activeTrailForEvent,
  resolveMailTrail,
  toReviewTemplate,
  resolveTrailTemplate,
  resolveTemplateForEvent,
  trailTemplateOptions,
  hasTrailTemplate,
  trailChannelForDraft,
  assertTrailEnabled,
  createTrailTemplate,
  updateTrailTemplate,
  renameTrailTemplate,
  deleteTrailTemplate,
  stageSyncAdminTrailPopups,
  enrichControlRows,
};
