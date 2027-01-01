const crypto = require('crypto');

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomSegment(length = 4) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += KEY_ALPHABET[crypto.randomInt(0, KEY_ALPHABET.length)];
  }
  return out;
}

function generateLicenseKey(prefix = 'SR') {
  return `${prefix}-${randomSegment(4)}-${randomSegment(4)}-${randomSegment(4)}`;
}

function getPrivateKeyPem() {
  const raw = process.env.SCHEDULE_RUN_LICENSE_PRIVATE_KEY || '';
  const pem = raw.replace(/\\n/g, '\n').trim();
  if (!pem) {
    throw new Error('SCHEDULE_RUN_LICENSE_PRIVATE_KEY is not configured on the server.');
  }
  return pem;
}

function signLicenseProof({ product, licenseKey, machineId, activatedAt }) {
  const payloadObj = {
    product: String(product || 'schedule-run-full'),
    licenseKey: String(licenseKey || '').trim().toUpperCase(),
    machineId: String(machineId || '').trim().toUpperCase(),
    activatedAt: new Date(activatedAt).toISOString(),
  };
  const payload = JSON.stringify(payloadObj);
  const signature = crypto
    .sign('sha256', Buffer.from(payload, 'utf8'), getPrivateKeyPem())
    .toString('base64');
  return { payload, signature };
}

module.exports = {
  generateLicenseKey,
  signLicenseProof,
};
