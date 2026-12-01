import { after, afterEach, before, beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Auth, Lock, State, STATE_ID } from '../src/models.js';
import { createConnection, defaultFetchVersion } from '../src/whatsapp.js';
import { createLease } from '../src/lease.js';
import { useMongoAuthState } from '../src/mongoAuthState.js';

// Plays WhatsApp's side of linking a number: after the QR scan WhatsApp hands over the login
// (creds.update) and at once closes the stream with 515 "restart required"; the next connection
// must log in with those creds. Production saves to Atlas over the network, so writes are slowed here.
const SAVE_DELAY_MS = 300;
const silent = { error() {}, warn() {}, info() {}, debug() {}, trace() {}, child() { return silent; }, level: 'silent' };
let mongo;
const open = []; // every connection a test starts; stopped after each test even when an assertion fails
const slowAuth = () => new Proxy(Auth, {
  get(target, name) {
    if (name === 'updateOne' || name === 'bulkWrite') return async (...args) => { await sleep(SAVE_DELAY_MS); return target[name](...args); };
    const value = target[name];
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
function fakeWhatsApp() {
  const sockets = [];
  const makeSocket = config => {
    const listeners = {};
    const socket = {
      config,
      ev: { on: (name, fn) => { (listeners[name] ||= []).push(fn); } },
      emit: async (name, data) => { for (const fn of listeners[name] || []) await fn(data); },
      end() {}, logout: async () => {},
      calls: [], // what was said to WhatsApp, in order
      messageOptions: [],
      payloads: [],
      sendPresenceUpdate: async (type, to) => { socket.calls.push(['presence', type, to]); },
      presenceSubscribe: async to => { socket.calls.push(['subscribe', to]); },
      sendMessage: async (to, content, options) => { socket.payloads.push(content); socket.calls.push(['message', to, content.text]); socket.messageOptions.push(options); return { key: { id: 'msg-1' } }; },
    };
    sockets.push(socket);
    return socket;
  };
  return { sockets, makeSocket, fetchVersion: async () => null };
}
async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) if (await check()) return true;
  return false;
}
async function scanQr(socket) {
  // What Baileys does on pair-success: update its creds object in place, announce it, then WhatsApp restarts the stream.
  Object.assign(socket.config.auth.creds, { me: { id: '919876543210:7@s.whatsapp.net' }, registered: true });
  socket.emit('creds.update', { me: socket.config.auth.creds.me, registered: true });
  await socket.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
}

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
after(async () => { await mongoose.disconnect(); await mongo.stop(); });
afterEach(async () => { await Promise.all(open.splice(0).map(connection => connection.stop())); });
beforeEach(async () => { await Promise.all([Auth.deleteMany({}), State.deleteMany({})]); });

it('after the QR scan and WhatsApp\'s restart, reconnects with the new login instead of asking for a new QR', async () => {
  const wa = fakeWhatsApp();
  const connection = createConnection({ Auth: slowAuth(), State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion });
  open.push(connection);
  connection.start();
  assert.ok(await until(() => wa.sockets.length === 1), 'first connection made');
  await scanQr(wa.sockets[0]);
  assert.ok(await until(() => wa.sockets.length === 2), 'reconnected after 515');
  assert.equal(wa.sockets[1].config.auth.creds.me?.id, '919876543210:7@s.whatsapp.net', 'second connection must carry the login from the scan');
});

it('hands incoming messages to Auto Reply only from the live connection, and a failure there does not break the link', async () => {
  const wa = fakeWhatsApp();
  const seen = [];
  let fail = false;
  const onMessages = async (upsert, socket) => { if (fail) throw new Error('database down'); seen.push([upsert.type, socket]); };
  const connection = createConnection({ Auth, State, logger: silent, onMessages, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion });
  open.push(connection);
  connection.start();
  assert.ok(await until(() => wa.sockets.length === 1));
  await wa.sockets[0].emit('messages.upsert', { messages: [], type: 'notify' });
  assert.deepEqual(seen, [['notify', wa.sockets[0]]]);
  fail = true;
  await wa.sockets[0].emit('messages.upsert', { messages: [], type: 'notify' });
  fail = false;
  await scanQr(wa.sockets[0]);
  assert.ok(await until(() => wa.sockets.length === 2));
  await wa.sockets[0].emit('messages.upsert', { messages: [], type: 'append' });
  assert.equal(seen.length, 1, 'an old socket is ignored');
  assert.deepEqual(wa.sockets[1].calls, [], 'nothing was said to WhatsApp');
});

it('the login is in the database by the time it reconnects, so a later restart of the server stays logged in', async () => {
  const wa = fakeWhatsApp();
  const connection = createConnection({ Auth: slowAuth(), State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion });
  open.push(connection);
  connection.start();
  await until(() => wa.sockets.length === 1);
  await scanQr(wa.sockets[0]);
  await until(() => wa.sockets.length === 2);
  const saved = await useMongoAuthState(Auth);
  assert.equal(saved.state.creds.me?.id, '919876543210:7@s.whatsapp.net');
});

it('after the number is unlinked from the phone, the old login is forgotten and a fresh one starts', async () => {
  const wa = fakeWhatsApp();
  const connection = createConnection({ Auth: slowAuth(), State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion });
  open.push(connection);
  connection.start();
  await until(() => wa.sockets.length === 1);
  await scanQr(wa.sockets[0]);
  await until(() => wa.sockets.length === 2);
  await wa.sockets[1].emit('connection.update', { connection: 'open' });
  await wa.sockets[1].emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.ok(await until(() => wa.sockets.length === 3, 8000), 'reconnects for a new QR');
  assert.equal(wa.sockets[2].config.auth.creds.me, undefined, 'no leftover login');
  assert.equal((await State.findById(STATE_ID).lean()).connection, 'connecting');
});

it('passes a quoted original to WhatsApp and cancels if eligibility changes while typing', async () => {
  const wa = fakeWhatsApp();
  let eligible = true;
  const connection = createConnection({ Auth, State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion,
    wait: async () => { eligible = false; } });
  open.push(connection);
  connection.start();
  await until(() => wa.sockets.length === 1);
  await wa.sockets[0].emit('connection.update', { connection: 'open' });
  const jid = '919876543210@s.whatsapp.net';
  const quoted = { key: { id: 'original', remoteJid: jid, fromMe: true }, message: { conversation: 'Final offer' } };
  await connection.transport.send(jid, 'Your offer period has ended.', 0, { quoted, messageId: 'persisted-id', beforeSend: async () => eligible });
  assert.deepEqual(wa.sockets[0].messageOptions, [{ quoted, messageId: 'persisted-id' }]);
  await assert.rejects(connection.transport.send(jid, 'Expired', 4000, { quoted, beforeSend: async () => eligible }), { code: 'FINAL_MESSAGE_CHANGED' });
  assert.equal(wa.sockets[0].messageOptions.length, 1);
  assert.deepEqual(wa.sockets[0].calls.at(-1), ['presence', 'unavailable', undefined]);
});

it('shows "typing…" for the given time before the message, then goes offline; no typing time sends straight away', async () => {
  const wa = fakeWhatsApp();
  const waited = [];
  const connection = createConnection({ Auth, State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion,
    wait: async ms => { waited.push(ms); } });
  open.push(connection);
  connection.start();
  await until(() => wa.sockets.length === 1);
  await wa.sockets[0].emit('connection.update', { connection: 'open' });
  const jid = '919876543210@s.whatsapp.net';
  assert.equal(await connection.transport.send(jid, 'Hello', 4000), 'msg-1');
  assert.deepEqual(wa.sockets[0].calls, [
    ['presence', 'available', undefined], ['subscribe', jid], ['presence', 'composing', jid],
    ['presence', 'paused', jid], ['message', jid, 'Hello'], ['presence', 'unavailable', undefined],
  ]);
  assert.deepEqual(waited, [4000]);

  wa.sockets[0].calls.length = 0;
  await connection.transport.send(jid, 'Hi', 0);
  assert.deepEqual(wa.sockets[0].calls, [['message', jid, 'Hi']]);
});

it('the existing transport sends media with optional captions and preserves the handoff check', async () => {
  const wa = fakeWhatsApp();
  const connection = createConnection({ Auth, State, logger: silent, makeSocket: wa.makeSocket, fetchVersion: wa.fetchVersion });
  open.push(connection); connection.start();
  assert.ok(await until(() => wa.sockets.length === 1));
  await wa.sockets[0].emit('connection.update', { connection: 'open' });
  const media = { kind: 'video', url: 'https://res.cloudinary.com/test/video/upload/clip.mp4' };
  await connection.transport.send('919876543210@s.whatsapp.net', '', 0, { media, messageId: 'media-id', beforeSend: async () => true });
  assert.deepEqual(wa.sockets[0].payloads[0], { video: { url: media.url }, mimetype: 'video/mp4' });
  await connection.transport.send('919876543210@s.whatsapp.net', 'Caption', 0, { media: { ...media, kind: 'image' }, beforeSend: async () => true });
  assert.deepEqual(wa.sockets[0].payloads[1], { image: { url: media.url }, caption: 'Caption' });
  await assert.rejects(connection.transport.send('919876543210@s.whatsapp.net', 'Cancelled', 0, { media, beforeSend: async () => false }), { code: 'FINAL_MESSAGE_CHANGED' });
  assert.equal(wa.sockets[0].payloads.length, 2);
});

it('logs full disconnect data and WA version on 405 while ignoring 515 restart warnings', async () => {
  const wa = fakeWhatsApp();
  const warnings = [];
  const logger = { ...silent, warn: (obj, msg) => warnings.push({ obj, msg }) };
  const version = [2, 3000, 1056685290];
  const connection = createConnection({
    Auth, State, logger,
    makeSocket: wa.makeSocket,
    fetchVersion: async () => ({ version }),
  });
  open.push(connection);
  connection.start();
  assert.ok(await until(() => wa.sockets.length === 1));
  await wa.sockets[0].emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { message: 'Connection Failure', output: { statusCode: 405 }, data: { reason: '405', location: 'frc' } } },
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], {
    obj: { code: 405, message: 'Connection Failure', data: { reason: '405', location: 'frc' }, version },
    msg: 'WhatsApp disconnected',
  });
});

