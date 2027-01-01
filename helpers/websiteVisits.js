const ipaddr = require('ipaddr.js');
const WebsiteVisitDaily = require('../models/websiteVisitDailyModel');
const WebsiteVisitLog = require('../models/websiteVisitLogModel');
const WebsiteVisitIpRule = require('../models/websiteVisitIpRuleModel');
const userModel = require('../models/userModel');
const { COOKIE_NAME, cookieOptions, verifySession } = require('./sessionToken');
const { indiaDayKey } = require('./dateTime');

const STAFF_COOKIE_NAME = 'ms_staff_device';
const STAFF_COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const STAFF_ROLES = new Set(['admin', 'manager', 'developer']);
const BOT_UA_RE = /bot|crawler|spider|slurp|bingpreview|lighthouse|pagespeed|headlesschrome|phantomjs|pingdom|uptime|curl|wget|python-requests|go-http-client|axios|node-fetch/i;

const HOMEPAGE_SECTIONS = [
  { key: 'hero', name: '1. Hero Banner' },
  { key: 'services', name: '2. Services List' },
  { key: 'offers', name: '3. Live Offers Strip' },
  { key: 'pov', name: '4. Point of View Statement' },
  { key: 'work', name: '5. Featured Work' },
  { key: 'blog', name: '6. Insights & Blog' },
  { key: 'contact', name: '7. Contact & Location' },
];

const PUBLIC_PAGE_GROUPS = [
  { key: 'home', title: 'Homepage', path: '/', match: (p) => p === '/' || p === '/index' },
  { key: 'offers', title: 'Offers', path: '/offers', match: (p) => p === '/offers' || p.startsWith('/offers/') || p === '/offer' || p.startsWith('/offer/') },
  { key: 'packages', title: 'Packages', path: '/packages', match: (p) => p === '/packages' || p.startsWith('/packages/') || p === '/package' || p.startsWith('/package/') },
  { key: 'services', title: 'Services', path: '/services', match: (p) => p === '/services' || p.startsWith('/services/') },
  { key: 'plans', title: 'Service Plans', path: '/plans', match: (p) => p === '/plans' || p.startsWith('/plans/') },
  { key: 'work', title: 'Portfolio & Work', path: '/work', match: (p) => p === '/work' || p.startsWith('/work/') },
  { key: 'blog', title: 'Blog & Insights', path: '/blog', match: (p) => p === '/blog' || p.startsWith('/blog/') || p === '/topics' || p.startsWith('/topics/') || p === '/discussions' },
  { key: 'contact', title: 'Contact & About', path: '/contact', match: (p) => p === '/contact' || p === '/about' },
  { key: 'subscribe', title: 'Subscribe & Legal', path: '/subscribe', match: (p) => p.startsWith('/subscribe') || p === '/privacy' || p === '/terms' },
];

function encodeBucketKey(value) {
  return Buffer.from(String(value || 'unknown')).toString('base64url');
}

function cleanText(value, maxLen = 100) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function normalizePath(rawPath) {
  const pathOnly = String(rawPath || '/').split('?')[0].split('#')[0].trim();
  if (!pathOnly.startsWith('/')) return '/';
  if (pathOnly.length > 1 && pathOnly.endsWith('/')) return pathOnly.slice(0, -1);
  return pathOnly.slice(0, 180) || '/';
}

function isExcludedWebsitePath(path) {
  return (
    path === '/admin' ||
    path.startsWith('/admin/') ||
    path === '/preview' ||
    path.startsWith('/preview/') ||
    path.startsWith('/api/') ||
    path === '/login' ||
    path.startsWith('/account')
  );
}

function classifyPublicPage(rawPath) {
  const path = normalizePath(rawPath);
  if (isExcludedWebsitePath(path)) return null;
  const matched = PUBLIC_PAGE_GROUPS.find((group) => group.match(path));
  if (matched) return { key: matched.key, title: matched.title, path: matched.path };
  return { key: 'other', title: 'Other Public Pages', path: '/' };
}

