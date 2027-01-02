const mongoose = require('mongoose');
const Trail = require('../models/communicationTrailModel');
const Rule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const { ACTIONS, normalizeTriggerKey, expandTriggerAliases } = require('./actionEvents');
const { cleanRule } = require('./actionRules');
const { SYSTEM_ACTION_KEYS } = require('./automationCatalog');

const MAX_CHAIN_DEPTH = 6;
const MAX_TEMPLATES_PER_AUDIENCE = 25;
const HEX24_RE = /^[a-f\d]{24}$/i;
const ADMIN_ORIGINS = ['Admin'];
const USER_ORIGINS = ['Client', 'Website', 'System'];
const VALID_CONTROLS = ['auto', 'review', 'off'];
const fail = (message, status = 400) => {
  const err = new Error(message);
  err.status = status;
  throw err;
};

function resolveActionControls(raw = {}) {
  const base = VALID_CONTROLS.includes(raw.control) ? raw.control : 'auto';
  const enabled = raw.enabled !== false && base !== 'off';
  const fallback = base === 'review' ? 'review' : 'auto';
  const rawAdmin = VALID_CONTROLS.includes(raw.adminActionControl) ? raw.adminActionControl : fallback;
  const rawUser = VALID_CONTROLS.includes(raw.userActionControl) ? raw.userActionControl : fallback;
  return {
    enabled,
    rawAdmin,
    rawUser,
    admin: enabled ? rawAdmin : 'off',
    user: enabled ? rawUser : 'off',
  };
}

function cleanChannel(ch) {
  return ['whatsapp', 'email', 'both'].includes(ch) ? ch : 'whatsapp';
}

// Auto-heal any {{variable}} accidentally escaped as \{\{variable}} by a visual editor round-trip.
function unescapePlaceholders(text) {
  return String(text || '').replace(/\\\{\\\{\s*(\w+)\s*\\?\}?\\?\}\}/g, '{{$1}}').replace(/\\\{\\\{\s*(\w+)\s*\}\}/g, '{{$1}}');
}

function normalizeMessageBlock(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let templates = [];
  if (Array.isArray(src.templates) && src.templates.length > 0) {
    const seenIds = new Set();
    templates = src.templates.slice(0, MAX_TEMPLATES_PER_AUDIENCE).map((item, idx) => {
      const t = item && typeof item === 'object' ? item : {};
      let id = typeof t.id === 'string' && HEX24_RE.test(t.id.trim()) ? t.id.trim().toLowerCase() : '';
      if (!id || seenIds.has(id)) id = new mongoose.Types.ObjectId().toString();
      seenIds.add(id);
      const name = String(t.name || '').trim().slice(0, 100) || (idx === 0 ? 'Default' : `Template ${idx + 1}`);
      return {
        id,
        name,
        channel: cleanChannel(t.channel),
        subject: unescapePlaceholders(t.subject).trim().slice(0, 300),
        text: unescapePlaceholders(t.text).trim(),
        isDefault: Boolean(t.isDefault),
      };
    });
  } else {
    templates = [{
      id: new mongoose.Types.ObjectId().toString(),
      name: 'Default',
      channel: cleanChannel(src.channel),
      subject: unescapePlaceholders(src.subject).trim().slice(0, 300),
      text: unescapePlaceholders(src.text).trim(),
      isDefault: true,
    }];
  }

  let defIdx = templates.findIndex(t => t.isDefault);
  if (defIdx < 0) defIdx = 0;
  templates = templates.map((t, idx) => ({ ...t, isDefault: idx === defIdx }));
  const def = templates[defIdx];
  return {
    channel: def.channel,
    subject: def.subject,
    text: def.text,
    templates,
  };
}

function defaultTemplateOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (Array.isArray(msg.templates) && msg.templates.length) {
    return msg.templates.find(t => t.isDefault) || msg.templates[0];
  }
  return {
    id: '',
    name: 'Default',
    channel: cleanChannel(msg.channel),
    subject: String(msg.subject || '').trim(),
    text: String(msg.text || '').trim(),
    isDefault: true,
  };
}

function normalizeConditionFields(src = {}) {
  const condStr = typeof src.condition === 'string' && src.condition.trim() ? src.condition.trim() : 'any';
  const rawVal = Number(src.conditionValue);
  const condVal = Number.isFinite(rawVal) ? Math.max(0, rawVal) : 50;
  const arr = Array.isArray(src.conditions)
    ? src.conditions.map(c => String(c || '').trim()).filter(Boolean)
    : [];
  const base = arr.length ? arr : [condStr];
  const specific = [...new Set(base.filter(c => c !== 'any' && c !== 'anytime'))];
  const conditions = specific.length ? specific : ['any'];
  const conditionValues = {};
  if (src.conditionValues && typeof src.conditionValues === 'object') {
    for (const [k, v] of Object.entries(src.conditionValues)) {
      const n = Number(v);
      if (Number.isFinite(n)) conditionValues[k] = Math.max(0, n);
    }
  }
  if (condStr && condStr !== 'any' && conditionValues[condStr] === undefined) {
    conditionValues[condStr] = condVal;
  }
  return {
    condition: conditions[0] || 'any',
    conditionValue: conditionValues[conditions[0]] ?? condVal,
    conditions,
    conditionValues,
  };
}

function normalizeInstantBlock(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const audience = ['off', 'client', 'admin', 'both'].includes(src.audience) ? src.audience : 'off';
  return {
    audience,
    conditionPolicy: src.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default',
    client: normalizeMessageBlock(src.client),
    admin: normalizeMessageBlock(src.admin),
    systemActions: normalizeSystemActions(src.systemActions).filter(a => a.key !== 'stage.continue'),
    ...normalizeConditionFields(src),
  };
}

