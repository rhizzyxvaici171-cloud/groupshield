'use strict';

/**
 * Noticing that the bot was off. A free host can put it to sleep or restart it
 * at any time, and a sleeping bot cannot say so. When it is back it tells the
 * owner how long it was away and which daily classes did not happen.
 */

const { localClock, toMinutes, zonedToUtc } = require('./when');

const NOTICE_MS = 45 * 60000; // a deploy or a normal restart takes a few minutes
const DAY = 86400000;
const SPARE_MS = 60 * 60000;  // a class up to an hour late still starts by itself

/** daily classes whose time (and the hour after it) passed between two moments */
function missedClasses(store, from, to) {
  const tz = store.state.timezone || 'UTC';
  const out = [];
  for (const jid of Object.keys(store.state.groups)) {
    const s = store.settings(jid);
    if (!s.dailyTime || !s.dailyOn || !s.syllabus.length) continue;
    const start = Math.max(from - SPARE_MS, to - 14 * DAY);
    for (let t = start; t < to + DAY; t += DAY) {
      const day = localClock(tz, new Date(t)).day;
      if (s.dailyUntil && day > s.dailyUntil) break;
      const at = zonedToUtc(`${day}T${s.dailyTime}`, tz);
      const done = (store.state.groups[jid].fired || {}).lesson;
      if (at >= from && at + SPARE_MS < to && done !== day) out.push({ jid, day, at: s.dailyTime });
    }
  }
  return out;
}

/**
 * Outages from before the bot kept a record of them: whole days without a
 * single message in any group, between days that had some.
 */
function silentDays(store, now = Date.now()) {
  const tz = store.state.timezone || 'UTC';
  const known = Object.keys(store.state.days || {}).filter((d) => store.state.days[d].messages).sort();
  const today = localClock(tz, new Date(now)).day;
  const out = [];
  for (let i = 0; i < known.length; i++) {
    const next = known[i + 1] || today;
    const from = zonedToUtc(`${known[i]}T00:00`, tz) + DAY;
    const to = zonedToUtc(`${next}T00:00`, tz);
    if (to - from >= DAY / 2) out.push({ from, to });
  }
  return out;
}

const span = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 120) return `${m} minutes`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
};

/** what to tell the owner after being away, or null when it was short */
function offlineNotice(store, from, to, nameOf = () => 'your group') {
  if (!from || to - from < NOTICE_MS) return null;
  const tz = store.state.timezone || 'UTC';
  const stamp = (ms) => {
    const c = localClock(tz, new Date(ms));
    return `${c.day} ${String(Math.floor(c.minutes / 60)).padStart(2, '0')}:${String(c.minutes % 60).padStart(2, '0')}`;
  };
  const lines = [`⚠️ I was offline for about ${span(to - from)}: from ${stamp(from)} to ${stamp(to)}. Groups were not guarded in that time.`];
  const byGroup = new Map();
  for (const c of missedClasses(store, from, to)) byGroup.set(c.jid, (byGroup.get(c.jid) || 0) + 1);
  for (const [jid, n] of byGroup) {
    lines.push(`${n} daily class${n === 1 ? '' : 'es'} did not happen in ${nameOf(jid)}. No topic was skipped: the next class is *${store.peekTopic(jid)}*. To hold it now, send .teach ${store.peekTopic(jid)} in the group.`);
  }
  lines.push('To stop this happening, open Settings on the dashboard and check "Woken from outside".');
  return lines;
}

/**
 * Visits to /healthz from outside monitors. The bot's own visits and the
 * host's internal checks do not count: neither can wake a sleeping service.
 */
class Visitors {
  constructor() {
    this.times = [];
  }

  seen(headers = {}, now = Date.now()) {
    const agent = String(headers['user-agent'] || '');
    if (/groupshield-keepawake|^render/i.test(agent)) return;
    if (!headers['cf-ray'] && !headers['x-forwarded-for']) return;
    this.times = [...this.times.filter((t) => now - t < DAY), now].slice(-300);
  }

  snapshot(now = Date.now()) {
    const last = this.times[this.times.length - 1] || 0;
    // Render sleeps after 15 minutes, so a useful monitor comes more often.
    const steady = this.times.filter((t) => now - t < 40 * 60000).length >= 2 && now - last < 20 * 60000;
    return { last, steady };
  }
}

module.exports = { missedClasses, offlineNotice, silentDays, Visitors, NOTICE_MS };