function normalizeIp(raw) {
  const candidate = String(raw || '').split(',')[0].trim();
  if (!candidate) return '';
  // Strip IPv4 :port when present (e.g. 1.2.3.4:5678).
  const withoutPort = candidate.includes('.') && candidate.includes(':') && !candidate.includes('::')
    ? candidate.split(':')[0]
    : candidate;
  try {
    let parsed = ipaddr.parse(withoutPort);
    if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
      parsed = parsed.toIPv4Address();
    }
    return parsed.toNormalizedString();
  } catch {
    return '';
  }
}

function extractClientIp(req) {
  const candidates = [
    req.headers?.['cf-connecting-ip'],
    req.headers?.['x-forwarded-for'],
    req.headers?.['x-real-ip'],
    req.ip,
    req.socket?.remoteAddress,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeIp(candidate);
    if (normalized) return normalized;
  }
  return '0.0.0.0';
}

function isPrivateIp(ip) {
  try {
    const parsed = ipaddr.parse(ip);
    const range = parsed.range();
    return range !== 'unicast';
  } catch {
    return true;
  }
}

function isBotRequest(req, bodyBotFlag) {
  if (bodyBotFlag === true) return true;
  const ua = String(req.headers?.['user-agent'] || '');
  if (!ua || BOT_UA_RE.test(ua)) return true;
  return false;
}

function normalizeSource(referrer, utmSource) {
  const utm = cleanText(utmSource, 60).toLowerCase();
  if (utm.includes('whatsapp') || utm === 'wa') return 'WhatsApp';
  if (utm.includes('instagram') || utm === 'ig') return 'Instagram';
  if (utm.includes('facebook') || utm === 'fb') return 'Facebook';
  if (utm.includes('google')) return 'Google Search';
  if (utm.includes('linkedin')) return 'LinkedIn';
  if (utm) return cleanText(utmSource, 40);

  const ref = cleanText(referrer, 200);
  if (!ref) return 'Direct';
  try {
    const host = new URL(ref).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host.includes('merasoftware.com')) return 'Direct';
    if (host.includes('google.')) return 'Google Search';
    if (host.includes('wa.me') || host.includes('whatsapp.')) return 'WhatsApp';
    if (host.includes('instagram.')) return 'Instagram';
    if (host.includes('facebook.') || host.includes('fb.com')) return 'Facebook';
    if (host.includes('youtube.') || host.includes('youtu.be')) return 'YouTube';
    if (host.includes('linkedin.')) return 'LinkedIn';
    if (host.includes('bing.')) return 'Bing Search';
    return host.slice(0, 40);
  } catch {
    return 'Direct';
  }
}

function countryFromHeaders(req, timezone) {
  const cfCountry = cleanText(req.headers?.['cf-ipcountry'], 8).toUpperCase();
  if (cfCountry === 'IN') return 'India';
  if (cfCountry && cfCountry !== 'XX' && cfCountry !== 'T1') return cfCountry;
  const tz = cleanText(timezone, 60);
  if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return 'India';
  return '';
}

async function resolveLocation(req, ip, existingRule, timezone) {
  if (existingRule?.location) return existingRule.location;
  const fallbackCountry = countryFromHeaders(req, timezone);
  const canLookup =
    process.env.WEBSITE_VISITS_GEO_LOOKUP !== 'false' &&
    process.env.NODE_ENV !== 'test' &&
    ip &&
    !isPrivateIp(ip);

  let resolved = '';
  if (canLookup) {
    try {
      const response = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
        signal: AbortSignal.timeout(1200),
      });
      if (response.ok) {
        const geo = await response.json();
        if (geo?.success && (geo.city || geo.country)) {
          resolved = [geo.city, geo.country].filter(Boolean).join(', ');
        }
      }
    } catch {
      // Never block or fail visit recording when external geo lookup is unavailable.
    }
  }

  const finalLocation = cleanText(resolved || fallbackCountry || 'Unknown', 80);
  if (ip && ip !== '0.0.0.0' && !existingRule) {
    await WebsiteVisitIpRule.updateOne(
      { ip },
      {
        $setOnInsert: {
          ip,
          excluded: false,
          label: '',
        },
        $set: {
          location: finalLocation,
          geoCheckedAt: new Date(),
          geoExpiresAt: new Date(Date.now() + THIRTY_DAYS_MS),
        },
      },
      { upsert: true }
    ).catch(() => {});
  }
  return finalLocation;
}

