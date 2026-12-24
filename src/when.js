'use strict';

/** Dates and times in the owner's time zone. */

/** local date and minutes since midnight in a time zone */
function localClock(timeZone, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) // 0 = Sunday
  };
}

const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** "2026-12-04T18:00" in a time zone -> ms since epoch (UTC) */
function zonedToUtc(local, timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(String(local || ''));
  if (!m) return NaN;
  const [, y, mo, d, h, mi] = m.map(Number);
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  // Find the zone's offset at that moment; a second pass settles DST edges.
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(guess)).map((x) => [x.type, Number(x.value)]));
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += wanted - shown;
  }
  return guess;
}

/**
 * Reads a time at the start of a text: "2026-12-26 17:00 ...", "today 17:00 ...",
 * "tomorrow 5:30pm ...", "17:00 ..." (the next one) or "in 2h ...".
 * Returns { at, label, rest } or null.
 */
function parseWhen(text, timeZone, now = Date.now()) {
  const t = String(text || '').trim();
  const soon = t.match(/^in\s+(\d{1,4})\s*(m|min|mins|minutes?|h|hrs?|hours?|d|days?)\b\s*([\s\S]*)$/i);
  let at;
  let rest;
  if (soon) {
    at = now + Number(soon[1]) * { m: 60000, h: 3600000, d: 86400000 }[soon[2][0].toLowerCase()];
    rest = soon[3];
  } else {
    const m = t.match(/^(?:(\d{4}-\d{2}-\d{2})|(today|tomorrow))?[T\s]*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b\s*([\s\S]*)$/i);
    if (!m || (!m[4] && !m[5])) return null; // "3 things to know" is not a time
    let h = Number(m[3]);
    if (m[5]) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
    }
    const mi = Number(m[4] || 0);
    if (h > 23 || mi > 59) return null;
    const hhmm = `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
    const day = m[1] || localClock(timeZone, new Date(now + (m[2] && m[2].toLowerCase() === 'tomorrow' ? 86400000 : 0))).day;
    at = zonedToUtc(`${day}T${hhmm}`, timeZone);
    if (!m[1] && !m[2] && at <= now) at += 86400000;
    rest = m[6];
  }
  if (!Number.isFinite(at)) return null;
  const c = localClock(timeZone, new Date(at));
  const label = `${c.day} ${String(Math.floor(c.minutes / 60)).padStart(2, '0')}:${String(c.minutes % 60).padStart(2, '0')}`;
  return { at, label: `${label} (${timeZone})`, rest: rest.trim() };
}

module.exports = { localClock, toMinutes, zonedToUtc, parseWhen };