function normalizeReminderStep(raw = {}) {
  const st = raw && typeof raw === 'object' ? raw : {};
  const amount = Number(st.amount);
  const rawLibId = typeof st.libraryId === 'string' && HEX24_RE.test(st.libraryId.trim()) ? st.libraryId.trim().toLowerCase() : '';
  const rawLibName = typeof st.libraryName === 'string' ? st.libraryName.trim().slice(0, 100) : '';
  return {
    ...(rawLibId ? { libraryId: rawLibId } : {}),
    ...(rawLibName ? { libraryName: rawLibName } : {}),
    amount: Number.isFinite(amount) ? Math.max(0, amount) : 3,
    unit: st.unit === 'hours' ? 'hours' : 'days',
    pos: st.pos === 'on' || st.pos === 'after' ? st.pos : 'before',
    packageStage: ['pre_due', 'on_due', 'grace', 'pre_deactivation', 'on_deactivation'].includes(st.packageStage) ? st.packageStage : 'on_due',
    channel: cleanChannel(st.channel),
    subject: unescapePlaceholders(st.subject).trim().slice(0, 300),
    text: unescapePlaceholders(st.text).trim(),
  };
}

function normalizeSystemActions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 5)) {
    const key = String(item?.key || '').trim();
    if (!key || !SYSTEM_ACTION_KEYS.has(key)) continue;
    const config = item?.config && typeof item.config === 'object' ? { ...item.config } : {};
    out.push({ key, config });
  }
  return out;
}

function normalizeTimeoutBlock(raw, fallbackDays = 5) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const afterDays = Number(t.afterDays);
  const condVal = Number(t.conditionValue);
  const nextStageId = Number(t.nextStageId);
  return {
    enabled: Boolean(t.enabled),
    conditionPolicy: t.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default',
    afterDays: Number.isFinite(afterDays) ? Math.max(0, Math.min(365, Math.round(afterDays))) : Math.max(0, fallbackDays),
    condition: typeof t.condition === 'string' && t.condition.trim() ? t.condition.trim() : 'not_stopped',
    conditionValue: Number.isFinite(condVal) ? Math.max(0, condVal) : 50,
    actions: normalizeSystemActions(t.actions),
    nextStageId: Number.isFinite(nextStageId) && nextStageId > 0 ? Math.round(nextStageId) : null,
  };
}

function normalizeTimeHHMM(raw) {
  if (typeof raw !== 'string') return '';
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return '';
  const h = Number(m[1]);
  const min = Number(m[2]);
  return Number.isFinite(h) && Number.isFinite(min) && h >= 0 && h <= 23 && min >= 0 && min <= 59 ? m[0] : '';
}

function normalizeReminderBlock(raw = {}, fallbackId = 1, defaultBaseDate = 'due_date') {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = Number.isFinite(Number(r.id)) ? Number(r.id) : fallbackId;
  const clientSteps = Array.isArray(r.clientSteps) && r.clientSteps.length
    ? r.clientSteps.slice(0, 10).map(normalizeReminderStep)
    : [normalizeReminderStep({})];
  const adminSteps = Array.isArray(r.adminSteps) && r.adminSteps.length
    ? r.adminSteps.slice(0, 10).map(normalizeReminderStep)
    : [normalizeReminderStep({})];
  const repeatForDays = Number(r.repeatForDays);
  const repeatEveryDays = Number(r.repeatEveryDays);
  const repeatEveryHours = Number(r.repeatEveryHours);
  const repeatPerDay = Number(r.repeatPerDay);
  const conditionValue = Number(r.conditionValue);
  const safeForDays = Number.isFinite(repeatForDays) ? Math.max(1, repeatForDays) : 7;
  const timingMode = r.timingMode === 'package' ? 'package' : 'manual';
  const countDaysFrom = ['trigger_date', 'due_date', 'grace_end_date', 'expiry_date', 'deadline_date', 'deactivation_date'].includes(r.countDaysFrom) ? r.countDaysFrom : defaultBaseDate;
  const repeatMode = ['off', 'permanent', 'limited'].includes(r.repeatMode)
    ? r.repeatMode
    : (r.repeatMode === 'until_due' && (timingMode === 'package' || countDaysFrom !== 'trigger_date') ? 'until_due' : 'off');
  const timeoutFallback = timingMode !== 'package' && countDaysFrom === 'trigger_date' ? safeForDays : 0;
  return {
    id,
    startTrigger: typeof r.startTrigger === 'string' && r.startTrigger.trim() ? r.startTrigger.trim() : '__main__',
    audience: ['client', 'admin', 'both'].includes(r.audience) ? r.audience : 'client',
    clientMode: r.clientMode === 'universal' ? 'universal' : 'separate',
    adminMode: r.adminMode === 'universal' ? 'universal' : 'separate',
    clientSteps,
    adminSteps,
    repeatMode,
    repeatForDays: safeForDays,
    repeatEveryDays: Number.isFinite(repeatEveryDays) ? Math.max(1, repeatEveryDays) : 2,
    repeatEveryHours: Number.isFinite(repeatEveryHours) ? Math.min(24, Math.max(1, Math.round(repeatEveryHours))) : 1,
    repeatPerDay: Number.isFinite(repeatPerDay) ? Math.min(4, Math.max(1, repeatPerDay)) : 1,
    repeatWindowStart: normalizeTimeHHMM(r.repeatWindowStart),
    repeatWindowEnd: normalizeTimeHHMM(r.repeatWindowEnd),
    repeatTimezone: r.repeatTimezone === 'client_local' ? 'client_local' : 'ist',
    timingMode,
    countDaysFrom,
    conditionPolicy: r.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default',
    ...normalizeConditionFields(r),
    stopOn: [...new Set((Array.isArray(r.stopOn) ? r.stopOn : []).map(k => String(k || '').trim()).filter(Boolean))],
    onTimeout: normalizeTimeoutBlock(r.onTimeout, timeoutFallback),
    stopChains: {},
  };
}