async function classifyActor(req, ip, ipRule) {
  const staffCookie = req.cookies?.[STAFF_COOKIE_NAME] === '1';
  let user = null;
  const token = req.cookies?.[COOKIE_NAME];
  if (token) {
    try {
      const decoded = verifySession(token);
      if (decoded?._id) {
        user = await userModel
          .findById(decoded._id)
          .select('name email roles isActive isGuest setupBusinessProfile.businessName userDetails.address.city')
          .lean();
      }
    } catch {
      user = null;
    }
  }

  if (user && user.isActive !== false && !user.isGuest) {
    const roles = Array.isArray(user.roles) ? user.roles : [];
    const isStaff = roles.some((r) => STAFF_ROLES.has(r));
    if (isStaff || staffCookie || ipRule?.excluded) {
      return {
        actorType: 'staff',
        excluded: true,
        client: null,
      };
    }
    if (roles.includes('customer')) {
      return {
        actorType: 'client',
        excluded: false,
        client: {
          id: String(user._id),
          name: cleanText(user.name || user.email || 'Client', 80),
          businessName: cleanText(user.setupBusinessProfile?.businessName || '', 80),
          city: cleanText(user.userDetails?.address?.city || '', 60),
        },
      };
    }
  }

  if (staffCookie || ipRule?.excluded) {
    return {
      actorType: 'staff',
      excluded: true,
      client: null,
    };
  }

  const seenBefore = ip && ip !== '0.0.0.0' ? await WebsiteVisitLog.exists({ ip }) : false;
  return {
    actorType: seenBefore ? 'repeat_ip' : 'new_ip',
    excluded: false,
    client: null,
  };
}

function sanitizeIncomingPages(rawPages) {
  if (!Array.isArray(rawPages)) return [];
  const merged = new Map();
  for (const item of rawPages.slice(0, 20)) {
    const pageInfo = classifyPublicPage(item?.path);
    if (!pageInfo) continue;
    const views = Math.max(1, Math.min(20, Math.round(Number(item?.views) || 1)));
    const staySec = Math.max(0, Math.min(1800, Math.round(Number(item?.staySec) || 0)));
    const prev = merged.get(pageInfo.key);
    if (prev) {
      prev.views += views;
      prev.staySec += staySec;
    } else {
      merged.set(pageInfo.key, { ...pageInfo, views, staySec });
    }
  }
  return [...merged.values()];
}

function sanitizeSections(rawSections) {
  if (!Array.isArray(rawSections)) return [];
  const allowed = new Set(HOMEPAGE_SECTIONS.map((s) => s.key));
  const unique = new Set();
  for (const raw of rawSections.slice(0, 12)) {
    const key = cleanText(raw, 30).toLowerCase();
    if (allowed.has(key)) unique.add(key);
  }
  return [...unique];
}

function sanitizeClicks(rawClicks) {
  if (!Array.isArray(rawClicks)) return [];
  const validSections = new Set(HOMEPAGE_SECTIONS.map((s) => s.key));
  const list = [];
  for (const item of rawClicks.slice(0, 25)) {
    const label = cleanText(item?.label, 60);
    if (!label) continue;
    const pageInfo = classifyPublicPage(item?.pagePath || '/');
    const pageKey = pageInfo?.key || 'home';
    const sectionKey = validSections.has(item?.section) ? item.section : '';
    const count = Math.max(1, Math.min(20, Math.round(Number(item?.count) || 1)));
    list.push({
      key: encodeBucketKey(`${pageKey}:${label.toLowerCase()}`),
      label,
      pageKey,
      sectionKey,
      count,
    });
  }
  return list;
}

