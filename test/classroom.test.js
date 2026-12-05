'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const { teachRequest } = require('../src/classroom');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const S = (n) => `23480000000${n}@s.whatsapp.net`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

const PLAN = JSON.stringify({
  parts: [
    { title: 'What XSS is', text: 'XSS lets an attacker run script in **your** browser.' },
    { title: 'Try it in a lab', text: 'Open DVWA and try a reflected payload.' },
    { title: 'Defend', text: 'Encode output and use a Content Security Policy.' }
  ],
  quiz: { question: 'Best defence against XSS?', options: ['Output encoding', 'Longer passwords', 'Antivirus'], answer: 0, why: 'Encoding stops input becoming code.' }
});

function fakeAi(replies) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const r = replies.length > 1 ? replies.shift() : replies[0];
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: r } }] }) };
  };
  return { calls, fetchImpl };
}

function setup({ ai = fakeAi([PLAN]), settings = {}, timing = {} } = {}) {
  const mem = new Map();
  const store = new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
  store.set(G, 'ai', true);
  for (const [k, v] of Object.entries(settings)) store.set(G, k, v);
  const texts = [];
  const polls = [];
  const deletes = [];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c, opts) => {
      if (c.poll) polls.push(c.poll);
      else if (c.delete) deletes.push(c.delete.id);
      else texts.push({ jid, ...c, quoted: opts && opts.quoted });
      return { key: { id: `OUT${++seq}` } };
    },
    groupParticipantsUpdate: async () => [{ status: '200' }],
    groupMetadata: async () => ({ id: G, subject: 'Class', participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: 'superadmin' }, ...[1, 2, 3, 4, 5].map((n) => ({ id: S(n), admin: null }))] })
  };
  const config = {
    botName: 'GroupShield', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {},
    classTiming: { inviteTimeoutMs: 200, partGapMs: 0, quizOpenMs: 300, ...timing }
  };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: loadAiConfig({ AI_API_KEY: 'k' }), fetchImpl: ai.fetchImpl });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }) });
  const send = (message, from = S(1), id = `M${++seq}`) => guard.inspect({
    key: { remoteJid: G, participant: from, id, fromMe: false },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: typeof message === 'string' ? { conversation: message } : message
  }, 'notify');
  const react = (messageId, from, text = '👍') => guard.onReactions([{ key: { remoteJid: G, id: messageId }, reaction: { text, key: { remoteJid: G, participant: from } } }]);
  return { guard, store, send, react, texts, polls, deletes, ai, teacher };
}

test('teach requests are recognised in ordinary words', () => {
  assert.equal(teachRequest('teach us SQL injection'), 'SQL injection');
  assert.equal(teachRequest('please teach us about phishing?'), 'phishing');
  assert.equal(teachRequest('Can you explain port scanning'), 'port scanning');
  assert.equal(teachRequest('give us a class on Linux permissions'), 'Linux permissions');
  assert.equal(teachRequest('abeg teach me XSS!'), 'XSS');
  assert.equal(teachRequest('what is a firewall?'), null);
  assert.equal(teachRequest('the teacher is late'), null);
});

