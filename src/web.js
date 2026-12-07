'use strict';

/** Password-protected dashboard: link the bot, see incidents, change settings. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { GROUP_DEFAULTS, BOUNDS } = require('./store');
const { zonedToUtc } = require('./guard');
const { atRisk } = require('./inactivity');

const GLOBALS = ['access', 'owners', 'timezone', 'reportTime', 'reportOn', 'learnStyle', 'dryRun', 'blockAttackers', 'allGroups'];

const PUBLIC = path.join(__dirname, '..', 'public');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex'
};
const SESSION_MS = 12 * 3600 * 1000;

function createWeb({ app, config, requestPairingCode, refreshGroups, unlinkWhatsApp, reconnectWhatsApp, logger }) {
  // Changing the password signs everyone out.
  const key = crypto.createHash('sha256').update(`cookie|${config.sessionSecret}|${config.adminPassword}`).digest();
  const sign = (s) => crypto.createHmac('sha256', key).update(s).digest('base64url');
  const same = (a, b) => {
    const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
    return crypto.timingSafeEqual(h(a), h(b));
  };
  let failures = [];
  let lastPair = 0;
  let lastTest = 0;

  function authed(req) {
    const m = /(?:^|;\s*)gs=(\d+)\.([\w-]+)/.exec(req.headers.cookie || '');
    return !!m && Number(m[1]) > Date.now() && same(sign(m[1]), m[2]);
  }

  function send(res, code, body, headers = {}) {
    const json = typeof body === 'object' && !Buffer.isBuffer(body);
    res.writeHead(code, { ...HEADERS, 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', ...headers });
    res.end(json ? JSON.stringify(body) : body);
  }

  function cookie(req, value, maxAge) {
    const https = req.headers['x-forwarded-proto'] === 'https';
    return `gs=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${https ? '; Secure' : ''}`;
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      // A JSON content type cannot be sent cross-site without a preflight.
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return reject(new Error('JSON only'));
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 131072) {
          reject(new Error('Too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!v || typeof v !== 'object') throw new Error();
          resolve(v);
        } catch {
          reject(new Error('Bad JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  async function state() {
    if (!app.store) {
      return { name: config.botName, status: 'starting', dryRun: config.dryRun, error: app.lastError, qr: null, stats: {}, incidents: [], groups: [], bounds: BOUNDS };
    }
    return {
      name: config.botName,
      status: app.status,
      dryRun: config.dryRun,
      prefix: config.prefix,
      me: app.me,
      error: app.lastError,
      qr: app.qr ? await QRCode.toDataURL(app.qr, { margin: 1, width: 280 }) : null,
      ai: app.teacher ? { ...app.teacher.status(), keys: app.teacher.keys(), persona: (app.store.state.ai || {}).persona || '', notes: (app.store.state.ai || {}).notes || '', teacher: (app.store.state.ai || {}).teacher || '', styleSamples: ((app.store.state.ai || {}).style || []).length } : null,
      access: app.store.state.access,
      owners: app.store.state.owners,
      envOwners: config.owners,
      timezone: app.store.state.timezone,
      reportTime: app.store.state.reportTime,
      switches: {
        reportOn: app.store.state.reportOn !== false,
        learnStyle: app.store.state.learnStyle !== false,
        dryRun: !!config.dryRun,
        blockAttackers: !!config.blockAttackers,
        allGroups: app.store.state.allGroups === true
      },
      stats: app.store.state.stats,
      incidents: app.store.state.incidents.slice(0, 50),
      groups: app.groups.map((g) => {
        const live = app.guard && app.guard.classroom.active(g.id);
        return {
          ...g,
          settings: app.store.settings(g.id),
          classes: app.store.scheduledClasses(g.id).map((c) => ({ id: c.id, topic: c.topic, label: c.label, at: c.at, wait: c.wait })),
          top: app.store.leaderboard(g.id, 3).map((r) => ({ member: r.member.split('@')[0], points: r.points })),
          atRisk: (() => {
            const r = atRisk(app.store, g.id);
            return { nudged: r.nudged.length, warned: r.warned.length };
          })(),
          liveClass: live ? { topic: live.topic, stage: live.stage, reacted: live.reactors.size, needed: live.needed } : null
        };
      }),
      keepAwake: !!(app.keepAwake && app.keepAwake.enabled),
      health: app.health ? { ...app.health.snapshot(), storage: app.storageKind || 'file', hosted: !!config.keepAwakeUrl } : null,
      now: Date.now(),
      bounds: BOUNDS
    };
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://x').pathname;
    if (url === '/healthz') return send(res, 200, 'ok');
    if (req.method === 'GET' && Object.hasOwn(FILES, url)) {
      const [file, type] = FILES[url];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), { 'Content-Type': type });
    }
    if (url === '/api/login' && req.method === 'POST') {
      const now = Date.now();
      failures = failures.filter((t) => now - t < 15 * 60000);
      if (failures.length >= 10) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const { password } = await readJson(req);
      if (typeof password !== 'string' || !same(password, config.adminPassword)) {
        failures.push(now);
        return send(res, 401, { error: 'Wrong password.' });
      }
      failures = [];
      const exp = String(now + SESSION_MS);
      return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, `${exp}.${sign(exp)}`, SESSION_MS / 1000) });
    }
    if (!url.startsWith('/api/')) return send(res, 404, 'Not found');
    if (!authed(req)) return send(res, 401, { error: 'Sign in first.' });

    if (url === '/api/state' && req.method === 'GET') return send(res, 200, await state());
    if (req.method !== 'POST') return send(res, 405, { error: 'Not allowed' });
    const body = await readJson(req);
    if (url === '/api/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
    if (url === '/api/refresh') {
      await refreshGroups();
      return send(res, 200, { ok: true });
    }
    if (url === '/api/reconnect') {
      if (!reconnectWhatsApp) return send(res, 400, { error: 'Not available.' });
      try {
        return send(res, 200, await reconnectWhatsApp());
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (url === '/api/unlink') {
      // Asked for explicitly, so a stray request cannot sign the bot out.
      if (body.confirm !== 'unlink' || !unlinkWhatsApp) return send(res, 400, { error: 'Not confirmed.' });
      try {
        return send(res, 200, await unlinkWhatsApp());
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (url === '/api/pair') {
      if (Date.now() - lastPair < 30000) return send(res, 429, { error: 'Wait 30 seconds before asking for another code.' });
      lastPair = Date.now();
      try {
        return send(res, 200, { code: await requestPairingCode(body.phone) });
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (url === '/api/class' && app.store) {
      const group = String(body.id || '');
      if (!app.groups.some((g) => g.id === group)) return send(res, 400, { error: 'Unknown group.' });
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      if (body.action === 'schedule') {
        const tz = app.store.state.timezone || 'UTC';
        const at = zonedToUtc(body.at, tz);
        if (!Number.isFinite(at)) return send(res, 400, { error: 'Pick a date and time.' });
        if (at < Date.now() - 60000) return send(res, 400, { error: 'That time has already passed.' });
        if (at > Date.now() + 90 * 86400000) return send(res, 400, { error: 'Pick a time within the next 90 days.' });
        const cls = app.store.addClass(group, { topic, at, label: `${String(body.at).replace('T', ' ')} (${tz})`, wait: body.wait !== false });
        if (!cls) return send(res, 400, { error: 'Write a topic (2 to 120 characters). Up to 30 classes can be waiting per group.' });
        return send(res, 200, { ok: true, id: cls.id });
      }
      if (body.action === 'cancel') return send(res, app.store.removeClass(group, String(body.classId)) ? 200 : 404, { ok: true });
      if (!app.guard) return send(res, 400, { error: 'WhatsApp is not connected right now.' });
      if (body.action === 'now') {
        if (topic.length < 2 || topic.length > 120) return send(res, 400, { error: 'Write a topic (2 to 120 characters).' });
        const r = await app.guard.startClass(group, topic, { by: 'dashboard', wait: body.wait !== false });
        return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { ok: true });
      }
      if (body.action === 'start') {
        const r = await app.guard.classroom.start(group);
        return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { ok: true });
      }
      if (body.action === 'end') return send(res, 200, { ok: app.guard.classroom.end(group) });
      return send(res, 400, { error: 'Unknown action.' });
    }
    if (url === '/api/aikey' && app.store && app.teacher) {
      const slot = body.slot === 'fallback' ? 'fallback' : body.slot === 'primary' ? 'primary' : null;
      if (!slot || !app.store.setAiKey(slot, String(body.provider), body.key)) {
        return send(res, 400, { error: 'That key does not look right. Paste the whole key, with no spaces.' });
      }
      app.teacher.refresh();
      return send(res, 200, { ok: true });
    }
    if (url === '/api/aitest' && app.teacher) {
      if (Date.now() - lastTest < 5000) return send(res, 429, { error: 'Wait a few seconds between tests.' });
      lastTest = Date.now();
      return send(res, 200, await app.teacher.testKey(body.slot === 'fallback' ? 1 : 0));
    }
    if (url === '/api/ai' && app.store) {
      if (!app.store.setAi(String(body.name), body.value)) return send(res, 400, { error: 'That value is not allowed.' });
      return send(res, 200, { ok: true });
    }
    if (url === '/api/global' && app.store) {
      if (!GLOBALS.includes(body.name) || !app.store.setGlobal(body.name, body.value)) return send(res, 400, { error: 'That value is not allowed.' });
      // These two take effect at once, without a restart.
      if (body.name === 'dryRun' || body.name === 'blockAttackers') config[body.name] = body.value;
      return send(res, 200, { ok: true });
    }
    if (url === '/api/group' && app.store) {
      const { id, name, value } = body;
      if (!app.groups.some((g) => g.id === id) || !Object.hasOwn(GROUP_DEFAULTS, String(name))) return send(res, 400, { error: 'Unknown group or setting.' });
      if (!app.store.set(id, name, value)) return send(res, 400, { error: 'That value is not allowed.' });
      return send(res, 200, { settings: app.store.settings(id) });
    }
    return send(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      logger.warn({ error: e.message }, 'dashboard request failed');
      if (!res.headersSent) send(res, 400, { error: 'Bad request' });
      else res.end();
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  return server;
}

module.exports = { createWeb };
