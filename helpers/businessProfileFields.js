const crypto = require('crypto');

const ALLOWED_BUSINESS_PROFILE_FIELDS = [
  'ownerName',
  'dob',
  'personalEmail',
  'recoveryPhone',
  'businessName',
  'legalName',
  'category',
  'servicesList',
  'openingDate',
  'gstNumber',
  'phone',
  'altPhone',
  'businessEmail',
  'website',
  'addressLine',
  'city',
  'state',
  'pincode',
  'mapsLocationLink',
  'serviceAreas',
  'businessHours',
  'shortBio',
  'fullDescription',
  'logoUrl',
  'coverUrl',
  'storefrontPhotoUrl',
];

const ALLOWED_SET = new Set(ALLOWED_BUSINESS_PROFILE_FIELDS);

function sanitizeSelectedFields(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const clean = [];
  raw.forEach((key) => {
    const k = String(key || '').trim();
    if (!k || !ALLOWED_SET.has(k) || seen.has(k)) return;
    seen.add(k);
    clean.push(k);
  });
  return clean;
}

function pickAllowedProfileFields(raw, allowedFields = ALLOWED_BUSINESS_PROFILE_FIELDS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = new Set(allowedFields);
  const picked = {};
  Object.entries(raw).forEach(([key, val]) => {
    const k = String(key || '').trim();
    if (!allowed.has(k)) return;
    picked[k] = String(val ?? '').trim();
  });
  return picked;
}

function digestProfileToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

module.exports = {
  ALLOWED_BUSINESS_PROFILE_FIELDS,
  sanitizeSelectedFields,
  pickAllowedProfileFields,
  digestProfileToken,
};
