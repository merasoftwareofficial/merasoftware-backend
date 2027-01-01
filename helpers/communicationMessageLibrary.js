const mongoose = require('mongoose');
const Library = require('../models/communicationMessageLibraryModel');
const Trail = require('../models/communicationTrailModel');
const { unescapePlaceholders, cleanChannel } = require('./communicationTrails');

const HEX24_RE = /^[a-f\d]{24}$/i;
const VALID_KINDS = new Set(['template', 'reminder', 'manual_message', 'node_comment', 'node_title']);
const VALID_AUDIENCES = new Set(['client', 'admin', 'both']);
const kindLabel = kind => (kind === 'manual_message' ? 'manual message' : kind);

const fail = (message, status = 400) => {
  const err = new Error(message);
  err.status = status;
  throw err;
};

function cleanKind(raw) {
  return VALID_KINDS.has(raw) ? raw : '';
}

function cleanAudience(raw, fallback = 'client') {
  return VALID_AUDIENCES.has(raw) ? raw : fallback;
}

function cleanName(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

function toDTO(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    kind: doc.kind,
    audience: doc.audience || 'client',
    name: doc.name,
    channel: cleanChannel(doc.channel),
    subject: String(doc.subject || ''),
    text: String(doc.text || ''),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

let seedPromise = null;

async function markLibrarySeeded() {
  await mongoose.connection.collection('communication_meta')
    .updateOne({ _id: 'library_seeded_v1' }, { $set: { seededAt: new Date() } }, { upsert: true })
    .catch(() => null);
}

async function ensureSeededFromTrails() {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const meta = mongoose.connection.collection('communication_meta');
    const alreadySeeded = await meta.findOne({ _id: 'library_seeded_v1' }).catch(() => null);
    if (alreadySeeded) return;

    const existingCount = await Library.countDocuments();
    if (existingCount > 0) {
      await meta.updateOne({ _id: 'library_seeded_v1' }, { $set: { seededAt: new Date() } }, { upsert: true }).catch(() => null);
      return;
    }

    const trails = await Trail.find().sort({ updatedAt: -1 }).lean();
    if (!trails.length) return;

    const docs = [];
    const seenKeys = new Set();
    const seenIds = new Set();

    const addUnique = ({ id, kind, audience, name, channel, subject, text, createdBy }) => {
      const cleanT = unescapePlaceholders(text).trim();
      if (!cleanT) return;
      const baseName = cleanName(name);
      if (!baseName) return;

      let finalName = baseName;
      let key = `${kind}:${finalName.toLowerCase()}`;
      let suffix = 2;
      while (seenKeys.has(key)) {
        finalName = `${baseName.slice(0, 92)} (${suffix++})`;
        key = `${kind}:${finalName.toLowerCase()}`;
      }
      seenKeys.add(key);

      let oid = id && HEX24_RE.test(String(id)) ? String(id).toLowerCase() : '';
      if (!oid || seenIds.has(oid)) oid = new mongoose.Types.ObjectId().toString();
      seenIds.add(oid);

      docs.push({
        _id: new mongoose.Types.ObjectId(oid),
        kind,
        audience: cleanAudience(audience, 'client'),
        name: finalName,
        nameKey: finalName.toLowerCase(),
        channel: cleanChannel(channel),
        subject: unescapePlaceholders(subject).trim().slice(0, 300),
        text: cleanT,
        createdBy: createdBy || null,
        updatedBy: createdBy || null,
      });
    };

    const collectInstant = (inst, createdBy) => {
      if (!inst || typeof inst !== 'object') return;
      for (const aud of ['client', 'admin']) {
        const block = inst[aud];
        if (!block || typeof block !== 'object') continue;
        const list = Array.isArray(block.templates) && block.templates.length
          ? block.templates
          : [{ name: 'Default', channel: block.channel, subject: block.subject, text: block.text }];
        for (const tpl of list) {
          const tplName = cleanName(tpl?.name);
          const cleanT = unescapePlaceholders(tpl?.text).trim();
          if (!cleanT) continue;
          if (!tplName || (tplName.toLowerCase() === 'default' && !cleanT)) continue;
          addUnique({
            id: tpl.id,
            kind: 'template',
            audience: aud,
            name: tplName,
            channel: tpl.channel,
            subject: tpl.subject,
            text: cleanT,
            createdBy,
          });
        }
      }
    };

    const collectReminders = (rems, createdBy) => {
      for (const rem of (Array.isArray(rems) ? rems : [])) {
        for (const [aud, steps] of [['client', rem?.clientSteps], ['admin', rem?.adminSteps]]) {
          for (const st of (Array.isArray(steps) ? steps : [])) {
            const cleanT = unescapePlaceholders(st?.text).trim();
            if (!cleanT) continue;
            const fallbackName = cleanName(st?.libraryName || st?.subject || cleanT.slice(0, 42));
            addUnique({
              id: st?.libraryId,
              kind: 'reminder',
              audience: aud,
              name: fallbackName,
              channel: st?.channel,
              subject: st?.subject,
              text: cleanT,
              createdBy,
            });
          }
        }
      }
    };

    for (const trail of trails) {
      collectInstant(trail.instant, trail.createdBy);
      collectReminders(trail.reminders, trail.createdBy);
      for (const st of (Array.isArray(trail.stages) ? trail.stages : [])) {
        collectInstant(st?.instant, trail.createdBy);
        collectReminders(st?.reminders, trail.createdBy);
      }
    }

    if (docs.length) {
      await Library.insertMany(docs, { ordered: false }).catch(() => null);
    }
    await meta.updateOne({ _id: 'library_seeded_v1' }, { $set: { seededAt: new Date() } }, { upsert: true }).catch(() => null);
  })().finally(() => {
    seedPromise = null;
  });
  return seedPromise;
}

