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

const DEFAULT_BUSINESS_PROFILE_SECTIONS = [
  {
    id: 'owner',
    title: 'Owner & Recovery',
    fields: [
      { key: 'ownerName', label: 'Owner Full Name', placeholder: 'e.g. Rajesh Kumar', kind: 'name' },
      { key: 'dob', label: 'Date of Birth (DOB)', type: 'date', kind: 'dob' },
      { key: 'personalEmail', label: 'Personal / Recovery Email', placeholder: 'owner@gmail.com', kind: 'email' },
      { key: 'recoveryPhone', label: 'Recovery / OTP Phone', placeholder: '+91 98XXXXXXXX', kind: 'phone' },
    ],
  },
  {
    id: 'business',
    title: 'Business & Contact',
    fields: [
      { key: 'businessName', label: 'Business Name', placeholder: 'e.g. Sharma Dental Clinic', kind: 'name' },
      { key: 'legalName', label: 'Legal / Registered Name', placeholder: 'If different from brand name', kind: 'name' },
      { key: 'category', label: 'Business Category', type: 'dbOption', optionType: 'business_category', placeholder: 'Select Business Category' },
      { key: 'servicesList', label: 'Main Services / Products', placeholder: 'Key services or products offered by client', wide: true, multiline: true, kind: 'text' },
      { key: 'openingDate', label: 'Business Opening Date / Year', placeholder: 'e.g. Jan 2020 or 15-08-2021', kind: 'text' },
      { key: 'gstNumber', label: 'GST / Business Registration No.', placeholder: 'For business verification if available', kind: 'text' },
      { key: 'phone', label: 'Primary Phone', placeholder: '+91 98XXXXXXXX', kind: 'phone' },
      { key: 'altPhone', label: 'WhatsApp / Alternate Phone', placeholder: '+91 98XXXXXXXX', kind: 'phone' },
      { key: 'businessEmail', label: 'Business Email', placeholder: 'info@business.com', kind: 'email' },
      { key: 'website', label: 'Website URL', placeholder: 'https://example.com', isLink: true, kind: 'url' },
    ],
  },
  {
    id: 'location',
    title: 'Address & Location',
    fields: [
      { key: 'addressLine', label: 'Street / Shop / Building', placeholder: 'Shop 12, Main Market', kind: 'text' },
      { key: 'city', label: 'City', placeholder: 'e.g. Ludhiana', kind: 'text' },
      { key: 'state', label: 'State', placeholder: 'e.g. Punjab', kind: 'text' },
      { key: 'pincode', label: 'Pincode', placeholder: '141001', kind: 'text' },
      { key: 'mapsLocationLink', label: 'Current Location / Google Maps Pin Link', type: 'location', placeholder: 'https://maps.app.goo.gl/...', isLink: true, wide: true, kind: 'url' },
      { key: 'serviceAreas', label: 'Service Areas / Target Cities', placeholder: 'Cities or areas served', wide: true, kind: 'text' },
    ],
  },
  {
    id: 'branding',
    title: 'Content, Timing & Media',
    fields: [
      { key: 'businessHours', label: 'Business Hours & Weekly Off', type: 'businessHours', wide: true },
      { key: 'shortBio', label: 'Short Bio / Tagline', placeholder: '1-2 line bio used across social profiles', wide: true, multiline: true, kind: 'text' },
      { key: 'fullDescription', label: 'Full Business Description', placeholder: 'Detailed about section from client', wide: true, multiline: true, kind: 'text' },
      { key: 'logoUrl', label: 'Logo Link', placeholder: 'https://...', isLink: true, kind: 'url' },
      { key: 'coverUrl', label: 'Cover / Banner Link', placeholder: 'https://...', isLink: true, kind: 'url' },
      { key: 'storefrontPhotoUrl', label: 'Shop / Office Front Photo Link', placeholder: 'Used for Google verification & profile photos', isLink: true, wide: true, kind: 'url' },
    ],
  },
];

const BUILTIN_FIELD_MAP = DEFAULT_BUSINESS_PROFILE_SECTIONS.reduce((acc, sec) => {
  sec.fields.forEach((f) => {
    acc[f.key] = f;
  });
  return acc;
}, {});

const ALLOWED_CUSTOM_TYPES = new Set(['text', 'number', 'date', 'textarea', 'location']);

