import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import { setTimeout as sleep } from 'node:timers/promises';
import QRCode from 'qrcode';
import { STATE_ID } from './models.js';
import { clearAuthState, useMongoAuthState } from './mongoAuthState.js';
import { createLinkPreviewResolver, selectPreviewUrl } from './linkPreview.js';

const isValidVersion = v => Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n) && n > 0);

// Baileys' fetchLatestWaWebVersion() never throws on failure — it catches internally and returns
// its bundled stale default with isLatest: false. Only accept a source when isLatest is true;
// otherwise move to the next source so WhatsApp does not reject us with 405.
export async function defaultFetchVersion({
  fetchWaWeb = fetchLatestWaWebVersion,
  fetchBaileys = fetchLatestBaileysVersion,
  savedVersion = null,
  logger = null,
  timeoutMs = 8_000,
} = {}) {
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
  const live = await fetchWaWeb(signal ? { signal } : {}).catch(error => ({ isLatest: false, error }));
  if (live?.isLatest && isValidVersion(live.version)) {
    return { version: live.version, isLatest: true, source: 'wa-web' };
  }
  logger?.warn({ reason: live?.error?.message || 'stale version returned' }, 'WhatsApp Web version fetch failed; trying GitHub backup');
  const backup = await fetchBaileys().catch(error => ({ isLatest: false, error }));
  if (backup?.isLatest && isValidVersion(backup.version)) {
    return { version: backup.version, isLatest: true, source: 'baileys-github' };
  }
  logger?.warn({ reason: backup?.error?.message || 'stale version returned' }, 'GitHub Baileys version fetch failed; checking saved version');
  if (isValidVersion(savedVersion)) {
    return { version: savedVersion, isLatest: false, source: 'saved' };
  }
  return null;
}

