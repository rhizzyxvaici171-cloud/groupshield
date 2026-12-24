'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createWeb } = require('../src/web');
const { Store } = require('../src/store');

const G = '1@g.us';

async function setup(t) {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  const app = { status: 'scan', qr: 'abc', me: null, lastError: '', store, groups: [{ id: G, name: '<b>x</b>', members: 3, botAdmin: true }] };
  const server = createWeb({
    app, config: { botName: 'GroupShield', prefix: '.', adminPassword: 'pw', sessionSecret: 's', dryRun: false },
    requestPairingCode: async () => 'ABCD1234', refreshGroups: async () => {}, logger: { warn() {} }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const login = async () => (await post('/api/login', { password: 'pw' })).headers.get('set-cookie').split(';')[0];
  return { base, post, login, store };
}

test('nothing sensitive is readable without signing in', async (t) => {
  const { base, post } = await setup(t);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await post('/api/pair', { phone: '2348012345678' })).status, 401);
  assert.equal((await post('/api/group', { id: G, name: 'antibug', value: false })).status, 401);
  const forged = `gs=${Date.now() + 1e6}.AAAA`;
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: forged } })).status, 401);
  for (const p of ['/../src/config.js', '/%2e%2e/package.json', '/.env']) assert.equal((await fetch(base + p)).status, 404);
});

test('signing in works, cookie is hardened, guessing is limited', async (t) => {
  const { base, post } = await setup(t);
  const ok = await post('/api/login', { password: 'pw' });
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const s = await (await fetch(`${base}/api/state`, { headers: { cookie: ok.headers.get('set-cookie').split(';')[0] } })).json();
  assert.match(s.qr, /^data:image\/png/);
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/login', { password: 'no' })).status, 401);
  assert.equal((await post('/api/login', { password: 'pw' })).status, 429);
});

test('settings are validated and form posts are refused', async (t) => {
  const { base, post, login, store } = await setup(t);
  const cookie = await login();
  assert.equal((await post('/api/group', { id: G, name: 'antilink', value: 'all' }, { cookie })).status, 200);
  assert.equal(store.settings(G).antilink, 'all');
  assert.equal((await post('/api/group', { id: G, name: 'warnLimit', value: 999 }, { cookie })).status, 400);
  assert.equal((await post('/api/group', { id: '2@g.us', name: 'antibug', value: false }, { cookie })).status, 400);
  assert.equal((await post('/api/group', { id: G, name: '__proto__', value: {} }, { cookie })).status, 400);
  const form = await fetch(`${base}/api/group`, { method: 'POST', headers: { cookie, 'Content-Type': 'text/plain' }, body: JSON.stringify({ id: G, name: 'antibug', value: false }) });
  assert.equal(form.status, 400);
  assert.equal(store.settings(G).antibug, true);
});

test('AI keys: saved through the dashboard, never sent back in full', async (t) => {
  const { Teacher } = require('../src/ai');
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  const teacher = new Teacher({ config: { botName: 'GS', prefix: '.' }, store, logger: { warn() {} }, env: {}, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) }) });
  const app = { status: 'connected', qr: null, me: null, lastError: '', store, teacher, groups: [] };
  const server = createWeb({ app, config: { botName: 'GS', prefix: '.', adminPassword: 'pw', sessionSecret: 's', dryRun: false, owners: [] }, requestPairingCode: async () => '', refreshGroups: async () => {}, logger: { warn() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, cookie) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post('/api/aikey', { slot: 'primary', provider: 'groq', key: 'gsk_secretvalue9999' })).status, 401);
  const cookie = (await post('/api/login', { password: 'pw' })).headers.get('set-cookie').split(';')[0];
  assert.equal((await post('/api/aikey', { slot: 'primary', provider: 'groq', key: 'gsk_secretvalue9999' }, cookie)).status, 200);
  const raw = await (await fetch(`${base}/api/state`, { headers: { cookie } })).text();
  assert.ok(!raw.includes('gsk_secretvalue'), 'the key never reaches the browser');
  assert.match(raw, /"hint":"…9999"/);
  assert.ok(!mem.get('app:state') || !mem.get('app:state').includes('gsk_'), 'kept apart from the general state');
  assert.ok(teacher.ready, 'works without a restart');
  assert.deepEqual(await (await post('/api/aitest', { slot: 'primary' }, cookie)).json(), { ok: true, message: 'Works: groq answered (openai/gpt-oss-120b).' });
  assert.equal((await post('/api/aikey', { slot: 'primary', provider: 'groq', key: 'bad key' }, cookie)).status, 400);
});

test('unlinking WhatsApp needs sign-in and an explicit confirmation', async (t) => {
  let unlinked = 0;
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  const app = { status: 'connected', qr: null, me: '2348000000000', lastError: '', store, groups: [] };
  const server = createWeb({ app, config: { botName: 'GS', prefix: '.', adminPassword: 'pw', sessionSecret: 's', dryRun: false, owners: [] }, requestPairingCode: async () => '', refreshGroups: async () => {}, unlinkWhatsApp: async () => { unlinked++; return { remote: true }; }, logger: { warn() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, cookie) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post('/api/unlink', { confirm: 'unlink' })).status, 401);
  const cookie = (await post('/api/login', { password: 'pw' })).headers.get('set-cookie').split(';')[0];
  assert.equal((await post('/api/unlink', {}, cookie)).status, 400);
  assert.equal((await post('/api/unlink', { confirm: true }, cookie)).status, 400);
  assert.equal(unlinked, 0);
  assert.deepEqual(await (await post('/api/unlink', { confirm: 'unlink' }, cookie)).json(), { remote: true });
  assert.equal(unlinked, 1);
});

test('the new pages need a sign-in, and check what they are given', async (t) => {
  const { base, post, login, store } = await setup(t);
  for (const p of ['do', 'students', 'post', 'message']) assert.equal((await post(`/api/${p}`, { id: G })).status, 401, p);
  const cookie = await login();
  assert.equal((await post('/api/do', { text: 'close it' }, { cookie })).status, 400, 'WhatsApp is not connected');
  const { students } = await (await post('/api/students', { id: G }, { cookie })).json();
  assert.deepEqual(students, []);
  assert.equal((await post('/api/students', { id: 'x@g.us' }, { cookie })).status, 400);
  const at = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
  assert.equal((await post('/api/post', { id: G, text: 'Hello all', at }, { cookie })).status, 200);
  assert.equal((await post('/api/post', { id: G, text: 'Hello all', at: '2020-01-01T10:00' }, { cookie })).status, 400);
  assert.equal(store.posts(G).length, 1);
  for (const f of ['/ui.js', '/views.js', '/icon.svg', '/mona-sans.woff2']) assert.equal((await fetch(base + f)).status, 200, f);
});
