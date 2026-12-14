import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { extractUrls, isIgnoredPreviewUrl, selectPreviewUrl, createLinkPreviewResolver } from '../src/linkPreview.js';
import { createConnection } from '../src/whatsapp.js';

const require = createRequire(import.meta.url);
const { findOfferPreviewUrl } = require('../../helpers/broadcastContent.js');

const ENV = {
  WEBSITE_URL: 'https://merasoftware.com',
  PORTFOLIO_WEBSITE_URL: 'https://www.merasoftware.com',
  FORNTEND_URL: 'https://app.merasoftware.com',
  ADMIN_DASHBOARD_URL: 'https://admin.merasoftware.com',
  DEVELOPER_DASHBOARD_URL: 'https://dev.merasoftware.com',
};

test('extractUrls strips trailing punctuation and deduplicates', () => {
  const text = 'Visit (https://merasoftware.com/offers/festive-deal). Also see https://merasoftware.com/offers/festive-deal, and https://merasoftware.com/package/starter!';
  assert.deepEqual(extractUrls(text), [
    'https://merasoftware.com/offers/festive-deal',
    'https://merasoftware.com/package/starter',
  ]);
});

test('isIgnoredPreviewUrl blocks private/token paths and portal SPA hosts, allows public website pages', () => {
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/offers/festive-deal', ENV), false);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/offer/festive-deal', ENV), false);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/package/business-starter', ENV), false);
  assert.equal(isIgnoredPreviewUrl('https://www.merasoftware.com/offers', ENV), false);

  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/unsubscribe?token=abc', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/subscribe-offers?token=abc', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/subscribe/confirm?token=abc', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/account/offers', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/admin/communication', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://merasoftware.com/login', ENV), true);

  assert.equal(isIgnoredPreviewUrl('https://app.merasoftware.com/invoice-detail/123', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://app.merasoftware.com/project-details/123', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://admin.merasoftware.com/orders/123', ENV), true);
  assert.equal(isIgnoredPreviewUrl('https://dev.merasoftware.com/developer-projects', ENV), true);
});

test('selectPreviewUrl handles single, multiple, offer priority, ignored, and explicit none', () => {
  assert.deepEqual(selectPreviewUrl('Hello without links', null, ENV), { url: null, suppressed: false });

  assert.deepEqual(
    selectPreviewUrl('Grab deal: https://merasoftware.com/offers/summer', null, ENV),
    { url: 'https://merasoftware.com/offers/summer', suppressed: false },
  );

  const multi = 'Site: https://merasoftware.com\nDeal: https://merasoftware.com/offers/summer';
  assert.deepEqual(selectPreviewUrl(multi, null, ENV), { url: 'https://merasoftware.com', suppressed: false });
  assert.deepEqual(
    selectPreviewUrl(multi, 'https://merasoftware.com/offers/summer', ENV),
    { url: 'https://merasoftware.com/offers/summer', suppressed: false },
  );

  const ignoredThenPublic = 'Manage: https://merasoftware.com/account/offers\nDeal: https://merasoftware.com/offers/summer';
  assert.deepEqual(
    selectPreviewUrl(ignoredThenPublic, null, ENV),
    { url: 'https://merasoftware.com/offers/summer', suppressed: false },
  );

  assert.deepEqual(
    selectPreviewUrl('Invoice: https://app.merasoftware.com/invoice-detail/123', null, ENV),
    { url: null, suppressed: true },
  );

  assert.deepEqual(
    selectPreviewUrl('Deal: https://merasoftware.com/offers/summer', 'none', ENV),
    { url: null, suppressed: true },
  );
});