// The live WhatsApp Web link. Incoming messages go only to onMessages (Auto Reply, inbound.js) and are never marked read.
// makeSocket / fetchVersion are Baileys' own; tests pass fakes to play WhatsApp's side.
export function createConnection({ Auth, State, logger, onMessages, makeSocket = makeWASocket, fetchVersion = defaultFetchVersion, wait = sleep, linkPreviewResolver = null }) {
  let sock = null;
  let connected = false;
  let running = false;
  let reconnectTimer = null;
  let failures = 0;
  const previewResolver = linkPreviewResolver || createLinkPreviewResolver({ logger });
  // The login, loaded once and reused on every reconnect: Baileys updates these creds in place. Right after
  // a QR scan WhatsApp restarts the stream (515) and the next connection must carry the new login; reading
  // it back from the database instead raced the save and asked for a new QR ("Could not log in" on the phone).
  let auth = null;
  let saving = Promise.resolve(); // saves run one after another; a reconnect waits for them

  const setState = fields => State.updateOne({ _id: STATE_ID }, { $set: fields }, { upsert: true })
    .catch(error => logger.error({ err: error }, 'could not save WhatsApp status'));
  async function forgetLogin() {
    auth = null;
    await saving;
    await clearAuthState(Auth);
  }

  async function open() {
    if (!running) return;
    auth ??= await useMongoAuthState(Auth);
    const { state, saveCreds } = auth;
    const savedState = await State.findById(STATE_ID).select('waVersion').lean().catch(() => null);
    const savedVersion = isValidVersion(savedState?.waVersion) ? savedState.waVersion : null;
    // WhatsApp rejects old client versions; prefer live WA Web, then GitHub backup, then last working version.
    const latest = await (fetchVersion === defaultFetchVersion
      ? defaultFetchVersion({ savedVersion, logger })
      : fetchVersion().catch(() => null));
    const socketVersion = isValidVersion(latest?.version) ? latest.version : savedVersion;
    const versionSource = latest?.source || (isValidVersion(latest?.version) ? 'custom' : (savedVersion ? 'saved' : 'default'));
    await setState({ connection: 'connecting' });
    const socket = makeSocket({
      ...(socketVersion ? { version: socketVersion } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      logger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: true,
      // Baileys' default history filter stays: turning all sync off loses the LID mappings sending needs.
      syncFullHistory: false,
    });
    sock = socket;

    socket.ev.on('creds.update', () => {
      saving = saving.then(saveCreds).catch(error => logger.error({ err: error }, 'could not save the WhatsApp login'));
    });
    socket.ev.on('message-capping.update', cap => setState({ messageCap: cap }));
    socket.ev.on('messages.upsert', async upsert => {
      if (sock !== socket || !onMessages) return;
      await onMessages(upsert, socket).catch(error => logger.error({ err: error }, 'could not handle incoming messages'));
    });
    socket.ev.on('connection.update', async update => {
      if (sock !== socket) return; // an older socket closing after a reconnect
      if (update.qr) {
        await setState({ connection: 'qr', qr: await QRCode.toDataURL(update.qr), qrAt: new Date() });
      }
      if (update.connection === 'open') {
        connected = true;
        failures = 0;
        logger.info({ version: socketVersion, source: versionSource }, 'WhatsApp connected');
        await setState({
          connection: 'connected',
          qr: null,
          phone: socket.user?.id?.split(/[:@]/)[0],
          lastError: null,
          ...(socketVersion ? { waVersion: socketVersion } : {}),
        });
      }
      if (update.connection === 'close') {
        connected = false;
        sock = null;
        previewResolver.clear?.();
        const code = update.lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          // Unlinked from the phone: the saved session is dead, so start over immediately with a fresh QR.
          failures = 0;
          await forgetLogin();
          await setState({ connection: 'logged-out', qr: null, phone: null, lastError: 'The number was unlinked. Scan the new QR to link it again.' });
        } else {
          await saving; // the login must be in the database before reconnecting, so a server restart stays logged in
          const message = code === DisconnectReason.restartRequired ? null : update.lastDisconnect?.error?.message || null;
          if (code !== DisconnectReason.restartRequired) {
            logger.warn({ code, message, data: update.lastDisconnect?.error?.data ?? null, version: socketVersion }, 'WhatsApp disconnected');
          }
          await setState({ connection: 'disconnected', qr: null, lastError: message });
          failures += 1;
        }
        const linked = Boolean(auth?.state?.creds?.me?.id);
        const delayMs = code === DisconnectReason.loggedOut || code === DisconnectReason.restartRequired ? 0
          : linked || failures <= 2 ? Math.min(5_000 * failures, 60_000)
          : Math.min(30_000 * 2 ** (failures - 3), 15 * 60_000);
        schedule(delayMs);
      }
    });
  }

  function schedule(delayMs) {
    clearTimeout(reconnectTimer);
    if (!running) return;
    reconnectTimer = setTimeout(() => open().catch(error => {
      logger.error({ err: error }, 'WhatsApp connect failed');
      failures += 1;
      schedule(Math.min(5_000 * failures, 60_000));
    }), delayMs);
  }

  return {
    get running() { return running; },
    start() {
      if (running) return;
      running = true;
      schedule(0);
    },
    // Closes the link but keeps the saved session, so the next start reconnects without a QR.
    async stop() {
      running = false;
      connected = false;
      clearTimeout(reconnectTimer);
      const socket = sock;
      sock = null;
      socket?.end(undefined);
      await saving;
      auth = null; // another copy may take over and change the login; the next start reads it fresh
      await setState({ connection: 'disconnected', qr: null });
    },
    // Admin "reconnect": resets backoff and opens a fresh socket / QR right away.
    async reconnect() {
      clearTimeout(reconnectTimer);
      failures = 0;
      const socket = sock;
      sock = null;
      connected = false;
      socket?.end(undefined);
      await saving;
      await setState({ reconnectRequested: false });
      if (running) schedule(0);
    },
    // Admin "unlink": removes this device from the phone and forgets the session; a new QR follows.
    async logout() {
      clearTimeout(reconnectTimer);
      failures = 0;
      const socket = sock;
      sock = null;
      connected = false;
      await socket?.logout().catch(() => {});
      await forgetLogin();
      await setState({ connection: 'logged-out', qr: null, phone: null, logoutRequested: false, reconnectRequested: false });
      if (running) schedule(1_000);
    },
    transport: {
      isConnected: () => connected && !!sock,
      async resolve(to) {
        if (!sock) throw new Error('WhatsApp is not connected');
        const [result] = (await sock.onWhatsApp(to)) || [];
        return result?.exists ? result.jid : null;
      },
      // typingMs > 0: shows "typing…" in the chat for that long first. WhatsApp only shows it while the
      // account is online, so it goes online for the message and offline again after. A typing hiccup never stops the message.
      async send(jid, text, typingMs = 0, options = {}) {
        if (!sock) throw new Error('WhatsApp is not connected');
        const socket = sock;
        const presence = (type, to) => socket.sendPresenceUpdate(type, to).catch(error => logger.warn({ err: error }, `presence ${type} failed`));
        if (typingMs > 0) {
          await presence('available');
          await socket.presenceSubscribe(jid).catch(() => {});
          await presence('composing', jid);
          await wait(typingMs);
          await presence('paused', jid);
          if (sock !== socket) throw new Error('WhatsApp disconnected while typing');
        }
        try {
          if (options.beforeSend && !await options.beforeSend()) throw Object.assign(new Error('Final message cycle changed'), { code: 'FINAL_MESSAGE_CHANGED' });
          let payload;
          if (options.media) {
            payload = { [options.media.kind]: { url: options.media.url }, ...(text ? { caption: text } : {}), ...(options.media.kind === 'video' ? { mimetype: 'video/mp4' } : {}) };
          } else {
            const { url: previewUrl, suppressed } = selectPreviewUrl(text, options.linkPreviewUrl);
            if (suppressed) {
              payload = { text, linkPreview: null };
            } else if (previewUrl) {
              const linkPreview = await previewResolver.resolve(previewUrl, {
                uploadImage: typeof socket.waUploadToServer === 'function' ? socket.waUploadToServer : undefined,
              });
              payload = { text, linkPreview: linkPreview || null };
            } else {
              payload = { text };
            }
          }
          const message = await socket.sendMessage(jid, payload, { ...(options.quoted ? { quoted: options.quoted } : {}), ...(options.messageId ? { messageId: options.messageId } : {}) });
          return message?.key?.id;
        } finally {
          if (typingMs > 0) await presence('unavailable');
        }
      },
    },
  };
}
