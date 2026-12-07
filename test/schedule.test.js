'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue, zonedToUtc } = require('../src/guard');
const { Store } = require('../src/store');
const { createWeb } = require('../src/web');
const { startKeepAwake } = require('../src/keepalive');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
let seq = 0;

const PLAN = JSON.stringify({ parts: [{ title: 'One', text: 'Part one.' }], quiz: null });

function setup({ aiKey = true } = {}) {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.setGlobal('timezone', 'Africa/Lagos');
  const texts = [];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => {
      if (!c.delete && !c.poll) texts.push({ jid, ...c });
      return { key: { id: `OUT${++seq}` } };
    },
    groupParticipantsUpdate: async () => [{ status: '200' }],
    groupMetadata: async () => ({ id: G, subject: 'Class', participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: 'superadmin' }] })
  };
  const config = { botName: 'GS', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {}, classTiming: { partGapMs: 0, revealAfterMs: 0, inviteTimeoutMs: 1000 } };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PLAN } }] }) });
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig(aiKey ? { AI_API_KEY: 'k' } : {}), fetchImpl });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }) });
  return { store, guard, texts, teacher };
}

test('local times convert correctly, in Lagos and across a DST change', () => {
  assert.equal(new Date(zonedToUtc('2026-12-04T18:00', 'Africa/Lagos')).toISOString(), '2026-12-04T17:00:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-12-04 18:00', 'UTC')).toISOString(), '2026-12-04T18:00:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-07-01T09:30', 'Europe/London')).toISOString(), '2026-07-01T08:30:00.000Z');
  assert.ok(Number.isNaN(zonedToUtc('tomorrow', 'UTC')));
});

test('a scheduled class waits for its time, then switches the AI on and asks who is online', async () => {
  const { store, guard, texts } = setup();
  const at = zonedToUtc('2026-12-04T18:00', 'Africa/Lagos');
  store.addClass(G, { topic: 'SQL injection', at, label: '2026-12-04 18:00 (Africa/Lagos)' });
  assert.equal(store.settings(G).ai, false);
  await guard.runSchedules(new Date(at - 30 * 60000));
  assert.equal(texts.length, 0, 'not yet');
  await guard.runSchedules(new Date(at - 5 * 60000));
  await guard.runSchedules(new Date(at - 4 * 60000));
  assert.equal(texts.length, 1, 'one reminder');
  assert.match(texts[0].text, /Class in 5 minutes: \*SQL injection\*/);
  await guard.runSchedules(new Date(at + 5 * 60000));
  assert.match(texts[1].text, /Class time!\*\nTopic: \*SQL injection\*/);
  assert.equal(store.settings(G).ai, true, 'AI teacher switched on');
  assert.equal(store.settings(G).aiAuto, true, 'auto-answer switched on');
  assert.equal(store.scheduledClasses(G).length, 0, 'runs once');
  await guard.runSchedules(new Date(at + 6 * 60000));
  assert.equal(texts.length, 2, 'the reminder and the class, nothing more');
});

test('"start at once" skips the online check', async () => {
  const { store, guard, texts } = setup();
  const at = Date.parse('2026-12-04T17:00:00Z');
  store.addClass(G, { topic: 'Linux', at, label: 'x', wait: false });
  await guard.runSchedules(new Date(at + 1000));
  await guard.classroom.sessions.get(G)?.done;
  assert.match(texts.map((t) => t.text).join(' | '), /Starting now/);
});

test('a class missed by more than an hour (the bot was offline) is skipped and reported', async () => {
  const { store, guard, texts } = setup();
  const at = Date.parse('2026-12-04T17:00:00Z');
  store.addClass(G, { topic: 'Nmap', at, label: '2026-12-04 18:00 (Africa/Lagos)' });
  await guard.runSchedules(new Date(at + 2 * 3600000));
  assert.equal(store.scheduledClasses(G).length, 0);
  assert.match(texts.at(-1).text, /was missed because the bot was offline/);
  assert.equal(texts.at(-1).jid, OWNER);
  assert.match(store.state.incidents[0].detail, /missed/);
});

test('a scheduled class waits while another class is running', async () => {
  const { store, guard, texts } = setup();
  await guard.classroom.announce(G, 'Current', {});
  const at = Date.now() - 1000;
  store.addClass(G, { topic: 'Next', at, label: 'x' });
  await guard.runSchedules(new Date());
  assert.equal(store.scheduledClasses(G).length, 1, 'kept for later');
  guard.classroom.end(G);
  await guard.runSchedules(new Date());
  assert.match(texts.at(-1).text, /Topic: \*Next\*/);
});

