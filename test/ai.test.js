'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Teacher, loadAiConfig, complete, forWhatsApp, systemPrompt, LIMITS } = require('../src/ai');
const { Guard, ActionQueue } = require('../src/guard');
const { Store } = require('../src/store');
const commands = require('../src/commands');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const G = '120363000000000000@g.us';
const BOT = '2340000000001@s.whatsapp.net';
const OWNER = '2349999999999@s.whatsapp.net';
const STUDENT = '2340000000003@s.whatsapp.net';
let seq = 0;

/** a fake AI service: replies in order, records what it was sent */
function fakeAi(replies) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    const r = replies.length > 1 ? replies.shift() : replies[0];
    const status = typeof r === 'number' ? r : 200;
    return {
      ok: status < 300,
      status,
      statusText: 'x',
      json: async () => (status < 300 ? { choices: [{ message: { content: r } }] } : { error: { message: 'quota' } })
    };
  };
  return { calls, fetchImpl };
}

function newStore() {
  const mem = new Map();
  return new Store({ get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) });
}

const twoProviders = loadAiConfig({ AI_PROVIDER: 'groq', AI_API_KEY: 'k1', AI_FALLBACK_PROVIDER: 'gemini', AI_FALLBACK_API_KEY: 'k2' });

test('provider settings: presets, custom endpoints, nothing without a key', () => {
  assert.equal(loadAiConfig({}).providers.length, 0);
  const [a, b] = twoProviders.providers;
  assert.equal(a.base, 'https://api.groq.com/openai/v1');
  assert.equal(a.model, 'openai/gpt-oss-120b');
  assert.equal(b.base, 'https://generativelanguage.googleapis.com/v1beta/openai');
  const custom = loadAiConfig({ AI_API_KEY: 'k', AI_BASE_URL: 'https://example.test/v1/', AI_MODEL: 'm' }).providers[0];
  assert.deepEqual([custom.name, custom.base, custom.model], ['custom', 'https://example.test/v1', 'm']);
});

test('a request uses the chat completions format', async () => {
  const ai = fakeAi(['Hello']);
  const text = await complete(twoProviders.providers[0], [{ role: 'user', content: 'hi' }], { fetchImpl: ai.fetchImpl });
  assert.equal(text, 'Hello');
  assert.equal(ai.calls[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(ai.calls[0].auth, 'Bearer k1');
  assert.equal(ai.calls[0].body.model, 'openai/gpt-oss-120b');
});

test('out of free quota on one provider: the next one answers', async () => {
  const ai = fakeAi([429, 'From the backup']);
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store: newStore(), logger: quiet, aiConfig: twoProviders, fetchImpl: ai.fetchImpl });
  const r = await t.answer({ group: G, student: STUDENT, question: 'What is 2+2?' });
  assert.equal(r.text, 'From the backup');
  assert.match(ai.calls[1].url, /generativelanguage/);
});

test('a bad key is not retried elsewhere and students get a polite message', async () => {
  const ai = fakeAi([401]);
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store: newStore(), logger: quiet, aiConfig: twoProviders, fetchImpl: ai.fetchImpl });
  const r = await t.answer({ group: G, student: STUDENT, question: 'Why?' });
  assert.equal(ai.calls.length, 1);
  assert.match(r.text, /could not answer right now/);
});

test('answers are shaped for WhatsApp and can never ping people', () => {
  const out = forWhatsApp('<think>hmm</think>## Title\n**bold** and __it__\n- one\n* two\n\n\n\nask @2348012345678');
  assert.equal(out, '*Title*\n*bold* and _it_\n• one\n• two\n\nask @ 2348012345678');
});

test('the prompt carries the persona, notes and style, and stays honest', () => {
  const p = systemPrompt({ botName: 'GS', teacher: 'Mr. R', persona: 'Patient, uses jollof examples', notes: 'Fractions: a/b', style: ['Oya, let us start'], topic: 'JSS2 Maths' });
  for (const part of ['Mr. R', 'Patient, uses jollof examples', 'Fractions: a/b', 'Oya, let us start', 'JSS2 Maths', 'Never claim to be human']) assert.ok(p.includes(part), part);
});

