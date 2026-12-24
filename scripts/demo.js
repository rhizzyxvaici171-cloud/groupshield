'use strict';

/**
 * The dashboard with made-up groups and a pretend WhatsApp and AI, for trying
 * it out or working on its design: npm run demo, password "demo".
 * Nothing is sent anywhere and nothing is saved.
 */

const { createWeb } = require('../src/web');
const { Store } = require('../src/store');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Health } = require('../src/health');
const { zonedToUtc, localClock } = require('../src/when');
const memory = require('../src/memory');
const commands = require('../src/commands');

const quiet = { info() {}, warn: (...a) => console.warn(...a), error: (...a) => console.error(...a), debug() {} };
const DAY = 86400000;
const TZ = 'Africa/Lagos';
const NAMES = ['Amara', 'Tunde', 'Chidi', 'Zainab', 'Ifeoma', 'Musa', 'Blessing', 'Emeka', 'Halima', 'Segun', 'Ngozi', 'Kunle', 'Aisha', 'Obinna', 'Temi', 'Yusuf', 'Grace', 'Dayo', 'Uche', 'Fatima'];
const TOPICS = ['What the internet is and how it finds your phone', 'IP addresses, explained with house numbers', 'Staying safe online', 'What ethical hacking is, and the law', 'Passwords and two-step login', 'Phishing: how people get tricked', 'Installing a virtual machine', 'Installing Kali Linux', 'Your first Linux commands', 'Ports: the doors of a computer', 'Scanning your own network with Nmap', 'How websites work'];

const mem = new Map();
const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
store.setGlobal('timezone', TZ);
store.setAi('teacher', 'Rhizzy');
store.setAi('persona', 'I am friendly and patient. I start from zero, explain with everyday things, and wait for people to try each step.');
store.setAi('notes', '# Networking\nIP address: the number that finds a device on a network, like a house number.\n\n# Safety\nOnly test what you own or have written permission to test.');

const bot = '2340000000001@s.whatsapp.net';
const group = (id, subject, n, admin, extra = {}) => ({
  id, subject, creation: 1.7e9, ...extra,
  participants: [{ id: bot, admin: admin ? 'admin' : null }, ...Array.from({ length: n - 1 }, (_, i) => ({ id: `23480100000${String(i).padStart(2, '0')}@s.whatsapp.net`, admin: i === 0 ? 'superadmin' : null }))]
});
const metas = [
  group('1@g.us', 'X~Trim Cyber Class', 44, true),
  group('2@g.us', 'Web Security Beginners', 31, true, { announce: true }),
  group('3@g.us', 'Estate Residents', 58, true),
  group('4@g.us', 'Tech Jobs Lagos', 212, false),
  group('5@g.us', 'Old Classmates', 96, false)
];
const metaCache = new Map(metas.map((m) => [m.id, { at: Date.now(), meta: m }]));

for (const [k, v] of Object.entries({ ai: true, aiAuto: true, dailyTime: '18:00', dailyUntil: '2027-01-31', syllabus: TOPICS, inactivity: true, autoClose: '22:30', autoOpen: '06:00', welcome: true, rules: 'Respect everyone. No adverts. Only practise on your own devices.' })) store.set('1@g.us', k, v);
for (const [k, v] of Object.entries({ ai: true, aiTopic: 'Web security' })) store.set('2@g.us', k, v);
store.set('3@g.us', 'antilink', 'all');
store._group('1@g.us').syllabusNext = 4;

// Same made-up numbers on every start.
let seed = 7;
const rnd = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; };
const today = Date.parse(`${localClock(TZ).day}T12:00:00Z`);
for (let i = 13; i >= 0; i--) {
  const day = new Date(today - i * DAY).toISOString().slice(0, 10);
  const a = 40 + rnd(120);
  const b = 15 + rnd(50);
  store._group('1@g.us').days = { ...store._group('1@g.us').days, [day]: { messages: a, answers: rnd(30) } };
  store._group('2@g.us').days = { ...store._group('2@g.us').days, [day]: { messages: b, answers: rnd(9) } };
  store.state.days = { ...store.state.days, [day]: { messages: a + b, answers: rnd(34), deleted: rnd(7), warned: rnd(4), kicked: rnd(2), bugs: rnd(8) === 0 ? 1 : 0 } };
}
NAMES.forEach((name, i) => {
  const jid = metas[0].participants[i + 2].id;
  memory.noteName(store, '1@g.us', jid, name);
  memory.learn(store, '1@g.us', jid, { topic: TOPICS[rnd(5)], level: ['beginner', 'beginner', 'growing', 'confident'][rnd(4)], stuck: rnd(3) === 0, fact: ['uses an Android phone, no laptop', 'has a Windows laptop', '', 'wants to work in security'][rnd(4)] });
  for (let q = 0; q < 4; q++) memory.quizResult(store, '1@g.us', jid, TOPICS[rnd(4)], rnd(3) > 0);
  store.addPoints('1@g.us', jid, { points: rnd(60), quizzes: 4, correct: rnd(5), classes: rnd(6) });
  store._group('1@g.us').activity[jid] = { n: rnd(140), last: Date.now() - rnd(6 * DAY) };
});
store.setInactive('1@g.us', metas[0].participants[9].id, { stage: 'warned', at: Date.now(), removeAt: Date.now() + DAY / 4 });
store.setInactive('1@g.us', metas[0].participants[12].id, { stage: 'nudged', at: Date.now() });
[3, 2, 1].forEach((d, i) => { store.logClass('1@g.us', { topic: TOPICS[i], by: 'daily', attendees: metas[0].participants.slice(2, 9 + i * 4).map((p) => p.id) }); store._group('1@g.us').classLog[0].at = Date.now() - d * DAY; });
const at = `${localClock(TZ, new Date(Date.now() + DAY)).day}T16:00`;
store.addClass('2@g.us', { topic: 'How cookies keep you signed in', at: zonedToUtc(at, TZ), label: `${at.replace('T', ' ')} (${TZ})` });
Object.assign(store.state.stats, { scanned: 18420, bugs: 6, deleted: 132, warned: 58, kicked: 11, raids: 1, bots: 23, since: new Date(Date.now() - 24 * DAY).toISOString() });
[['rule', '1@g.us', '+234 801 *** 0014', 'invite links and channel promotions are not allowed here', 'warned 1/3', 3], ['bot', '1@g.us', '+234 801 *** 0021', 'bot reply, evidence 5', 'reply deleted, bot removed', 9], ['bug', '3@g.us', '+44 7700 *** 123', 'zero-width flood', 'deleted for everyone, removed and banned', 30], ['inactive', '1@g.us', '+234 801 *** 0033', 'no activity after a reminder and a warning', 'removed', 41]]
  .reverse().forEach(([type, jid, who, detail, action, hours]) => { store.incident({ type, group: jid, name: metaCache.get(jid).meta.subject, who, detail, action }); store.state.incidents[0].at = new Date(Date.now() - hours * 3600000).toISOString(); });

