'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const { morningCheck, removeWarned, DAY } = require('../src/inactivity');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const ADMIN = '2340000000002@s.whatsapp.net';
const S = (n) => `23480000000${n}@s.whatsapp.net`;
let seq = 0;

function setup({ botAdmin = true } = {}) {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.setGlobal('timezone', 'UTC');
  store.set(G, 'inactivity', true);
  store._group(G).since = '2020-01-01T00:00:00Z'; // the bot has watched this group a long time
  const texts = [];
  const kicks = [];
  const people = [
    { id: BOT, admin: botAdmin ? 'admin' : null }, { id: OWNER, admin: null }, { id: ADMIN, admin: 'admin' },
    { id: S(1) }, { id: S(2) }, { id: S(3) }, { id: S(4) }
  ];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => {
      if (!c.react && !c.delete) texts.push({ jid, ...c });
      return { key: { id: `OUT${++seq}` } };
    },
    groupParticipantsUpdate: async (jid, who, action) => {
      if (action === 'remove') kicks.push(who[0]);
      return [{ status: '200' }];
    },
    groupMetadata: async () => ({ id: G, subject: 'Hacking Class', participants: people })
  };
  const config = { botName: 'GS', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {} };
  const ai = [];
  const fetchImpl = async (url, init) => {
    ai.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Good question! Here is the answer.' } }] }) };
  };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'k' }), fetchImpl });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }) });
  const send = (message, from, chat = G) => guard.inspect({
    key: { remoteJid: chat, participant: chat === G ? from : undefined, id: `M${++seq}` },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: typeof message === 'string' ? { conversation: message } : message
  }, 'notify');
  return { store, guard, texts, kicks, send, ai };
}

