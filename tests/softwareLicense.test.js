const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { generateLicenseKey, signLicenseProof } = require('../helpers/softwareLicenseSigning');

const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERBq0bmWmbBXWRAw6+xZaKTkBHcW+
n8XtNLyISFFrcmbqepzcagrhnwDAsgx5bHO+250zToc3jv/dWoC9tjS0qA==
-----END PUBLIC KEY-----`;

test('generateLicenseKey produces SR-XXXX-XXXX-XXXX format', () => {
  const key = generateLicenseKey('SR');
  assert.match(key, /^SR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
});

test('signLicenseProof produces valid ECDSA P-256 signature verifiable with embedded public key', () => {
  const pair = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const prev = process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY;
  process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY = pair.privateKey;
  try {
    const proof = signLicenseProof({
      product: 'schedule-run-full',
      licenseKey: 'sr-ab12-cd34-ef56',
      machineId: 'pc-guid-123',
      activatedAt: '2026-12-31T12:00:00.000Z',
    });
    const ok = crypto.verify(
      'sha256',
      Buffer.from(proof.payload, 'utf8'),
      pair.publicKey,
      Buffer.from(proof.signature, 'base64')
    );
    assert.equal(ok, true);
    const parsed = JSON.parse(proof.payload);
    assert.equal(parsed.licenseKey, 'SR-AB12-CD34-EF56');
    assert.equal(parsed.machineId, 'PC-GUID-123');
  } finally {
    if (prev === undefined) delete process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY;
    else process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY = prev;
  }
});

test('embedded public key matches .env private key if configured', () => {
  if (!process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY) return;
  const proof = signLicenseProof({
    product: 'schedule-run-full',
    licenseKey: 'SR-TEST-1234-5678',
    machineId: 'MACHINE-ABC',
    activatedAt: '2026-12-31T12:00:00.000Z',
  });
  const ok = crypto.verify(
    'sha256',
    Buffer.from(proof.payload, 'utf8'),
    PUBLIC_KEY_PEM,
    Buffer.from(proof.signature, 'base64')
  );
  assert.equal(ok, true);
});
