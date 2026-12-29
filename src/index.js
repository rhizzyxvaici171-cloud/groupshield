#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const pino = require('pino');
const { loadConfig, loadDotEnv, digits } = require('./config');
const { createStorage } = require('./storage');
const { createAuthState, clearAuth } = require('./auth-state');
const { Store } = require('./store');
const { Guard, ActionQueue, withTimeout } = require('./guard');
const commands = require('./commands');
const { createWeb } = require('./web');
const { Teacher } = require('./ai');
const { startKeepAwake } = require('./keepalive');
const { TtlCache, SentMessages, Health, CIPHERTEXT } = require('./health');
const { offlineNotice, silentDays, Visitors, NOTICE_MS } = require('./downtime');
const ids = require('./ids');
const inbox = require('./inbox');

loadDotEnv();
const config = loadConfig();
const logger = pino({ level: config.logLevel, base: undefined });

const app = {
  status: 'starting', // starting | scan | connecting | connected | replaced | banned
  qr: null,
  me: null,
  guard: null,
  sock: null,
  store: null,
  groups: [],
  lastError: '',
  startedAt: Date.now(),
  health: new Health(),
  visitors: new Visitors(), // outside monitors that can wake a sleeping host
  offline: null,            // { from, to } when the bot was away for long before this start
  // Shared by every connection, so a reconnect does not start from nothing:
  groupCache: new Map(),       // group -> { at, meta }; also given to WhatsApp's library
  retryCache: new TtlCache(),  // WhatsApp's message retry counters
  sent: new SentMessages()     // the bot's recent messages, for resends
};

let baileys;
let storage;
let retries = 0;
let replacedTries = 0;
let versionStale = true; // look the version up again before the next connection

/**
 * Groups the bot reads (see inbox.js). Asked for every message WhatsApp
 * delivers, so the set is rebuilt at most every 30 seconds.
 */
let watchedCache = { at: 0, set: null };
function ignoreChat(jid) {
  if (!app.store) return false;
  if (Date.now() - watchedCache.at > 30000) watchedCache = { at: Date.now(), set: inbox.watchedGroups(app.store) };
  return inbox.shouldIgnore(jid, { allGroups: app.store.state.allGroups === true, watched: watchedCache.set });
}

/**
 * The WhatsApp Web version the bot presents. WhatsApp refuses old versions
 * (code 405), so it is read from web.whatsapp.com itself, the way the real
 * page does it. The last version that worked is remembered for when that
 * lookup fails; the library's built-in version is the last resort.
 */
// Accepted by WhatsApp on 2026-12-06. Newer than the library's built-in one,
// which WhatsApp refuses; used when web.whatsapp.com cannot be reached.
const KNOWN_GOOD_VERSION = [2, 3000, 1057620564];

async function whatsappVersion(fetchers) {
  const v = await pickVersion(fetchers);
  app.health.waVersion = v.join('.');
  return v;
}

async function pickVersion({ fetchLatestWaWebVersion, fetchLatestBaileysVersion }) {
  // WA_VERSION=2.3000.1234567890 pins it by hand, if WhatsApp ever moves on again.
  const pinned = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.env.WA_VERSION || '');
  if (pinned) return pinned.slice(1).map(Number);
  const saved = app.store && Array.isArray(app.store.state.waVersion) ? app.store.state.waVersion : null;
  if (!versionStale && saved) return saved;
  for (const [source, fn] of [['web.whatsapp.com', fetchLatestWaWebVersion], ['library', fetchLatestBaileysVersion]]) {
    if (typeof fn !== 'function') continue;
    try {
      const r = await withTimeout(fn(), 10000);
      if (r && r.isLatest && Array.isArray(r.version)) {
        versionStale = false;
        if (app.store && String(r.version) !== String(saved)) {
          app.store.state.waVersion = r.version;
          app.store.save(true);
          logger.info({ version: r.version.join('.'), source }, 'WhatsApp Web version');
        }
        return r.version;
      }
    } catch {
      /* try the next source */
    }
  }
  logger.warn('could not look up the WhatsApp Web version; using the last known good one');
  // The newer of what we saved and what is known to work.
  if (saved && Number(saved[2]) >= KNOWN_GOOD_VERSION[2]) return saved;
  return KNOWN_GOOD_VERSION;
}
let reconnectTimer = null;
let stopping = false;