test('.teach asks who is online, starts after 3 reactions, and teaches the topic', async () => {
  const x = setup();
  await x.send('.teach XSS', OWNER);
  const inviteId = x.guard.classroom.active(G).inviteId;
  assert.match(x.texts[0].text, /Class time!\*\nTopic: \*XSS\*/);
  assert.match(x.texts[0].text, /I'll start when 3 people react/);
  await x.react(inviteId, S(1));
  await x.react(inviteId, S(1), '❤️'); // changing the emoji is still one person
  await x.react(inviteId, S(2));
  assert.equal(x.texts.length, 1, 'not yet: only 2 people');
  await x.react(inviteId, S(3));
  await x.guard.classroom.sessions.get(G)?.done;
  await x.send('A', S(2)); // answers the quiz
  await wait(450);         // the quiz closes by itself
  const all = x.texts.map((t) => t.text).join('\n---\n');
  assert.match(all, /3 people are here \(\+1 point each\)\. Let's learn \*XSS\*/);
  assert.match(all, /Part 1 of 3: What XSS is\*\n\nXSS lets an attacker run script in \*your\* browser/);
  assert.match(all, /Part 3 of 3: Defend/);
  assert.match(all, /Quick check:\* Best defence against XSS\?\n\nA\) Output encoding\nB\) Longer passwords\nC\) Antivirus/);
  assert.match(all, /That's the class on \*XSS\*/);
  assert.match(all, /Answer: A\) Output encoding\*/);
  assert.match(x.ai.calls[0].messages[1].content, /live class for the group on: XSS/);
  assert.equal(x.guard.classroom.active(G), null, 'finished');
  // attendance and points: S(2) attended (+1) and was the fastest correct (+5)
  assert.equal(x.store.pointsOf(G, S(2)).points, 6);
  assert.equal(x.store.pointsOf(G, S(1)).classes, 1);
  assert.deepEqual(x.store.classLog(G)[0].attendees.sort(), [S(1), S(2), S(3)].sort());
});

test('reactions that do not count: removed, the bot itself, or on another message', async () => {
  const x = setup({ settings: { classMin: 2 } });
  await x.send('.teach Linux', OWNER);
  const inviteId = x.guard.classroom.active(G).inviteId;
  await x.react(inviteId, S(1));
  await x.react(inviteId, S(1), ''); // reaction removed
  await x.react(inviteId, BOT);
  await x.react('SOMETHING_ELSE', S(2));
  await x.react(inviteId, S(3));
  assert.equal(x.guard.classroom.active(G).stage, 'waiting');
  await x.react(inviteId, S(4));
  assert.match(x.texts.map((t) => t.text).join('\n'), /2 people are here/);
});

test('not enough people: the class is postponed; the owner can force a start', async () => {
  const x = setup({ timing: { inviteTimeoutMs: 30 } });
  await x.send('.teach Nmap', OWNER);
  await wait(60);
  assert.match(x.texts.at(-1).text, /Only 0 of 3 reacted, so the class on \*Nmap\* is postponed/);
  const y = setup();
  await y.send('.teach Nmap', OWNER);
  await y.send('.start', OWNER);
  await y.guard.classroom.sessions.get(G)?.done;
  assert.match(y.texts.map((t) => t.text).join('\n'), /Starting now/);
});

test('students tag the bot to ask for a class; limits apply', async () => {
  const x = setup({ timing: { inviteTimeoutMs: 5 } });
  const tag = (text, from) => x.send({ extendedTextMessage: { text: `@2340000000001 ${text}`, contextInfo: { mentionedJid: [BOT] } } }, from);
  await tag('teach us SQL injection', S(2));
  assert.match(x.texts.at(-1).text, /Topic: \*SQL injection\*/);
  assert.equal(x.store.strikes(G, [S(2)], 'cmd'), 0, 'asking by tag is allowed for students');
  await tag('teach us phishing', S(3));
  assert.match(x.texts.at(-1).text, /already running/);
  await wait(30);
  for (const t of ['teach us Linux', 'teach us Nmap']) {
    await tag(t, S(4));
    await wait(30);
  }
  await tag('teach us Wireshark', S(5));
  assert.match(x.texts.at(-1).text, /enough classes for today/);
  await tag('teach us Wireshark', OWNER);
  assert.match(x.texts.at(-1).text, /Topic: \*Wireshark\*/, 'the owner is never limited');
});

test('students cannot start classes when the owner turns that off', async () => {
  const x = setup({ settings: { studentClasses: false } });
  await x.send({ extendedTextMessage: { text: '@2340000000001 teach us XSS', contextInfo: { mentionedJid: [BOT] } } }, S(2));
  assert.match(x.texts.at(-1).text, /Only the teacher can start classes/);
});

