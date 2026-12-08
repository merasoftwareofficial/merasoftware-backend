const assert = require('assert');
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'test-secret-key-for-unit-tests';

const { encryptSecret, decryptSecret } = require('../helpers/credentialCrypto');
const { formatCredentialsText } = require('../helpers/clientCredentialsFormatter');
const { buildActionMessageValues } = require('../helpers/actionRuleWorker');
const { sampleContext } = require('../helpers/emailTemplates');

// 1. Encryption round-trip & tamper detection
const plain = 'MyS3cr3t!Pass#2026';
const cipher = encryptSecret(plain);
assert.ok(cipher.startsWith('v1:'), 'Ciphertext should start with v1:');
assert.notStrictEqual(cipher, plain, 'Ciphertext must not match plaintext');
assert.strictEqual(decryptSecret(cipher), plain, 'Decrypted text must match original');
assert.strictEqual(encryptSecret(''), '', 'Empty string encrypts to empty');
assert.strictEqual(decryptSecret(''), '', 'Empty string decrypts to empty');
assert.throws(() => decryptSecret(cipher.slice(0, -2) + 'xx'), 'Tampered ciphertext must throw');

// 2. SSOT formatter
const formatted = formatCredentialsText([
  { platform: 'Instagram', username: '@brand', password: 'pw1', url: 'https://instagram.com', note: 'Main' },
  { platform: 'Hosting', username: 'root', password: 'pw2', url: '', note: '' },
]);
assert.ok(formatted.includes('1. *Instagram*'), 'Includes numbered platform');
assert.ok(formatted.includes('Username: @brand'), 'Includes username');
assert.ok(formatted.includes('Password: pw1'), 'Includes password');
assert.ok(formatted.includes('Login URL: https://instagram.com'), 'Includes URL when present');
assert.ok(!formatted.includes('2. *Hosting*\n   Username: root\n   Password: pw2\n   Login URL:'), 'Omits empty URL');

// 3. Smart Variable in actionRuleWorker & emailTemplates
const sampleVars = sampleContext('reminder.automated');
assert.ok(sampleVars.values.clientCredentials, 'clientCredentials must be registered in REMINDER_AUTOMATED_VARIABLES');

const msgValues = buildActionMessageValues({
  client: { name: 'Rahul' },
  clientCredentials: formatted,
});
assert.strictEqual(msgValues.clientCredentials, formatted, 'buildActionMessageValues passes clientCredentials');

// 4. Phone normalization for WhatsAppQueue (+12503098759 -> 12503098759)
const { normalizePhone } = require('../helpers/whatsappQueue');
assert.strictEqual(normalizePhone('+12503098759'), '12503098759', 'Must strip + and keep international digits');

// 5. Controller & route syntax/require check
const ctrl = require('../controller/user/clientCredentialsController');
assert.strictEqual(typeof ctrl.listPlatforms, 'function');
assert.strictEqual(typeof ctrl.createClientCredential, 'function');
assert.strictEqual(typeof ctrl.sendClientCredentials, 'function');
assert.strictEqual(typeof ctrl.createClientWorkHistory, 'function');
assert.strictEqual(typeof ctrl.getClientBusinessProfile, 'function');
assert.strictEqual(typeof ctrl.updateClientBusinessProfile, 'function');
assert.strictEqual(typeof ctrl.listSetupOptions, 'function');
assert.strictEqual(typeof ctrl.createSetupOption, 'function');

// 6. Setup Data & Business Profile schema checks (setup-only saves allowed)
const ClientCredentialModel = require('../models/clientCredentialModel');
const SetupOptionModel = require('../models/setupOptionModel');
const userModel = require('../models/userModel');
assert.ok(ClientCredentialModel.schema.path('platformKey'), 'clientCredentialModel must define platformKey');
assert.ok(ClientCredentialModel.schema.path('setupData'), 'clientCredentialModel must define setupData');
assert.ok(ClientCredentialModel.schema.path('encryptedHostingPassword'), 'clientCredentialModel must define encryptedHostingPassword');
assert.ok(SetupOptionModel.schema.path('type'), 'setupOptionModel must define type');
assert.ok(SetupOptionModel.schema.path('name'), 'setupOptionModel must define name');
assert.ok(!ClientCredentialModel.schema.path('username').isRequired, 'username must be optional for setup-only entries');
assert.ok(!ClientCredentialModel.schema.path('encryptedPassword').isRequired, 'encryptedPassword must be optional for setup-only entries');
assert.ok(!ClientCredentialModel.schema.path('encryptedHostingPassword').isRequired, 'encryptedHostingPassword must be optional');
assert.ok(userModel.schema.path('setupBusinessProfile'), 'userModel must define setupBusinessProfile');

console.log('ALL_CLIENT_CREDENTIALS_TESTS_PASSED');