function mapScope(scopeMode, selectedPackages, actionsList, overrideUniversal = true) {
  const ov = overrideUniversal !== false;
  const supportsScope = actionsList.some(a => ACTIONS[a]?.supportsScope);
  if (!supportsScope || !scopeMode || scopeMode === 'all') return { kind: 'all', overrideUniversal: ov };
  if (scopeMode === 'monthly') return { kind: 'monthly', overrideUniversal: ov };
  if (scopeMode === 'onetime' || scopeMode === 'one_time') return { kind: 'one_time', overrideUniversal: ov };
  const pkgs = [...new Set((Array.isArray(selectedPackages) ? selectedPackages : []).map(s => String(s || '').trim()).filter(Boolean))];
  if (scopeMode === 'include') return pkgs.length ? { kind: 'include', includedPackages: pkgs, overrideUniversal: ov } : { kind: 'all', overrideUniversal: ov };
  if (scopeMode === 'exclude') return pkgs.length ? { kind: 'exclude', excludedPackages: pkgs, overrideUniversal: ov } : { kind: 'all', overrideUniversal: ov };
  return { kind: 'all', overrideUniversal: ov };
}

function resolvePackageTimingKind(actionsList = [], scopeMode = 'all') {
  for (const raw of Array.isArray(actionsList) ? actionsList : []) {
    const kind = ACTIONS[normalizeTriggerKey(raw)]?.packageTimingKind || null;
    if (kind === 'monthly_billing' && scopeMode !== 'onetime') return 'monthly_billing';
    if (kind === 'onetime_inactivity' && scopeMode !== 'monthly') return 'onetime_inactivity';
  }
  return null;
}

function mapStep(step = {}, baseDate = 'due_date', timingMode = 'manual', pkgTimingKind = null) {
  if (timingMode === 'package') {
    const isOneTimePkg = pkgTimingKind === 'onetime_inactivity';
    const pkgStage = isOneTimePkg
      ? (['pre_deactivation', 'on_deactivation'].includes(step.packageStage) ? step.packageStage : 'pre_deactivation')
      : (['pre_due', 'on_due', 'grace'].includes(step.packageStage) ? step.packageStage : 'on_due');
    const pkgTimingRef = (pkgStage === 'pre_due' || pkgStage === 'pre_deactivation')
      ? 'before_due'
      : pkgStage === 'grace'
        ? 'after_due'
        : 'on_due';
    return {
      timingRef: pkgTimingRef,
      packageStage: pkgStage,
      unit: 'days',
      days: 0,
      hours: 0,
      channel: step.channel || 'whatsapp',
      subject: String(step.subject || '').trim(),
      text: String(step.text || '').trim(),
    };
  }
  const pkgStage = ['pre_due', 'on_due', 'grace', 'pre_deactivation', 'on_deactivation'].includes(step.packageStage) ? step.packageStage : 'on_due';
  const pos = step.pos || 'before';
  const timingRef = (baseDate === 'trigger_date' && pos === 'after')
    ? 'after_action'
    : pos === 'before' ? 'before_due' : pos === 'on' ? 'on_due' : 'after_due';
  const unit = step.unit === 'hours' ? 'hours' : 'days';
  const amount = Math.max(0, Number(step.amount ?? 0));
  return {
    timingRef,
    packageStage: pkgStage,
    unit,
    days: unit === 'days' ? amount : 0,
    hours: unit === 'hours' ? amount : 0,
    channel: step.channel || 'whatsapp',
    subject: String(step.subject || '').trim(),
    text: String(step.text || '').trim(),
  };
}

function mapCondition(rawCondition, value, rawConditions = null, rawValues = null) {
  const list = Array.isArray(rawConditions) && rawConditions.length
    ? [...new Set(rawConditions.map(c => String(c || '').trim()).filter(Boolean))]
    : (rawCondition ? [String(rawCondition).trim()] : []);
  const vals = (rawValues && typeof rawValues === 'object') ? rawValues : {};
  const valOf = (key) => (vals[key] !== undefined ? vals[key] : value);

  let minProgress = 0;
  let maxProgress = null;
  let minRemainingLimit = null;
  let maxRemainingLimit = null;
  const statusConds = [];

  for (const cond of list) {
    if (cond === 'progress_min') minProgress = Math.min(100, Math.max(0, Number(valOf('progress_min') || 0)));
    else if (cond === 'progress_max') maxProgress = Math.min(100, Math.max(0, Number(valOf('progress_max') || 0)));
    else if (cond === 'limit_min') minRemainingLimit = Math.min(1000, Math.max(0, Number(valOf('limit_min') || 0)));
    else if (cond === 'limit_max') maxRemainingLimit = Math.min(1000, Math.max(0, Number(valOf('limit_max') || 0)));
    else if (['not_stopped', 'unpaid', 'pending_approval', 'installment_due', 'upload_pending', 'paid', 'has_grace_period', 'within_grace_period', 'advance_overdue', 'inactivity'].includes(cond)) {
      if (!statusConds.includes(cond)) statusConds.push(cond);
    }
  }

  return {
    condition: statusConds[0] || 'anytime',
    conditions: statusConds.length ? statusConds : ['anytime'],
    minProgress,
    maxProgress,
    minRemainingLimit,
    maxRemainingLimit,
  };
}

function actorsForTriggers(triggerKeys = []) {
  const set = new Set();
  for (const raw of Array.isArray(triggerKeys) ? triggerKeys : []) {
    const k = normalizeTriggerKey(raw);
    const list = ACTIONS[k]?.actors;
    if (Array.isArray(list) && list.length) {
      for (const a of list) set.add(a);
    } else {
      set.add('admin');
      set.add('user');
    }
  }
  if (!set.size) {
    set.add('admin');
    set.add('user');
  }
  return set;
}

