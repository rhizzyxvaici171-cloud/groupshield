'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const { createWeb } = require('../src/web');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const STUDENT = '234800000001@s.whatsapp.net';
let seq = 0;

function setup() {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.setGlobal('timezone', 'UTC');
  const texts = [];
  const settingsCalls = [];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => {
      if (!c.react && !c.delete) texts.push({ jid, ...c });
      return { key: { id: `OUT${++seq}` } };
    },
    groupSettingUpdate: async (jid, s) => settingsCalls.push(s),
    groupMetadata: async () => ({ id: G, subject: 'Class', participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: null }, { id: STUDENT }] })
  };
  const config = { botName: 'GS', prefix: '.', owners: ['2349999999999'], dryRun: false, blockAttackers: false, thresholds: {} };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Answer.' } }] }) });
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'g', AI_PROVIDER: 'gemini' }), fetchImpl });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }), downloadMedia: async () => Buffer.from('img') });
  const send = (message, from, chat = G) => guard.inspect({
    key: { remoteJid: chat, participant: chat === G ? from : undefined, id: `M${++seq}` },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: typeof message === 'string' ? { conversation: message } : message
  }, 'notify');
  return { store, guard, texts, send, settingsCalls, config };
}

test('every new switch exists as a command for the owner', async () => {
  const x = setup();
  for (const [cmd, key] of [['reminders', 'reminders'], ['dailyclass', 'dailyOn'], ['autoschedule', 'autoSchedule'], ['anonymous', 'anonQuestions'], ['pictures', 'pictureQuestions'], ['studentcommands', 'studentCommands']]) {
    await x.send(`.${cmd} off`, OWNER);
    assert.equal(x.store.settings(G)[key], false, cmd);
    await x.send(`.${cmd} on`, OWNER);
    assert.equal(x.store.settings(G)[key], true, cmd);
  }
});

test('daily class and reminders off: nothing happens, but the time and syllabus are kept', async () => {
  const x = setup();
  x.store.set(G, 'dailyTime', '18:00');
  x.store.set(G, 'syllabus', 'Linux; Nmap');
  x.store.set(G, 'dailyOn', false);
  await x.guard.runSchedules(new Date('2027-01-04T17:55:00Z'));
  await x.guard.runSchedules(new Date('2027-01-04T18:05:00Z'));
  assert.equal(x.texts.length, 0);
  assert.equal(x.store.settings(G).dailyTime, '18:00');
  x.store.set(G, 'dailyOn', true);
  x.store.set(G, 'reminders', false);
  await x.guard.runSchedules(new Date('2027-01-05T17:55:00Z'));
  assert.equal(x.texts.length, 0, 'no reminder');
  await x.guard.runSchedules(new Date('2027-01-05T18:05:00Z'));
  assert.match(x.texts[0].text, /Topic: \*Linux/);
  x.guard.classroom.end(G); // do not leave its 20-minute timer running
});

test('daily close/open off keeps the times', async () => {
  const x = setup();
  x.store.set(G, 'autoClose', '22:00');
  x.store.set(G, 'autoSchedule', false);
  await x.guard.runSchedules(new Date('2027-01-04T22:01:00Z'));
  assert.deepEqual(x.settingsCalls, []);
  x.store.set(G, 'autoSchedule', true);
  await x.guard.runSchedules(new Date('2027-01-05T22:01:00Z'));
  assert.deepEqual(x.settingsCalls, ['announcement']);
});

test('student commands and picture questions can be switched off', async () => {
  const x = setup();
  x.store.set(G, 'ai', true);
  x.store.addPoints(G, STUDENT, { points: 3 });
  x.store.set(G, 'studentCommands', false);
  await x.send('.leaderboard', STUDENT);
  await x.send('.points', STUDENT);
  assert.equal(x.texts.length, 0, 'silent for students');
  assert.equal(x.store.strikes(G, [STUDENT], 'cmd'), 0, 'and no warning');
  await x.send('.leaderboard', OWNER);
  assert.match(x.texts.at(-1).text, /Leaderboard/, 'the owner still can');
  x.store.set(G, 'pictureQuestions', false);
  await x.send({ imageMessage: { caption: '@2340000000001 what is this?', fileLength: 10, contextInfo: { mentionedJid: [BOT] } } }, STUDENT);
  assert.match(x.texts.at(-1).text, /Picture questions are switched off/);
});

test('anonymous questions off: not posted', async () => {
  const x = setup();
  x.store.set(G, 'ai', true);
  x.store.set(G, 'anonQuestions', false);
  await x.guard.meta(G);
  await x.send('.anon is this allowed?', STUDENT, STUDENT);
  assert.ok(!x.texts.some((t) => t.jid === G));
  assert.match(x.texts.at(-1).text, /could not find a class group/);
});

test('bot-wide switches: report, style learning, test mode, blocking', async () => {
  const x = setup();
  x.store.set(G, 'ai', true);
  await x.send('.report off', OWNER, OWNER);
  await x.guard.runSchedules(new Date('2027-01-04T21:05:00Z'));
  assert.ok(!x.texts.some((t) => /daily report/.test(t.text || '')));
  await x.send('.learnstyle off', OWNER, OWNER);
  await x.send('Good morning class, today we are learning about firewalls.', OWNER);
  assert.deepEqual((x.store.state.ai || {}).style || [], []);
  await x.send('.testmode on', OWNER, OWNER);
  assert.equal(x.config.dryRun, true, 'applies at once');
  assert.equal(x.store.state.dryRun, true, 'and is remembered');
  await x.send('.testmode', OWNER, OWNER);
  assert.match(x.texts.at(-1).text, /Now: on/);
  await x.send('.blockattackers on', OWNER, OWNER);
  assert.equal(x.config.blockAttackers, true);
});

test('the dashboard can flip the bot-wide switches', async (t) => {
  const x = setup();
  const app = { status: 'connected', qr: null, me: '1', lastError: '', store: x.store, guard: x.guard, groups: [] };
  const server = createWeb({ app, config: x.config, requestPairingCode: async () => '', refreshGroups: async () => {}, logger: { warn() {} } });
  x.config.adminPassword = 'pw';
  x.config.sessionSecret = 's';
  x.config.owners = [];
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"pw"}' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const post = (body) => fetch(`${base}/api/global`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body) });
  assert.equal((await post({ name: 'dryRun', value: true })).status, 200);
  assert.equal(x.config.dryRun, true);
  assert.equal((await post({ name: 'reportOn', value: false })).status, 200);
  assert.equal((await post({ name: 'reportOn', value: 'no' })).status, 400);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  assert.deepEqual(state.switches, { reportOn: false, learnStyle: true, dryRun: true, blockAttackers: false, allGroups: false });
});
