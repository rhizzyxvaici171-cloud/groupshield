'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { TtlCache, SentMessages, Health } = require('../src/health');
const { Teacher, loadAiConfig, complete } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const { Storage } = require('../src/storage');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const STUDENT = '2340000000003@s.whatsapp.net';
let seq = 0;

function newStore() {
  const mem = new Map();
  return new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
}

test('a provider that stalls while sending its answer cannot hang the AI', async () => {
  const provider = loadAiConfig({ AI_API_KEY: 'k' }).providers[0];
  const stalled = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }); // body never arrives
  const t = Date.now();
  await assert.rejects(complete(provider, [{ role: 'user', content: 'hi' }], { fetchImpl: stalled, timeoutMs: 50 }), /timed out/);
  assert.ok(Date.now() - t < 2000);
});

test('one stuck AI job does not block the questions after it', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Promise(() => {}); // the first request never returns
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Second answer' } }] }) };
  };
  const health = new Health();
  const teacher = new Teacher({ config: { botName: 'B', prefix: '.' }, store: newStore(), logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'k' }), fetchImpl, jobLimitMs: 50, health });
  const first = teacher.answer({ group: G, student: 'a@s.whatsapp.net', question: 'one?' });
  const second = teacher.answer({ group: G, student: 'b@s.whatsapp.net', question: 'two?' });
  assert.match((await first).text, /could not answer right now/);
  assert.equal((await second).text, 'Second answer');
  assert.match(health.aiError.message, /took too long/);
});

test('caches used to keep WhatsApp healthy', () => {
  const c = new TtlCache(20, 2);
  c.set('a', 1);
  c.set('b', 2);
  c.set('c', 3);
  assert.equal(c.get('a'), undefined, 'oldest dropped at the size limit');
  assert.equal(c.get('c'), 3);
  c.del('c');
  assert.equal(c.get('c'), undefined);
  const s = new SentMessages(2);
  s.add('1', { conversation: 'x' });
  s.add('2', { conversation: 'y' });
  s.add('3', { conversation: 'z' });
  assert.equal(s.get('1'), undefined);
  assert.deepEqual(s.get('3'), { conversation: 'z' });
});

test('health counts sends, failures and unreadable messages', () => {
  const h = new Health();
  h.sent(false);
  h.sent(false);
  assert.equal(h.snapshot().sendFailures, 2);
  h.sent(true);
  assert.equal(h.snapshot().sendFailures, 0);
  h.decryptFailed();
  h.decryptFailed(Date.now() - 2 * 3600000);
  assert.equal(h.snapshot().decryptFailsHour, 1);
});

test('the important WhatsApp keys are saved within seconds, the rest in batches', async () => {
  const writes = [];
  const s = new Storage({ init: async () => {}, loadAll: async () => [], close: async () => {}, write: async (e) => writes.push(...e.map(([k]) => k)) }, { flushMs: 60000 });
  await s.init();
  s.set('auth:session:x', 'a');
  s.set('auth:sender-key:g', 'b');
  await new Promise((r) => setTimeout(r, 2300));
  assert.ok(writes.includes('auth:sender-key:g'), 'critical key saved soon');
  await s.close();
});

test('reload takes what another copy saved', async () => {
  let rows = [['k', 'old']];
  const s = new Storage({ init: async () => {}, loadAll: async () => rows, close: async () => {}, write: async () => {} });
  await s.init();
  rows = [['k', 'new']];
  await s.reload();
  assert.equal(s.get('k'), 'new');
});

function setup(sockExtra = {}) {
  const store = newStore();
  store.set(G, 'ai', true);
  const texts = [];
  const sentStore = new SentMessages();
  const health = new Health();
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => {
      texts.push({ jid, ...c });
      return { key: { id: `OUT${++seq}` }, message: { conversation: c.text } };
    },
    groupMetadata: async () => ({ id: G, subject: 'Class', participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: 'superadmin' }, { id: STUDENT, admin: null }] }),
    ...sockExtra
  };
  const config = { botName: 'GS', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {} };
  const ai = [];
  const fetchImpl = async (url, init) => {
    ai.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'It shows a 404 error page.' } }] }) };
  };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'g', AI_PROVIDER: 'gemini' }), fetchImpl });
  const metaCache = new Map();
  const guard = new Guard({
    sock, config, store, logger: quiet, commands, teacher, metaCache, sent: sentStore, health,
    queue: new ActionQueue(quiet, { gapMs: 0 }),
    downloadMedia: async () => Buffer.from('fake-jpeg')
  });
  const send = (message, from = STUDENT) => guard.inspect({
    key: { remoteJid: G, participant: from, id: `M${++seq}` },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message
  }, 'notify');
  return { store, guard, texts, send, ai, sentStore, health, metaCache };
}

test('sent messages are kept for resends, and the group info cache is shared', async () => {
  const x = setup();
  await x.guard.send(G, 'hello');
  assert.deepEqual(x.sentStore.get(`OUT${seq}`), { conversation: 'hello' });
  assert.ok(x.health.lastOut > 0);
  await x.guard.meta(G);
  assert.equal(x.metaCache.get(G).meta.subject, 'Class', 'WhatsApp\'s library reads this cache before sending to a group');
});

test('failed sends are counted for the watchdog', async () => {
  const x = setup({ sendMessage: async () => { throw new Error('rate-overlimit'); } });
  await x.guard.send(G, 'a');
  await x.guard.send(G, 'b');
  assert.equal(x.health.sendFailures, 2);
});

