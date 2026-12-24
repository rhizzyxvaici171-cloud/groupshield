'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const { pickNotes } = require('../src/knowledge');
const { parseWhen } = require('../src/when');
const policy = require('../src/policy');
const memory = require('../src/memory');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const H = '120363000000000009@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const S = (n) => `234800000000${n}@s.whatsapp.net`;
let seq = 0;

/** replies: answers in order, or a function of the messages sent */
function setup(replies, { two = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.messages);
    const r = typeof replies === 'function' ? replies(body.messages) : replies.length > 1 ? replies.shift() : replies[0];
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: typeof r === 'string' ? r : JSON.stringify(r) } }] }) };
  };
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.set(G, 'ai', true);
  const log = { texts: [], deletes: [], kicks: [], settings: [] };
  const meta = (id, subject) => ({ id, subject, participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: 'superadmin' }, ...[1, 2, 3].map((n) => ({ id: S(n), admin: null }))] });
  const metas = { [G]: meta(G, 'X~Trim Cyber'), [H]: meta(H, 'Estate Residents') };
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c) => {
      const id = `OUT${++seq}`;
      if (c.delete) log.deletes.push(c.delete.id);
      else log.texts.push({ jid, id, ...c });
      return { key: { id } };
    },
    groupParticipantsUpdate: async (jid, who, how) => { log.kicks.push([jid, who[0], how]); return [{ status: '200' }]; },
    groupSettingUpdate: async (jid, how) => { log.settings.push([jid, how]); },
    groupMetadata: async (jid) => metas[jid]
  };
  const config = { botName: 'GroupShield', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {} };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'k' }), fetchImpl });
  const metaCache = new Map([[G, { at: Date.now(), meta: metas[G] }], ...(two ? [[H, { at: Date.now(), meta: metas[H] }]] : [])]);
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, metaCache, queue: new ActionQueue(quiet, { gapMs: 0 }) });
  const send = (message, from = S(1), chat = G) => guard.inspect({
    key: { remoteJid: chat, ...(chat.endsWith('@g.us') ? { participant: from } : {}), id: `M${++seq}`, fromMe: false },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: typeof message === 'string' ? { conversation: message } : message
  }, 'notify');
  const reply = (id, text, from) => send({ extendedTextMessage: { text, contextInfo: { stanzaId: id, participant: BOT, quotedMessage: { conversation: 'x' } } } }, from);
  return { guard, store, teacher, calls, log, send, reply, last: () => log.texts.at(-1) && log.texts.at(-1).text };
}
const act = (...list) => ({ kind: 'act', steps: list.map((c) => (typeof c === 'string' ? { command: c, group: 1 } : c)), say: '' });

// ------------------------------------------------------------ what it knows

test('only the notes that fit the question are sent', () => {
  const filler = Array.from({ length: 40 }, (_, i) => `== Topic ${i} ==\nFiller ${i}: ${'words about nothing special here. '.repeat(10)}`).join('\n');
  const notes = `== Start ==\nThis course is for beginners.\n${filler}\n== Networking ==\nDNS: the phone book of the internet.\n== Tools ==\nNmap: finds open ports.`;
  const got = pickNotes(notes, 'what is DNS?', 2000);
  assert.ok(got.length <= 2000);
  assert.match(got, /phone book of the internet/);
  assert.match(got, /This course is for beginners/);
  assert.equal(pickNotes('short notes', 'anything'), 'short notes');
});

test('it remembers a student, hides its private note, and uses the memory next time', async () => {
  const x = setup(['An IP address is like a house number.\n<<memory {"topic":"IP addresses","level":"beginner","stuck":true,"fact":"uses an Android phone, no laptop"}>>', 'Next answer']);
  await x.send('.ask what is an IP address?');
  assert.equal(x.last(), '🤖 An IP address is like a house number.');
  const rec = memory.record(x.store, G, S(1));
  assert.equal(rec.level, 'beginner');
  assert.deepEqual(memory.weakTopics(rec), ['IP addresses']);
  x.teacher.lastAsk.clear();
  await x.send('.ask how do I see mine?');
  const second = x.calls[1];
  assert.match(second.at(-1).content, /uses an Android phone, no laptop/);
  assert.equal(second[1].content, 'what is an IP address?', 'the earlier question comes along');
  assert.match(second[0].content, /Topics the group finds hard: IP addresses/);
});