async function recordWebsiteVisit(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (isBotRequest(req, body.isBot)) {
    return { recorded: false, reason: 'bot' };
  }

  const pages = sanitizeIncomingPages(body.pages);
  const sections = sanitizeSections(body.sections);
  const clicks = sanitizeClicks(body.clicks);
  if (pages.length === 0 && sections.length === 0 && clicks.length === 0) {
    return { recorded: false, reason: 'empty' };
  }

  const now = new Date();
  const dayKey = indiaDayKey(now);
  const ip = extractClientIp(req);
  const ipRule = ip && ip !== '0.0.0.0' ? await WebsiteVisitIpRule.findOne({ ip }).lean() : null;
  const actor = await classifyActor(req, ip, ipRule);
  const location = await resolveLocation(req, ip, ipRule, body.timezone);
  const source = normalizeSource(body.referrer, body.utmSource);
  const locationKey = encodeBucketKey(`${location}|${source}`);
  const lastPath = pages[pages.length - 1]?.path || '/';

  const inc = {};
  const set = {};
  const addToSet = {};

  if (actor.excluded) {
    inc.staffVisits = 1;
  } else {
    inc.totalPublicVisits = 1;
    if (actor.actorType === 'new_ip') inc.newVisitors = 1;
    else if (actor.actorType === 'repeat_ip') inc.returningVisitors = 1;
    else if (actor.actorType === 'client') inc.clientVisits = 1;

    const totalClicks = clicks.reduce((sum, c) => sum + c.count, 0);
    if (totalClicks > 0) inc.mainClicks = totalClicks;

    for (const pg of pages) {
      const prefix = `pages.${pg.key}`;
      set[`${prefix}.key`] = pg.key;
      set[`${prefix}.title`] = pg.title;
      set[`${prefix}.path`] = pg.path;
      inc[`${prefix}.views`] = (inc[`${prefix}.views`] || 0) + pg.views;
      inc[`${prefix}.totalStaySec`] = (inc[`${prefix}.totalStaySec`] || 0) + pg.staySec;
      if (actor.actorType === 'new_ip') inc[`${prefix}.newVisitors`] = (inc[`${prefix}.newVisitors`] || 0) + 1;
      else if (actor.actorType === 'repeat_ip') inc[`${prefix}.returningVisitors`] = (inc[`${prefix}.returningVisitors`] || 0) + 1;
      else if (actor.actorType === 'client') inc[`${prefix}.clientVisits`] = (inc[`${prefix}.clientVisits`] || 0) + 1;
    }

    for (const click of clicks) {
      inc[`pages.${click.pageKey}.mainClicks`] = (inc[`pages.${click.pageKey}.mainClicks`] || 0) + click.count;
      set[`pages.${click.pageKey}.buttons.${click.key}.label`] = click.label;
      inc[`pages.${click.pageKey}.buttons.${click.key}.clicks`] =
        (inc[`pages.${click.pageKey}.buttons.${click.key}.clicks`] || 0) + click.count;
      if (click.sectionKey) {
        inc[`sections.${click.sectionKey}.clicks`] = (inc[`sections.${click.sectionKey}.clicks`] || 0) + click.count;
      }
    }

    for (const secKey of sections) {
      inc[`sections.${secKey}.views`] = (inc[`sections.${secKey}.views`] || 0) + 1;
    }

    const locPrefix = `locations.${locationKey}`;
    set[`${locPrefix}.location`] = location;
    set[`${locPrefix}.source`] = source;
    set[`${locPrefix}.topPage`] = pages[0]?.title || 'Homepage';
    inc[`${locPrefix}.visits`] = 1;
    if (actor.actorType === 'new_ip') inc[`${locPrefix}.newVisitors`] = 1;
    else if (actor.actorType === 'repeat_ip') inc[`${locPrefix}.returningVisitors`] = 1;
    else if (actor.actorType === 'client') inc[`${locPrefix}.clientVisits`] = 1;

    if (actor.client) {
      const cPrefix = `clients.${actor.client.id}`;
      set[`${cPrefix}.clientId`] = actor.client.id;
      set[`${cPrefix}.name`] = actor.client.name;
      set[`${cPrefix}.businessName`] = actor.client.businessName;
      set[`${cPrefix}.city`] = actor.client.city || location;
      set[`${cPrefix}.source`] = source;
      set[`${cPrefix}.lastPage`] = lastPath;
      set[`${cPrefix}.lastSeenAt`] = now;
      inc[`${cPrefix}.publicVisits`] = 1;
      addToSet[`${cPrefix}.pagesViewed`] = { $each: pages.map((p) => p.title) };
    }
  }

  const updateDoc = {};
  if (Object.keys(inc).length) updateDoc.$inc = inc;
  if (Object.keys(set).length) updateDoc.$set = set;
  if (Object.keys(addToSet).length) updateDoc.$addToSet = addToSet;

  await WebsiteVisitDaily.updateOne({ dayKey }, updateDoc, { upsert: true });

  await WebsiteVisitLog.create({
    dayKey,
    ip,
    actorType: actor.actorType,
    excluded: actor.excluded,
    isPortal: false,
    clientId: actor.client?.id || null,
    clientName: actor.client?.name || '',
    businessName: actor.client?.businessName || '',
    location,
    source,
    locationKey,
    pages,
    sections,
    clicks,
    lastPath,
    createdAt: now,
  });

  return { recorded: true };
}