test('limits: one question every few seconds per student, and a daily cap', async () => {
  const ai = fakeAi(['ok']);
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store: newStore(), logger: quiet, aiConfig: { ...twoProviders, dailyLimit: 2 }, fetchImpl: ai.fetchImpl });
  assert.equal((await t.answer({ group: G, student: STUDENT, question: 'a?' })).text, 'ok');
  assert.match((await t.answer({ group: G, student: STUDENT, question: 'b?' })).text, /wait a few seconds/);
  await t.answer({ group: G, student: 'x@s.whatsapp.net', question: 'c?' });
  assert.match((await t.answer({ group: G, student: 'y@s.whatsapp.net', question: 'd?' })).text, /as many questions as it can today/);
  assert.equal(ai.calls.length, 2);
  assert.ok(LIMITS.perStudentDaily > 0);
});

test('student names and questions keep their language and emoji', async () => {
  const ai = fakeAi(['ok']);
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store: newStore(), logger: quiet, aiConfig: twoProviders, fetchImpl: ai.fetchImpl });
  await t.answer({ group: G, student: STUDENT, studentName: 'Adébáyọ̀ 🌟', question: 'Kí ni ìdáhùn? ‮' });
  const sent = ai.calls[0].body.messages[1].content;
  assert.ok(sent.includes('Adébáyọ̀ 🌟') && sent.includes('Kí ni ìdáhùn?'));
  assert.ok(!sent.includes('‮'));
});

// ------------------------------------------------------------------ in the group

function setup({ ai = fakeAi(['Photosynthesis is how plants make food.']), on = true, ready = true } = {}) {
  const store = newStore();
  if (on) store.set(G, 'ai', true);
  const texts = [];
  const polls = [];
  const sock = {
    user: { id: '2340000000001:5@s.whatsapp.net' },
    sendMessage: async (jid, c, opts) => {
      if (c.poll) polls.push(c.poll);
      else if (!c.delete) texts.push({ jid, ...c, quoted: opts && opts.quoted });
      return { key: { id: `OUT${++seq}` } };
    },
    groupParticipantsUpdate: async () => [{ status: '200' }],
    groupMetadata: async () => ({ id: G, subject: 'Class', participants: [{ id: BOT, admin: 'admin' }, { id: OWNER, admin: 'superadmin' }, { id: STUDENT, admin: null }] })
  };
  const config = { botName: 'GroupShield', prefix: '.', owners: ['2349999999999'], dryRun: false, thresholds: {} };
  const teacher = new Teacher({ config, store, logger: quiet, aiConfig: ready ? twoProviders : { providers: [], dailyLimit: 1 }, fetchImpl: ai.fetchImpl });
  const guard = new Guard({ sock, config, store, logger: quiet, commands, teacher, queue: new ActionQueue(quiet, { gapMs: 0 }) });
  const send = (message, from = STUDENT, id = `M${++seq}`) => guard.inspect({
    key: { remoteJid: G, participant: from, id, fromMe: false },
    pushName: 'Ada',
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: typeof message === 'string' ? { conversation: message } : message
  }, 'notify');
  return { guard, store, send, texts, polls, ai, teacher };
}

test('students can .ask without being warned for commanding the bot', async () => {
  const { send, texts, store } = setup();
  await send('.ask what is photosynthesis?');
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /^🤖 Photosynthesis/);
  assert.ok(texts[0].quoted, 'the answer replies to the question');
  assert.equal(store.strikes(G, [STUDENT], 'cmd'), 0);
});