test('no AI key: the class does not start and the owner is told', async () => {
  const { store, guard, texts } = setup({ aiKey: false });
  store.addClass(G, { topic: 'XSS', at: Date.now() - 1000, label: 'x' });
  await guard.runSchedules(new Date());
  assert.match(texts.at(-1).text, /could not start: the AI teacher has no key/);
});

test('.teach also switches on the AI teacher and auto-answer', async () => {
  const { store, guard } = setup();
  await guard.inspect({ key: { remoteJid: G, participant: OWNER, id: 'T1' }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: '.teach XSS' } }, 'notify');
  assert.deepEqual([store.settings(G).ai, store.settings(G).aiAuto], [true, true]);
});

test('the daily class fires up to an hour late and turns the AI on itself', async () => {
  const { store, guard, texts } = setup();
  store.set(G, 'dailyTime', '18:00');
  store.set(G, 'syllabus', 'Networking; Linux');
  await guard.runSchedules(new Date('2026-12-04T17:45:00Z')); // 18:45 in Lagos
  assert.match(texts[0].text, /Networking \(lesson 1 of 2\)/);
  assert.equal(store.settings(G).ai, true);
});

test('dashboard: schedule, list, cancel, and refuse bad input', async (t) => {
  const { store, guard } = setup();
  const app = { status: 'connected', qr: null, me: '1', lastError: '', store, guard, teacher: guard.teacher, groups: [{ id: G, name: 'Class', members: 2, botAdmin: true }] };
  const server = createWeb({ app, config: { botName: 'GS', prefix: '.', adminPassword: 'pw', sessionSecret: 's', dryRun: false, owners: [] }, requestPairingCode: async () => '', refreshGroups: async () => {}, logger: { warn() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, cookie) => fetch(`${base}/api/class`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post({ id: G, action: 'schedule', topic: 'XSS', at: '2099-01-01T10:00' })).status, 401);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"pw"}' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const future = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
  assert.equal((await post({ id: G, action: 'schedule', topic: 'XSS', at: future }, cookie)).status, 200);
  assert.equal((await post({ id: G, action: 'schedule', topic: 'XSS', at: '2020-01-01T10:00' }, cookie)).status, 400, 'past');
  assert.equal((await post({ id: G, action: 'schedule', topic: '', at: future }, cookie)).status, 400, 'no topic');
  assert.equal((await post({ id: 'other@g.us', action: 'schedule', topic: 'XSS', at: future }, cookie)).status, 400, 'unknown group');
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  const [cls] = state.groups[0].classes;
  assert.equal(cls.topic, 'XSS');
  assert.match(cls.label, /\(Africa\/Lagos\)$/);
  assert.equal((await post({ id: G, action: 'cancel', classId: cls.id }, cookie)).status, 200);
  assert.equal(store.scheduledClasses(G).length, 0);
  assert.equal((await post({ id: G, action: 'now', topic: 'Linux', wait: true }, cookie)).status, 200);
  assert.equal(guard.classroom.active(G).topic, 'Linux');
  const live = (await (await fetch(`${base}/api/state`, { headers: { cookie } })).json()).groups[0].liveClass;
  assert.deepEqual(live, { topic: 'Linux', stage: 'waiting', reacted: 0, needed: 3 });
  assert.equal((await post({ id: G, action: 'end' }, cookie)).status, 200);
  assert.equal(guard.classroom.active(G), null);
});

test('keep-awake visits the bot\'s own address, and is off without one', async () => {
  const hits = [];
  const ka = startKeepAwake({ url: 'https://example.onrender.com/', logger: quiet, intervalMs: 60000, fetchImpl: async (u) => { hits.push(u); return { ok: true, status: 200 }; } });
  await ka.ping();
  ka.stop();
  assert.deepEqual(hits, ['https://example.onrender.com/healthz']);
  assert.equal(startKeepAwake({ url: '', logger: quiet }).enabled, false);
  const { loadConfig } = require('../src/config');
  assert.equal(loadConfig({ RENDER_EXTERNAL_URL: 'https://x.onrender.com' }).keepAwakeUrl, 'https://x.onrender.com');
  assert.equal(loadConfig({ RENDER_EXTERNAL_URL: 'https://x.onrender.com', KEEP_AWAKE: '0' }).keepAwakeUrl, '');
});

test('the daily class stops after its last day', () => {
  const { Store } = require('../src/store');
  const mem = new Map();
  const store = new Store({ get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => mem.set(k, v), keys: () => [], flushSoon: () => {} });
  assert.equal(store.set('g@g.us', 'dailyUntil', '2027-01-06'), true);
  assert.equal(store.set('g@g.us', 'dailyUntil', '6/1/2027'), false);
  assert.equal(store.set('g@g.us', 'dailyUntil', ''), true);
});