async function recordPortalClientPing(req) {
  const user = await userModel
    .findById(req.userId)
    .select('name email roles isActive isGuest setupBusinessProfile.businessName userDetails.address.city')
    .lean();
  if (!user || user.isActive === false || user.isGuest) return { recorded: false };

  const roles = Array.isArray(user.roles) ? user.roles : [];
  if (roles.some((r) => STAFF_ROLES.has(r)) || !roles.includes('customer')) {
    return { recorded: false };
  }

  const now = new Date();
  const dayKey = indiaDayKey(now);
  const ip = extractClientIp(req);
  const ipRule = ip && ip !== '0.0.0.0' ? await WebsiteVisitIpRule.findOne({ ip }).lean() : null;
  const location = await resolveLocation(req, ip, ipRule, req.body?.timezone);
  const clientId = String(user._id);
  const name = cleanText(user.name || user.email || 'Client', 80);
  const businessName = cleanText(user.setupBusinessProfile?.businessName || '', 80);
  const city = cleanText(user.userDetails?.address?.city || location, 60);
  const cPrefix = `clients.${clientId}`;

  await WebsiteVisitDaily.updateOne(
    { dayKey },
    {
      $inc: {
        portalClientVisits: 1,
        [`${cPrefix}.portalVisits`]: 1,
      },
      $set: {
        [`${cPrefix}.clientId`]: clientId,
        [`${cPrefix}.name`]: name,
        [`${cPrefix}.businessName`]: businessName,
        [`${cPrefix}.city`]: city,
        [`${cPrefix}.lastSeenAt`]: now,
      },
      $addToSet: {
        [`${cPrefix}.pagesViewed`]: 'Client Portal',
      },
    },
    { upsert: true }
  );

  await WebsiteVisitLog.create({
    dayKey,
    ip,
    actorType: 'client',
    excluded: false,
    isPortal: true,
    clientId,
    clientName: name,
    businessName,
    location,
    source: 'Portal Login',
    pages: [{ key: 'portal', title: 'Client Portal', path: '/dashboard', views: 1, staySec: 0 }],
    lastPath: '/dashboard',
    createdAt: now,
  });

  return { recorded: true };
}

function rangeDayKeys(range) {
  const days = range === '30d' ? 30 : range === '7d' ? 7 : 1;
  const keys = [];
  const nowMs = Date.now();
  for (let i = 0; i < days; i += 1) {
    keys.push(indiaDayKey(nowMs - i * 86_400_000));
  }
  return keys;
}