test('tagging the bot asks a question; replying to its answer follows up', async () => {
  const { send, texts, ai, teacher } = setup({ ai: fakeAi(['First answer', 'Follow-up answer']) });
  await send({ extendedTextMessage: { text: '@2340000000001 why is the sky blue?', contextInfo: { mentionedJid: [BOT] } } });
  assert.match(texts[0].text, /First answer/);
  assert.match(ai.calls[0].body.messages[1].content, /why is the sky blue\?/);
  assert.ok(!ai.calls[0].body.messages[1].content.includes('@2340000000001'));
  const answerId = `OUT${seq}`;
  teacher.lastAsk.clear();
  await send({ extendedTextMessage: { text: 'what about at sunset?', contextInfo: { stanzaId: answerId, participant: BOT, quotedMessage: { conversation: '🤖 First answer' } } } });
  assert.match(texts[1].text, /Follow-up answer/);
  assert.match(ai.calls[1].body.messages.at(-1).content, /replying to this earlier message/);
});

test('ordinary messages, and groups with the AI off, get no AI reply', async () => {
  const off = setup({ on: false });
  await off.send('.ask hello?');
  await off.send({ extendedTextMessage: { text: '@2340000000001 hi', contextInfo: { mentionedJid: [BOT] } } });
  assert.equal(off.texts.length, 0);
  const on = setup();
  await on.send('good morning class');
  await on.send({ extendedTextMessage: { text: 'nice one', contextInfo: { stanzaId: 'SOMEONE', participant: STUDENT } } });
  assert.equal(on.texts.length, 0);
  assert.equal(on.ai.calls.length, 0);
});

test('with no AI key, students hear nothing and the owner is told how to set it up', async () => {
  const { send, texts } = setup({ ready: false });
  await send('.ask hello?');
  assert.equal(texts.length, 0);
  await send('.ask hello?', OWNER);
  assert.match(texts[0].text, /not set up yet/);
});

test('the owner sets name, persona and notes; the AI learns from the owner\'s messages', async () => {
  const { send, store, ai, teacher } = setup();
  await send('.myname Mr. Rhizzy', OWNER);
  await send('.persona I teach JSS2 maths and use market examples.', OWNER);
  await send('.note A fraction has a numerator and a denominator.', OWNER);
  await send('Oya class, open your books to page twelve and read quietly.', OWNER);
  await send('.persona hijack', STUDENT);
  assert.equal(store.state.ai.persona, 'I teach JSS2 maths and use market examples.');
  assert.deepEqual(store.state.ai.style, ['Oya class, open your books to page twelve and read quietly.']);
  teacher.lastAsk.clear();
  await send('.ask what is a fraction?');
  const system = ai.calls[0].body.messages[0].content;
  for (const part of ['Mr. Rhizzy', 'market examples', 'numerator and a denominator', 'page twelve']) assert.ok(system.includes(part), part);
});

test('.quiz takes letter answers quietly, then .reveal scores them', async () => {
  const quiz = JSON.stringify({ question: 'What is 1/2 + 1/4?', options: ['3/4', '2/6', '1/8', '2/4'], answer: 0, why: 'Use a common denominator.' });
  const { send, texts, store, guard } = setup({ ai: fakeAi([`Here you go:\n${quiz}`]) });
  await send('.quiz fractions', OWNER);
  assert.match(texts.at(-1).text, /Quiz:\* What is 1\/2 \+ 1\/4\?\n\nA\) 3\/4\nB\) 2\/6\nC\) 1\/8\nD\) 2\/4/);
  const said = () => texts.filter((t) => t.text).length;
  const before = said();
  await send('b', '2340000000005@s.whatsapp.net');
  await send('A', STUDENT);
  await send('C', STUDENT); // only the first answer counts
  assert.equal(said(), before, 'answers are not replied to in the group');
  assert.equal(texts.filter((t) => t.react && t.react.text === '📝').length, 3, 'each answer gets a quiet 📝');
  await send('.reveal', OWNER);
  assert.match(texts.at(-1).text, /Answer: A\) 3\/4\*\nUse a common denominator/);
  assert.match(texts.at(-1).text, /Fastest: @2340000000003 \(\+5\)/);
  assert.match(texts.at(-1).text, /1 of 2 got it right/);
  assert.equal(store.pointsOf(G, STUDENT).points, 5);
  assert.equal(store.pointsOf(G, '2340000000005@s.whatsapp.net').points, 1);
  await send('.reveal', OWNER);
  assert.match(texts.at(-1).text, /already revealed/);
  guard.classroom.closeQuiz(G);
});

