import { getUrlInfo as baileysGetUrlInfo } from '@whiskeysockets/baileys';

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT = /[).,;:!?\]}]+$/;

// Website token/auth/private paths and portal SPA routes that should never render a WhatsApp thumbnail card.
const IGNORED_PATH_PREFIXES = [
  '/unsubscribe',
  '/subscribe-offers',
  '/subscribe/confirm',
  '/subscribe/manage',
  '/account',
  '/admin',
  '/login',
  '/reset-password',
  '/project-details',
  '/invoice-detail',
  '/plan-details',
  '/service-plan-detail',
  '/admin-panel',
  '/developer-',
];

function hostOf(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    return new URL(raw.trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function ignoredPortalHosts(env = process.env) {
  const websiteHosts = new Set([hostOf(env.WEBSITE_URL), hostOf(env.PORTFOLIO_WEBSITE_URL)].filter(Boolean));
  const portalHosts = [
    hostOf(env.FORNTEND_URL),
    hostOf(env.ADMIN_DASHBOARD_URL),
    hostOf(env.DEVELOPER_DASHBOARD_URL),
  ].filter(host => host && !websiteHosts.has(host));
  return new Set(portalHosts);
}

function normalizeForCompare(raw) {
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ''}${pathname}${parsed.search}`;
  } catch {
    return String(raw || '').trim().replace(/\/+$/, '');
  }
}

export function extractUrls(text) {
  if (!text || typeof text !== 'string') return [];
  const seen = new Set();
  const urls = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const cleaned = match[0].replace(TRAILING_PUNCT, '');
    if (!cleaned || seen.has(cleaned)) continue;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        seen.add(cleaned);
        urls.push(cleaned);
      }
    } catch {
      // Ignore malformed URL-like text.
    }
  }
  return urls;
}

export function isIgnoredPreviewUrl(rawUrl, env = process.env) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = parsed.hostname.toLowerCase();
  if (ignoredPortalHosts(env).has(host)) return true;
  const path = parsed.pathname.toLowerCase();
  return IGNORED_PATH_PREFIXES.some(prefix => {
    if (prefix.endsWith('-')) return path.startsWith(prefix);
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}

export function selectPreviewUrl(text, preferredUrl = null, env = process.env) {
  if (preferredUrl === 'none') return { url: null, suppressed: true };
  const urls = extractUrls(text);
  if (!urls.length) return { url: null, suppressed: false };
  const eligible = urls.filter(url => !isIgnoredPreviewUrl(url, env));
  if (!eligible.length) return { url: null, suppressed: true };
  if (preferredUrl && typeof preferredUrl === 'string') {
    const target = normalizeForCompare(preferredUrl);
    const match = eligible.find(url => normalizeForCompare(url) === target);
    if (match) return { url: match, suppressed: false };
  }
  return { url: eligible[0], suppressed: false };
}

export function createLinkPreviewResolver({
  getUrlInfo = baileysGetUrlInfo,
  logger = null,
  ttlMs = 10 * 60_000,
  timeoutMs = 6_000,
  maxCache = 50,
} = {}) {
  const cache = new Map();

  function clear() {
    cache.clear();
  }

  async function resolve(url, { uploadImage } = {}) {
    if (!url) return null;
    const now = Date.now();
    const cached = cache.get(url);
    if (cached && cached.expiresAt > now) return cached.value;
    if (cached) cache.delete(url);
    try {
      const info = await getUrlInfo(url, {
        thumbnailWidth: 192,
        fetchOpts: { timeout: timeoutMs },
        logger,
        ...(typeof uploadImage === 'function' ? { uploadImage } : {}),
      });
      if (!info) return null;
      if (cache.size >= maxCache) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(url, { value: info, expiresAt: now + ttlMs });
      return info;
    } catch (error) {
      logger?.warn({ err: error, url }, 'WhatsApp link preview fetch failed; sending without preview');
      return null;
    }
  }

  return { resolve, clear };
}