function compileInstant(instant, actionsList, scopeObj, actionControls, out, stageMeta = { stageId: 0, startMode: 'event' }) {
  if (!instant) return;
  const instPolicy = instant.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default';
  const condFields = mapCondition(instant.condition, instant.conditionValue, instant.conditions, instant.conditionValues);
  const instantSystemActions = normalizeSystemActions(instant.systemActions).filter(a => a.key !== 'stage.continue');
  if (instantSystemActions.length > 0) {
    const sysControl = (typeof actionControls === 'object' && actionControls?.enabled === false) || actionControls === 'off'
      ? 'off'
      : 'auto';
    outPushStartActions(out, {
      stageMeta,
      stageTriggers: actionsList,
      stageScope: scopeObj,
      onStartActions: instantSystemActions,
      onStartConditionPolicy: instPolicy,
      condFields,
      stopOn: [],
      control: sysControl,
    });
  }
  if (instant.audience === 'off') return;
  const ctrls = typeof actionControls === 'string'
    ? { admin: actionControls, user: actionControls }
    : (actionControls || { admin: 'auto', user: 'auto' });
  const actorSet = actorsForTriggers(actionsList);
  const hasAdmin = actorSet.has('admin');
  const hasUser = actorSet.has('user');
  let variants;
  if (hasAdmin && hasUser) {
    variants = ctrls.admin === ctrls.user
      ? (ctrls.admin === 'off' ? [] : [{ control: ctrls.admin, originFilter: [] }])
      : [
          ...(ctrls.admin !== 'off' ? [{ control: ctrls.admin, originFilter: ADMIN_ORIGINS }] : []),
          ...(ctrls.user !== 'off' ? [{ control: ctrls.user, originFilter: USER_ORIGINS }] : []),
        ];
  } else if (hasAdmin) {
    variants = ctrls.admin === 'off' ? [] : [{ control: ctrls.admin, originFilter: [] }];
  } else {
    variants = ctrls.user === 'off' ? [] : [{ control: ctrls.user, originFilter: [] }];
  }
  if (!variants.length) return;
  const targets = instant.audience === 'both' ? ['client', 'admin'] : [instant.audience];
  const compiledActions = expandTriggerAliases(actionsList);
  for (const who of targets) {
    const msg = who === 'client' ? instant.client : instant.admin;
    const def = defaultTemplateOf(msg);
    const text = String(def?.text || '').trim();
    if (!text) continue;
    const channel = cleanChannel(def?.channel);
    const subject = channel === 'whatsapp' ? '' : (String(def?.subject || '').trim() || ACTIONS[actionsList[0]]?.label || 'Notification');
    for (const variant of variants) {
      out.push(cleanRule({
        kind: 'template',
        stageId: stageMeta.stageId,
        startMode: stageMeta.startMode,
        actions: compiledActions,
        action: compiledActions[0],
        audience: who === 'admin' ? 'admin' : 'customer',
        conditionPolicy: instPolicy,
        ...condFields,
        originFilter: variant.originFilter,
        scope: scopeObj,
        steps: [{ timingRef: 'after_action', unit: 'days', days: 0, channel, subject, text }],
        repeat: { mode: 'off', times: 0, perDay: 1 },
        stopOn: [],
        control: variant.control,
      }));
    }
  }
}