test('auto-answer replies to questions only, and stays quiet when limited', async () => {
  const x = setup({ ai: fakeAi(['A port is a numbered door.']), settings: { aiAuto: true } });
  await x.send('what is a port in networking?', S(2));
  assert.match(x.texts.at(-1).text, /^🤖 A port is a numbered door/);
  const before = x.texts.length;
  await x.send('good morning everyone', S(3));
  await x.send('ok', S(3));
  await x.send({ extendedTextMessage: { text: 'why did you say that?', contextInfo: { stanzaId: 'X', participant: S(2) } } }, S(3));
  await x.send({ extendedTextMessage: { text: 'how are you @2348000000004?', contextInfo: { mentionedJid: [S(4)] } } }, S(3));
  await x.send('how do I reset my password?', OWNER);
  assert.equal(x.texts.length, before, 'none of those are auto-answered');
  await x.send('is SSH on port 22?', S(2)); // same student, too soon
  assert.equal(x.texts.length, before, 'limited auto-answers are silent');
});

test('auto-answer is off unless switched on', async () => {
  const x = setup({ ai: fakeAi(['x']) });
  await x.send('what is a port in networking?', S(2));
  assert.equal(x.texts.length, 0);
});

test('a reply to a class part is answered as a follow-up', async () => {
  const x = setup({ ai: fakeAi([PLAN, 'Encoding turns < into &lt;.']) });
  await x.send('.teach XSS', OWNER);
  await x.send('.start', OWNER);
  await x.guard.classroom.sessions.get(G)?.done;
  await wait(10);
  const part = [...x.guard.aiAnswers][0];
  await x.send({ extendedTextMessage: { text: 'how does encoding help?', contextInfo: { stanzaId: part, participant: BOT, quotedMessage: { conversation: 'Defend...' } } } }, S(2));
  assert.match(x.texts.at(-1).text, /Encoding turns/);
});

test('the daily class runs the syllabus in order, once a day', async () => {
  const x = setup({ settings: { dailyTime: '18:00', syllabus: 'Networking basics; Linux; Nmap' } });
  x.store.setGlobal('timezone', 'UTC');
  await x.guard.runSchedules(new Date('2026-12-01T17:40:00Z'));
  assert.equal(x.texts.length, 0);
  await x.guard.runSchedules(new Date('2026-12-01T17:52:00Z'));
  await x.guard.runSchedules(new Date('2026-12-01T17:55:00Z'));
  assert.equal(x.texts.length, 1, 'one reminder');
  assert.match(x.texts[0].text, /Class in 8 minutes: \*Networking basics\*\. Get ready!/);
  await x.guard.runSchedules(new Date('2026-12-01T18:02:00Z'));
  await x.guard.runSchedules(new Date('2026-12-01T18:03:00Z'));
  assert.equal(x.texts.length, 2);
  assert.match(x.texts[1].text, /Topic: \*Networking basics \(lesson 1 of 3\)\*/);
  x.guard.classroom.end(G);
  await x.guard.runSchedules(new Date('2026-12-02T18:01:00Z'));
  assert.match(x.texts.at(-1).text, /Linux \(lesson 2 of 3\)/);
});

test('class commands are owner-only; reactions never count as a flood', async () => {
  const x = setup();
  await x.send('.teach XSS', S(2));
  assert.equal(x.guard.classroom.active(G), null);
  assert.equal(x.store.strikes(G, [S(2)], 'cmd'), 1);
  for (let i = 0; i < 12; i++) await x.send({ reactionMessage: { key: { id: 'Z' }, text: '👍' } }, S(3));
  assert.deepEqual(x.deletes, []);
});

test('.syllabus and .daily save and explain', async () => {
  const x = setup();
  await x.send('.daily 18:00', OWNER);
  assert.match(x.texts.at(-1).text, /Add topics first/);
  await x.send('.syllabus Networking; Linux; Nmap', OWNER);
  assert.match(x.texts.at(-1).text, /Saved 3 topics/);
  await x.send('.syllabus', OWNER);
  assert.match(x.texts.at(-1).text, /1\. Networking\n2\. Linux\n3\. Nmap/);
  await x.send('.classsize 4', OWNER);
  assert.equal(x.store.settings(G).classMin, 4);
});