function reconnectSoon(ms) {
  clearTimeout(reconnectTimer);
  if (!stopping) reconnectTimer = setTimeout(() => connect().catch(onConnectError), ms);
}

function onConnectError(e) {
  app.lastError = e.message;
  logger.error({ error: e.message }, 'connect failed');
  reconnectSoon(Math.min(60000, 2000 * 2 ** Math.min(retries++, 5)));
}

/** drop the current connection and open a new one with the same login */
function forceReconnect(reason) {
  const old = app.sock;
  logger.warn({ reason }, 'reconnecting');
  app.health.reconnecting(reason);
  app.sock = null; // the old connection's events are ignored from now on
  app.guard = null;
  app.status = 'connecting';
  try {
    if (old) old.end(new Error(`reconnect: ${reason}`));
  } catch {
    /* already closed */
  }
  retries = 0;
  reconnectSoon(1500);
}

async function refreshGroups() {
  if (!app.sock || app.status !== 'connected') return;
  try {
    const all = await withTimeout(app.sock.groupFetchAllParticipating(), 20000);
    for (const g of Object.values(all)) app.groupCache.set(g.id, { at: Date.now(), meta: g });
    app.store.setWatched(Object.values(all).filter((g) => ids.isBotAdmin(app.sock, g)).map((g) => g.id));
    watchedCache.at = 0;
    app.groups = Object.values(all).map((g) => ({
      id: g.id,
      name: g.subject || g.id,
      members: g.participants.length,
      botAdmin: ids.isBotAdmin(app.sock, g)
    })).sort((a, b) => Number(b.botAdmin) - Number(a.botAdmin) || a.name.localeCompare(b.name));
  } catch (e) {
    logger.warn({ error: e.message }, 'could not list groups');
  }
}