function compileReminders(reminders, parentActions, trailScopeMode, trailPackages, control, out, depth = 0, branchSeen = new Set(), stageMeta = { stageId: 0, startMode: 'event' }, overrideUniversal = true) {
  if (!Array.isArray(reminders) || !reminders.length) return;
  if (depth > MAX_CHAIN_DEPTH) fail(`Maximum stop-trigger chain depth (${MAX_CHAIN_DEPTH}) exceeded.`);

  for (const [remIdx, rem] of reminders.entries()) {
    const remTrigger = rem.startTrigger && rem.startTrigger !== '__main__' ? normalizeTriggerKey(rem.startTrigger) : '';
    const startActions = depth === 0 && remTrigger && ACTIONS[remTrigger]?.trigger
      ? [remTrigger]
      : parentActions;
    const compiledActions = expandTriggerAliases(startActions);
    const scopeObj = mapScope(trailScopeMode, trailPackages, startActions, overrideUniversal);
    const remPolicy = rem.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default';
    const condFields = mapCondition(rem.condition, rem.conditionValue, rem.conditions, rem.conditionValues);
    const pkgTimingKind = resolvePackageTimingKind(startActions, trailScopeMode);
    const timingMode = rem.timingMode === 'package' && pkgTimingKind ? 'package' : 'manual';
    const baseDate = timingMode === 'package'
      ? (pkgTimingKind === 'onetime_inactivity' ? 'deactivation_date' : 'due_date')
      : (['trigger_date', 'due_date', 'grace_end_date', 'expiry_date', 'deadline_date', 'deactivation_date'].includes(rem.countDaysFrom) ? rem.countDaysFrom : 'due_date');
    const stopOn = [...new Set((Array.isArray(rem.stopOn) ? rem.stopOn : []).map(normalizeTriggerKey).filter(k => Boolean(ACTIONS[k])))];
    const compiledStopOn = expandTriggerAliases(stopOn);
    const repeatMode = ['off', 'permanent', 'limited'].includes(rem.repeatMode)
      ? rem.repeatMode
      : (rem.repeatMode === 'until_due' && (timingMode === 'package' || baseDate !== 'trigger_date') ? 'until_due' : 'off');
    const repeatPerDay = Math.min(4, Math.max(1, Number(rem.repeatPerDay || 1)));
    const repeatEveryHours = Math.min(24, Math.max(1, Math.round(Number(rem.repeatEveryHours || 1))));
    const repeatWindowStart = normalizeTimeHHMM(rem.repeatWindowStart);
    const rawWindowEnd = normalizeTimeHHMM(rem.repeatWindowEnd);

    const audiences = rem.audience === 'both' ? ['client', 'admin'] : [rem.audience === 'admin' ? 'admin' : 'client'];
    const rawClientSteps = Array.isArray(rem.clientSteps) ? rem.clientSteps : [];
    let anchorStep = null;

    for (const who of audiences) {
      const isAdmin = who === 'admin';
      const mode = isAdmin ? rem.adminMode : rem.clientMode;
      const rawSteps = isAdmin ? (Array.isArray(rem.adminSteps) ? rem.adminSteps : []) : rawClientSteps;
      let builtSteps = [];

      if (mode === 'universal') {
        const tmpl = rawSteps[0] || {};
        const timingSource = (isAdmin && rem.audience === 'both' && rawClientSteps.length) ? rawClientSteps : rawSteps;
        builtSteps = timingSource
          .map(slot => mapStep({ ...slot, channel: tmpl.channel, subject: tmpl.subject, text: tmpl.text }, baseDate, timingMode, pkgTimingKind))
          .filter(st => st.text);
      } else {
        builtSteps = rawSteps.map(st => mapStep(st, baseDate, timingMode, pkgTimingKind)).filter(st => st.text);
      }

      if (!builtSteps.length) continue;
      if (!anchorStep) {
        const last = builtSteps[builtSteps.length - 1];
        anchorStep = { timingRef: last.timingRef, unit: last.unit, days: last.days, hours: last.hours };
      }

      const isHourlyAudience = timingMode !== 'package'
        && builtSteps.every(st => st.timingRef !== 'on_due' && st.unit === 'hours');
      const repeatWindowEnd = (isHourlyAudience || repeatPerDay > 1) ? rawWindowEnd : '';
      if (repeatMode !== 'off' && isHourlyAudience && (repeatWindowStart || repeatWindowEnd)) {
        if (!repeatWindowStart || !repeatWindowEnd || repeatWindowEnd <= repeatWindowStart) {
          fail('Choose both Start time and End time (End after Start) for hourly repeat active window.');
        }
      } else if (repeatMode !== 'off' && !isHourlyAudience && repeatPerDay > 1 && repeatWindowStart && (!repeatWindowEnd || repeatWindowEnd <= repeatWindowStart)) {
        fail('Choose a valid end time after start time when sending multiple reminders per day.');
      }
      const repeat = repeatMode === 'off'
        ? { mode: 'off', forDays: 0, times: 0, perDay: 1, windowStart: '', windowEnd: '', timezoneMode: 'ist' }
        : isHourlyAudience
          ? {
              mode: repeatMode,
              unit: 'hours',
              forDays: repeatMode === 'limited' ? Math.max(1, Number(rem.repeatForDays || 1)) : 0,
              everyDays: 1,
              everyHours: repeatEveryHours,
              perDay: 1,
              windowStart: repeatWindowStart,
              windowEnd: repeatWindowEnd,
              timezoneMode: rem.repeatTimezone === 'client_local' ? 'client_local' : 'ist',
            }
          : {
              mode: repeatMode,
              forDays: repeatMode === 'limited' ? Math.max(1, Number(rem.repeatForDays || 1)) : 0,
              everyDays: Math.max(1, Number(rem.repeatEveryDays || 1)),
              perDay: repeatPerDay,
              windowStart: repeatWindowStart,
              windowEnd: repeatWindowEnd,
              timezoneMode: rem.repeatTimezone === 'client_local' ? 'client_local' : 'ist',
            };

      const normalizedSteps = builtSteps.map(st => ({
        ...st,
        subject: st.channel === 'whatsapp' ? '' : (st.subject || ACTIONS[startActions[0]]?.label || 'Reminder'),
      }));

      const effectiveStopOn = compiledStopOn;
      const trailBlockId = `${stageMeta.stageId}:${depth > 0 ? `d${depth}:` : ''}${rem.id ?? remIdx}:${isAdmin ? 'admin' : 'customer'}`;
      out.push(cleanRule({
        kind: 'reminder',
        stageId: stageMeta.stageId,
        startMode: stageMeta.startMode,
        trailBlockId,
        actions: compiledActions,
        action: compiledActions[0],
        audience: isAdmin ? 'admin' : 'customer',
        conditionPolicy: remPolicy,
        ...condFields,
        baseDate,
        timingMode,
        scope: scopeObj,
        steps: normalizedSteps,
        repeat,
        stopOn: effectiveStopOn,
        control,
      }));
    }

    // Compile optional Escalation / On-Timeout rule (Condition -> System Actions or Continue to Next Stage).
    const onTimeout = rem.onTimeout && typeof rem.onTimeout === 'object' ? rem.onTimeout : null;
    if (onTimeout?.enabled && repeatMode !== 'permanent') {
      const rawActions = Array.isArray(onTimeout.actions) ? onTimeout.actions : [];
      const hasStageContinue = rawActions.some(a => a.key === 'stage.continue') || Boolean(onTimeout.nextStageId);
      const nonContinueActions = rawActions.filter(a => a.key !== 'stage.continue');
      const targetNextStageId = hasStageContinue && onTimeout.nextStageId ? Number(onTimeout.nextStageId) : null;
      if (targetNextStageId || nonContinueActions.length > 0) {
        const timeoutCond = mapCondition(onTimeout.condition || 'not_stopped', onTimeout.conditionValue);
        const fallbackAnchor = anchorStep || { timingRef: 'after_action', unit: 'days', days: 0, hours: 0 };
        const defaultTimeoutDays = baseDate === 'trigger_date' ? (rem.repeatForDays ?? 0) : 0;
        out.push(cleanRule({
          kind: targetNextStageId ? 'stage_handoff' : 'system_action',
          stageId: stageMeta.stageId,
          startMode: stageMeta.startMode,
          nextStageId: targetNextStageId,
          actions: compiledActions,
          action: compiledActions[0],
          audience: 'customer',
          conditionPolicy: onTimeout.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default',
          ...timeoutCond,
          baseDate,
          timeoutAfterDays: Number(onTimeout.afterDays ?? defaultTimeoutDays),
          anchorStep: fallbackAnchor,
          systemActions: nonContinueActions,
          scope: scopeObj,
          steps: [],
          repeat: { mode: 'off', times: 0, perDay: 1 },
          stopOn: compiledStopOn,
          control,
        }));
      }
    }

    // Recurse into Stop-Trigger "+" chains with cycle protection along this branch.
    const chains = rem.stopChains && typeof rem.stopChains === 'object' ? rem.stopChains : {};
    for (const stopKey of stopOn) {
      const chain = chains[stopKey];
      if (!chain || !ACTIONS[stopKey]?.trigger) continue;
      if (branchSeen.has(stopKey)) fail(`Loop detected on stop trigger "${ACTIONS[stopKey].label}".`);
      const nextSeen = new Set(branchSeen);
      nextSeen.add(stopKey);
      const chainScope = mapScope(trailScopeMode, trailPackages, [stopKey]);
      compileInstant(chain.instant, [stopKey], chainScope, control, out, stageMeta);
      compileReminders(chain.reminders, [stopKey], trailScopeMode, trailPackages, control, out, depth + 1, nextSeen, stageMeta);
    }
  }
}