/** a pretend AI: just enough to try the command box */
async function fetchImpl(url, init) {
  const { messages } = JSON.parse(init.body);
  const last = String(messages.at(-1).content);
  const said = last.split('Owner: ')[1] || '';
  const act = (...c) => JSON.stringify({ kind: 'act', steps: c.map((command) => ({ command, group: 1 })), say: '' });
  let r = 'OK';
  if (/control desk/.test(messages[0].content)) {
    r = /close/i.test(said) ? act('.lock')
      : /remove|kick/i.test(said) ? act('.kick 2348010000010')
        : /teach|class on/i.test(said) ? act('.schedule tomorrow 17:00 Nmap')
          : JSON.stringify({ kind: 'chat', say: 'This is the demo AI. Try "close the group", "teach Nmap tomorrow" or "kick 2348010000010".' });
  } else if (/multiple-choice quiz/.test(last)) r = JSON.stringify({ question: 'What does an IP address do?', options: ['Finds a device on a network', 'Stores photos', 'Charges the phone'], answer: 0, why: 'It works like a house number.' });
  else if (/live class/.test(last)) r = JSON.stringify({ parts: [{ title: 'Start here', text: 'A demo part.' }], quiz: null });
  await new Promise((ok) => { setTimeout(ok, 500); });
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: r } }] }) };
}

const config = { botName: 'GroupShield', prefix: '.', owners: [], dryRun: false, thresholds: {}, adminPassword: 'demo', sessionSecret: 'demo', envOwners: [] };
let sent = 0;
const setGroup = (id, how) => { const m = metaCache.get(id).meta; m.announce = how === 'announcement'; };
const sock = {
  user: { id: '2340000000001:5@s.whatsapp.net' },
  sendMessage: async () => ({ key: { id: `DEMO${++sent}` } }),
  groupMetadata: async (id) => metaCache.get(id).meta,
  groupSettingUpdate: async (id, how) => setGroup(id, how),
  groupParticipantsUpdate: async () => [{ status: '200' }],
  groupInviteCode: async () => 'DEMO'
};
const health = Object.assign(new Health(), { connectedAt: Date.now() - DAY / 3, lastIn: Date.now() - 40000, lastOut: Date.now() - 400000, lastProbe: Date.now() - 60000, lastFrameAt: Date.now() - 9000, preKeys: 812, activeAt: Date.now() - 500000, waVersion: '2.3000.0' });
const teacher = new Teacher({ config, store, logger: quiet, health, aiConfig: { ...loadAiConfig({ AI_PROVIDER: 'groq', AI_API_KEY: 'demo-key-0000' }), dailyLimit: 800 }, fetchImpl });
const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, metaCache, health, queue: new ActionQueue(quiet, { gapMs: 0 }) });
const empty = process.argv.includes('--empty'); // how it looks before anything is linked
const app = empty
  ? { status: 'scan', qr: 'demo', me: null, lastError: '', store: new Store({ get: () => null, set() {} }), groups: [], health: new Health(), groupCache: new Map(), teacher: new Teacher({ config, store: new Store({ get: () => null, set() {} }), logger: quiet, env: {} }) }
  : {
    status: 'connected', qr: null, me: '2340000000001', lastError: '', store, guard, teacher, health, groupCache: metaCache, storageKind: 'file',
    groups: metas.map((m) => ({ id: m.id, name: m.subject, members: m.participants.length, botAdmin: !!m.participants[0].admin }))
  };
const port = Number(process.env.PORT) || 3222;
createWeb({ app, config, requestPairingCode: async () => 'DEMO1234', refreshGroups: async () => {}, unlinkWhatsApp: async () => ({ remote: true }), reconnectWhatsApp: async () => ({ ok: true }), logger: quiet })
  .listen(port, '127.0.0.1', () => console.log(`demo dashboard on http://127.0.0.1:${port} (password: demo)`));