async function connect() {
  if (stopping) return;
  const { makeWASocket, makeCacheableSignalKeyStore, DisconnectReason, Browsers, fetchLatestBaileysVersion, downloadMediaMessage } = baileys;
  // Writes from this connection count only while it is the current one.
  let current = null;
  const auth = createAuthState(storage, baileys, { isActive: () => !current || app.sock === current });
  const libLogger = pino({ level: config.baileysLogLevel, base: undefined }).child({ lib: 'whatsapp' });

  const version = await whatsappVersion({ fetchLatestWaWebVersion: baileys.fetchLatestWaWebVersion, fetchLatestBaileysVersion });

  app.status = auth.state.creds.registered || auth.state.creds.me ? 'connecting' : 'scan';
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger: libLogger,
    auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, libLogger) },
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    // No old chats, but the two small syncs that carry who-is-who (phone
    // number <-> private id). Without them the library warns of broken
    // sessions, and messages from hidden-number groups can fail.
    shouldSyncHistoryMessage: ({ syncType }) => syncType === baileys.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP || syncType === baileys.proto.HistorySync.HistorySyncType.PUSH_NAME,
    // Not 'online': on a personal number that would keep the owner shown
    // online all day and silence the phone's notifications.
    markOnlineOnConnect: false,
    // Without this every message to a group asks WhatsApp for the member
    // list first; WhatsApp rate-limits that and sends start failing.
    cachedGroupMetadata: async (jid) => app.groupCache.get(jid)?.meta,
    // When a phone could not decrypt one of our messages, send it again.
    getMessage: async (key) => app.sent.get(key.id),
    msgRetryCounterCache: app.retryCache,
    // Groups the bot does not look after are dropped before decrypting.
    shouldIgnoreJid: (jid) => {
      const skip = ignoreChat(jid);
      if (skip && ids.isGroup(jid)) app.health.ignored();
      return skip;
    }
  });
  // Every message WhatsApp delivers, before decrypting. Compared with what
  // comes out decrypted, it shows when the line of incoming messages is stuck;
  // counting skipped groups too, it shows whether WhatsApp delivers at all.
  sock.ws.on('CB:message', (node) => {
    if (app.sock !== sock) return;
    app.health.lastFrameAt = Date.now();
    if (!ignoreChat(node?.attrs?.from)) app.health.arrived();
  });
  // Stanzas the library has no handler for get no reply, and WhatsApp ends
  // the connection over an unanswered one (code 500, quoting e.g. a contact's
  // status update). Answer them the way WhatsApp Web does, and note them.
  sock.ws.on('frame', (node) => {
    if (app.sock !== sock || !node || node instanceof Uint8Array || HANDLED_TAGS.has(node.tag)) return;
    const { id, from, type, participant } = node.attrs || {};
    app.health.unhandled(node.tag, type);
    if (!id || !from) return;
    const ack = { tag: 'ack', attrs: { id, to: from, class: node.tag } };
    if (type) ack.attrs.type = type;
    if (participant) ack.attrs.participant = participant;
    sock.sendNode(ack).catch(() => {});
  });
  app.sock = sock;
  current = sock;
  const guard = new Guard({
    sock, config, store: app.store, logger, commands, teacher: app.teacher,
    queue: new ActionQueue(logger),
    metaCache: app.groupCache,
    sent: app.sent,
    health: app.health,
    downloadMedia: (msg) => downloadMediaMessage(msg, 'buffer', {}, { logger: libLogger, reuploadRequest: sock.updateMediaMessage })
  });

  sock.ev.on('creds.update', (update) => {
    Object.assign(auth.state.creds, update);
    auth.saveCreds();
  });
  sock.ev.on('messages.upsert', (m) => {
    if (app.sock !== sock) return;
    app.health.processed();
    for (const msg of (m && m.messages) || []) {
      if (msg.messageStubType === CIPHERTEXT) app.health.decryptFailed();
      else if (!msg.key?.fromMe) app.health.lastIn = Date.now();
    }
    guard.onMessages(m);
  });
  sock.ev.on('group-participants.update', (u) => guard.onParticipants(u));
  sock.ev.on('groups.update', (u) => guard.onGroups(u));
  sock.ev.on('group.join-request', (r) => guard.onJoinRequest(r));
  sock.ev.on('messages.reaction', (list) => guard.onReactions(list));

  sock.ev.on('connection.update', async (u) => {
    if (app.sock !== sock) return;
    if (u.qr) {
      app.status = 'scan';
      app.qr = u.qr;
    }
    if (u.connection === 'open') {
      retries = 0;
      replacedTries = 0;
      app.status = 'connected';
      app.qr = null;
      app.lastError = '';
      app.guard = guard;
      app.health.connected();
      app.me = ids.phoneOf(ids.selfIds(sock));
      logger.info('connected to WhatsApp');
      await ensureReceiving(sock);
      await refreshGroups();
      if (app.offline && !app.offline.told) {
        app.offline.told = true;
        const lines = offlineNotice(app.store, app.offline.from, app.offline.to, (jid) => app.groups.find((g) => g.id === jid)?.name || 'your group');
        if (lines) await guard.alert(lines, { force: true });
      }
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode || 0;
      app.guard = null;
      app.qr = null;
      logger.warn({ code, version: app.health.waVersion }, 'connection closed');
      app.health.lastClose = { at: Date.now(), code };
      if (stopping) return;
      if (code === DisconnectReason.loggedOut) {
        // Logged out from the phone: forget this login and show a new QR code.
        app.sock = null;           // this connection may not save anything any more
        storage.readOnly = false;  // and the clearing below must not be skipped
        app.status = 'connecting';
        app.lastError = 'The device was unlinked from WhatsApp. A new QR code is coming.';
        app.me = null;
        app.groups = [];
        app.groupCache.clear();
        await clearAuth(storage);
        retries = 0;
        logger.info('logged out from the phone; starting a new link');
        return reconnectSoon(1500);
      }
      if (code === DisconnectReason.forbidden) {
        app.status = 'banned';
        app.lastError = 'WhatsApp refused this account (403). Check the account on the phone.';
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        // Another copy took over, usually for a moment while the host restarts.
        // Stop writing so the two copies do not overwrite each other's keys,
        // then try again later with whatever the other copy saved.
        const waits = [2, 5, 10, 30];
        const minutes = waits[Math.min(replacedTries++, waits.length - 1)];
        app.status = 'replaced';
        app.lastError = `Another copy of the bot used this login. Trying again in ${minutes} minutes.`;
        storage.readOnly = true;
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(async () => {
          try {
            await storage.reload();
          } catch (e) {
            logger.warn({ error: e.message }, 'reload after takeover failed');
          }
          storage.readOnly = false;
          app.health.reconnecting('taken over by another copy');
          connect().catch(onConnectError);
        }, minutes * 60000);
        return;
      }
      app.status = 'connecting';
      if (code === DisconnectReason.restartRequired) return reconnectSoon(500);
      if (code === 405) {
        // WhatsApp refused our version: look up the current one before retrying.
        versionStale = true;
        app.lastError = 'WhatsApp asked for a newer version. Updating and retrying.';
      }
      reconnectSoon(Math.min(60000, 2000 * 2 ** Math.min(retries++, 5)));
    }
  });
}