function outPushStartActions(out, { stageMeta, stageTriggers, stageScope, onStartActions, onStartConditionPolicy = 'package_default', condFields = null, stopOn, control }) {
  const compiledActions = expandTriggerAliases(stageTriggers);
  out.push(cleanRule({
    kind: 'system_action',
    stageId: stageMeta.stageId,
    startMode: stageMeta.startMode,
    actions: compiledActions,
    action: compiledActions[0],
    audience: 'customer',
    conditionPolicy: onStartConditionPolicy === 'force_trail' ? 'force_trail' : 'package_default',
    ...(condFields || { condition: 'anytime' }),
    baseDate: 'trigger_date',
    timeoutAfterDays: 0,
    anchorStep: { timingRef: 'after_action', unit: 'days', days: 0, hours: 0 },
    systemActions: onStartActions,
    scope: stageScope,
    steps: [],
    repeat: { mode: 'off', times: 0, perDay: 1 },
    stopOn: expandTriggerAliases(stopOn),
    control,
  }));
}

function validateAndCompileTrail(raw = {}) {
  const triggers = [...new Set((Array.isArray(raw.triggers) ? raw.triggers : []).map(normalizeTriggerKey).filter(k => ACTIONS[k]?.trigger))];
  if (!triggers.length) fail('Choose at least one valid trigger point.');
  const scope = ['all', 'monthly', 'onetime', 'include', 'exclude'].includes(raw.scope) ? raw.scope : 'all';
  const selectedPackages = (scope === 'include' || scope === 'exclude')
    ? [...new Set((Array.isArray(raw.selectedPackages) ? raw.selectedPackages : []).map(s => String(s || '').trim()).filter(Boolean))]
    : [];
  const overrideUniversal = raw.overrideUniversal !== false;
  const conditionPolicy = raw.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default';
  const actionControls = resolveActionControls(raw);
  const { enabled, rawAdmin: adminActionControl, rawUser: userActionControl } = actionControls;
  // Scheduled Reminders always run `auto` while the Trail is enabled (never blocked by Instant `review` mode).
  const reminderControl = enabled ? 'auto' : 'off';
  const instant = normalizeInstantBlock(raw.instant);
  const topDefaultBase = ACTIONS[triggers[0]]?.baseDates?.[0] || 'due_date';
  const reminders = (Array.isArray(raw.reminders) ? raw.reminders : []).map((r, idx) => normalizeReminderBlock(r, idx + 1, topDefaultBase));
  const rawStages = Array.isArray(raw.stages) ? raw.stages : [];
  if (rawStages.length > MAX_CHAIN_DEPTH) fail(`Maximum ${MAX_CHAIN_DEPTH} follow-up stages allowed.`);

  const compiled = [];
  const topScope = mapScope(scope, selectedPackages, triggers, overrideUniversal);
  compileInstant(instant, triggers, topScope, actionControls, compiled);
  compileReminders(reminders, triggers, scope, selectedPackages, reminderControl, compiled, 0, new Set(triggers), { stageId: 0, startMode: 'event' }, overrideUniversal);

  const stages = [];
  const stageTriggersById = new Map([[0, triggers]]);
  // Pass 1: pre-register trigger-based stages so timeout-stage parentStageId lookup is order-independent.
  for (let i = 0; i < rawStages.length; i++) {
    const st = rawStages[i] && typeof rawStages[i] === 'object' ? rawStages[i] : {};
    const stageId = Number.isFinite(Number(st.id)) && Number(st.id) > 0 ? Math.round(Number(st.id)) : (i + 1);
    const source = st.source === 'previous_timeout' ? 'previous_timeout' : 'trigger';
    if (source === 'previous_timeout') continue;
    const rawStageTriggers = Array.isArray(st.triggers) && st.triggers.length
      ? st.triggers
      : (st.trigger ? [st.trigger] : []);
    const stageTriggers = [...new Set(rawStageTriggers.map(normalizeTriggerKey).filter(k => ACTIONS[k]?.trigger))];
    if (stageTriggers.length) stageTriggersById.set(stageId, stageTriggers);
  }
  for (let i = 0; i < rawStages.length; i++) {
    const st = rawStages[i] && typeof rawStages[i] === 'object' ? rawStages[i] : {};
    const stageId = Number.isFinite(Number(st.id)) && Number(st.id) > 0 ? Math.round(Number(st.id)) : (i + 1);
    const source = st.source === 'previous_timeout' ? 'previous_timeout' : 'trigger';
    const parentStageId = Number.isFinite(Number(st.parentStageId)) && Number(st.parentStageId) >= 0 ? Math.round(Number(st.parentStageId)) : 0;
    const rawStageTriggers = Array.isArray(st.triggers) && st.triggers.length
      ? st.triggers
      : (st.trigger ? [st.trigger] : []);
    let stageTriggers = [...new Set(rawStageTriggers.map(normalizeTriggerKey).filter(k => ACTIONS[k]?.trigger))];
    if (source === 'previous_timeout' && !stageTriggers.length) {
      stageTriggers = stageTriggersById.get(parentStageId) || triggers;
    }
    if (!stageTriggers.length) fail(`Choose a valid trigger point for stage ${i + 2}.`);
    stageTriggersById.set(stageId, stageTriggers);
    const stageMeta = { stageId, startMode: source === 'previous_timeout' ? 'timeout_handoff' : 'event' };
    const stageInstant = normalizeInstantBlock(st.instant);
    const defaultBase = source === 'previous_timeout' ? 'trigger_date' : (ACTIONS[stageTriggers[0]]?.baseDates?.[0] || 'due_date');
    const rawStageReminders = Array.isArray(st.reminders)
      ? st.reminders.filter(r => r && typeof r === 'object')
      : (st.reminder && typeof st.reminder === 'object' ? [st.reminder] : []);
    const stageReminders = rawStageReminders.map((r, rIdx) => normalizeReminderBlock(r, rIdx + 1, defaultBase));
    const stageReminder = stageReminders[0] || null;
    const onStartActions = normalizeSystemActions(st.onStartActions).filter(a => a.key !== 'stage.continue');
    const onStartConditionPolicy = st.onStartConditionPolicy === 'force_trail' ? 'force_trail' : 'package_default';
    const stageScope = mapScope(scope, selectedPackages, stageTriggers, overrideUniversal);
    if (onStartActions.length > 0) {
      const startStopOn = [...new Set(stageReminders.flatMap(r => r.stopOn.map(normalizeTriggerKey).filter(k => Boolean(ACTIONS[k]))))];
      outPushStartActions(compiled, {
        stageMeta,
        stageTriggers,
        stageScope,
        onStartActions,
        onStartConditionPolicy,
        stopOn: startStopOn,
        control: reminderControl,
      });
    }
    compileInstant(stageInstant, stageTriggers, stageScope, actionControls, compiled, stageMeta);
    if (stageReminders.length) {
      compileReminders(stageReminders, stageTriggers, scope, selectedPackages, reminderControl, compiled, 0, new Set(stageTriggers), stageMeta, overrideUniversal);
    }
    stages.push({
      id: stageId,
      source,
      parentStageId,
      triggers: stageTriggers,
      trigger: stageTriggers[0],
      onStartActions,
      onStartConditionPolicy,
      instant: stageInstant,
      reminders: stageReminders,
      reminder: stageReminder,
    });
  }

  const activeInstantTriggers = [
    ...triggers,
    ...stages.filter(st => st.instant?.audience && st.instant.audience !== 'off').flatMap(st => st.triggers || []),
  ];
  const trailActors = actorsForTriggers(activeInstantTriggers);
  const hasReview = (trailActors.has('admin') && adminActionControl === 'review')
    || (trailActors.has('user') && userActionControl === 'review');
  const control = !enabled ? 'off' : (hasReview ? 'review' : 'auto');

  return {
    trailFields: { triggers, scope, selectedPackages, overrideUniversal, conditionPolicy, instant, reminders, stages, control, adminActionControl, userActionControl, enabled },
    compiled,
  };
}