test('memory refuses contact details and secrets, and students can erase it', async () => {
  const x = setup(['ok']);
  for (const fact of ['phone is 08012345678', 'password is hunter2', 'mail me at a@b.c']) memory.learn(x.store, G, S(1), { fact });
  assert.deepEqual(memory.record(x.store, G, S(1)).facts, []);
  await x.send('.forgetme');
  assert.match(x.last(), /forgotten/);
  assert.equal(memory.record(x.store, G, S(1)), null);
});

test('a cut-off or broken private note is still never shown', () => {
  assert.deepEqual(memory.splitMemory('Hi\n<<memory {"topic":'), { text: 'Hi', note: null });
  assert.deepEqual(memory.splitMemory('Hi'), { text: 'Hi', note: null });
});

test('auto-answer: being stuck counts as asking, and the AI may stay out of it', async () => {
  const x = setup(['SKIP', 'Restart it.']);
  x.store.set(G, 'aiAuto', true);
  await x.send('who is coming to the party tonight?', S(2));
  assert.equal(x.log.texts.length, 0);
  await x.send('my virtualbox is not opening since morning', S(3));
  assert.equal(x.last(), '🤖 Restart it.');
});

// ------------------------------------------------------------ the owner's words

test('the owner says it in plain words and it happens', async () => {
  const x = setup([act('.lock', '.set warnlimit 2')]);
  await x.send('Shield, close the group and remove people after 2 warnings', OWNER);
  assert.deepEqual(x.log.settings, [[G, 'announcement']]);
  assert.equal(x.store.settings(G).warnLimit, 2);
});

test('only the owner is obeyed: the same words from a student do nothing', async () => {
  const x = setup([act('.lock')]);
  await x.send('Shield, close the group', S(1));
  assert.equal(x.log.settings.length, 0);
  assert.equal(x.calls.length, 0);
});

test('removing someone waits for a yes, and no cancels it', async () => {
  const x = setup([act('.kick')]);
  const ask = () => x.send({ extendedTextMessage: { text: 'shield remove this one please', contextInfo: { mentionedJid: [S(2)] } } }, OWNER);
  await ask();
  assert.equal(x.log.kicks.length, 0);
  assert.match(x.last(), /Reply \*yes\*/);
  await x.send('yes', S(1)); // somebody else's yes
  assert.equal(x.log.kicks.length, 0);
  await x.send('no', OWNER);
  await x.send('yes', OWNER);
  assert.equal(x.log.kicks.length, 0, 'cancelled');
  await ask();
  await x.send('yes', OWNER);
  assert.deepEqual(x.log.kicks, [[G, S(2), 'remove']]);
});

test('invented commands and people are refused', async () => {
  for (const bad of ['.selfdestruct now', '.kick 2348000000002', '.kick']) {
    const x = setup([act(bad)]);
    await x.send('shield remove Tunde', OWNER);
    assert.match(x.last(), /no command|Who do you mean/);
    await x.send('yes', OWNER);
    assert.equal(x.log.kicks.length, 0, bad);
  }
});

test('it never picks a group the owner did not name', async () => {
  const x = setup([act({ command: '.lock', group: 2 })], { two: true });
  await x.send('shield close it', OWNER, OWNER);
  assert.equal(x.log.settings.length, 0);
  assert.match(x.last(), /Which group\?/);
  await x.send('shield close it', OWNER); // said inside X~Trim: means X~Trim
  assert.deepEqual(x.log.settings, [[G, 'announcement']]);
  const y = setup((m) => act({ command: '.lock', group: Number(m[0].content.match(/(\d)\. Estate/)[1]) }), { two: true });
  await y.send('shield close estate', OWNER, OWNER);
  assert.deepEqual(y.log.settings, [[H, 'announcement']]);
  assert.equal(y.log.texts.at(-1).jid, OWNER, 'the answer goes where the owner asked');
});

test('questions to the bot about the group are answered from facts', async () => {
  const x = setup([{ kind: 'chat', say: 'Quiet today: nobody wrote.', steps: [] }]);
  x.store.set(G, 'ai', false);
  await x.send('hey shield how is the class doing?', OWNER);
  assert.match(x.last(), /Quiet today/);
  assert.match(x.calls[0][0].content, /members 5; open/);
});