/**
 * Watchdog, every 2 minutes: is the connection really alive? A connection can
 * look open while nothing gets through, so the bot asks WhatsApp's server for
 * a ping, and treats a run of failed sends as a dead connection too.
 */
const STUCK_MS = 5 * 60000;
// stanza tags the library itself answers
const HANDLED_TAGS = new Set(['message', 'receipt', 'notification', 'call', 'ack', 'iq', 'ib', 'success', 'failure', 'stream:error', 'xmlstreamend', 'presence', 'chatstate', 'handshake']);
// Nothing at all delivered for this long, in any chat, means WhatsApp has
// stopped delivering to this device. A reconnect is tried first; if that
// brings nothing either, the whole bot restarts, which is what restores it.
const SILENT_MS = 30 * 60000;
let silentReconnectAt = 0;

/**
 * What WhatsApp needs before it delivers messages to a linked device:
 *  - the device must say it is active. The library sends this once at login
 *    and never again if that one request fails; the device then stays
 *    connected, answers pings and can send, but receives nothing.
 *  - its pre-keys must be on WhatsApp's server. Other phones take one to start
 *    talking to the device; when they run out, they quietly leave it out.
 * Checked at every connection and every 30 minutes.
 */
async function ensureReceiving(sock) {
  if (!sock || app.sock !== sock) return;
  app.health.receiveCheckAt = Date.now();
  try {
    const res = await withTimeout(sock.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', xmlns: 'encrypt', type: 'get' }, content: [{ tag: 'count', attrs: {} }] }), 20000);
    const n = Number(baileys.getBinaryNodeChild(res, 'count')?.attrs?.value);
    app.health.preKeys = Number.isFinite(n) ? n : null;
    if (Number.isFinite(n) && n < 30) {
      logger.warn({ preKeys: n }, 'few pre-keys on the server; uploading more');
      await withTimeout(sock.uploadPreKeys(n === 0 ? 812 : 200), 45000);
      app.health.preKeys = n + (n === 0 ? 812 : 200);
      app.health.preKeysUploadedAt = Date.now();
    }
  } catch (e) {
    logger.warn({ error: e.message }, 'could not check pre-keys');
  }
  try {
    await withTimeout(sock.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', xmlns: 'passive', type: 'set' }, content: [{ tag: 'active', attrs: {} }] }), 20000);
    app.health.activeAt = Date.now();
    app.health.activeError = '';
  } catch (e) {
    app.health.activeError = e.message;
    logger.warn({ error: e.message }, 'could not tell WhatsApp the bot is active');
  }
}

async function watchdog() {
  const sock = app.sock;
  if (!sock || app.status !== 'connected') return;
  if (Date.now() - (app.health.receiveCheckAt || 0) > 30 * 60000) await ensureReceiving(sock);
  try {
    await withTimeout(sock.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }), 20000);
    app.health.lastProbe = Date.now();
    app.health.probeFailures = 0;
  } catch (e) {
    app.health.probeFailures++;
    logger.warn({ error: e.message, failures: app.health.probeFailures }, 'WhatsApp did not answer the health check');
    if (app.health.probeFailures >= 2 && app.sock === sock) return forceReconnect('no answer from WhatsApp');
  }
  if (app.health.sendFailures >= 4 && app.sock === sock) return forceReconnect('messages are not going out');
  // Messages keep arriving but none come out: the line is stuck. Sending
  // still works then, so nothing else notices; a fresh connection clears it.
  if (app.health.stuckMs() > STUCK_MS && app.sock === sock) return forceReconnect('incoming messages were stuck');
  const now = Date.now();
  const lastHeard = Math.max(app.health.lastFrameAt || 0, app.health.connectedAt || 0);
  if (now - lastHeard > SILENT_MS && app.sock === sock) {
    if (!silentReconnectAt || now - silentReconnectAt > 3 * SILENT_MS) {
      silentReconnectAt = now;
      return forceReconnect('WhatsApp delivered nothing for 30 minutes');
    }
    logger.warn('still nothing delivered after reconnecting; restarting the bot');
    app.health.reconnecting('restart: nothing delivered');
    return shutdown('silent', 1);
  }
}