async function listLibrary({ kind, audience } = {}) {
  await ensureSeededFromTrails();
  const filter = {};
  if (kind && VALID_KINDS.has(kind)) filter.kind = kind;
  else filter.kind = { $in: ['template', 'reminder', 'manual_message'] };
  if (audience === 'client') filter.audience = { $in: ['client', 'both'] };
  else if (audience === 'admin') filter.audience = { $in: ['admin', 'both'] };
  const rows = await Library.find(filter).sort({ name: 1 }).lean();
  return rows.map(toDTO);
}

async function createLibraryItem(raw = {}, actorId = null) {
  const kind = cleanKind(raw.kind);
  if (!kind) fail('Choose a valid message category.');
  const name = cleanName(raw.name);
  if (!name) fail(`Enter a ${kindLabel(kind)} name.`);
  const nameKey = name.toLowerCase();
  const dup = await Library.findOne({ kind, nameKey }).select('_id').lean();
  if (dup) fail(`A saved ${kindLabel(kind)} with this name already exists.`, 409);

  const customId = raw.id && HEX24_RE.test(String(raw.id)) ? new mongoose.Types.ObjectId(String(raw.id)) : undefined;
  const doc = await Library.create({
    ...(customId ? { _id: customId } : {}),
    kind,
    audience: cleanAudience(raw.audience, 'client'),
    name,
    nameKey,
    channel: cleanChannel(raw.channel),
    subject: unescapePlaceholders(raw.subject).trim().slice(0, 300),
    text: unescapePlaceholders(raw.text).trim(),
    createdBy: actorId || null,
    updatedBy: actorId || null,
  });
  await markLibrarySeeded();
  return toDTO(doc.toObject());
}

function patchTemplatesInBlock(block, idStr, fields) {
  if (!block || !Array.isArray(block.templates)) return false;
  let changed = false;
  let defUpdated = null;
  block.templates = block.templates.map(t => {
    if (String(t.id || '').toLowerCase() !== idStr) return t;
    changed = true;
    const next = {
      ...t,
      name: fields.name,
      channel: fields.channel,
      subject: fields.subject,
      text: fields.text,
    };
    if (next.isDefault) defUpdated = next;
    return next;
  });
  if (defUpdated) {
    block.channel = defUpdated.channel;
    block.subject = defUpdated.subject;
    block.text = defUpdated.text;
  }
  return changed;
}

function patchReminderSteps(steps, idStr, fields) {
  if (!Array.isArray(steps)) return false;
  let changed = false;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (String(st?.libraryId || '').toLowerCase() !== idStr) continue;
    changed = true;
    steps[i] = {
      ...st,
      libraryName: fields.name,
      channel: fields.channel,
      subject: fields.subject,
      text: fields.text,
    };
  }
  return changed;
}

