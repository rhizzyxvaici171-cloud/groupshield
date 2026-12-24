'use strict';

/**
 * What the teacher remembers about each student in a group: the name they use,
 * how far along they are, what they have, and which topics they get right or
 * wrong. It is built from quiz answers and from a hidden line the AI adds to
 * its own answers, and it is used to pitch the next answer at that student.
 *
 * Kept small on purpose, never holds messages, and a student can see it with
 * .progress and erase it with .forgetme.
 */

const LEVELS = ['beginner', 'growing', 'confident'];
const MAX = { students: 400, topics: 30, facts: 5, factChars: 90 };

// A fact is about learning. Anything that looks like contact details or a secret is dropped.
const PRIVATE = /\d{6,}|@|https?:|pass\s?word|passcode|\bpin\b|\botp\b|\bbvn\b|\bnin\b|address|account number|girlfriend|boyfriend|religio|pregnan|\bhiv\b|sick|illness/i;

const plain = (s, max) => String(s || '').replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF<>{}]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** the topic without lesson numbers, brackets and explanations: "Ports: doors (lesson 3 of 9)" -> "Ports" */
function topicLabel(raw) {
  return plain(raw, 200).replace(/^revision:\s*/i, '').replace(/\([^)]*\)/g, '').split(/[:,;]/)[0].trim().slice(0, 50);
}
/** the same topic written in any case is one topic */
const topicName = (raw) => topicLabel(raw).toLowerCase();

function record(store, jid, member, create = false) {
  const g = create ? store._group(jid) : store.state.groups[jid];
  if (!g) return null;
  if (create) {
    g.students ||= {};
    if (!g.students[member]) {
      const keys = Object.keys(g.students);
      if (keys.length >= MAX.students) {
        keys.sort((a, b) => (g.students[a].at || 0) - (g.students[b].at || 0));
        for (const k of keys.slice(0, 50)) delete g.students[k];
      }
      g.students[member] = { name: '', level: '', topics: {}, facts: [], asked: 0, at: Date.now() };
    }
  }
  return (g.students && g.students[member]) || null;
}

function topic(rec, raw) {
  const name = topicName(raw);
  if (name.length < 2) return null;
  if (!rec.topics[name]) {
    const keys = Object.keys(rec.topics);
    if (keys.length >= MAX.topics) delete rec.topics[keys.sort((a, b) => rec.topics[a].at - rec.topics[b].at)[0]];
    rec.topics[name] = { label: topicLabel(raw), right: 0, wrong: 0, stuck: 0, at: 0 };
  }
  rec.topics[name].at = Date.now();
  return rec.topics[name];
}

/** the display name from WhatsApp; only for students already remembered, or when creating is worth it */
function noteName(store, jid, member, name) {
  const n = plain(name, 40);
  if (!n) return;
  const rec = record(store, jid, member, true);
  if (rec.name === n) return;
  rec.name = n;
  store.save();
}

/** the AI's own note after an answer: { topic, level, stuck, fact } */
function learn(store, jid, member, note) {
  if (!note || typeof note !== 'object') return;
  const rec = record(store, jid, member, true);
  rec.asked++;
  rec.at = Date.now();
  if (LEVELS.includes(note.level)) rec.level = note.level;
  if (typeof note.topic === 'string') {
    const t = topic(rec, note.topic);
    if (t && note.stuck === true) t.stuck = Math.min(9, t.stuck + 1);
    else if (t && note.stuck === false) t.stuck = Math.max(0, t.stuck - 1);
  }
  const fact = typeof note.fact === 'string' ? plain(note.fact, MAX.factChars) : '';
  if (fact.length > 4 && !PRIVATE.test(fact) && !rec.facts.some((f) => f.toLowerCase() === fact.toLowerCase())) {
    rec.facts = [...rec.facts, fact].slice(-MAX.facts);
  }
  store.save();
}

function quizResult(store, jid, member, subject, right) {
  const rec = record(store, jid, member, true);
  const t = topic(rec, subject);
  if (t) t[right ? 'right' : 'wrong']++;
  rec.at = Date.now();
  store.save();
}

/** how shaky a topic is: above 0 needs another look */
const shaky = (t) => t.wrong * 1.5 + t.stuck - t.right;

function weakTopics(rec, n = 3) {
  return Object.entries((rec && rec.topics) || {}).filter(([, t]) => shaky(t) > 0).sort((a, b) => shaky(b[1]) - shaky(a[1])).slice(0, n).map(([k, t]) => t.label || k);
}

function strongTopics(rec, n = 3) {
  return Object.entries((rec && rec.topics) || {}).filter(([, t]) => t.right > 0 && shaky(t) <= 0).sort((a, b) => b[1].right - a[1].right).slice(0, n).map(([k, t]) => t.label || k);
}

/** for the AI, in one short paragraph; '' when nothing useful is known */
function describe(rec) {
  if (!rec) return '';
  const bits = [];
  if (rec.level) bits.push(`level: ${rec.level}`);
  if (rec.facts.length) bits.push(`about them: ${rec.facts.join('; ')}`);
  const weak = weakTopics(rec);
  const strong = strongTopics(rec);
  if (weak.length) bits.push(`struggles with: ${weak.join(', ')}`);
  if (strong.length) bits.push(`already understands: ${strong.join(', ')}`);
  return bits.join('. ');
}

/** topics the whole group finds hard, most shared first: [{ topic, students, right, wrong }] */
function groupTopics(store, jid) {
  const g = store.state.groups[jid];
  const all = new Map();
  for (const rec of Object.values((g && g.students) || {})) {
    for (const [name, t] of Object.entries(rec.topics || {})) {
      const e = all.get(name) || { topic: t.label || name, students: 0, weak: 0, right: 0, wrong: 0, score: 0 };
      e.students++;
      e.right += t.right;
      e.wrong += t.wrong;
      e.score += Math.max(0, shaky(t));
      if (shaky(t) > 0) e.weak++;
      all.set(name, e);
    }
  }
  return [...all.values()].sort((a, b) => b.score - a.score || b.students - a.students);
}

function forget(store, jid, member) {
  const g = store.state.groups[jid];
  if (!g || !g.students || !g.students[member]) return false;
  delete g.students[member];
  store.save(true);
  return true;
}

/**
 * The AI ends an answer with <<memory {...}>>. Students must never see it, so
 * it is removed even when it is cut off or badly formed.
 */
function splitMemory(raw) {
  const text = String(raw || '');
  const i = text.search(/<<\s*memory/i);
  if (i < 0) return { text, note: null };
  let note = null;
  const m = text.slice(i).match(/\{[\s\S]*?\}/);
  if (m) {
    try {
      note = JSON.parse(m[0]);
    } catch {
      /* a broken note is only a missed chance to remember */
    }
  }
  return { text: text.slice(0, i).trim(), note };
}

module.exports = { record, noteName, learn, quizResult, weakTopics, strongTopics, describe, groupTopics, forget, splitMemory, topicName, topicLabel, LEVELS };