async function cancelRunsForTrail(trailId, reason) {
  const oldRules = await Rule.find({ trailId }).select('_id').lean();
  if (!oldRules.length) return;
  await require('./actionRuleWorker').cancelRunsForRules(oldRules.map(r => r._id), reason);
}

async function syncCompiledRules(trail, compiled, actorId) {
  await cancelRunsForTrail(trail._id, 'Trail updated or paused.');
  await Rule.deleteMany({ trailId: trail._id });
  if (!compiled.length) return [];
  const docs = compiled.map((fields, idx) => ({
    ...fields,
    trailId: trail._id,
    conditionPolicy: fields.conditionPolicy || (trail.conditionPolicy === 'force_trail' ? 'force_trail' : 'package_default'),
    name: `${ACTIONS[fields.action]?.label || fields.action} · Trail #${idx + 1}`.slice(0, 200),
    enabled: Boolean(trail.enabled),
    activatedAt: trail.enabled ? (trail.activatedAt || new Date()) : null,
    origin: 'new',
    revision: trail.revision || 1,
    createdBy: actorId || trail.createdBy,
  }));
  return Rule.insertMany(docs);
}

async function syncTrailLinkedTemplatesToLibrary(trailFields, actorId) {
  const mongoose = require('mongoose');
  const Library = require('../models/communicationMessageLibraryModel');
  const { syncLibraryItemToTrails } = require('./communicationMessageLibrary');
  const candidates = new Map();
  const collectMsg = (msg) => {
    for (const key of ['client', 'admin']) {
      for (const tpl of (msg?.[key]?.templates || [])) {
        const id = String(tpl?.id || '');
        if (mongoose.isValidObjectId(id) && !candidates.has(id)) {
          candidates.set(id, { channel: tpl.channel, subject: tpl.subject || '', text: tpl.text || '' });
        }
      }
    }
  };
  const collectReminders = (reminders) => {
    for (const rem of (reminders || [])) {
      for (const st of (rem?.steps || [])) {
        const id = String(st?.libraryId || '');
        if (mongoose.isValidObjectId(id) && !candidates.has(id)) {
          candidates.set(id, { channel: st.channel, subject: st.subject || '', text: st.text || '' });
        }
      }
    }
  };
  collectMsg(trailFields?.instant);
  collectReminders(trailFields?.reminders);
  for (const st of (trailFields?.stages || [])) {
    collectMsg(st?.instant);
    collectReminders(st?.reminders);
  }
  if (!candidates.size) return;
  const libs = await Library.find({ _id: { $in: [...candidates.keys()] } });
  for (const lib of libs) {
    const next = candidates.get(String(lib._id));
    if (!next) continue;
    const nextChannel = ['whatsapp', 'email', 'both'].includes(next.channel) ? next.channel : lib.channel;
    const changed = lib.channel !== nextChannel
      || String(lib.subject || '') !== String(next.subject || '')
      || String(lib.text || '') !== String(next.text || '');
    if (!changed) continue;
    const prevFields = { name: lib.name, channel: lib.channel, subject: lib.subject, text: lib.text };
    lib.channel = nextChannel;
    lib.subject = String(next.subject || '').trim();
    lib.text = String(next.text || '').trim();
    if (actorId) lib.updatedBy = actorId;
    await lib.save();
    await syncLibraryItemToTrails(lib, { contentChanged: true, prevFields });
  }
}