function formatDuration(totalSec, views) {
  if (!views || !totalSec) return '—';
  const avg = Math.round(totalSec / views);
  const mins = Math.floor(avg / 60);
  const secs = avg % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function formatRelativeSeen(dateValue) {
  if (!dateValue) return '—';
  const diffMin = Math.max(0, Math.round((Date.now() - new Date(dateValue).getTime()) / 60_000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

async function getReport({ range = 'today', includeStaff = false, staffBrowserMarked = false } = {}) {
  const dayKeys = rangeDayKeys(range);
  const [dailyDocs, logs, ipRules] = await Promise.all([
    WebsiteVisitDaily.find({ dayKey: { $in: dayKeys } }).lean(),
    WebsiteVisitLog.find({ dayKey: { $in: dayKeys } })
      .sort({ createdAt: -1 })
      .limit(1000)
      .select('dayKey ip actorType excluded location pages createdAt')
      .lean(),
    WebsiteVisitIpRule.find({ excluded: true }).lean(),
  ]);

  const totals = {
    publicVisits: 0,
    staffVisits: 0,
    newVisitors: 0,
    returningVisitors: 0,
    clientVisits: 0,
    portalClientVisits: 0,
    mainClicks: 0,
  };
  const pageAcc = new Map();
  const sectionAcc = new Map();
  const locAcc = new Map();
  const clientAcc = new Map();

  for (const doc of dailyDocs) {
    totals.publicVisits += doc.totalPublicVisits || 0;
    totals.staffVisits += doc.staffVisits || 0;
    totals.newVisitors += doc.newVisitors || 0;
    totals.returningVisitors += doc.returningVisitors || 0;
    totals.clientVisits += doc.clientVisits || 0;
    totals.portalClientVisits += doc.portalClientVisits || 0;
    totals.mainClicks += doc.mainClicks || 0;

    for (const [key, pg] of Object.entries(doc.pages || {})) {
      const prev = pageAcc.get(key) || {
        _id: `pg-${key}`,
        key,
        title: pg.title || key,
        path: pg.path || '/',
        views: 0,
        newVisitors: 0,
        returningVisitors: 0,
        clientVisits: 0,
        mainClicks: 0,
        totalStaySec: 0,
        buttons: new Map(),
      };
      prev.views += pg.views || 0;
      prev.newVisitors += pg.newVisitors || 0;
      prev.returningVisitors += pg.returningVisitors || 0;
      prev.clientVisits += pg.clientVisits || 0;
      prev.mainClicks += pg.mainClicks || 0;
      prev.totalStaySec += pg.totalStaySec || 0;
      for (const [bKey, btn] of Object.entries(pg.buttons || {})) {
        const prevBtn = prev.buttons.get(bKey) || { label: btn.label || bKey, clicks: 0 };
        prevBtn.clicks += btn.clicks || 0;
        prev.buttons.set(bKey, prevBtn);
      }
      pageAcc.set(key, prev);
    }

    for (const [sKey, sec] of Object.entries(doc.sections || {})) {
      const prev = sectionAcc.get(sKey) || { views: 0, clicks: 0 };
      prev.views += sec.views || 0;
      prev.clicks += sec.clicks || 0;
      sectionAcc.set(sKey, prev);
    }

    for (const [lKey, loc] of Object.entries(doc.locations || {})) {
      const prev = locAcc.get(lKey) || {
        _id: lKey,
        location: loc.location || 'Unknown',
        source: loc.source || 'Direct',
        topPage: loc.topPage || 'Homepage',
        visits: 0,
        newVisitors: 0,
        returningVisitors: 0,
        clientVisits: 0,
      };
      prev.visits += loc.visits || 0;
      prev.newVisitors += loc.newVisitors || 0;
      prev.returningVisitors += loc.returningVisitors || 0;
      prev.clientVisits += loc.clientVisits || 0;
      locAcc.set(lKey, prev);
    }

    for (const [cId, cl] of Object.entries(doc.clients || {})) {
      const prev = clientAcc.get(cId) || {
        _id: cId,
        clientId: cId,
        name: cl.name || 'Client',
        businessName: cl.businessName || '',
        city: cl.city || 'Unknown',
        source: cl.source || 'Direct',
        publicVisits: 0,
        portalVisits: 0,
        lastPage: cl.lastPage || '/',
        lastSeenAt: cl.lastSeenAt || null,
        pagesViewed: new Set(),
      };
      prev.publicVisits += cl.publicVisits || 0;
      prev.portalVisits += cl.portalVisits || 0;
      if (!prev.lastSeenAt || (cl.lastSeenAt && new Date(cl.lastSeenAt) > new Date(prev.lastSeenAt))) {
        prev.lastSeenAt = cl.lastSeenAt;
        if (cl.lastPage) prev.lastPage = cl.lastPage;
      }
      for (const pTitle of cl.pagesViewed || []) prev.pagesViewed.add(pTitle);
      clientAcc.set(cId, prev);
    }
  }

  const pages = [...pageAcc.values()]
    .map((pg) => ({
      _id: pg._id,
      key: pg.key,
      title: pg.title,
      path: pg.path,
      views: pg.views,
      newVisitors: pg.newVisitors,
      returningVisitors: pg.returningVisitors,
      clientVisits: pg.clientVisits,
      mainClicks: pg.mainClicks,
      clickRate: pg.views > 0 ? `${((pg.mainClicks / pg.views) * 100).toFixed(1)}%` : '0.0%',
      avgStay: formatDuration(pg.totalStaySec, pg.views),
      topButtons: [...pg.buttons.values()].sort((a, b) => b.clicks - a.clicks),
    }))
    .sort((a, b) => b.views - a.views);

  const homeViews = pageAcc.get('home')?.views || 0;
  const sections = HOMEPAGE_SECTIONS.map((sec) => {
    const counts = sectionAcc.get(sec.key) || { views: 0, clicks: 0 };
    const denom = homeViews > 0 ? homeViews : counts.views;
    return {
      _id: `sec-${sec.key}`,
      key: sec.key,
      name: sec.name,
      views: counts.views,
      reachRate: denom > 0 ? `${Math.min(100, (counts.views / denom) * 100).toFixed(1)}%` : '0.0%',
      clicks: counts.clicks,
      clickRate: counts.views > 0 ? `${((counts.clicks / counts.views) * 100).toFixed(1)}%` : '0.0%',
    };
  });

  const clients = [...clientAcc.values()]
    .map((cl) => ({
      ...cl,
      lastSeen: formatRelativeSeen(cl.lastSeenAt),
      pagesViewed: [...cl.pagesViewed],
    }))
    .sort((a, b) => new Date(b.lastSeenAt || 0) - new Date(a.lastSeenAt || 0));

  const locations = [...locAcc.values()]
    .map((loc) => ({
      ...loc,
      share: totals.publicVisits > 0 ? `${((loc.visits / totals.publicVisits) * 100).toFixed(1)}%` : '0.0%',
    }))
    .sort((a, b) => b.visits - a.visits);

  const excludedRulesByIp = new Map(ipRules.map((rule) => [rule.ip, rule]));
  const ipAcc = new Map();
  for (const log of logs) {
    const prev = ipAcc.get(log.ip) || {
      _id: `ip-${log.ip}`,
      ipAddress: log.ip,
      actorTypeRaw: log.actorType,
      visits: 0,
      days: new Set(),
      location: log.location || 'Unknown',
      lastSeenAt: log.createdAt,
      excluded: Boolean(log.excluded || excludedRulesByIp.get(log.ip)?.excluded),
      pagesViewed: new Set(),
    };
    prev.visits += 1;
    prev.days.add(log.dayKey);
    if (log.excluded) prev.excluded = true;
    if (new Date(log.createdAt) > new Date(prev.lastSeenAt)) {
      prev.lastSeenAt = log.createdAt;
      prev.actorTypeRaw = log.actorType;
    }
    for (const p of log.pages || []) prev.pagesViewed.add(p.title);
    ipAcc.set(log.ip, prev);
  }

  for (const [ip, rule] of excludedRulesByIp.entries()) {
    if (!ipAcc.has(ip)) {
      ipAcc.set(ip, {
        _id: `ip-${ip}`,
        ipAddress: ip,
        actorTypeRaw: 'staff',
        visits: 0,
        days: new Set(),
        location: rule.location || 'Saved Staff IP',
        lastSeenAt: rule.updatedAt || rule.createdAt,
        excluded: true,
        pagesViewed: new Set(),
      });
    }
  }

  const actorLabels = {
    staff: 'Staff / Admin',
    client: 'Client IP',
    new_ip: 'New Public IP',
    repeat_ip: 'Same IP Repeat',
  };

  const staffAndIp = [...ipAcc.values()]
    .map((entry) => {
      const rule = excludedRulesByIp.get(entry.ipAddress);
      return {
        _id: entry._id,
        ipAddress: entry.ipAddress,
        actorType: entry.excluded ? 'Staff / Admin' : (actorLabels[entry.actorTypeRaw] || 'Public IP'),
        label: rule?.label || (entry.excluded ? 'Excluded Staff IP' : `${entry.location} visitor IP`),
        visits: entry.visits,
        uniqueDays: entry.days.size,
        location: entry.location,
        lastSeen: formatRelativeSeen(entry.lastSeenAt),
        excluded: entry.excluded,
        pagesViewed: [...entry.pagesViewed],
      };
    })
    .sort((a, b) => Number(b.excluded) - Number(a.excluded) || b.visits - a.visits);

  const clickRate = totals.publicVisits > 0
    ? `${((totals.mainClicks / totals.publicVisits) * 100).toFixed(1)}%`
    : '0.0%';

  return {
    summary: {
      totalVisits: includeStaff ? totals.publicVisits + totals.staffVisits : totals.publicVisits,
      publicVisits: totals.publicVisits,
      staffVisits: totals.staffVisits,
      newVisitors: totals.newVisitors,
      returningVisitors: totals.returningVisitors,
      clientVisits: totals.clientVisits,
      portalClientVisits: totals.portalClientVisits,
      mainClicks: totals.mainClicks,
      clickRate,
    },
    pages,
    sections,
    clients,
    locations,
    staffAndIp,
    staffBrowserMarked: Boolean(staffBrowserMarked),
  };
}

async function getDetail({ kind, key, range = 'today' } = {}) {
  const dayKeys = rangeDayKeys(range);
  const query = { dayKey: { $in: dayKeys } };
  if (kind !== 'staff') query.excluded = false;
  if (kind === 'pages') query['pages.key'] = key;
  else if (kind === 'clients') query.clientId = key;
  else if (kind === 'locations') query.locationKey = key;
  else if (kind === 'staff') query.ip = key;

  const logs = await WebsiteVisitLog.find(query)
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  const pagesSet = new Set();
  const buttonCounts = new Map();
  const recentEvents = [];

  for (const log of logs) {
    for (const pg of log.pages || []) pagesSet.add(pg.title);
    for (const cl of log.clicks || []) {
      if (kind === 'pages' && cl.pageKey !== key) continue;
      const prev = buttonCounts.get(cl.key) || { label: cl.label, clicks: 0 };
      prev.clicks += cl.count || 1;
      buttonCounts.set(cl.key, prev);
    }
    const actor = log.clientName
      ? `Client: ${log.clientName}`
      : log.excluded
        ? `Staff (${log.ip})`
        : `${log.actorType === 'new_ip' ? 'New Visitor' : 'Returning'} (${log.location})`;
    const pageSummary = (log.pages || []).map((p) => p.title).join(' -> ') || log.lastPath;
    const clickSummary = (log.clicks || []).length
      ? ` · Clicked: ${log.clicks.map((c) => c.label).join(', ')}`
      : '';
    recentEvents.push({
      actor,
      detail: `${pageSummary}${clickSummary}`,
      time: formatRelativeSeen(log.createdAt),
    });
  }

  return {
    pagesViewed: [...pagesSet],
    topButtons: [...buttonCounts.values()].sort((a, b) => b.clicks - a.clicks),
    recentEvents,
  };
}

function setStaffBrowserCookie(res, enabled) {
  const opts = cookieOptions();
  if (enabled) {
    res.cookie(STAFF_COOKIE_NAME, '1', { ...opts, maxAge: STAFF_COOKIE_MAX_AGE_MS });
  } else {
    const { domain, ...hostOpts } = opts;
    if (domain) res.clearCookie(STAFF_COOKIE_NAME, hostOpts);
    res.clearCookie(STAFF_COOKIE_NAME, opts);
  }
  return Boolean(enabled);
}

async function setIpExclusion({ ip, excluded, label = '' }) {
  const normalized = normalizeIp(ip);
  if (!normalized) throw new Error('Valid IP address is required');
  const nextExcluded = Boolean(excluded);
  await WebsiteVisitIpRule.updateOne(
    { ip: normalized },
    {
      $set: {
        ip: normalized,
        excluded: nextExcluded,
        label: cleanText(label, 80) || (nextExcluded ? 'Staff Excluded IP' : ''),
        geoExpiresAt: nextExcluded ? null : new Date(Date.now() + THIRTY_DAYS_MS),
      },
    },
    { upsert: true }
  );
  return { ip: normalized, excluded: nextExcluded };
}

module.exports = {
  STAFF_COOKIE_NAME,
  HOMEPAGE_SECTIONS,
  extractClientIp,
  classifyPublicPage,
  recordWebsiteVisit,
  recordPortalClientPing,
  getReport,
  getDetail,
  setStaffBrowserCookie,
  setIpExclusion,
};
