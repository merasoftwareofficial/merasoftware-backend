const crypto = require('crypto');

const PREFIX = 'v1:';
const ALGO = 'aes-256-gcm';

function getKey() {
  const secret =
    process.env.CREDENTIALS_ENCRYPTION_KEY ||
    process.env.JWT_SECRET_KEY ||
    process.env.TOKEN_SECRET_KEY ||
    '';
  if (!secret) {
    throw new Error('CREDENTIALS_ENCRYPTION_KEY or JWT_SECRET_KEY is required');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

/**
 * Encrypts a plain secret string using AES-256-GCM.
 */
function encryptSecret(plain) {
  const text = String(plain ?? '');
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a secret produced by encryptSecret.
 */
function decryptSecret(payload) {
  const raw = String(payload ?? '');
  if (!raw) return '';
  if (!raw.startsWith(PREFIX)) return raw;
  const parts = raw.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted credential format');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(ALGO, getKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

module.exports = { encryptSecret, decryptSecret };