async function listTrails() {
  return Trail.find().sort({ updatedAt: -1 }).lean();
}

async function createTrail(raw, actorId) {
  const { trailFields, compiled } = validateAndCompileTrail(raw);
  const trail = await Trail.create({
    ...trailFields,
    activatedAt: trailFields.enabled ? new Date() : null,
    revision: 1,
    createdBy: actorId,
  });
  await syncCompiledRules(trail, compiled, actorId);
  await syncTrailLinkedTemplatesToLibrary(trailFields, actorId).catch(() => null);
  return trail.toObject();
}

async function updateTrail(id, raw, actorId) {
  const existing = await Trail.findById(id);
  if (!existing) fail('Automated message trail not found.', 404);
  const { trailFields, compiled } = validateAndCompileTrail(raw);
  existing.triggers = trailFields.triggers;
  existing.scope = trailFields.scope;
  existing.selectedPackages = trailFields.selectedPackages;
  existing.overrideUniversal = trailFields.overrideUniversal;
  existing.conditionPolicy = trailFields.conditionPolicy;
  existing.instant = trailFields.instant;
  existing.reminders = trailFields.reminders;
  existing.stages = trailFields.stages;
  existing.markModified('instant');
  existing.markModified('reminders');
  existing.markModified('stages');
  existing.control = trailFields.control;
  existing.adminActionControl = trailFields.adminActionControl;
  existing.userActionControl = trailFields.userActionControl;
  existing.enabled = trailFields.enabled;
  existing.activatedAt = trailFields.enabled ? (existing.activatedAt || new Date()) : null;
  existing.revision = (existing.revision || 1) + 1;
  await existing.save();
  await syncCompiledRules(existing, compiled, actorId || existing.createdBy);
  await syncTrailLinkedTemplatesToLibrary(trailFields, actorId || existing.createdBy).catch(() => null);
  if (existing.enabled && existing.control !== 'off') {
    await require('./actionRuleWorker').syncActiveOrdersAndInvoices({ dryRun: false, trailId: existing._id }).catch(() => null);
  }
  return existing.toObject();
}

async function setTrailEnabled(id, enabled) {
  const existing = await Trail.findById(id);
  if (!existing) fail('Automated message trail not found.', 404);
  existing.enabled = Boolean(enabled);
  if (existing.enabled && existing.control === 'off') existing.control = 'auto';
  existing.activatedAt = existing.enabled ? new Date() : null;
  await existing.save();
  if (!existing.enabled) {
    await cancelRunsForTrail(existing._id, 'Trail turned off by admin.');
  }
  const controls = resolveActionControls(existing);
  await Promise.all([
    Rule.updateMany(
      { trailId: existing._id, kind: 'template', originFilter: { $size: 0 } },
      { $set: { enabled: existing.enabled, control: controls.admin, activatedAt: existing.activatedAt } },
    ),
    Rule.updateMany(
      { trailId: existing._id, kind: 'template', originFilter: 'Admin' },
      { $set: { enabled: existing.enabled, control: controls.admin, activatedAt: existing.activatedAt } },
    ),
    Rule.updateMany(
      { trailId: existing._id, kind: 'template', originFilter: { $in: USER_ORIGINS } },
      { $set: { enabled: existing.enabled, control: controls.user, activatedAt: existing.activatedAt } },
    ),
    Rule.updateMany(
      { trailId: existing._id, kind: { $in: ['reminder', 'system_action', 'stage_handoff'] } },
      { $set: { enabled: existing.enabled, control: existing.enabled ? 'auto' : 'off', activatedAt: existing.activatedAt } },
    ),
  ]);
  if (existing.enabled && existing.control !== 'off') {
    await require('./actionRuleWorker').syncActiveOrdersAndInvoices({ dryRun: false, trailId: existing._id }).catch(() => null);
  }
  return existing.toObject();
}

async function deleteTrail(id) {
  const existing = await Trail.findById(id);
  if (!existing) fail('Automated message trail not found.', 404);
  await cancelRunsForTrail(existing._id, 'Trail deleted by admin.');
  await Rule.deleteMany({ trailId: existing._id });
  await Trail.deleteOne({ _id: existing._id });
  return { deleted: true, id: String(existing._id) };
}

module.exports = {
  resolveActionControls,
  cleanChannel,
  unescapePlaceholders,
  normalizeMessageBlock,
  normalizeInstantBlock,
  normalizeReminderStep,
  normalizeReminderBlock,
  defaultTemplateOf,
  validateAndCompileTrail,
  listTrails,
  createTrail,
  updateTrail,
  setTrailEnabled,
  deleteTrail,
};
