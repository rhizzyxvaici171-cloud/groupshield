'use strict';

/**
 * Finds the parts of the course notes that matter for a question.
 *
 * Free AI plans count every word sent, so sending 30,000 characters of notes
 * with "what is DNS?" burns the day's allowance in a few dozen questions and
 * buries the useful paragraph. Notes are cut into sections, scored against the
 * question, and only the best ones are sent.
 */

const STOP = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so ' +
  'some that the their them then there these they this to us was we what when where which who why will with you your please pls about explain ' +
  'tell teach mean means want need know get use using abeg').split(' '));

/** words worth comparing: lower case, no filler, plurals folded together */
function terms(text) {
  const found = String(text || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+(?:[-.][\p{L}\p{N}]+)*/gu) || [];
  return found
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

const HEADING = /^\s*(?:#{1,6}\s+(.+?)|={2,}\s*(.+?)\s*={2,})\s*$/;

/** notes as [{ heading, text }], each small enough to send on its own */
function sections(notes, size = 700) {
  const out = [];
  let heading = '';
  let buf = [];
  let length = 0;
  const push = () => {
    const text = buf.join('\n').trim();
    if (text) out.push({ heading, text });
    buf = [];
    length = 0;
  };
  for (const line of String(notes || '').split(/\r?\n/)) {
    const h = line.match(HEADING);
    if (h) {
      push();
      heading = (h[1] || h[2]).trim();
      continue;
    }
    // Never cut a numbered list of steps in the middle: half an install guide is worse than none.
    const step = /^\s*(?:\d+[.)]|[-*•])\s/.test(line);
    if (length && !step && (length + line.length > size || !line.trim())) push();
    buf.push(line);
    length += line.length + 1;
  }
  push();
  return out;
}

/**
 * The notes to send for a question: everything when they are short, otherwise
 * the opening section, the best matches (in their original order) and a list
 * of what else the notes cover.
 */
function pickNotes(notes, query, max = 4500) {
  const all = String(notes || '').trim();
  if (all.length <= max) return all;
  const parts = sections(all);
  const wanted = new Set(terms(query));
  const docs = parts.map((p) => ({ body: terms(p.text), head: new Set(terms(p.heading)) }));
  const seenIn = new Map();
  for (const d of docs) for (const w of new Set([...d.body, ...d.head])) seenIn.set(w, (seenIn.get(w) || 0) + 1);

  const scored = parts.map((p, i) => {
    let score = 0;
    for (const w of wanted) {
      const n = docs[i].body.filter((x) => x === w).length;
      const rare = Math.log(1 + parts.length / (seenIn.get(w) || parts.length));
      if (n) score += rare * ((n * 2.2) / (n + 1.2));
      if (docs[i].head.has(w)) score += rare * 0.8;
    }
    // A definition ("DNS: the internet's...") beats a passing mention.
    const lead = terms(p.text.split(/[:=]/)[0].slice(0, 60));
    if (lead.length <= 6 && lead.some((w) => wanted.has(w))) score *= 1.5;
    return { i, score };
  });

  const outline = [...new Set(parts.map((p) => p.heading).filter(Boolean))];
  const tail = outline.length ? `\n\n(The full notes also cover: ${outline.join('; ').slice(0, 500)})` : '';
  let room = max - tail.length;
  const keep = new Set();
  const add = (i) => {
    const cost = parts[i].text.length + parts[i].heading.length + 8;
    if (keep.has(i) || cost > room) return;
    keep.add(i);
    room -= cost;
  };
  add(0); // the introduction says what the course is and who it is for
  for (const { i, score } of scored.sort((a, b) => b.score - a.score || a.i - b.i)) if (score > 0) add(i);

  let last = '';
  const text = [...keep].sort((a, b) => a - b).map((i) => {
    const p = parts[i];
    const head = p.heading && p.heading !== last ? `== ${p.heading} ==\n` : '';
    last = p.heading;
    return head + p.text;
  }).join('\n\n');
  return text + tail;
}

module.exports = { pickNotes, sections, terms };