test('silent members: reminded, then warned, then removed; everyone else is left alone', async () => {
  const x = setup();
  x.store.whitelist([S(4)]);                 // trusted
  x.store.joined(G, S(3), Date.now());       // just joined: grace period
  x.store.count(G, S(2));                    // active today
  const t0 = Date.now();

  let r = await morningCheck(x.guard, G, { now: t0, removeAt: t0 + 7 * 3600000 });
  assert.deepEqual(r.nudged, [S(1)]);
  assert.match(x.texts.at(-1).text, /@234800000001\n\nWe haven't heard from you in 3 days\. \*Sit up!\*/);
  assert.deepEqual(x.texts.at(-1).mentions, [S(1)]);

  // two days later: not yet a warning
  r = await morningCheck(x.guard, G, { now: t0 + 2 * DAY, removeAt: t0 + 2 * DAY + 7 * 3600000 });
  assert.deepEqual(r.warned, []);

  // three days after the reminder: warned, with the removal time
  const removeAt = t0 + 3 * DAY + 7 * 3600000;
  r = await morningCheck(x.guard, G, { now: t0 + 3 * DAY, removeAt });
  assert.deepEqual(r.warned, [S(1)]);
  assert.match(x.texts.find((t) => /Still no activity/.test(t.text)).text, /\*You will be removed today at \d\d:\d\d\* unless you send a message or react/);

  // before the time: nobody removed; at the time: removed
  assert.deepEqual((await removeWarned(x.guard, G, { now: removeAt - 60000 })).removed, []);
  r = await removeWarned(x.guard, G, { now: removeAt + 60000 });
  assert.deepEqual(r.removed, [S(1)]);
  assert.deepEqual(x.kicks, [S(1)]);
  assert.match(x.texts.at(-1).text, /Removed for inactivity: @234800000001/);
  assert.equal(x.store.state.incidents[0].type, 'inactive');
  for (const safe of [OWNER, ADMIN, BOT, S(3), S(4)]) assert.ok(!x.kicks.includes(safe), safe);
});

test('a single message or reaction cancels the warning', async () => {
  const x = setup();
  const t0 = Date.now();
  await morningCheck(x.guard, G, { now: t0, removeAt: 0 });
  await morningCheck(x.guard, G, { now: t0 + 3 * DAY, removeAt: t0 + 3 * DAY + 1000 });
  await x.send('I am here!', S(1));
  await x.guard.onReactions([{ key: { remoteJid: G, id: 'X' }, reaction: { text: '👍', key: { remoteJid: G, participant: S(2) } } }]);
  const r = await removeWarned(x.guard, G, { now: t0 + 4 * DAY });
  assert.ok(!r.removed.includes(S(1)), 'messaged');
  assert.ok(!r.removed.includes(S(2)), 'reacted');
  assert.ok(r.removed.includes(S(3)), 'stayed silent');
});

test('without admin rights it warns but does not remove, and tells the owner', async () => {
  const x = setup({ botAdmin: false });
  const t0 = Date.now();
  await morningCheck(x.guard, G, { now: t0, removeAt: 0 });
  await morningCheck(x.guard, G, { now: t0 + 3 * DAY, removeAt: t0 + 3 * DAY + 1000 });
  const r = await removeWarned(x.guard, G, { now: t0 + 4 * DAY });
  assert.deepEqual(x.kicks, []);
  assert.equal(r.error, 'not admin');
  assert.ok(x.texts.some((t) => t.jid === OWNER && /not an admin/.test(t.text)));
});

test('the daily schedule: check at 09:00, removal at 16:00, in the group\'s time zone', async () => {
  const x = setup();
  await x.guard.runSchedules(new Date('2027-01-04T08:30:00Z'));
  assert.equal(x.texts.length, 0, 'not before the check time');
  await x.guard.runSchedules(new Date('2027-01-04T09:05:00Z'));
  await x.guard.runSchedules(new Date('2027-01-04T09:10:00Z'));
  assert.equal(x.texts.filter((t) => /Sit up/.test(t.text)).length, 1, 'once a day');
  await x.guard.runSchedules(new Date('2027-01-07T09:05:00Z'));
  assert.ok(x.texts.some((t) => /removed today at 16:00/.test(t.text)));
  await x.guard.runSchedules(new Date('2027-01-07T16:05:00Z'));
  assert.deepEqual(x.kicks.sort(), [S(1), S(2), S(3), S(4)].sort());
});

test('off by default, and .atrisk / .spare for the teacher', async () => {
  const y = setup();
  y.store.set(G, 'inactivity', false);
  await y.guard.runSchedules(new Date('2027-01-04T09:05:00Z'));
  assert.equal(y.texts.length, 0);

  const x = setup();
  const t0 = Date.now();
  await morningCheck(x.guard, G, { now: t0, removeAt: 0 });
  await morningCheck(x.guard, G, { now: t0 + 3 * DAY, removeAt: t0 + 3 * DAY + 3600000 });
  await x.send('.atrisk', OWNER);
  assert.match(x.texts.at(-1).text, /Warned \(4\)/);
  await x.send({ extendedTextMessage: { text: '.spare', contextInfo: { mentionedJid: [S(2)] } } }, OWNER);
  assert.match(x.texts.at(-1).text, /is safe/);
  const r = await removeWarned(x.guard, G, { now: t0 + 4 * DAY });
  assert.ok(!r.removed.includes(S(2)));
  await x.send('.removetime 17:30', OWNER);
  assert.equal(x.store.settings(G).removeTime, '17:30');
  await x.send('.set inactivedays 5', OWNER);
  assert.equal(x.store.settings(G).inactiveDays, 5);
});

test('student of the week on Sunday evening, then a fresh week', async () => {
  const x = setup();
  x.store.set(G, 'inactivity', false);
  x.store.addPoints(G, S(1), { points: 4 });
  x.store.addPoints(G, S(2), { points: 9 });
  x.store.addPoints(G, S(3), { points: 2 });
  await x.guard.runSchedules(new Date('2027-01-02T18:05:00Z')); // Saturday
  assert.equal(x.texts.length, 0);
  await x.guard.runSchedules(new Date('2027-01-03T18:05:00Z')); // Sunday
  assert.match(x.texts[0].text, /Student of the week\*\n\n@234800000002 with \*9 points\* this week/);
  assert.match(x.texts[0].text, /🥈 @234800000001 \(4\)  🥉 @234800000003 \(2\)/);
  assert.deepEqual(x.store.weekly(G), {});
  assert.equal(x.store.pointsOf(G, S(2)).points, 9, 'all-time points stay');
});

test('anonymous questions from a private chat', async () => {
  const x = setup();
  x.store.set(G, 'ai', true);
  await x.guard.meta(G);
  await x.send('.anon how do hackers crack passwords?', S(1), S(1));
  const posted = x.texts.find((t) => t.jid === G && /Anonymous question/.test(t.text));
  assert.ok(posted);
  assert.ok(!posted.text.includes('234800000001'), 'no name or number');
  assert.match(x.texts.find((t) => t.jid === S(1)).text, /Posted in Hacking Class without your name/);
  assert.match(x.texts.filter((t) => t.jid === G).at(-1).text, /^🤖 Good question/);
  assert.ok(!x.texts.filter((t) => t.jid === G).at(-1).quoted);
  await x.send('.anon another one please?', S(1), S(1));
  assert.match(x.texts.at(-1).text, /every 5 minutes/);
  await x.send('.anon join https://chat.whatsapp.com/abcdef now', S(2), S(2));
  assert.match(x.texts.at(-1).text, /cannot be posted/);
  await x.send('.anon secret', S(3));
  assert.ok(x.texts.some((t) => t.jid === S(3) && /send it to me here in private/.test(t.text)), 'asked in the group: told to use private chat');
  assert.equal(x.store.strikes(G, [S(3)], 'cmd'), 0);
});

test('.savenote adds a good explanation to the course notes', async () => {
  const x = setup();
  await x.send({ extendedTextMessage: { text: '.savenote', contextInfo: { stanzaId: 'A1', participant: BOT, quotedMessage: { conversation: '🤖 A firewall filters traffic by rules.' } } } }, OWNER);
  assert.equal(x.store.state.ai.notes, 'A firewall filters traffic by rules.');
  await x.send({ extendedTextMessage: { text: '.savenote', contextInfo: { stanzaId: 'A2', participant: S(1), quotedMessage: { conversation: 'nice' } } } }, S(1));
  assert.equal(x.store.state.ai.notes, 'A firewall filters traffic by rules.', 'owner only');
});
