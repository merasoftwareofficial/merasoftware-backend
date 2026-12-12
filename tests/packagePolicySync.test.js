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

test('policy sync updates grace/terms/inactivity while preserving locked price, offer and limits', () => {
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
    },
  };

  const syncable = buildSyncablePackageFields(updatedPackage);
  const merged = applySyncableFieldsToPackageSnapshot(existingSnapshot, syncable);

  // Synced policy & non-price fields
  assert.equal(merged.paymentDueDays, 7);
  assert.equal(merged.name, 'Online Visibility Updated');
  assert.deepEqual(merged.terms, ['New term 1']);
  assert.equal(merged.inactivityDeactivateDays, 20);
  assert.equal(merged.inactivityCondition, 'incomplete');
  assert.equal(merged.inactivityCountdownDays, 5);
  assert.equal(merged.monthly.graceUploadRule, 'limited');
  assert.equal(merged.monthly.graceUploadLimit, 2);
  assert.equal(merged.monthly.preDueReminderDays, 4);
  assert.equal(merged.monthly.graceReminderDays, 2);

  // Locked price, offer, and purchased limits stay untouched
  assert.equal(merged.regularPrice, 4999);
  assert.equal(merged.discountedPrice, 4999);
  assert.equal(merged.offerSlug, 'locked-offer');
  assert.equal(merged.monthly.uploadsPerMonth, 16);
  assert.equal(merged.monthly.maxTenureMonths, 12);
  assert.deepEqual(merged.monthly.billingOptions, [{ billingCycle: 'monthly', discountPercent: 0 }]);
});