test('a student can tag the bot on a picture and get it explained', async () => {
  const x = setup();
  await x.send({ imageMessage: { caption: '@2340000000001 what is this error?', mimetype: 'image/png', fileLength: 1000, contextInfo: { mentionedJid: [BOT] } } });
  const content = x.ai[0].messages[1].content;
  assert.ok(Array.isArray(content));
  assert.match(content[0].text, /what is this error\?/);
  assert.match(content[1].image_url.url, /^data:image\/png;base64,/);
  assert.match(x.texts.at(-1).text, /404 error page/);
});

test('tagging the bot in a reply to a picture works too; huge pictures are refused', async () => {
  const x = setup();
  await x.send({ extendedTextMessage: { text: '@2340000000001 explain', contextInfo: { mentionedJid: [BOT], stanzaId: 'IMG', participant: OWNER, quotedMessage: { imageMessage: { mimetype: 'image/jpeg', fileLength: 2000 } } } } });
  assert.ok(Array.isArray(x.ai[0].messages[1].content));
  await x.send({ imageMessage: { caption: '@2340000000001 look', fileLength: 50 * 1024 * 1024, contextInfo: { mentionedJid: [BOT] } } });
  assert.match(x.texts.at(-1).text, /could not open that picture/);
});

test('without a picture-capable AI the student is told how to fix it', async () => {
  const store = newStore();
  store.set(G, 'ai', true);
  const texts = [];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => { texts.push(c); return { key: { id: `O${++seq}` } }; },
    groupMetadata: async () => ({ id: G, subject: 'C', participants: [{ id: BOT, admin: 'admin' }, { id: STUDENT }] })
  };
  const config = { botName: 'GS', prefix: '.', owners: [], dryRun: false, thresholds: {} };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'k', AI_PROVIDER: 'groq' }), fetchImpl: async () => { throw new Error('should not be called'); } });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }), downloadMedia: async () => Buffer.from('x') });
  await guard.inspect({ key: { remoteJid: G, participant: STUDENT, id: 'P1' }, messageTimestamp: Math.floor(Date.now() / 1000), message: { imageMessage: { caption: '@2340000000001 ?', fileLength: 10, contextInfo: { mentionedJid: [BOT] } } } }, 'notify');
  assert.match(texts.at(-1).text, /add a free Google Gemini key/);
});

test('.summary catches up latecomers, once per 10 minutes for students', async () => {
  const x = setup();
  for (let i = 0; i < 6; i++) x.guard.teacher.noteLine(G, 'Student', `point number ${i}`);
  await x.send({ conversation: '.summary' });
  assert.match(x.texts.at(-1).text, /Catch-up/);
  assert.match(x.ai[0].messages[1].content, /point number 5/);
  await x.send({ conversation: '.summary' });
  assert.match(x.texts.at(-1).text, /summarized just now/);
  assert.equal(x.store.strikes(G, [STUDENT], 'cmd'), 0, 'students may use it');
});

test('leaderboard, points and attendance', async () => {
  const x = setup();
  x.store.addPoints(G, STUDENT, { points: 7, quizzes: 2, correct: 2, classes: 1 });
  x.store.addPoints(G, OWNER, { points: 3, quizzes: 1, correct: 1 });
  x.store.logClass(G, { topic: 'XSS', attendees: [STUDENT] });
  await x.send({ conversation: '.leaderboard' });
  assert.match(x.texts.at(-1).text, /🥇 @2340000000003: \*7\* pts \(2\/2 quizzes, 1 classes\)\n🥈 @2349999999999: \*3\* pts/);
  await x.send({ conversation: '.leaderboard' });
  assert.equal(x.texts.filter((t) => /Leaderboard/.test(t.text || '')).length, 1, 'students wait a minute between boards');
  await x.send({ conversation: '.points' });
  assert.match(x.texts.at(-1).text, /\*7\* points/);
  await x.send({ conversation: '.attendance' }, OWNER);
  assert.match(x.texts.at(-1).text, /\*XSS\*.*1 present/);
  await x.send({ conversation: '.resetpoints' }, OWNER);
  assert.equal(x.store.leaderboard(G).length, 0);
});

test('the owner gets an evening report', async () => {
  const x = setup();
  x.store.setGlobal('timezone', 'UTC');
  x.store.setGlobal('reportTime', '21:00');
  x.store.logClass(G, { topic: 'Linux', attendees: [STUDENT] });
  x.store.addPoints(G, STUDENT, { points: 4 });
  await x.guard.meta(G);
  await x.guard.runSchedules(new Date(Date.UTC(2026, 11, 5, 20, 0)));
  assert.equal(x.texts.filter((t) => t.jid === OWNER).length, 0, 'not before 21:00');
  await x.guard.runSchedules(new Date(Date.UTC(2026, 11, 5, 21, 5)));
  await x.guard.runSchedules(new Date(Date.UTC(2026, 11, 5, 21, 10)));
  const reports = x.texts.filter((t) => t.jid === OWNER);
  assert.equal(reports.length, 1, 'once a day');
  assert.match(reports[0].text, /daily report\* \(2026-12-05\)/);
  assert.match(reports[0].text, /Classes today: 1\n• Linux: 1 present \(Class\)/);
  assert.match(reports[0].text, /🥇 \+2340000000003 4/);
});
