'use strict';

const { uniq } = require('./ids');
const { localClock } = require('./when');

const GROUP_DEFAULTS = {
  enabled: true,
  antibug: true,
  antilink: 'invites', // off | invites | all
  antispam: true,
  antiraid: true,
  antitag: true,
  antibot: true,
  antiword: false,
  antifake: false,
  welcome: false,
  goodbye: false,
  ai: false,
  aiTopic: '',
  aiAuto: false,
  studentClasses: true,
  classMin: 3,
  inactivity: false,     // nudge, warn and remove silent members
  inactiveDays: 3,       // days of silence before each step
  nudgeTime: '09:00',    // daily check: nudges and warnings
  removeTime: '16:00',   // warned members who stayed silent are removed
  weeklyChampion: true,  // Sunday: student of the week
  // On/off switches for features that also have times or lists, so turning
  // one off keeps its settings for later.
  dailyOn: true,         // the daily class (needs a time and a syllabus)
  autoSchedule: true,    // daily close/open of the group
  reminders: true,       // "class in 10 minutes"
  anonQuestions: true,   // .anon from a private chat
  pictureQuestions: true, // students may ask about pictures
  studentCommands: true, // .leaderboard, .points, .summary for students
  antiscam: false,       // the AI checks messages that look like a scam
  dailyTime: '',
  dailyUntil: '',        // last day of the daily class (YYYY-MM-DD), '' = no end
  syllabus: [],
  rules: '',
  words: [],
  allowedCodes: '',
  autoClose: '',
  autoOpen: '',
  warnLimit: 3,
  floodCount: 8,
  floodSeconds: 10,
  raidJoins: 10,
  raidSeconds: 60,
  lockMinutes: 10
};

const BOUNDS = {
  warnLimit: [1, 10], floodCount: [4, 50], floodSeconds: [3, 60],
  raidJoins: [3, 100], raidSeconds: [10, 600], lockMinutes: [1, 1440], classMin: [1, 50], inactiveDays: [1, 30]
};

const STRIKE_KINDS = ['rule', 'cmd'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return typeof tz === 'string' && tz.length > 0;
  } catch {
    return false;
  }
}

function cleanWords(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\n]/) : null;
  if (!list) return undefined;
  return [...new Set(list.map((w) => String(w).trim().toLowerCase().normalize('NFKC')).filter((w) => w.length >= 2 && w.length <= 40))].slice(0, 200);
}

function cleanCodes(value) {
  if (typeof value !== 'string') return undefined;
  const codes = [...new Set(value.split(/[\s,]+/).map((c) => c.replace(/[^0-9]/g, '')).filter((c) => c.length >= 1 && c.length <= 4))];
  return codes.slice(0, 30).join(',');
}

/** a cleaned value, or undefined when the setting or value is not allowed */
function cleanSetting(name, value) {
  if (name === 'antilink') return ['off', 'invites', 'all'].includes(value) ? value : undefined;
  if (name === 'rules') return typeof value === 'string' ? value.slice(0, 2000) : undefined;
  if (name === 'aiTopic') return typeof value === 'string' ? value.trim().slice(0, 200) : undefined;
  if (name === 'words') return cleanWords(value);
  if (name === 'allowedCodes') return cleanCodes(value);
  if (name === 'syllabus') {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[;\n]/) : null;
    if (!list) return undefined;
    return list.map((t) => String(t).trim().slice(0, 120)).filter((t) => t.length >= 2).slice(0, 100);
  }
  if (name === 'autoClose' || name === 'autoOpen' || name === 'dailyTime') return value === '' || TIME.test(value) ? value : undefined;
  if (name === 'dailyUntil') return value === '' || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))) ? value : undefined;
  if (name === 'nudgeTime' || name === 'removeTime') return TIME.test(value) ? value : undefined;
  if (Object.hasOwn(BOUNDS, name)) {
    const n = Number(value);
    const [lo, hi] = BOUNDS[name];
    return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
  }
  if (Object.hasOwn(GROUP_DEFAULTS, name)) return typeof value === 'boolean' ? value : undefined;
  return undefined;
}

