const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.TOKEN_SECRET_KEY = process.env.TOKEN_SECRET_KEY || 'test-secret-key-website-visits-12345';
process.env.WEBSITE_VISITS_GEO_LOOKUP = 'false';

const jwt = require('jsonwebtoken');
const userModel = require('../models/userModel');
const WebsiteVisitDaily = require('../models/websiteVisitDailyModel');
const WebsiteVisitLog = require('../models/websiteVisitLogModel');
const WebsiteVisitIpRule = require('../models/websiteVisitIpRuleModel');
const websiteVisits = require('../helpers/websiteVisits');
const { COOKIE_NAME, sessionSecret } = require('../helpers/sessionToken');

let mongoServer;

before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

after(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

function makeReq({ ip = '49.36.118.42', ua = 'Mozilla/5.0 Chrome/120.0', cookies = {}, headers = {}, body = {}, userId = null } = {}) {
  return {
    headers: {
      'user-agent': ua,
      'x-forwarded-for': ip,
      'cf-ipcountry': 'IN',
      ...headers,
    },
    cookies,
    body,
    userId,
    socket: { remoteAddress: ip },
  };
}

test('tracks public new IP, repeat IP, bot exclusion, client cookie, staff exclusion, portal ping, and detail drill-down', async () => {
  await Promise.all([
    WebsiteVisitDaily.deleteMany({}),
    WebsiteVisitLog.deleteMany({}),
    WebsiteVisitIpRule.deleteMany({}),
    userModel.deleteMany({}),
  ]);

  const clientUser = await userModel.create({
    name: 'Aarav Mehta',
    email: 'aarav@example.com',
    roles: ['customer'],
    isActive: true,
    isGuest: false,
    setupBusinessProfile: { businessName: 'Mehta Infra' },
    userDetails: { address: { city: 'Jaipur' } },
  });

  const staffUser = await userModel.create({
    name: 'Staff Admin',
    email: 'staff@example.com',
    roles: ['admin', 'customer'],
    isActive: true,
    isGuest: false,
  });

  const clientToken = jwt.sign({ _id: clientUser._id, role: 'customer' }, sessionSecret(), { algorithm: 'HS256' });
  const staffToken = jwt.sign({ _id: staffUser._id, role: 'admin' }, sessionSecret(), { algorithm: 'HS256' });

  // 1. Bot must be ignored completely.
  const botRes = await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '66.249.66.1',
    ua: 'Googlebot/2.1 (+http://www.google.com/bot.html)',
    body: { pages: [{ path: '/', views: 1, staySec: 5 }] },
  }));
  assert.equal(botRes.recorded, false);
  assert.equal(botRes.reason, 'bot');

  // 2. Excluded website paths (/admin, /preview) must be ignored even from real browser.
  const adminPathRes = await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '49.36.118.10',
    body: { pages: [{ path: '/admin/communication', views: 1, staySec: 20 }] },
  }));
  assert.equal(adminPathRes.recorded, false);

  // 3. First-time public visitor (New IP) visiting Homepage + Offers + 3 sections + CTA click.
  const newIpRes = await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '49.36.118.42',
    body: {
      referrer: 'https://www.google.com/search?q=merasoftware',
      timezone: 'Asia/Kolkata',
      pages: [
        { path: '/', views: 1, staySec: 45 },
        { path: '/offers', views: 1, staySec: 30 },
      ],
      sections: ['hero', 'services', 'offers'],
      clicks: [{ label: 'Reserve Offer', pagePath: '/offers', section: 'offers', count: 1 }],
    },
  }));
  assert.equal(newIpRes.recorded, true);

  // 4. Same IP returns later -> classified as Returning (repeat_ip).
  const repeatIpRes = await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '49.36.118.42',
    body: {
      pages: [{ path: '/packages/starter', views: 1, staySec: 60 }],
      clicks: [{ label: 'Customize Package', pagePath: '/packages/starter', count: 1 }],
    },
  }));
  assert.equal(repeatIpRes.recorded, true);

  // 5. Signed-in client visits public site + light portal ping.
  const clientSiteRes = await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '117.205.64.91',
    cookies: { [COOKIE_NAME]: clientToken },
    body: {
      pages: [{ path: '/plans', views: 1, staySec: 40 }],
      clicks: [{ label: 'Select Care Plan', pagePath: '/plans', count: 1 }],
    },
  }));
  assert.equal(clientSiteRes.recorded, true);

  const portalRes = await websiteVisits.recordPortalClientPing(makeReq({
    ip: '117.205.64.91',
    userId: clientUser._id,
  }));
  assert.equal(portalRes.recorded, true);

  // 6. Staff visits via admin/staff token AND via staff browser cookie -> both excluded from public totals!
  await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '103.88.142.19',
    cookies: { [COOKIE_NAME]: staffToken },
    body: { pages: [{ path: '/', views: 1, staySec: 15 }] },
  }));
  await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '152.58.71.204',
    cookies: { [websiteVisits.STAFF_COOKIE_NAME]: '1' },
    body: { pages: [{ path: '/offers', views: 1, staySec: 10 }] },
  }));

  // 7. Manual IP exclusion rule works for future visits from that IP.
  await websiteVisits.setIpExclusion({ ip: '198.51.100.25', excluded: true, label: 'Office Wi-Fi' });
  await websiteVisits.recordWebsiteVisit(makeReq({
    ip: '198.51.100.25',
    body: { pages: [{ path: '/', views: 1, staySec: 12 }] },
  }));

  // Verify admin report (staff excluded by default).
  const report = await websiteVisits.getReport({ range: 'today', includeStaff: false, staffBrowserMarked: true });
  assert.equal(report.summary.publicVisits, 3);
  assert.equal(report.summary.totalVisits, 3);
  assert.equal(report.summary.staffVisits, 3);
  assert.equal(report.summary.newVisitors, 1);
  assert.equal(report.summary.returningVisitors, 1);
  assert.equal(report.summary.clientVisits, 1);
  assert.equal(report.summary.portalClientVisits, 1);
  assert.equal(report.summary.mainClicks, 3);
  assert.equal(report.staffBrowserMarked, true);

  // Verify includeStaff: true adds staffVisits into totalVisits cleanly.
  const withStaff = await websiteVisits.getReport({ range: 'today', includeStaff: true });
  assert.equal(withStaff.summary.totalVisits, 6);

  // Verify Homepage 7 sections always returned in order.
  assert.equal(report.sections.length, 7);
  assert.equal(report.sections[0].key, 'hero');
  assert.equal(report.sections[0].views, 1);
  assert.equal(report.sections[2].key, 'offers');
  assert.equal(report.sections[2].clicks, 1);

  // Verify client row includes both public and portal visits.
  assert.equal(report.clients.length, 1);
  assert.equal(report.clients[0].name, 'Aarav Mehta');
  assert.equal(report.clients[0].publicVisits, 1);
  assert.equal(report.clients[0].portalVisits, 1);

  // Verify detail drill-down for offers page & client.
  const offerDetail = await websiteVisits.getDetail({ kind: 'pages', key: 'offers', range: 'today' });
  assert.equal(offerDetail.topButtons[0].label, 'Reserve Offer');
  assert.equal(offerDetail.recentEvents.length, 1);

  const clientDetail = await websiteVisits.getDetail({ kind: 'clients', key: String(clientUser._id), range: 'today' });
  assert.ok(clientDetail.pagesViewed.includes('Client Portal'));
  assert.ok(clientDetail.pagesViewed.includes('Service Plans'));
});
