'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Store } = require('../src/store');
const { Storage } = require('../src/storage');
const { createAuthState } = require('../src/auth-state');
const { missedClasses, offlineNotice, silentDays, Visitors } = require('../src/downtime');
const { startKeepAwake } = require('../src/keepalive');
const { morningCheck, removeWarned } = require('../src/inactivity');

const G = '120363000000000000@g.us';
const M = '2348000000001@s.whatsapp.net';
const DAY = 86400000;
const at = (s) => Date.parse(`${s}:00+01:00`); // Lagos
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function newStore() {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.setGlobal('timezone', 'Africa/Lagos');
  store.set(G, 'syllabus', ['Linux', 'Nmap']);
  store.set(G, 'dailyTime', '18:00');
  store.set(G, 'dailyOn', true);
  return store;
}

test('after two days asleep the owner hears which classes were missed', () => {
  const store = newStore();
  const from = at('2026-12-27T10:00');
  const to = at('2026-12-29T15:30');
  assert.deepEqual(missedClasses(store, from, to).map((c) => c.day), ['2026-12-27', '2026-12-28']);
  const text = offlineNotice(store, from, to, () => 'X~Trim').join('\n');
  assert.match(text, /2 days/);
  assert.match(text, /2 daily classes did not happen in X~Trim/);
  assert.match(text, /\.teach Linux/);
  assert.equal(offlineNotice(store, to - 5 * 60000, to), null, 'a deploy is not worth a message');
  // back at 18:30: today's class still starts by itself, so it is not missed
  assert.equal(missedClasses(store, at('2026-12-29T17:00'), at('2026-12-29T18:30')).length, 0);
  store._group(G).fired = { lesson: '2026-12-27' };
  assert.deepEqual(missedClasses(store, from, to).map((c) => c.day), ['2026-12-28'], 'a class that was held is not missed');
});

test('time the bot was off never counts as a member being silent', async () => {
  const store = newStore();
  store.set(G, 'inactivity', true);
  const now = at('2026-12-29T16:00');
  store._group(G).since = '2020-01-01T00:00:00Z';
  store._group(G).activity[M] = { n: 1, last: now - 3.5 * DAY };
  const kicks = [];
  const guard = {
    store, sock: { user: { id: '2340000000001:5@s.whatsapp.net' } }, isOwner: () => false, send: async () => {}, alert: async () => {},
    kick: async (_g, m) => { kicks.push(m); return true; },
    meta: async () => ({ id: G, subject: 'Class', participants: [{ id: '2340000000001@s.whatsapp.net', admin: 'admin' }, { id: M, admin: null }] })
  };
  store.addOffline(now - 2 * DAY, now);
  assert.deepEqual((await morningCheck(guard, G, { now, removeAt: now })).nudged, []);
  assert.deepEqual((await morningCheck(guard, G, { now: now + 2 * DAY, removeAt: now })).nudged, [M]);
  // warned before an outage: nobody is removed when the bot comes back
  store.setInactive(G, M, { stage: 'warned', at: now, removeAt: now });
  store.addOffline(now, now + DAY);
  await removeWarned(guard, G, { now: now + DAY });
  assert.deepEqual(kicks, []);
  assert.equal(store.inactiveState(G).inactive[M].stage, 'nudged');
});

test('overlapping outages are counted once, and older ones are read from empty days', () => {
  const store = newStore();
  store.addOffline(100, 200);
  store.addOffline(150, 300);
  assert.equal(store.offlineSince(0), 200);
  assert.equal(store.offlineSince(250), 50);
  store.state.days = { '2026-12-26': { messages: 5 }, '2026-12-29': { messages: 2 } };
  assert.deepEqual(silentDays(store, at('2026-12-29T16:00')), [{ from: at('2026-12-27T00:00'), to: at('2026-12-29T00:00') }]);
});

test('only regular visits from outside count as a monitor', () => {
  const v = new Visitors();
  const now = Date.now();
  const cf = { 'cf-ray': 'x' };
  for (const m of [15, 10, 5]) {
    v.seen({ ...cf, 'user-agent': 'groupshield-keepawake' }, now - m * 60000);
    v.seen({ 'user-agent': 'Render/1.0' }, now - m * 60000);
    v.seen({ 'user-agent': 'Go-http-client' }, now - m * 60000);
  }
  assert.deepEqual(v.snapshot(now), { last: 0, steady: false });
  v.seen({ ...cf, 'user-agent': 'UptimeRobot/2.0' }, now - 6 * 60000);
  assert.equal(v.snapshot(now).steady, false);
  v.seen({ ...cf, 'user-agent': 'UptimeRobot/2.0' }, now - 60000);
  assert.equal(v.snapshot(now).steady, true);
  assert.equal(v.snapshot(now + 30 * 60000).steady, false);
});

test('a missed keep-awake visit is tried again soon', async () => {
  let hits = 0;
  const ka = startKeepAwake({ url: 'https://x', logger: quiet, intervalMs: 60000, retryMs: 20, fetchImpl: async () => ({ ok: ++hits > 1, status: 502 }) });
  await ka.ping();
  await new Promise((r) => setTimeout(r, 120));
  ka.stop();
  assert.equal(hits, 2);
});

test('other members\' group keys wait for the batch; new ones and the bot\'s own do not', async () => {
  const calls = [];
  const mem = new Map([['auth:creds', JSON.stringify({ me: { id: '234700:5@s.whatsapp.net', lid: '999:5@lid' } })]]);
  const storage = { get: (k) => mem.get(k) ?? null, set: (k, v, o) => { calls.push(!!(o && o.relaxed)); mem.set(k, v); } };
  const { state } = createAuthState(storage, { initAuthCreds: () => ({}), BufferJSON: {}, proto: {} });
  const save = (id) => state.keys.set({ 'sender-key': { [id]: { a: 1 } } });
  for (const id of ['g::888_1::0', 'g::888_1::0', 'g::999_1::5', 'g::999_1::5', 'g::234700::5', 'g::234700::5']) await save(id);
  assert.deepEqual(calls, [false, true, false, false, false, false]);
});

test('a relaxed key is not written within seconds, but is before stopping', async () => {
  const writes = [];
  const s = new Storage({ init: async () => {}, loadAll: async () => [], close: async () => {}, write: async (e) => writes.push(...e.map(([k]) => k)) }, { flushMs: 60000 });
  await s.init();
  s.set('auth:sender-key:other', 'x', { relaxed: true });
  await new Promise((r) => setTimeout(r, 2200));
  assert.deepEqual(writes, []);
  await s.close();
  assert.deepEqual(writes, ['auth:sender-key:other']);
});