/** settings that apply to the whole bot */
function cleanGlobal(name, value) {
  if (name === 'access') return ['owner', 'admins'].includes(value) ? value : undefined;
  if (name === 'timezone') return validTimezone(value) ? value : undefined;
  if (name === 'reportTime') return value === '' || TIME.test(value) ? value : undefined;
  // Bot-wide switches. dryRun and blockAttackers start from the hosting settings.
  if (['reportOn', 'learnStyle', 'dryRun', 'blockAttackers', 'allGroups'].includes(name)) return typeof value === 'boolean' ? value : undefined;
  if (name === 'owners') {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : null;
    if (!list) return undefined;
    return [...new Set(list.map((n) => String(n).replace(/[^0-9]/g, '')).filter((n) => n.length >= 7 && n.length <= 15))].slice(0, 20);
  }
  return undefined;
}

class Store {
  constructor(storage) {
    this.storage = storage;
    let saved = {};
    try {
      saved = JSON.parse(storage.get('app:state')) || {};
    } catch {
      /* first run */
    }
    this.state = saved;
    this.state.whitelist ||= [];
    this.state.owners ||= [];
    this.state.access ||= 'owner';
    this.state.timezone ||= 'UTC';
    if (this.state.reportTime === undefined) this.state.reportTime = '21:00'; // owner's evening report
    if (this.state.reportOn === undefined) this.state.reportOn = true;
    if (this.state.learnStyle === undefined) this.state.learnStyle = true;
    this.state.groups ||= {};
    this.state.incidents ||= [];
    this.state.stats ||= { scanned: 0, bugs: 0, deleted: 0, warned: 0, kicked: 0, raids: 0, bots: 0, since: new Date().toISOString() };
  }

  /**
   * Every message counts toward activity, and writing the whole state each
   * time is slow once the bot is in many groups; ordinary changes are written
   * together a few seconds later, important ones at once.
   */
  save(urgent = false) {
    if (!urgent) {
      if (!this.saveTimer) {
        this.saveTimer = setTimeout(() => this.writeNow(), 5000);
        if (this.saveTimer.unref) this.saveTimer.unref();
      }
      return;
    }
    this.writeNow();
    if (this.storage.flushSoon) this.storage.flushSoon();
  }

  // ---- day by day counters, for the dashboard's charts ----
  /** today in the owner's time zone, worked out once a minute */
  today() {
    const minute = Math.floor(Date.now() / 60000);
    if (!this.dayCache || this.dayCache.minute !== minute || this.dayCache.tz !== this.state.timezone) {
      this.dayCache = { minute, tz: this.state.timezone, day: localClock(this.state.timezone || 'UTC').day };
    }
    return this.dayCache.day;
  }

  /** what: 'messages', 'answers' or a counter from stats */
  tally(jid, what, n = 1) {
    const day = this.today();
    for (const box of [this.state, jid ? this._group(jid) : null]) {
      if (!box) continue;
      box.days ||= {};
      const d = (box.days[day] ||= {});
      d[what] = (d[what] || 0) + n;
      const keys = Object.keys(box.days);
      if (keys.length > 30) for (const k of keys.sort().slice(0, keys.length - 30)) delete box.days[k];
    }
  }

  /** the last n days, oldest first: [{ day, messages, answers, ... }] */
  daysOf(jid, n = 14) {
    const box = jid ? this.state.groups[jid] : this.state;
    const days = (box && box.days) || {};
    const end = Date.parse(`${this.today()}T12:00:00Z`);
    return Array.from({ length: n }, (_, i) => {
      const day = new Date(end - (n - 1 - i) * 86400000).toISOString().slice(0, 10);
      return { day, ...days[day] };
    });
  }