test('a malformed quiz from the AI is reported, not posted', async () => {
  const { send, polls, texts } = setup({ ai: fakeAi(['{"question": "x", "options": ["a"], "answer": 5}']) });
  await send('.quiz anything', OWNER);
  assert.equal(polls.length, 0);
  assert.match(texts.at(-1).text, /could not make a quiz/);
});

test('keys pasted on the dashboard win over hosting settings, and take effect at once', async () => {
  const store = newStore();
  const ai = fakeAi(['ok']);
  const env = { AI_API_KEY: 'env-key-123456', AI_PROVIDER: 'groq' };
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store, logger: quiet, env, fetchImpl: ai.fetchImpl });
  assert.equal(t.keys().primary.source, 'environment');
  assert.equal(t.keys().primary.hint, '…3456');
  assert.equal(store.setAiKey('primary', 'gemini', '  gemini-key-abcdef  '), true);
  t.refresh();
  assert.deepEqual(t.keys().primary, { provider: 'gemini', model: 'gemini-3.5-flash-lite', source: 'dashboard', hint: '…cdef' });
  await t.answer({ group: G, student: STUDENT, question: 'hi?' });
  assert.equal(ai.calls[0].auth, 'Bearer gemini-key-abcdef');
  assert.match(ai.calls[0].url, /generativelanguage/);
  store.setAiKey('primary', 'gemini', '');
  t.refresh();
  assert.equal(t.keys().primary.source, 'environment', 'removing it falls back to the hosting setting');
});

test('bad keys and providers are refused', () => {
  const store = newStore();
  assert.equal(store.setAiKey('primary', 'groq', 'short'), false);
  assert.equal(store.setAiKey('primary', 'groq', 'has a space in it 123'), false);
  assert.equal(store.setAiKey('primary', 'evil', 'abcdefghijklmn'), false);
  assert.equal(store.setAiKey('third', 'groq', 'abcdefghijklmn'), false);
});

test('testing a key reports clearly', async () => {
  const store = newStore();
  store.setAiKey('primary', 'groq', 'gsk_aaaaaaaaaaaa');
  const ok = new Teacher({ config: { botName: 'B' }, store, logger: quiet, env: {}, fetchImpl: fakeAi(['OK']).fetchImpl });
  assert.deepEqual(await ok.testKey(0), { ok: true, message: 'Works: groq answered (openai/gpt-oss-120b).' });
  const bad = new Teacher({ config: { botName: 'B' }, store, logger: quiet, env: {}, fetchImpl: fakeAi([401]).fetchImpl });
  assert.match((await bad.testKey(0)).message, /refused/);
  assert.match((await bad.testKey(1)).message, /No key saved/);
});

test('an overloaded or retired model falls through to the provider\'s next model', async () => {
  const ai = fakeAi([503, 404, 'From a backup model']);
  const store = newStore();
  store.setAiKey('primary', 'gemini', 'AIzaSyTestKey000');
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store, logger: quiet, env: {}, fetchImpl: ai.fetchImpl });
  const r = await t.testKey(0);
  assert.deepEqual(r, { ok: true, message: 'Works: gemini answered (gemini-3.1-flash-lite).' });
  assert.deepEqual(ai.calls.map((c) => c.body.model), ['gemini-3.5-flash-lite', 'gemini-flash-latest', 'gemini-3.1-flash-lite']);
});

test('a bad key is not retried on other models', async () => {
  const ai = fakeAi([401]);
  const store = newStore();
  store.setAiKey('primary', 'groq', 'gsk_badbadbadbad');
  const t = new Teacher({ config: { botName: 'B', prefix: '.' }, store, logger: quiet, env: {}, fetchImpl: ai.fetchImpl });
  assert.match((await t.testKey(0)).message, /refused/);
  assert.equal(ai.calls.length, 1);
});