it('exposes the current lease holder when denied and clears it on release', async () => {
  await Lock.deleteMany({});
  const first = createLease(Lock);
  const second = createLease(Lock);
  assert.equal(await first.ensure(), true);
  assert.equal(await second.ensure(), false);
  const current = await second.holder();
  assert.equal(current?.owner, first.owner);
  assert.ok(current?.expiresAt instanceof Date);
  await first.release();
  assert.equal(await second.holder(), null);
  assert.equal(await second.ensure(), true);
  await second.release();
});

it('skips stale isLatest:false WA Web fallback and uses GitHub backup or saved version', async () => {
  const stale = [2, 3000, 1043857760];
  const github = [2, 3000, 1056491763];
  const saved = [2, 3000, 1056699981];

  // Primary returns Baileys' bundled stale version with isLatest: false -> must pick GitHub backup
  const fromBackup = await defaultFetchVersion({
    fetchWaWeb: async () => ({ version: stale, isLatest: false, error: new Error('403') }),
    fetchBaileys: async () => ({ version: github, isLatest: true }),
    savedVersion: saved,
  });
  assert.deepEqual(fromBackup, { version: github, isLatest: true, source: 'baileys-github' });

  // Both live sources fail/stale -> must fall back to last working saved version
  const fromSaved = await defaultFetchVersion({
    fetchWaWeb: async () => ({ version: stale, isLatest: false }),
    fetchBaileys: async () => ({ version: stale, isLatest: false }),
    savedVersion: saved,
  });
  assert.deepEqual(fromSaved, { version: saved, isLatest: false, source: 'saved' });
});

it('persists working waVersion on open and reuses it if a later version fetch returns null', async () => {
  const wa = fakeWhatsApp();
  const goodVersion = [2, 3000, 1056699981];
  let fetchResult = { version: goodVersion, isLatest: true, source: 'wa-web' };
  const connection = createConnection({
    Auth, State, logger: silent,
    makeSocket: wa.makeSocket,
    fetchVersion: async () => fetchResult,
  });
  open.push(connection);
  connection.start();
  assert.ok(await until(() => wa.sockets.length === 1));
  assert.deepEqual(wa.sockets[0].config.version, goodVersion);
  await wa.sockets[0].emit('connection.update', { connection: 'open' });

  const stateDoc = await State.findById(STATE_ID).lean();
  assert.deepEqual(stateDoc?.waVersion, goodVersion);

  // Next reconnect: fetchVersion returns null -> must reuse persisted waVersion
  fetchResult = null;
  await connection.reconnect();
  assert.ok(await until(() => wa.sockets.length === 2));
  assert.deepEqual(wa.sockets[1].config.version, goodVersion);
});