async function syncLibraryItemToTrails(item, { contentChanged = true, prevFields = null } = {}) {
  const idStr = String(item._id).toLowerCase();
  const fields = {
    name: item.name,
    channel: cleanChannel(item.channel),
    subject: String(item.subject || ''),
    text: String(item.text || ''),
  };
  const trails = await Trail.find();
  if (!trails.length) return 0;

  const Rule = require('../models/communicationActionRuleModel');
  const Run = require('../models/communicationReminderRunModel');
  const { ACTIONS } = require('./actionEvents');
  let synced = 0;

  for (const trail of trails) {
    let instantChanged = false;
    let remChanged = false;
    let stagesChanged = false;

    if (item.kind === 'template') {
      if (patchTemplatesInBlock(trail.instant?.client, idStr, fields)) instantChanged = true;
      if (patchTemplatesInBlock(trail.instant?.admin, idStr, fields)) instantChanged = true;
      for (const st of (trail.stages || [])) {
        const c1 = patchTemplatesInBlock(st?.instant?.client, idStr, fields);
        const c2 = patchTemplatesInBlock(st?.instant?.admin, idStr, fields);
        if (c1 || c2) stagesChanged = true;
      }
    } else {
      for (const rem of (trail.reminders || [])) {
        if (patchReminderSteps(rem?.clientSteps, idStr, fields)) remChanged = true;
        if (patchReminderSteps(rem?.adminSteps, idStr, fields)) remChanged = true;
      }
      for (const st of (trail.stages || [])) {
        for (const rem of (st?.reminders || [])) {
          const c1 = patchReminderSteps(rem?.clientSteps, idStr, fields);
          const c2 = patchReminderSteps(rem?.adminSteps, idStr, fields);
          if (c1 || c2) stagesChanged = true;
        }
      }
    }

    if (!instantChanged && !remChanged && !stagesChanged) continue;
    if (instantChanged) trail.markModified('instant');
    if (remChanged) trail.markModified('reminders');
    if (stagesChanged) trail.markModified('stages');
    await trail.save();

    if (contentChanged && prevFields?.text) {
      const rules = await Rule.find({ trailId: trail._id });
      const updatedRuleIds = [];
      for (const rule of rules) {
        if (!Array.isArray(rule.steps)) continue;
        let ruleTouched = false;
        const fallbackLabel = ACTIONS[rule.action]?.label || (rule.kind === 'template' ? 'Notification' : 'Reminder');
        rule.steps = rule.steps.map(step => {
          if (step?.text !== prevFields.text || step?.channel !== prevFields.channel) return step;
          ruleTouched = true;
          return {
            ...(step.toObject ? step.toObject() : step),
            channel: fields.channel,
            subject: fields.channel === 'whatsapp' ? '' : (fields.subject || step.subject || fallbackLabel),
            text: fields.text,
          };
        });
        if (ruleTouched) {
          rule.markModified('steps');
          await rule.save();
          updatedRuleIds.push(rule._id);
        }
      }
      if (updatedRuleIds.length) {
        await Run.updateMany(
          { ruleId: { $in: updatedRuleIds }, status: 'scheduled', text: prevFields.text, channel: prevFields.channel },
          {
            $set: {
              channel: fields.channel,
              subject: fields.channel === 'whatsapp' ? '' : (fields.subject || prevFields.subject || 'Reminder'),
              text: fields.text,
            },
          },
        );
      }
    }
    synced++;
  }
  return synced;
}

async function updateLibraryItem(id, raw = {}, actorId = null) {
  if (!id || !mongoose.isValidObjectId(id)) fail('Saved item not found.', 404);
  const existing = await Library.findById(id);
  if (!existing) fail('Saved item not found.', 404);

  const prevFields = {
    channel: existing.channel,
    subject: String(existing.subject || ''),
    text: String(existing.text || ''),
  };

  const nextName = raw.name !== undefined ? cleanName(raw.name) : existing.name;
  if (!nextName) fail(`Enter a ${kindLabel(existing.kind)} name.`);
  const nextNameKey = nextName.toLowerCase();

  if (nextNameKey !== existing.nameKey) {
    const dup = await Library.findOne({ kind: existing.kind, nameKey: nextNameKey, _id: { $ne: existing._id } }).select('_id').lean();
    if (dup) fail(`A saved ${kindLabel(existing.kind)} with this name already exists.`, 409);
  }

  existing.name = nextName;
  existing.nameKey = nextNameKey;
  if (raw.audience !== undefined) existing.audience = cleanAudience(raw.audience, existing.audience);
  if (raw.channel !== undefined) existing.channel = cleanChannel(raw.channel);
  if (raw.subject !== undefined) existing.subject = unescapePlaceholders(raw.subject).trim().slice(0, 300);
  if (raw.text !== undefined) existing.text = unescapePlaceholders(raw.text).trim();
  existing.updatedBy = actorId || existing.updatedBy;
  await existing.save();

  if (['template', 'reminder'].includes(existing.kind)) {
    const contentChanged =
      existing.channel !== prevFields.channel ||
      String(existing.subject || '') !== prevFields.subject ||
      String(existing.text || '') !== prevFields.text;
    await syncLibraryItemToTrails(existing, { contentChanged, prevFields });
  }
  return toDTO(existing.toObject());
}

async function deleteLibraryItem(id) {
  if (!id || !mongoose.isValidObjectId(id)) fail('Saved item not found.', 404);
  const deleted = await Library.findByIdAndDelete(id).lean();
  if (!deleted) fail('Saved item not found.', 404);
  await markLibrarySeeded();
  return { deleted: true, id: String(id) };
}

module.exports = {
  listLibrary,
  createLibraryItem,
  updateLibraryItem,
  deleteLibraryItem,
  syncLibraryItemToTrails,
};