async function requestPairingCode(phone) {
  const n = digits(phone);
  if (n.length < 8 || n.length > 15) throw new Error('Enter the number with its country code.');
  if (!app.sock || app.status !== 'scan') throw new Error('The bot is not waiting to be linked.');
  return withTimeout(app.sock.requestPairingCode(n), 20000);
}

/**
 * Sign the bot out of WhatsApp: the device leaves the phone's Linked devices,
 * the saved login is deleted, and a fresh QR code appears for linking again.
 */
async function unlinkWhatsApp() {
  if (!storage || stopping) throw new Error('The bot is still starting. Try again in a moment.');
  const old = app.sock;
  app.sock = null; // events from the old connection are ignored from now on
  app.guard = null;
  app.qr = null;
  app.status = 'connecting';
  let remote = false;
  if (old) {
    try {
      await withTimeout(old.logout('Unlinked from the dashboard'), 15000);
      remote = true;
    } catch (e) {
      logger.warn({ error: e.message }, 'WhatsApp logout did not confirm; removing the login here anyway');
      try {
        old.end(undefined);
      } catch {
        /* already closed */
      }
    }
  }
  storage.readOnly = false;
  await clearAuth(storage);
  app.me = null;
  app.groups = [];
  app.groupCache.clear();
  app.lastError = remote ? '' : 'Unlinked here. If the device is still listed on your phone, remove it under Linked devices.';
  retries = 0;
  logger.info({ remote }, 'WhatsApp unlinked from the dashboard');
  reconnectSoon(1500);
  return { remote };
}

/** the dashboard's Reconnect button: a fresh connection, same login */
async function reconnectWhatsApp() {
  if (!storage || stopping || !app.store) throw new Error('The bot is still starting. Try again in a moment.');
  clearTimeout(reconnectTimer);
  if (app.status === 'replaced') {
    await storage.reload().catch(() => {});
    storage.readOnly = false;
  }
  forceReconnect('Reconnect button');
  return { ok: true };
}