test('the dashboard runs words and commands, and asks before risky ones', async () => {
  const x = setup([act('.lock'), act('.kick 2348000000002')]);
  const r = await x.guard.brain.fromDashboard({ text: 'close it', group: G });
  assert.match(r.results[0], /Only admins can send/);
  assert.equal(x.log.texts.length, 0, 'nothing extra is posted in the group');
  const risky = await x.guard.brain.fromDashboard({ text: 'remove 234 800 000 0002', group: G });
  assert.ok(risky.confirm);
  assert.equal(x.log.kicks.length, 0);
  assert.match((await x.guard.brain.fromDashboard({ confirm: 'guess' })).error, /expired/);
  await x.guard.brain.fromDashboard({ confirm: risky.confirm });
  assert.equal(x.log.kicks.length, 1);
  assert.match((await x.guard.brain.fromDashboard({ text: '.nonsense', group: G })).error, /does not exist/);
});

// ------------------------------------------------------------ times, homework, scams

test('times are read the way people write them', () => {
  const now = Date.parse('2026-12-24T10:00:00Z'); // 11:00 in Lagos
  const at = (t) => {
    const w = parseWhen(t, 'Africa/Lagos', now);
    return w && [new Date(w.at).toISOString().slice(0, 16), w.rest];
  };
  assert.deepEqual(at('tomorrow 5pm Nmap'), ['2026-12-25T16:00', 'Nmap']);
  assert.deepEqual(at('2026-12-26 17:00 Linux basics'), ['2026-12-26T16:00', 'Linux basics']);
  assert.deepEqual(at('10:30 hi'), ['2026-12-25T09:30', 'hi'], 'already past today: tomorrow');
  assert.deepEqual(at('in 2h hi'), ['2026-12-24T12:00', 'hi']);
  assert.equal(at('3 things to know'), null);
});

test('.schedule and .post wait for their time, then happen once', async () => {
  const x = setup(['ok']);
  await x.send('.schedule tomorrow 17:00 Nmap', OWNER);
  assert.equal(x.store.scheduledClasses(G)[0].topic, 'Nmap');
  await x.send('.post in 10m @all Class soon', OWNER);
  const posted = () => x.log.texts.filter((t) => t.text === 'Class soon');
  await x.guard.runSchedules(new Date());
  assert.equal(posted().length, 0);
  await x.guard.runSchedules(new Date(Date.now() + 11 * 60000));
  await x.guard.runSchedules(new Date(Date.now() + 12 * 60000));
  assert.equal(posted().length, 1);
  assert.equal(posted()[0].mentions.length, 5);
});

test('homework: replies are marked, two tries, the best mark counts, then results', async () => {
  const x = setup([{ score: 4, topic: 'IP', feedback: 'Close.' }, { score: 9, topic: 'IP', feedback: 'Great.' }]);
  await x.send('.homework What is an IP address?', OWNER);
  const id = x.store.homework(G).messageId;
  await x.reply(id, 'a number for a phone', S(1));
  assert.match(x.last(), /4\/10\* \(\+2 points\)/);
  x.teacher.lastAsk.clear();
  await x.reply(id, 'the number that finds a device on a network', S(1));
  assert.match(x.last(), /9\/10\* \(\+3 points\)/);
  await x.reply(id, 'again', S(1));
  assert.match(x.last(), /used both tries/);
  assert.equal(x.store.pointsOf(G, S(1)).points, 5);
  await x.send('.homework off', OWNER);
  assert.match(x.last(), /1 person answered, average 9\.0/);
  assert.equal(x.store.homework(G), null);
});

test('scams: only suspicious messages are checked, and only sure ones are removed', async () => {
  const scam = 'Invest 10k and double your money today, DM me now to join';
  assert.ok(policy.looksScammy(scam));
  assert.ok(!policy.looksScammy('Please send me the link to the class notes for today'));
  const x = setup([{ scam: true, sure: 97 }, { scam: true, sure: 50 }]);
  x.store.set(G, 'antiscam', true);
  await x.send('good morning everyone, hope you slept well', S(1));
  assert.equal(x.calls.length, 0);
  await x.send(scam, S(2));
  assert.equal(x.log.deletes.length, 1);
  await x.send(`${scam}!`, S(3));
  assert.equal(x.log.deletes.length, 1, 'not sure enough');
});

test('.progress and .hardtopics tell what to work on', async () => {
  const x = setup(['ok']);
  memory.quizResult(x.store, G, S(1), 'Ports', false);
  memory.quizResult(x.store, G, S(1), 'Linux', true);
  await x.send('.progress');
  assert.match(x.last(), /Good at: Linux\nRevise: Ports/);
  await x.send('.hardtopics', OWNER);
  assert.match(x.last(), /1\. Ports: 1 student struggling/);
});