test('createLinkPreviewResolver caches hits, clears on disconnect, and falls back gracefully on error', async () => {
  let calls = 0;
  let lastOpts = null;
  const fakeUpload = () => {};
  const resolver = createLinkPreviewResolver({
    getUrlInfo: async (url, opts) => {
      calls += 1;
      lastOpts = opts;
      if (url.includes('fail')) throw new Error('network timeout');
      return { 'matched-text': url, title: 'Festive Deal' };
    },
    ttlMs: 60_000,
  });

  const first = await resolver.resolve('https://merasoftware.com/offers/festive', { uploadImage: fakeUpload });
  const second = await resolver.resolve('https://merasoftware.com/offers/festive', { uploadImage: fakeUpload });
  assert.equal(calls, 1);
  assert.equal(lastOpts.uploadImage, fakeUpload);
  assert.deepEqual(first, second);

  resolver.clear();
  await resolver.resolve('https://merasoftware.com/offers/festive', { uploadImage: fakeUpload });
  assert.equal(calls, 2);

  const failed = await resolver.resolve('https://merasoftware.com/offers/fail');
  assert.equal(failed, null);
});

test('findOfferPreviewUrl extracts offer link matching slug even inside parentheses', () => {
  const text = 'Visit https://merasoftware.com first. Grab deal (https://merasoftware.com/offers/festive-deal).';
  assert.equal(findOfferPreviewUrl(text, 'festive-deal'), 'https://merasoftware.com/offers/festive-deal');
  assert.equal(findOfferPreviewUrl(text, 'other-offer'), '');
});

test('createConnection attaches linkPreview for public URLs, suppresses ignored URLs, and skips media', async () => {
  const payloads = [];
  const listeners = {};
  let resolveCalls = 0;
  const fakeSocket = {
    user: { id: '919999999999:1@s.whatsapp.net' },
    waUploadToServer: () => {},
    ev: { on: (event, fn) => { listeners[event] = fn; } },
    sendPresenceUpdate: async () => {},
    presenceSubscribe: async () => {},
    sendMessage: async (_jid, payload) => { payloads.push(payload); return { key: { id: 'm1' } }; },
    end: () => {},
  };
  const Auth = {
    findById: () => ({ lean: async () => null }),
    findOne: () => ({ lean: async () => null }),
    find: () => ({ lean: async () => [] }),
    updateOne: async () => ({}),
    bulkWrite: async () => ({}),
    deleteMany: async () => ({}),
  };
  const State = {
    findById: () => ({ select: () => ({ lean: async () => null }) }),
    updateOne: async () => ({}),
  };
  const linkPreviewResolver = {
    clear: () => {},
    resolve: async url => {
      resolveCalls += 1;
      return { 'matched-text': url, title: 'Offer Card' };
    },
  };
  const connection = createConnection({
    Auth,
    State,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    makeSocket: () => fakeSocket,
    fetchVersion: async () => null,
    linkPreviewResolver,
  });
  try {
    connection.start();
    await new Promise(r => setTimeout(r, 30));
    await listeners['connection.update']({ connection: 'open' });

    // 1. Plain text without URL: untouched payload
    await connection.transport.send('919876543210@s.whatsapp.net', 'Hello there', 0);
    assert.deepEqual(payloads[0], { text: 'Hello there' });

    // 2. Public URL: preview attached
    await connection.transport.send('919876543210@s.whatsapp.net', 'Deal: https://merasoftware.com/offers/festive', 0);
    assert.deepEqual(payloads[1], {
      text: 'Deal: https://merasoftware.com/offers/festive',
      linkPreview: { 'matched-text': 'https://merasoftware.com/offers/festive', title: 'Offer Card' },
    });

    // 3. Ignored URL: explicitly suppressed with linkPreview: null
    await connection.transport.send('919876543210@s.whatsapp.net', 'Unsubscribe: https://merasoftware.com/unsubscribe?token=xyz', 0);
    assert.deepEqual(payloads[2], {
      text: 'Unsubscribe: https://merasoftware.com/unsubscribe?token=xyz',
      linkPreview: null,
    });

    // 4. Media message with URL in caption: resolver skipped completely
    await connection.transport.send('919876543210@s.whatsapp.net', 'Deal: https://merasoftware.com/offers/festive', 0, {
      media: { kind: 'image', url: 'https://res.cloudinary.com/demo/image/upload/sample.jpg' },
    });
    assert.equal(resolveCalls, 1);
    assert.deepEqual(payloads[3], {
      image: { url: 'https://res.cloudinary.com/demo/image/upload/sample.jpg' },
      caption: 'Deal: https://merasoftware.com/offers/festive',
    });
  } finally {
    await connection.stop();
  }
});