  /** write any change still waiting (also before shutting down) */
  writeNow() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.state.savedAt = Date.now(); // so a restart can tell how long the bot was away
    this.storage.set('app:state', JSON.stringify(this.state));
  }

  /** groups where the bot is an admin, from the latest group list */
  setWatched(jids) {
    const list = [...new Set(jids)].sort();
    if (JSON.stringify(list) === JSON.stringify(this.state.watched)) return;
    this.state.watched = list;
    this.save(true);
  }

  _group(jid) {
    const g = (this.state.groups[jid] ||= {});
    g.settings ||= {};
    g.strikes ||= {};
    for (const k of STRIKE_KINDS) g.strikes[k] ||= {};
    g.banned ||= [];
    g.muted ||= {};
    g.activity ||= {};
    g.bots ||= [];
    g.since ||= new Date().toISOString();
    return g;
  }

  settings(jid) {
    const g = this.state.groups[jid];
    return { ...GROUP_DEFAULTS, ...((g && g.settings) || {}) };
  }

  set(jid, name, value) {
    const v = cleanSetting(name, value);
    if (v === undefined) return false;
    const g = this._group(jid);
    g.settings[name] = v;
    if (name === 'syllabus') g.syllabusNext = 0; // a new syllabus starts from topic 1
    this.save(true);
    return true;
  }

  setGlobal(name, value) {
    const v = cleanGlobal(name, value);
    if (v === undefined) return false;
    this.state[name] = v;
    this.save(true);
    return true;
  }

  /** the AI teacher's persona, course notes and the teacher's name */
  setAi(name, value) {
    const max = { persona: 3000, notes: 30000, teacher: 60 }[name];
    if (!max || typeof value !== 'string') return false;
    this.state.ai ||= {};
    this.state.ai[name] = value.trim().slice(0, max);
    if (name === 'notes' && !value.trim()) this.state.ai.notes = '';
    this.save(true);
    return true;
  }

  // ---- AI keys pasted on the dashboard ----
  // Kept apart from the rest of the state so they are never sent to a browser,
  // and encrypted with SESSION_SECRET like the WhatsApp login.
  aiKeys() {
    try {
      return JSON.parse(this.storage.get('app:aikeys')) || {};
    } catch {
      return {};
    }
  }

  setAiKey(slot, provider, key) {
    if (!['primary', 'fallback'].includes(slot) || !['groq', 'gemini', 'openrouter'].includes(provider)) return false;
    const k = typeof key === 'string' ? key.trim() : '';
    if (k && (k.length < 10 || k.length > 300 || /\s/.test(k))) return false;
    const all = this.aiKeys();
    if (k) all[slot] = { provider, key: k };
    else delete all[slot];
    this.storage.set('app:aikeys', JSON.stringify(all));
    if (this.storage.flushSoon) this.storage.flushSoon();
    return true;
  }

  // ---- strikes: separate counters per kind, matched on any id ----
  strike(jid, who, kind = 'rule') {
    const list = this._group(jid).strikes[kind];
    const n = Math.max(0, ...who.map((i) => list[i] || 0)) + 1;
    for (const i of who) list[i] = n;
    this.state.stats.warned++;
    this.tally(null, 'warned');
    this.save(true);
    return n;
  }

  strikes(jid, who, kind = 'rule') {
    const list = this._group(jid).strikes[kind];
    return Math.max(0, ...who.map((i) => list[i] || 0));
  }

  clearStrikes(jid, who, kinds = STRIKE_KINDS) {
    const g = this._group(jid);
    for (const k of kinds) for (const i of who) delete g.strikes[k][i];
    this.save(true);
  }

  // ---- bans ----
  ban(jid, who) {
    const g = this._group(jid);
    g.banned = uniq([...g.banned, ...who]).slice(-1000);
    this.save(true);
  }

  unban(jid, who) {
    const g = this._group(jid);
    const before = g.banned.length;
    g.banned = g.banned.filter((i) => !who.includes(i));
    this.save(true);
    return g.banned.length !== before;
  }

  isBanned(jid, who) {
    const g = this.state.groups[jid];
    return !!g && (g.banned || []).some((i) => who.includes(i));
  }

  // ---- mute: every message deleted until the time passes ----
  mute(jid, who, minutes) {
    const g = this._group(jid);
    const until = Date.now() + minutes * 60000;
    for (const i of who) g.muted[i] = until;
    this.save(true);
  }

  unmute(jid, who) {
    const g = this._group(jid);
    const was = who.some((i) => g.muted[i]);
    for (const i of who) delete g.muted[i];
    this.save(true);
    return was;
  }

  isMuted(jid, who, now = Date.now()) {
    const g = this.state.groups[jid];
    if (!g || !g.muted) return false;
    return who.some((i) => g.muted[i] && g.muted[i] > now);
  }

  // ---- other bots seen in a group ----
  markBot(jid, who) {
    const g = this._group(jid);
    const seen = g.bots.some((i) => who.includes(i));
    g.bots = uniq([...g.bots, ...who]).slice(-200);
    this.save(true);
    return seen;
  }

  isKnownBot(jid, who) {
    const g = this.state.groups[jid];
    return !!g && (g.bots || []).some((i) => who.includes(i));
  }

  // ---- activity ----
  count(jid, id) {
    const g = this._group(jid);
    const a = (g.activity[id] ||= { n: 0, last: 0 });
    a.n++;
    a.last = Date.now();
    this.tally(jid, 'messages');
    this.clearInactive(jid, id);
    const keys = Object.keys(g.activity);
    if (keys.length > 3000) {
      keys.sort((x, y) => g.activity[x].last - g.activity[y].last);
      for (const k of keys.slice(0, 500)) delete g.activity[k];
    }
    this.save();
  }

  /** a sign of life that is not a message (a reaction): resets inactivity, not the message count */
  touch(jid, id) {
    const g = this._group(jid);
    const a = (g.activity[id] ||= { n: 0, last: 0 });
    a.last = Date.now();
    this.clearInactive(jid, id);
    this.save();
  }

  // ---- inactivity: nudged, then warned, then removed ----
  inactiveState(jid) {
    const g = this._group(jid);
    g.inactive ||= {};
    g.joined ||= {};
    return g;
  }

  setInactive(jid, id, entry) {
    this.inactiveState(jid).inactive[id] = entry;
    this.save(true);
  }

  clearInactive(jid, id) {
    const g = this.state.groups[jid];
    if (g && g.inactive && g.inactive[id]) {
      delete g.inactive[id];
      this.save(true);
    }
  }

  joined(jid, id, at = Date.now()) {
    const g = this.inactiveState(jid);
    g.joined[id] = at;
    delete g.inactive[id];
    const keys = Object.keys(g.joined);
    if (keys.length > 3000) for (const k of keys.slice(0, 500)) delete g.joined[k];
    this.save();
  }

  /** when we last saw this member: a message, a reaction, joining, or tracking start */
  lastSeen(jid, id) {
    const g = this._group(jid);
    return Math.max((g.activity[id] || {}).last || 0, (g.joined || {})[id] || 0, Date.parse(g.since) || 0);
  }

  /**
   * The bot was off between two moments, so nobody could be seen. That time
   * must never count as a member's silence. Members already warned could not
   * answer in time either: they go back to 'reminded' and get the full days.
   */
  addOffline(from, to) {
    this.state.offline = [...(this.state.offline || []), { from, to }].slice(-30);
    for (const g of Object.values(this.state.groups)) {
      for (const [id, entry] of Object.entries(g.inactive || {})) {
        if (entry.stage === 'warned') g.inactive[id] = { stage: 'nudged', at: to };
      }
    }
    this.save(true);
  }

  /** how long the bot has been off since a moment */
  offlineSince(since) {
    let total = 0;
    let end = since;
    for (const o of [...(this.state.offline || [])].sort((a, b) => a.from - b.from)) {
      const start = Math.max(o.from, end);
      if (o.to > start) {
        total += o.to - start;
        end = o.to;
      }
    }
    return total;
  }

  // ---- weekly points, for the student of the week ----
  weekly(jid) {
    const g = this._group(jid);
    g.week ||= {};
    return g.week;
  }

  resetWeekly(jid) {
    this._group(jid).week = {};
    this.save(true);
  }

  activity(jid) {
    const g = this._group(jid);
    return { since: g.since, counts: g.activity };
  }

  // ---- owners and trusted people (all groups) ----
  ownerNumbers(extra = []) {
    return [...new Set([...extra, ...this.state.owners])];
  }

  isWhitelisted(who) {
    return this.state.whitelist.some((i) => who.includes(i));
  }

  whitelist(who) {
    this.state.whitelist = uniq([...this.state.whitelist, ...who]);
    this.save(true);
  }

  unwhitelist(who) {
    this.state.whitelist = this.state.whitelist.filter((i) => !who.includes(i));
    this.save(true);
  }

  // ---- lock and schedule ----
  lockUntil(jid, ts) {
    const g = this._group(jid);
    if (ts) g.lockedUntil = ts;
    else delete g.lockedUntil;
    this.save(true);
  }

  expiredLocks(now = Date.now()) {
    return Object.entries(this.state.groups).filter(([, g]) => g.lockedUntil && g.lockedUntil <= now).map(([j]) => j);
  }

  isLocked(jid) {
    const g = this.state.groups[jid];
    return !!(g && g.lockedUntil);
  }

  /** the next topic from the syllabus, moving the pointer on */
  nextTopic(jid) {
    const list = this.settings(jid).syllabus;
    if (!list.length) return null;
    const g = this._group(jid);
    const i = (g.syllabusNext || 0) % list.length;
    g.syllabusNext = i + 1;
    this.save(true);
    return { topic: list[i], number: i + 1, of: list.length };
  }

  // ---- points, attendance and class history ----
  /** add to a student's record: { points, quizzes, correct, classes } */
  addPoints(jid, member, add) {
    const g = this._group(jid);
    g.points ||= {};
    const r = (g.points[member] ||= { points: 0, quizzes: 0, correct: 0, classes: 0 });
    for (const k of Object.keys(r)) r[k] += add[k] || 0;
    if (add.points) {
      g.week ||= {};
      g.week[member] = (g.week[member] || 0) + add.points;
    }
    this.save();
    return r;
  }

  pointsOf(jid, member) {
    const g = this.state.groups[jid];
    return (g && g.points && g.points[member]) || { points: 0, quizzes: 0, correct: 0, classes: 0 };
  }

  leaderboard(jid, n = 10) {
    const g = this.state.groups[jid];
    return Object.entries((g && g.points) || {})
      .filter(([, r]) => r.points > 0)
      .sort((a, b) => b[1].points - a[1].points || b[1].correct - a[1].correct)
      .slice(0, n)
      .map(([member, r]) => ({ member, ...r }));
  }

  resetPoints(jid) {
    this._group(jid).points = {};
    this.save(true);
  }

  logClass(jid, entry) {
    const g = this._group(jid);
    g.classLog = [{ at: Date.now(), ...entry }, ...(g.classLog || [])].slice(0, 50);
    this.save(true);
  }

  classLog(jid) {
    const g = this.state.groups[jid];
    return (g && g.classLog) || [];
  }

  /** the next syllabus topic, without moving on */
  peekTopic(jid) {
    const list = this.settings(jid).syllabus;
    if (!list.length) return null;
    const g = this.state.groups[jid] || {};
    return list[(g.syllabusNext || 0) % list.length];
  }

  markReminded(jid, id) {
    const g = this.state.groups[jid];
    const cls = g && (g.classes || []).find((c) => c.id === id);
    if (cls) {
      cls.reminded = true;
      this.save(true);
    }
  }

  /** today's starting counters, for the owner's evening report */
  daily(day) {
    const d = this.state.daily;
    if (!d || d.day !== day) {
      this.state.daily = { day, base: { ...this.state.stats } };
      this.save();
    }
    return this.state.daily;
  }

  // ---- one-off classes scheduled from the dashboard ----
  scheduledClasses(jid) {
    const g = this.state.groups[jid];
    return ((g && g.classes) || []).slice().sort((a, b) => a.at - b.at);
  }

  /** at: time in ms (UTC); label: the local time as the owner typed it */
  addClass(jid, { topic, at, label, wait = true }) {
    const t = typeof topic === 'string' ? topic.trim() : '';
    if (t.length < 2 || t.length > 120 || !Number.isFinite(at)) return null;
    const g = this._group(jid);
    g.classes ||= [];
    if (g.classes.length >= 30) return null;
    const cls = { id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, topic: t, at, label: String(label || '').slice(0, 40), wait: wait !== false };
    g.classes.push(cls);
    this.save(true);
    return cls;
  }

  removeClass(jid, id) {
    const g = this.state.groups[jid];
    if (!g || !g.classes) return false;
    const before = g.classes.length;
    g.classes = g.classes.filter((c) => c.id !== id);
    this.save(true);
    return g.classes.length !== before;
  }

  // ---- messages to post at a set time ----
  posts(jid) {
    const g = this.state.groups[jid];
    return ((g && g.posts) || []).slice().sort((a, b) => a.at - b.at);
  }

  addPost(jid, { text, at, label, everyone = false }) {
    const t = typeof text === 'string' ? text.trim().slice(0, 2000) : '';
    if (t.length < 2 || !Number.isFinite(at)) return null;
    const g = this._group(jid);
    g.posts ||= [];
    if (g.posts.length >= 30) return null;
    const post = { id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: t, at, label: String(label || '').slice(0, 40), everyone: !!everyone };
    g.posts.push(post);
    this.save(true);
    return post;
  }

  removePost(jid, id) {
    const g = this.state.groups[jid];
    if (!g || !g.posts) return false;
    const before = g.posts.length;
    g.posts = g.posts.filter((p) => p.id !== id);
    this.save(true);
    return g.posts.length !== before;
  }

  // ---- homework: one open task per group ----
  homework(jid) {
    const g = this.state.groups[jid];
    return (g && g.homework) || null;
  }

  setHomework(jid, hw) {
    const g = this._group(jid);
    if (hw) g.homework = { answers: {}, messageId: null, at: Date.now(), ...hw };
    else delete g.homework;
    this.save(true);
    return g.homework || null;
  }

  /** classes whose time has come, across all groups */
  dueClasses(now = Date.now()) {
    const out = [];
    for (const [jid, g] of Object.entries(this.state.groups)) {
      for (const cls of g.classes || []) if (cls.at <= now) out.push({ jid, cls });
    }
    return out;
  }

  /** true once per day per group and event, so a schedule fires only once */
  claimSchedule(jid, what, day) {
    const g = this._group(jid);
    g.fired ||= {};
    if (g.fired[what] === day) return false;
    g.fired[what] = day;
    this.save(true);
    return true;
  }

  // ---- counters and history ----
  bump(name, n = 1) {
    this.state.stats[name] = (this.state.stats[name] || 0) + n;
    this.tally(null, name, n);
    this.save();
  }

  incident(entry) {
    this.state.incidents.unshift({ at: new Date().toISOString(), ...entry });
    this.state.incidents.length = Math.min(this.state.incidents.length, 100);
    this.save();
  }
}

module.exports = { Store, GROUP_DEFAULTS, BOUNDS, cleanSetting, cleanGlobal, validTimezone };