function sanitizeBusinessProfileSchema(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seenSecIds = new Set();
  const seenFieldKeys = new Set();
  const cleanSections = [];

  raw.forEach((sec) => {
    const id = String(sec?.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const title = String(sec?.title || '').trim();
    if (!id || !title || seenSecIds.has(id)) return;
    seenSecIds.add(id);

    const fields = [];
    (Array.isArray(sec?.fields) ? sec.fields : []).forEach((f) => {
      const key = String(f?.key || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
      const label = String(f?.label || '').trim();
      if (!key || !label || seenFieldKeys.has(key)) return;
      seenFieldKeys.add(key);

      const base = BUILTIN_FIELD_MAP[key];
      if (base) {
        const nextType =
          base.type === 'businessHours' || base.type === 'dbOption'
            ? base.type
            : ALLOWED_CUSTOM_TYPES.has(f?.type)
              ? f.type
              : base.type;
        fields.push({
          ...base,
          label,
          defaultLabel: base.label,
          defaultPlaceholder: base.placeholder || '',
          placeholder: f?.placeholder !== undefined ? String(f.placeholder).trim() : base.placeholder || '',
          ...(nextType ? { type: nextType } : {}),
          multiline: nextType === 'textarea' ? true : nextType ? false : Boolean(base.multiline),
          wide: nextType === 'textarea' || nextType === 'location' ? true : Boolean(base.wide),
          isLink: nextType === 'location' ? true : Boolean(base.isLink),
        });
        return;
      }

      const fType = ALLOWED_CUSTOM_TYPES.has(f?.type) ? f.type : 'text';
      fields.push({
        key,
        label,
        type: fType,
        placeholder: String(f?.placeholder || '').trim(),
        multiline: fType === 'textarea',
        wide: fType === 'textarea' || fType === 'location' || Boolean(f?.wide),
        isLink: fType === 'location' || Boolean(f?.isLink),
        isCustom: true,
      });
    });

    cleanSections.push({ id, title, fields });
  });

  return cleanSections.length > 0 ? cleanSections : null;
}

function getEffectiveBusinessProfileSchema(settings) {
  const saved = sanitizeBusinessProfileSchema(settings?.businessProfileSchema);
  if (saved) return saved;
  const labels =
    settings?.businessProfileFieldLabels && typeof settings.businessProfileFieldLabels === 'object'
      ? settings.businessProfileFieldLabels
      : {};
  return DEFAULT_BUSINESS_PROFILE_SECTIONS.map((sec) => ({
    id: sec.id,
    title: sec.title,
    fields: sec.fields.map((f) => {
      const customLabel = String(labels[f.key] || '').trim();
      return {
        ...f,
        defaultLabel: f.label,
        label: customLabel || f.label,
      };
    }),
  }));
}

function getAllowedFieldKeys(settings) {
  const sections = getEffectiveBusinessProfileSchema(settings);
  return sections.flatMap((sec) => (sec.fields || []).map((f) => f.key));
}

function sanitizeSelectedFields(raw, allowedFields = ALLOWED_BUSINESS_PROFILE_FIELDS) {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(allowedFields);
  const seen = new Set();
  const clean = [];
  raw.forEach((key) => {
    const k = String(key || '').trim();
    if (!k || !allowed.has(k) || seen.has(k)) return;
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

function sanitizeBusinessProfileFieldLabels(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  Object.entries(raw).forEach(([key, val]) => {
    const k = String(key || '').trim();
    const v = String(val ?? '').trim();
    if (!ALLOWED_SET.has(k) || !v) return;
    clean[k] = v;
  });
  return clean;
}

function sanitizePlatformFieldLabels(raw, scopedPlatformKey = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const scope = String(scopedPlatformKey || '').trim();
  const clean = {};
  Object.entries(raw).forEach(([key, val]) => {
    const k = String(key || '').trim();
    const v = String(val ?? '').trim();
    if (!v || !/^[a-z0-9_]+\.[a-zA-Z0-9_]+$/.test(k)) return;
    if (scope && !k.startsWith(`${scope}.`)) return;
    clean[k] = v;
  });
  return clean;
}

module.exports = {
  ALLOWED_BUSINESS_PROFILE_FIELDS,
  DEFAULT_BUSINESS_PROFILE_SECTIONS,
  sanitizeSelectedFields,
  pickAllowedProfileFields,
  digestProfileToken,
  sanitizeBusinessProfileFieldLabels,
  sanitizePlatformFieldLabels,
  sanitizeBusinessProfileSchema,
  getEffectiveBusinessProfileSchema,
  getAllowedFieldKeys,
};
