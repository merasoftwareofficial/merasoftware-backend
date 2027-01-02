const test = require('node:test');
const assert = require('node:assert/strict');

const actionRuleWorker = require('../helpers/actionRuleWorker');
const {
  buildSyncablePackageFields,
  applySyncableFieldsToPackageSnapshot,
} = require('../helpers/salesPackages');

test('actionRuleWorker exports orderUploadStatus for servicePlanRenewalCron', () => {
  assert.equal(typeof actionRuleWorker.orderUploadStatus, 'function');
  assert.equal(typeof actionRuleWorker.reconcileOrdersAfterPolicySync, 'function');
});

test('policy sync updates only selected reminder timing while locking price, scope, terms, grace, and deactivation rules', () => {
  const updatedPackage = {
    name: 'Online Visibility Updated',
    description: 'Updated description',
    inclusions: ['Updated inclusion'],
    terms: ['New term 1'],
    billing: 'monthly',
    paymentDueDays: 7,
    graceEndAction: 'keep_open',
    inactivityDeactivateDays: 20,
    inactivityCondition: 'incomplete',
    inactivityCountdownDays: 5,
    regularPrice: 15999,
    discountedPrice: 12999,
    offerSlug: 'new-offer',
    monthly: {
      uploadsPerMonth: 25,
      maxTenureMonths: 24,
      billingOptions: [{ billingCycle: 'monthly', discountPercent: 10 }],
      graceUploadRule: 'limited',
      graceUploadLimit: 2,
      preDueReminderDays: 4,
      graceReminderDays: 2,
      graceEndAction: 'keep_active',
    },
  };

  const existingSnapshot = {
    id: 'google-social-media-combo',
    name: 'Online Visibility Old',
    description: 'Old description',
    inclusions: ['Old inclusion'],
    terms: ['Old term'],
    billing: 'monthly',
    paymentDueDays: 5,
    graceEndAction: 'keep_open',
    inactivityDeactivateDays: 60,
    inactivityCondition: 'upload_pending',
    inactivityCountdownDays: 15,
    regularPrice: 4999,
    discountedPrice: 4999,
    offerSlug: 'locked-offer',
    monthly: {
      uploadsPerMonth: 16,
      maxTenureMonths: 12,
      billingOptions: [{ billingCycle: 'monthly', discountPercent: 0 }],
      graceUploadRule: 'same',
      graceUploadLimit: null,
      preDueReminderDays: 3,
      graceReminderDays: 1,
      graceEndAction: 'pause_and_expire',
    },
  };

  // Selective sync of only preDueReminderDays leaves graceReminderDays and all locked fields untouched
  const onlyPreDue = buildSyncablePackageFields(updatedPackage, ['preDueReminderDays']);
  const mergedPreDue = applySyncableFieldsToPackageSnapshot(existingSnapshot, onlyPreDue);
  assert.equal(mergedPreDue.monthly.preDueReminderDays, 4);
  assert.equal(mergedPreDue.monthly.graceReminderDays, 1);

  // Syncing both allowed timing fields updates both
  const bothTiming = buildSyncablePackageFields(updatedPackage);
  const merged = applySyncableFieldsToPackageSnapshot(existingSnapshot, bothTiming);
  assert.equal(merged.monthly.preDueReminderDays, 4);
  assert.equal(merged.monthly.graceReminderDays, 2);

  // All commercial, scope, grace, and deactivation fields stay permanently locked at purchase
  assert.equal(merged.paymentDueDays, 5);
  assert.equal(merged.name, 'Online Visibility Old');
  assert.equal(merged.description, 'Old description');
  assert.deepEqual(merged.inclusions, ['Old inclusion']);
  assert.deepEqual(merged.terms, ['Old term']);
  assert.equal(merged.inactivityDeactivateDays, 60);
  assert.equal(merged.inactivityCondition, 'upload_pending');
  assert.equal(merged.inactivityCountdownDays, 15);
  assert.equal(merged.monthly.graceUploadRule, 'same');
  assert.equal(merged.monthly.graceUploadLimit, null);
  assert.equal(merged.monthly.graceEndAction, 'pause_and_expire');
  assert.equal(merged.regularPrice, 4999);
  assert.equal(merged.discountedPrice, 4999);
  assert.equal(merged.offerSlug, 'locked-offer');
  assert.equal(merged.monthly.uploadsPerMonth, 16);
  assert.equal(merged.monthly.maxTenureMonths, 12);
  assert.deepEqual(merged.monthly.billingOptions, [{ billingCycle: 'monthly', discountPercent: 0 }]);

  // Locked fields are rejected by buildSyncablePackageFields
  assert.throws(() => buildSyncablePackageFields(updatedPackage, ['inactivityDeactivateDays']), /locked at purchase/i);
  assert.throws(() => buildSyncablePackageFields(updatedPackage, ['paymentDueDays']), /locked at purchase/i);
});