async function shutdown(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'stopping');
  clearTimeout(reconnectTimer);
  try {
    app.sock?.end(undefined);
  } catch {
    /* already closed */
  }
  try {
    // Shown on the dashboard, so an unexpected restart can be explained.
    const why = { silent: 'WhatsApp stopped delivering, so the bot restarted itself', SIGTERM: 'the host stopped or replaced it' }[signal] || signal;
    if (app.store) app.store.state.lastStop = { at: Date.now(), reason: why };
    app.store?.writeNow();
  } catch {
    /* nothing to save yet */
  }
  await withTimeout(storage.close(), 10000).catch(() => {});
  process.exit(exitCode); // a non-zero code makes the host start it again
}

async function main() {
  if (!config.adminPassword) {
    if (config.host !== '127.0.0.1' && config.host !== 'localhost') {
      throw new Error('ADMIN_PASSWORD is required when the dashboard is reachable from other machines.');
    }
    config.adminPassword = crypto.randomBytes(9).toString('base64url');
    console.log(`\n  Dashboard password for this run: ${config.adminPassword}\n`);
  }
  storage = createStorage(config, logger);
  app.storageKind = storage.backend.kind;
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  const web = createWeb({ app, config, requestPairingCode, refreshGroups, unlinkWhatsApp, reconnectWhatsApp, logger });
  web.listen(config.port, config.host, () => logger.info(`dashboard on http://${config.host}:${config.port}`));
  app.keepAwake = startKeepAwake({ url: config.keepAwakeUrl, logger });

  baileys = await import('@whiskeysockets/baileys');
  if (config.startDelaySeconds) {
    logger.info({ seconds: config.startDelaySeconds }, 'waiting for any previous copy to stop');
    await new Promise((r) => setTimeout(r, config.startDelaySeconds * 1000));
  }
  if (stopping) return;
  // A database that is asleep, over its free limit or unreachable must not end
  // the program: it would restart for ever, showing nothing. Say so and retry.
  for (let tries = 0; ; tries++) {
    try {
      await storage.init();
      app.lastError = '';
      break;
    } catch (e) {
      if (stopping) return;
      app.lastError = `The database cannot be used: ${e.message}`;
      logger.error({ error: e.message, tries }, 'could not load saved data, will retry');
      await new Promise((r) => setTimeout(r, Math.min(5 * 60000, 5000 * 2 ** Math.min(tries, 6))));
    }
  }
  if (stopping) return;
  app.store = new Store(storage);
  const lastSeen = Math.max(app.store.state.savedAt || 0, app.store.state.lastStop?.at || 0);
  if (lastSeen && Date.now() - lastSeen > NOTICE_MS) app.offline = { from: lastSeen, to: Date.now() };
  if (!app.store.state.offline) {
    app.store.state.offline = [];
    for (const gap of silentDays(app.store)) app.store.addOffline(gap.from, gap.to);
  }
  if (app.offline) app.store.addOffline(app.offline.from, app.offline.to);
  // Switches saved from the dashboard win over the hosting settings.
  for (const key of ['dryRun', 'blockAttackers']) {
    if (typeof app.store.state[key] === 'boolean') config[key] = app.store.state[key];
  }
  app.teacher = new Teacher({ config, store: app.store, logger, health: app.health });
  if (app.teacher.ready) logger.info({ ai: app.teacher.status().providers }, 'AI teacher ready');
  process.on('unhandledRejection', (e) => logger.error({ error: String(e?.message || e) }, 'unhandled rejection'));
  setInterval(() => {
    app.guard?.releaseExpiredLocks().catch((e) => logger.error({ error: e.message }, 'unlock failed'));
    app.guard?.runSchedules().catch((e) => logger.error({ error: e.message }, 'schedule failed'));
  }, 30000).unref();
  setInterval(() => watchdog().catch((e) => logger.error({ error: e.message }, 'watchdog failed')), 2 * 60000).unref();
  // Notices about groups the bot does not read are dropped too, so the admin
  // list is read again now and then: made admin somewhere, it starts watching.
  setInterval(() => refreshGroups(), 20 * 60000).unref();
  connect().catch(onConnectError);
}

main().catch((e) => {
  console.error(`Could not start: ${e.message}`);
  process.exit(1);
});
