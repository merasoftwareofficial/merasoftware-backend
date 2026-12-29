const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const ActionRule = require('../models/communicationActionRuleModel');
const Run = require('../models/communicationReminderRunModel');
const Lead = require('../models/leadModel');
const emailController = require('../helpers/emailController');
const manualFollowUps = require('../helpers/manualFollowUps');
const { dispatchRun } = require('../helpers/actionRuleWorker');

function oid() {
  return new mongoose.Types.ObjectId();
}

test('manualFollowUps: until-date mode validates endDate >= firstDue and formats summary', async (t) => {
  const leadId = oid();
  const actorId = oid();
  let createdRule = null;
  let createdRun = null;

  t.mock.method(Lead, 'findOne', () => ({
    select: () => ({
      lean: async () => ({ _id: leadId, name: 'Test Lead', phone: '9999999999', convertedToUserId: null }),
    }),
  }));
  t.mock.method(Run, 'exists', async () => null);
  t.mock.method(ActionRule, 'create', async (doc) => {
    createdRule = { _id: oid(), ...doc };
    return createdRule;
  });
  t.mock.method(Run, 'create', async (doc) => {
    createdRun = { _id: oid(), ...doc };
    return createdRun;
  });

  await assert.rejects(
    () => manualFollowUps.startFollowUp({
      leadId: String(leadId),
      channel: 'whatsapp',
      text: 'Hello',
      mode: 'repeat',
      everyDays: 3,
      sendTime: '16:00',
      limitMode: 'limited',
      endDate: '2020-01-01',
    }, actorId),
    /End date & time must be on or after the first scheduled send/i,
  );

  const res = await manualFollowUps.startFollowUp({
    leadId: String(leadId),
    channel: 'whatsapp',
    text: 'Follow-up reminder',
    mode: 'repeat',
    everyDays: 3,
    sendTime: '16:00',
    limitMode: 'limited',
    endDate: '2030-01-10',
  }, actorId);

  assert.equal(createdRule.repeat.mode, 'until_due');
  assert.equal(createdRule.repeat.everyDays, 3);
  assert.equal(createdRule.repeat.times, 0);
  assert.ok(createdRun.repeatEndAt instanceof Date);
  assert.match(res.summary, /^Every 3d at 16:00 IST · Until /);
});

test('actionRuleWorker: manual_followup until_due clamps final send to repeatEndAt and stops after', async (t) => {
  const ruleId = oid();
  const leadId = oid();
  const day1 = new Date('2027-01-01T10:30:00.000Z'); // 16:00 IST
  const day4 = new Date('2027-01-04T10:30:00.000Z'); // 16:00 IST
  const day5End = new Date('2027-01-05T10:30:00.000Z'); // 16:00 IST (Last Day)

  const ruleDoc = {
    _id: ruleId,
    revision: 1,
    purpose: 'manual_followup',
    kind: 'reminder',
    action: 'manual.followup',
    audience: 'customer',
    control: 'auto',
    enabled: true,
    steps: [{ channel: 'whatsapp', subject: 'Follow-up', text: 'Hi' }],
    repeat: {
      mode: 'until_due',
      unit: 'days',
      everyDays: 3,
      times: 0,
      perDay: 1,
      windowStart: '16:00',
      windowEnd: '16:00',
      timezoneMode: 'ist',
    },
  };

  const upserts = [];
  let currentRun = null;
  t.mock.method(ActionRule, 'findOne', () => ({ select: () => ({ lean: async () => ruleDoc }) }));
  t.mock.method(ActionRule, 'exists', async () => ({ _id: ruleId }));
  t.mock.method(Lead, 'findById', () => ({
    select: () => ({ lean: async () => ({ _id: leadId, name: 'Nishan', phone: '9999999999', email: '' }) }),
  }));
  t.mock.method(Run, 'exists', async () => false);
  t.mock.method(Run, 'findOneAndUpdate', () => ({ lean: async () => currentRun }));
  t.mock.method(Run, 'updateOne', async (filter, update) => {
    if (update?.$setOnInsert) upserts.push(update.$setOnInsert);
    return { acknowledged: true };
  });
  t.mock.method(emailController, 'sendSystemMail', async () => 'sent');
  const { EmailDraft } = require('../models/emailControlModel');
  t.mock.method(EmailDraft, 'findOne', () => ({
    select: () => ({ lean: async () => ({ _id: oid(), sentAt: new Date(), delivery: {} }) }),
  }));

  // Step 0 (Day 1) -> next normal slot is Day 4 (<= Day 5)
  currentRun = {
    _id: oid(),
    ruleId,
    ruleRevision: 1,
    source: 'action',
    action: 'manual.followup',
    audience: 'customer',
    occurrenceKey: 'manual:test',
    step: 0,
    leadId,
    dueAt: day1,
    repeatEndAt: day5End,
    channel: 'whatsapp',
    subject: 'Follow-up',
    text: 'Hi',
    status: 'scheduled',
  };
  await dispatchRun(currentRun._id, new Date(day1.getTime() + 5000));

  assert.equal(upserts.length, 1);
  assert.equal(+new Date(upserts[0].dueAt), +day4);

  // Step 1 (Day 4) -> next normal slot is Day 7 (> Day 5), must clamp to Day 5!
  currentRun = { ...currentRun, _id: oid(), step: 1, dueAt: day4 };
  await dispatchRun(currentRun._id, new Date(day4.getTime() + 5000));

  assert.equal(upserts.length, 2);
  assert.equal(+new Date(upserts[1].dueAt), +day5End);

  // Step 2 (Day 5 == repeatEndAt) -> must NOT schedule any more runs!
  currentRun = { ...currentRun, _id: oid(), step: 2, dueAt: day5End };
  await dispatchRun(currentRun._id, new Date(day5End.getTime() + 5000));

  assert.equal(upserts.length, 2);
});
