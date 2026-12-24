'use strict';

const { analyzeMessage, worse, printable } = require('./detector');
const { mergeThresholds, DEFAULT_THRESHOLDS } = require('./thresholds');
const ids = require('./ids');
const policy = require('./policy');
const { BotWatch, looksLikeCommand, findWord } = require('./botwatch');
const { Classroom, teachRequest } = require('./classroom');
const { morningCheck, removeWarned, DAY } = require('./inactivity');
const { localClock, toMinutes, zonedToUtc } = require('./when');
const { Brain } = require('./brain');
const memory = require('./memory');

const RANK = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
const FRESH_SECONDS = 120;

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error('timeout')), ms);
    })
  ]).finally(() => clearTimeout(t));
}

/** Runs WhatsApp actions one at a time so a burst cannot trip rate limits. */
class ActionQueue {
  constructor(logger, { gapMs = 250, max = 500 } = {}) {
    this.logger = logger;
    this.gapMs = gapMs;
    this.max = max;
    this.size = 0;
    this.chain = Promise.resolve();
  }

  run(name, fn) {
    if (this.size >= this.max) {
      this.logger.warn({ name }, 'action dropped, queue is full');
      return Promise.resolve(false);
    }
    this.size++;
    const task = this.chain.then(async () => {
      try {
        await withTimeout(Promise.resolve().then(fn), 15000);
        return true;
      } catch (e) {
        this.logger.warn({ name, error: e.message }, 'action failed');
        return false;
      } finally {
        this.size--;
        if (this.gapMs) await new Promise((r) => setTimeout(r, this.gapMs));
      }
    });
    this.chain = task;
    return task;
  }
}

const LATE_LIMIT_MS = 60 * 60000; // a class missed by more than an hour is skipped, not started late

class Guard {
  constructor({ sock, config, store, logger, commands, queue, teacher, metaCache, sent, health, downloadMedia }) {
    this.teacher = teacher || null;
    this.sent = sent || null;           // the bot's messages, kept for resends
    this.health = health || null;
    this.downloadMedia = downloadMedia || null;
    this.aiAnswers = new Set(); // ids of the AI's own answers, for follow-up replies
    this.quizzes = new Map(); // group -> last quiz, for .reveal
    this.classroom = new Classroom({ guard: this, timing: config.classTiming });
    this.brain = new Brain({ guard: this }); // the owner's plain words
    this.sock = sock;
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.commands = commands;
    this.queue = queue || new ActionQueue(logger);
    this.thresholds = mergeThresholds(DEFAULT_THRESHOLDS, config.thresholds || {});
    this.flood = new policy.FloodTracker();
    this.joins = new policy.RateWindow();
    this.attacks = new policy.RateWindow();
    this.repeat = new policy.RateWindow();
    this.bots = new BotWatch();
    // Shared with WhatsApp's library (cachedGroupMetadata) and kept across reconnects.
    this.metaCache = metaCache || new Map();
    this.sentIds = new Set();
    this.handled = new Set();
    this.lastAlert = 0;
    this.lastRefusal = new Map();
    this.startedAt = Date.now();
  }

  // ------------------------------------------------------------- helpers

  async meta(groupJid, fresh = false) {
    const hit = this.metaCache.get(groupJid);
    if (hit && !fresh && Date.now() - hit.at < 5 * 60000) return hit.meta;
    try {
      const meta = await withTimeout(this.sock.groupMetadata(groupJid), 10000);
      this.metaCache.set(groupJid, { at: Date.now(), meta });
      return meta;
    } catch (e) {
      this.logger.warn({ groupJid, error: e.message }, 'could not read group info');
      return hit ? hit.meta : null;
    }
  }

  ownerNumbers() {
    return this.store.ownerNumbers(this.config.owners);
  }

  /** the linked account itself, OWNER_NUMBERS, and owners added later */
  isOwner(senderIds, fromMe = false) {
    if (fromMe || ids.overlaps(senderIds, ids.selfIds(this.sock))) return true;
    const phone = ids.phoneOf(senderIds);
    return !!phone && this.ownerNumbers().includes(phone);
  }

  async send(jid, text, extra = {}) {
    if (this.config.dryRun && extra.moderation) return true;
    const { moderation, quoted, onSent, ...rest } = extra;
    return this.sendContent(jid, { text, ...rest }, quoted, onSent);
  }

  async sendContent(jid, content, quoted, onSent) {
    const ok = await this.queue.run('send', async () => {
      const m = await this.sock.sendMessage(jid, content, quoted ? { quoted } : {});
      if (m && m.key && m.key.id) {
        if (onSent) onSent(m.key.id);
        if (this.sent && m.message) this.sent.add(m.key.id, m.message);
        this.sentIds.add(m.key.id);
        if (this.sentIds.size > 500) this.sentIds.delete(this.sentIds.values().next().value);
      }
    });
    if (this.health) this.health.sent(ok);
    return ok;
  }

  /** private alert to the owner(s); at most one every 10 seconds */
  async alert(lines, { force = false } = {}) {
    if (!force && Date.now() - this.lastAlert < 10000) return;
    if (!force) this.lastAlert = Date.now();
    const self = ids.selfIds(this.sock).find((i) => i.endsWith('@s.whatsapp.net'));
    const owners = this.ownerNumbers();
    const targets = owners.length ? owners.map((n) => `${n}@s.whatsapp.net`) : [self];
    for (const t of targets.filter(Boolean)) await this.send(t, lines.join('\n'));
  }

  async deleteForEveryone(groupJid, key) {
    if (this.config.dryRun) return false;
    const ok = await this.queue.run('delete', () => this.sock.sendMessage(groupJid, { delete: key }));
    if (ok) this.store.bump('deleted');
    return ok;
  }

  /** removes ONE message from the linked account's own chat */
  async deleteForMe(msg) {
    if (this.config.dryRun) return false;
    const { remoteJid, id, fromMe } = msg.key;
    return this.queue.run('deleteForMe', () => this.sock.chatModify({
      deleteForMe: {
        deleteMedia: true,
        key: { remoteJid, id, fromMe: !!fromMe },
        timestamp: Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
      }
    }, remoteJid));
  }

  async kick(groupJid, participant) {
    if (this.config.dryRun) return false;
    const ok = await this.queue.run('kick', async () => {
      const res = await this.sock.groupParticipantsUpdate(groupJid, [participant], 'remove');
      const status = Array.isArray(res) && res[0] && res[0].status;
      if (status && String(status) !== '200') throw new Error(`WhatsApp answered ${status}`);
    });
    if (ok) this.store.bump('kicked');
    return ok;
  }

  member(meta, who) {
    const m = ids.findParticipant(meta, who);
    return {
      jid: m ? ids.normalize(m.id) : who[0],
      all: m ? ids.uniq([...who, ...ids.participantIds(m)]) : who,
      admin: !!m && (m.admin === 'admin' || m.admin === 'superadmin')
    };
  }

  /**
   * Warn, and remove at the limit. Admins and owners are told off but never
   * removed: taking an admin out of a group is a decision for the owner.
   * kind 'rule' (links, spam, words...) and 'cmd' (commanding bots) count separately.
   */
  async punish(groupJid, who, reason, meta, kind = 'rule') {
    const s = this.store.settings(groupJid);
    const t = this.member(meta, who);
    const tag = `@${t.jid.split('@')[0]}`;
    if (this.config.dryRun) return 'dry-run';
    if (t.admin || this.isOwner(t.all)) {
      await this.send(groupJid, `⚠️ ${tag} ${reason}.`, { mentions: [t.jid], moderation: true });
      return 'told off (admin)';
    }
    const n = this.store.strike(groupJid, t.all, kind);
    if (n >= s.warnLimit) {
      if (await this.kick(groupJid, t.jid)) {
        this.store.clearStrikes(groupJid, t.all, [kind]);
        await this.send(groupJid, `👢 ${tag} was removed after ${s.warnLimit} warnings: ${reason}.`, { mentions: [t.jid], moderation: true });
        return 'removed';
      }
    }
    await this.send(groupJid, `⚠️ ${tag} warning ${Math.min(n, s.warnLimit)}/${s.warnLimit}: ${reason}.`, { mentions: [t.jid], moderation: true });
    return `warned ${n}/${s.warnLimit}`;
  }

  async lockdown(groupJid, reason) {
    if (this.store.isLocked(groupJid)) return;
    const s = this.store.settings(groupJid);
    const meta = await this.meta(groupJid);
    this.store.incident({ type: 'raid', group: groupJid, name: meta && printable(meta.subject), who: '-', detail: reason, action: this.config.dryRun ? 'dry-run' : 'lockdown' });
    if (this.config.dryRun || !ids.isBotAdmin(this.sock, meta)) {
      await this.alert([`🚨 Possible attack on your group: ${reason}.`, 'I could not lock it. Make me an admin.']);
      return;
    }
    // Already admins-only by choice: leave it that way, do not reopen later.
    if (meta.announce) return;
    this.store.lockUntil(groupJid, Date.now() + s.lockMinutes * 60000);
    const ok = await this.queue.run('lock', () => this.sock.groupSettingUpdate(groupJid, 'announcement'));
    if (!ok) {
      this.store.lockUntil(groupJid, 0);
      return;
    }
    this.store.bump('raids');
    await this.send(groupJid, `🔒 Group locked for ${s.lockMinutes} minutes: ${reason}.`);
    await this.alert([`🚨 *${this.config.botName}* locked a group`, reason]);
  }

  async unlock(groupJid) {
    const ok = await this.queue.run('unlock', () => this.sock.groupSettingUpdate(groupJid, 'not_announcement'));
    if (ok) this.store.lockUntil(groupJid, 0);
    return ok;
  }

  async releaseExpiredLocks() {
    for (const jid of this.store.expiredLocks()) {
      if (await this.unlock(jid)) await this.send(jid, '🔓 Lockdown over. The group is open again.');
      // Try again later instead of hammering a group we lost admin rights in.
      else this.store.lockUntil(jid, Date.now() + 5 * 60000);
    }
  }

  /** opens and closes groups at the times set with .autoopen / .autoclose */
  async runSchedules(now = new Date()) {
    const clock = localClock(this.store.state.timezone || 'UTC', now);
    for (const jid of Object.keys(this.store.state.groups)) {
      const s = this.store.settings(jid);
      for (const [what, setting, text] of [
        ['close', 'announcement', '🌙 The group is now closed. Only admins can send messages.'],
        ['open', 'not_announcement', '☀️ The group is open again.']
      ]) {
        const at = what === 'close' ? s.autoClose : s.autoOpen;
        if (!at || !s.autoSchedule) continue;
        // Fire within 10 minutes of the set time, once a day, even after a restart.
        const late = clock.minutes - toMinutes(at);
        if (late < 0 || late > 10 || !this.store.claimSchedule(jid, what, clock.day)) continue;
        if (await this.queue.run(`auto${what}`, () => this.sock.groupSettingUpdate(jid, setting))) await this.send(jid, text);
      }
      // Inactive members: the morning check, then removals at the set time.
      if (s.inactivity && s.enabled) {
        const lateCheck = clock.minutes - toMinutes(s.nudgeTime);
        if (lateCheck >= 0 && lateCheck <= 60 && this.store.claimSchedule(jid, 'inactivity', clock.day)) {
          let removeAt = zonedToUtc(`${clock.day}T${s.removeTime}`, this.store.state.timezone || 'UTC');
          if (removeAt <= now.getTime()) removeAt += DAY; // removal time already passed today: tomorrow
          await morningCheck(this, jid, { now: now.getTime(), removeAt });
        }
        const lateRemove = clock.minutes - toMinutes(s.removeTime);
        if (lateRemove >= 0 && lateRemove <= 60 && this.store.claimSchedule(jid, 'inactivityRemove', clock.day)) {
          await removeWarned(this, jid, { now: now.getTime() });
        }
      }
      // Sunday evening: the student of the week.
      if (s.weeklyChampion && clock.weekday === 0) {
        const late = clock.minutes - 18 * 60;
        if (late >= 0 && late <= 60 && this.store.claimSchedule(jid, 'weekly', clock.day)) await this.studentOfTheWeek(jid);
      }
      // 10 minutes before the daily class, a heads-up so people come online.
      const dailyRuns = s.dailyTime && s.dailyOn && s.syllabus.length && (!s.dailyUntil || clock.day <= s.dailyUntil);
      if (dailyRuns && s.reminders) {
        const until = toMinutes(s.dailyTime) - clock.minutes;
        if (until > 0 && until <= 10 && this.store.claimSchedule(jid, 'remind', clock.day)) {
          await this.send(jid, `⏰ Class in ${until} minute${until === 1 ? '' : 's'}: *${this.store.peekTopic(jid)}*. Get ready!`);
        }
      }
      // The daily class: the next topic from the syllabus, at the set time.
      // Up to an hour late still counts, in case the host was restarting.
      if (dailyRuns && !this.classroom.active(jid)) {
        const late = clock.minutes - toMinutes(s.dailyTime);
        if (late >= 0 && late <= 60 && this.store.claimSchedule(jid, 'lesson', clock.day)) {
          const next = this.store.nextTopic(jid);
          if (next) await this.startClass(jid, `${next.topic} (lesson ${next.number} of ${next.of})`, { by: 'daily' });
        }
      }
    }

    // One-off classes scheduled on the dashboard: a reminder 10 minutes before...
    const nowMs = now.getTime();
    for (const jid of Object.keys(this.store.state.groups)) {
      for (const cls of this.store.scheduledClasses(jid)) {
        const until = Math.round((cls.at - nowMs) / 60000);
        if (!cls.reminded && until > 0 && until <= 10 && this.store.settings(jid).reminders) {
          this.store.markReminded(jid, cls.id);
          await this.send(jid, `⏰ Class in ${until} minute${until === 1 ? '' : 's'}: *${cls.topic}*. Get ready!`);
        }
      }
    }
    // ...messages the owner asked to post at a set time, and homework that is due...
    for (const jid of Object.keys(this.store.state.groups)) {
      for (const post of this.store.posts(jid).filter((p) => p.at <= nowMs)) {
        this.store.removePost(jid, post.id);
        if (nowMs - post.at > LATE_LIMIT_MS) {
          await this.alert([`⏰ The message set for ${post.label} was not posted because the bot was offline: "${post.text.slice(0, 200)}"`]);
          continue;
        }
        const meta = post.everyone ? await this.meta(jid) : null;
        await this.send(jid, post.text, meta ? { mentions: meta.participants.map((p) => ids.normalize(p.id)) } : {});
      }
      const hw = this.store.homework(jid);
      if (hw && hw.due && hw.due <= nowMs) await this.classroom.closeHomework(jid);
    }
    // ...the owner's evening report...
    this.store.daily(clock.day);
    const rt = this.store.state.reportTime;
    if (rt && this.store.state.reportOn !== false && this.store.state.lastReportDay !== clock.day) {
      const late = clock.minutes - toMinutes(rt);
      if (late >= 0 && late <= 60) {
        this.store.state.lastReportDay = clock.day;
        this.store.save(true);
        await this.alert(this.report(clock.day), { force: true });
      }
    }
    // ...and the class itself.
    for (const { jid, cls } of this.store.dueClasses(nowMs)) {
      if (nowMs - cls.at > LATE_LIMIT_MS) {
        this.store.removeClass(jid, cls.id);
        this.store.incident({ type: 'class', group: jid, name: '', who: '-', detail: `class "${cls.topic}" (${cls.label}) was missed`, action: 'skipped' });
        await this.alert([`⏰ The class "${cls.topic}" set for ${cls.label} was missed because the bot was offline.`]);
        continue;
      }
      if (this.classroom.active(jid)) continue; // try again when the current class ends
      this.store.removeClass(jid, cls.id);
      await this.startClass(jid, cls.topic, { by: 'scheduled', wait: cls.wait });
    }
  }

  /** Sunday: announce the week's top scorer, then start a new week */
  async studentOfTheWeek(jid) {
    const week = Object.entries(this.store.weekly(jid)).filter(([, p]) => p > 0).sort((a, b) => b[1] - a[1]);
    if (!week.length) return null;
    const [first, ...rest] = week;
    const tag = (j) => `@${j.split('@')[0]}`;
    const lines = [
      '🏆 *Student of the week*',
      `\n${tag(first[0])} with *${first[1]} points* this week! 🎉`,
      rest.length ? `\nRunners-up: ${rest.slice(0, 2).map(([m, p], i) => `${['🥈', '🥉'][i]} ${tag(m)} (${p})`).join('  ')}` : '',
      '\nA new week starts now. Join classes and answer quizzes to win next Sunday!'
    ].filter(Boolean);
    await this.send(jid, lines.join('\n'), { mentions: week.slice(0, 3).map(([m]) => m) });
    this.store.resetWeekly(jid);
    return first[0];
  }

  /** the owner's evening report, as lines of text */
  report(day) {
    const st = this.store.state.stats;
    const base = (this.store.state.daily && this.store.state.daily.base) || {};
    const d = (k) => Math.max(0, (st[k] || 0) - (base[k] || 0));
    const since = Date.now() - 24 * 3600000;
    const name = (jid) => printable(((this.metaCache.get(jid) || {}).meta || {}).subject || 'a group');
    const lines = [`📊 *${this.config.botName} daily report* (${day})`, ''];
    const classes = [];
    const tops = [];
    for (const jid of Object.keys(this.store.state.groups)) {
      for (const c of this.store.classLog(jid).filter((x) => x.at >= since)) classes.push(`• ${c.topic}: ${c.attendees.length} present (${name(jid)})`);
      const top = this.store.leaderboard(jid, 3);
      if (top.length) tops.push(`${name(jid)}: ${top.map((r, i) => `${['🥇', '🥈', '🥉'][i]} +${r.member.split('@')[0]} ${r.points}`).join('  ')}`);
    }
    lines.push(`📘 Classes today: ${classes.length}`, ...classes);
    if (this.teacher && this.teacher.ready) lines.push(`🤖 AI answers today: ${this.teacher.status().today} of ${this.teacher.status().dailyLimit}`);
    if (tops.length) lines.push('', '🏆 Top students', ...tops);
    lines.push('', `🛡️ Protection today: ${d('bugs')} bugs, ${d('bots')} bot replies, ${d('deleted')} deleted, ${d('warned')} warnings, ${d('kicked')} removed`);
    if (this.health) {
      const h = this.health.snapshot();
      const hours = h.connectedAt ? Math.floor((Date.now() - h.connectedAt) / 3600000) : 0;
      lines.push(`💚 Connected for ${hours}h, ${h.reconnects} reconnect${h.reconnects === 1 ? '' : 's'} since start${h.decryptFailsHour ? `, ${h.decryptFailsHour} unreadable messages in the last hour` : ''}`);
    }
    return lines;
  }

  /**
   * Start a class the way the owner set it up: the AI teacher and auto-answer
   * are switched on for the group first, so students can ask during the class.
   */
  async startClass(jid, topic, { by = 'owner', wait = true, quoted } = {}) {
    if (!this.teacher || !this.teacher.ready) {
      await this.alert([`⚠️ The class "${topic}" could not start: the AI teacher has no key. Add one on the dashboard.`]);
      return { error: 'The AI teacher has no key yet. Add one on the dashboard.' };
    }
    const s = this.store.settings(jid);
    if (!s.ai) this.store.set(jid, 'ai', true);
    if (!s.aiAuto) this.store.set(jid, 'aiAuto', true);
    const r = await this.classroom.announce(jid, topic, { by, quoted });
    if (r.error) return r;
    if (!wait) return this.classroom.start(jid);
    return r;
  }

  /** reactions: used to count who is online for a class */
  async onReactions(list) {
    for (const r of list || []) {
      try {
        const group = r && r.key && r.key.remoteJid;
        if (!ids.isGroup(group) || !r.reaction) continue;
        const by = r.reaction.key || {};
        const reactor = by.fromMe ? ids.selfIds(this.sock)[0] : ids.normalize(by.participant || by.remoteJid);
        // A reaction is a sign of life: it resets inactivity like a message.
        if (!by.fromMe && reactor && r.reaction.text) {
          const meta = await this.meta(group);
          this.store.touch(group, this.member(meta, [reactor]).jid);
        }
        await this.classroom.onReaction(group, r.key.id, reactor, r.reaction.text || '');
      } catch (e) {
        this.logger.warn({ error: e.message }, 'reaction check failed');
      }
    }
  }

  markAiAnswer(id) {
    this.aiAnswers.add(id);
    if (this.aiAnswers.size > 500) this.aiAnswers.delete(this.aiAnswers.values().next().value);
  }

  // ------------------------------------------------------------- messages

  async onMessages({ messages, type }) {
    for (const msg of messages || []) {
      try {
        await this.inspect(msg, type);
      } catch (e) {
        this.logger.error({ error: e.message }, 'message check failed');
      }
    }
  }

  async inspect(msg, type = 'notify') {
    if (!msg || !msg.key || !msg.message || msg.messageStubType) return null;
    const chat = msg.key.remoteJid;
    const group = ids.isGroup(chat);
    if (!group && !ids.isDirect(chat)) return null; // channels, status, broadcasts
    if (this.sentIds.has(msg.key.id)) return null;

    // Reconnects can replay a message; never warn twice for the same one.
    const edit = !!(msg.message.protocolMessage && msg.message.protocolMessage.editedMessage) || !!msg.message.editedMessage;
    if (msg.message.protocolMessage && !edit) return null;
    const uid = `${chat}|${msg.key.id}|${edit}`;
    if (this.handled.has(uid)) return null;
    this.handled.add(uid);
    if (this.handled.size > 3000) this.handled.delete(this.handled.values().next().value);

    const fromMe = !!msg.key.fromMe;
    const keyIds = fromMe ? ids.selfIds(this.sock) : ids.senderIds(msg.key);
    if (!keyIds.length) return null;
    const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
    const fresh = type === 'notify' && age < FRESH_SECONDS;
    const s = group ? this.store.settings(chat) : null;
    const meta = group ? await this.meta(chat) : null;
    // Groups that hide numbers send only a private id; the member list links it
    // to the phone number, which is what owner numbers are matched against.
    const sender = group ? this.member(meta, keyIds).all : keyIds;
    const senderAdmin = group && ids.isAdmin(meta, sender);
    const owner = this.isOwner(sender, fromMe);
    const trusted = owner || this.store.isWhitelisted(sender);
    const text = policy.commandText(msg.message);
    // Reactions are checked for payloads but are not messages: no flood, no commands.
    const reaction = !!msg.message.reactionMessage;
    const c = { msg, chat, group, sender, s, meta, senderAdmin, owner, fresh, text, reaction };

    if (group && fresh && !fromMe && !reaction) this.store.count(chat, this.member(meta, sender).jid);
    const aiOn = group && fresh && !edit && s.ai && this.teacher && this.teacher.ready;
    if (aiOn && !fromMe && !owner && !reaction && msg.pushName) memory.noteName(this.store, chat, this.member(meta, sender).jid, msg.pushName);

    // Moderation comes first and covers commands too, so starting a payload
    // with the command prefix does not get it past the scanner.
    if (!trusted && (!s || s.enabled)) {
      const hit = await this.moderate(c);
      if (hit) return hit;
    }

    if (!fresh || edit || reaction || !this.commands) return null;

    // A letter while a quiz is open is an answer, not a chat message.
    if (group && !fromMe && this.quizzes.has(chat) && (await this.classroom.onAnswer(chat, msg, this.member(meta, sender).jid, text))) {
      return { quiz: 'answered' };
    }

    // A reply to the homework post is an answer to mark.
    if (aiOn && !owner && (await this.classroom.onHomework(c))) return { homework: 'answered' };

    // Our own commands: obeyed only from people allowed to give them.
    if (text.startsWith(this.config.prefix) && text.length < 2500) {
      const cmd = this.commands.find(text, this.config.prefix);
      if (cmd) {
        const allowed = this.commands.allowed(cmd, { owner, admin: senderAdmin, access: this.store.state.access, group });
        this.logger.info({ command: cmd.name, where: group ? 'group' : 'private', from: fromMe ? 'linked number' : ids.label(sender), owner, allowed }, 'command received');
        if (allowed) {
          await this.commands.handle({ ...c, guard: this, cmd, admin: owner || senderAdmin });
          return { command: cmd.name };
        }
        if (group && s.enabled) {
          this.bots.noteCommand(chat, msg, sender, true);
          return { refused: cmd.name, action: await this.punish(chat, sender, 'only the owner can command me', meta, 'cmd') };
        }
        // In private, say why once in a while instead of staying silent.
        if (!group && Date.now() - (this.lastRefusal.get(sender[0]) || 0) > 10 * 60000) {
          this.lastRefusal.set(sender[0], Date.now());
          if (this.lastRefusal.size > 500) this.lastRefusal.delete(this.lastRefusal.keys().next().value);
          await this.send(chat, `⛔ I only take commands from my owner. Your number ${ids.label(sender)} is not an owner.`, { quoted: msg });
        }
        return { refused: cmd.name };
      }
    }

    // Commands for some other bot: remember them, so the reply can be caught.
    if (group && s.enabled && s.antibot && !trusted && looksLikeCommand(text)) {
      this.bots.noteCommand(chat, msg, sender);
      return null;
    }

    const asked = aiOn ? this.aiQuestion(msg, text) : null;
    // The owner talking to the bot in ordinary words. Pictures and "teach us X" have their own way below.
    if (owner && text && !(asked && (asked.image || (asked.tagged && teachRequest(asked.question))))) {
      const r = await this.brain.hear(c);
      if (r && r.question) return this.askAi({ ...c, question: r.question, quoted: asked ? asked.quoted : '' });
      if (r) return r;
    }

    if (aiOn) {
      if (asked) {
        const topic = asked.tagged && teachRequest(asked.question);
        if (topic) return this.requestClass(c, topic);
        return this.askAi({ ...c, question: asked.question, quoted: asked.quoted, image: asked.image });
      }
      // Auto-answer: a plain question from a student, not aimed at anyone else.
      if (s.aiAuto && !owner && this.looksLikeQuestion(msg, text)) {
        return this.askAi({ ...c, question: text, quoted: '', auto: true });
      }
      this.teacher.noteLine(chat, this.speaker(msg, owner), policy.visibleText(msg.message));
      if (owner && this.store.state.learnStyle !== false) this.teacher.learnStyle(text);
    }
    return null;
  }

  /** how a line is labelled in the recent chat the AI reads */
  speaker(msg, owner) {
    if (owner) return 'Teacher';
    const name = printable(String(msg.pushName || '')).replace(/[:\n]/g, ' ').trim().slice(0, 25);
    return name ? `Student ${name}` : 'Student';
  }

  /** a question for the AI: the bot is tagged, or someone replies to an AI answer */
  aiQuestion(msg, text) {
    const ctx = policy.contextInfo(msg.message);
    const self = ids.selfIds(this.sock);
    const tagged = Array.isArray(ctx.mentionedJid) && ids.overlaps(ids.uniq(ctx.mentionedJid), self);
    const followUp = ctx.stanzaId && this.aiAnswers.has(ctx.stanzaId);
    if (!tagged && !followUp) return null;
    // A picture's caption is the question when the bot is tagged on a picture.
    const own = policy.content(msg.message);
    const words = text || (own.imageMessage && own.imageMessage.caption) || '';
    const question = words.replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
    const q = ctx.quotedMessage;
    const quotedImage = q && policy.content(q).imageMessage;
    const image = own.imageMessage
      ? { message: msg }
      : quotedImage
        ? { message: { key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: q } }
        : null;
    if (question.length < 2 && !image) return null;
    const quoted = q ? policy.visibleText({ ...q }) : '';
    return { question, quoted, tagged, image };
  }

  /** the picture a question is about, as base64 for the AI; null if too big or unreadable */
  async fetchImage(ref) {
    if (!ref || !this.downloadMedia) return null;
    const img = policy.content(ref.message.message).imageMessage;
    if (!img || Number(img.fileLength || 0) > 5 * 1024 * 1024) return null;
    try {
      const buf = await withTimeout(this.downloadMedia(ref.message), 30000);
      if (!buf || buf.length > 5 * 1024 * 1024) return null;
      return { mime: /^image\/(jpeg|png|webp)$/.test(img.mimetype || '') ? img.mimetype : 'image/jpeg', data: Buffer.from(buf).toString('base64') };
    } catch (e) {
      this.logger.warn({ error: e.message }, 'could not download the picture');
      return null;
    }
  }

  /** a question to the group in general (auto-answer), not one aimed at a person */
  looksLikeQuestion(msg, text) {
    const t = String(text || '').trim();
    if (t.length < 8 || t.length > 600 || t.startsWith(this.config.prefix) || /https?:\/\//i.test(t)) return false;
    const ctx = policy.contextInfo(msg.message);
    if (ctx.stanzaId || (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length)) return false;
    if (t.split(/\s+/).length < 3) return false;
    // Being stuck is a question too, even without a question mark.
    if (/\b(?:i (?:don'?t|do not|didn'?t|can'?t|cannot|no) (?:understand|get|know how|see|find|open|install|log ?in)|i'?m (?:stuck|lost|confused)|(?:it|this|that|(?:the|my) \w+) (?:is|'s)?\s*(?:not|isn'?t|no) (?:working|opening|loading|installing)|(?:shows?|showing|getting|got|gives?|says?) (?:me )?(?:an? )?error|(?:please|pls|abeg) (?:help|explain))\b/i.test(t)) return true;
    return /\?\s*$/.test(t) || /^(what|how|why|when|where|who|which|explain|define|can someone|can anyone|is it|is there|does|do i|do we|should|what's|whats)\b/i.test(t);
  }

  /** a student (or the owner) tagged the bot asking for a class on a topic */
  async requestClass(c, topic) {
    const { msg, chat, owner, s } = c;
    const reply = (t) => this.send(chat, t, { quoted: msg });
    if (this.classroom.active(chat)) return reply(`🤖 A class on *${this.classroom.active(chat).topic}* is already running. Let's finish that first.`).then(() => ({ class: 'busy' }));
    if (!owner) {
      if (!s.studentClasses) return reply('🤖 Only the teacher can start classes here. Ask me a question instead!').then(() => ({ class: 'off' }));
      if (!this.classroom.canStudentStart(chat)) return reply("🤖 We've had enough classes for today. Ask me again tomorrow, or ask a question now!").then(() => ({ class: 'limit' }));
      this.classroom.countStudentStart(chat);
    }
    await this.classroom.announce(chat, topic, { by: owner ? 'owner' : 'student', quoted: msg });
    return { class: 'announced', topic };
  }

  /** ask the AI teacher and post the answer as a reply */
  async askAi(c) {
    const { msg, chat, sender, meta } = c;
    const t = this.member(meta, sender);
    let image = null;
    if (c.image && c.s && !c.s.pictureQuestions && !c.owner) {
      await this.send(chat, '🤖 Picture questions are switched off here. Please type your question.', { quoted: msg });
      return { ai: 'pictures off' };
    }
    if (c.image) {
      image = await this.fetchImage(c.image);
      if (!image) {
        await this.send(chat, '🤖 I could not open that picture. Send it again (under 5 MB) and tag me in the caption.', { quoted: msg });
        return { ai: 'no image' };
      }
    }
    const res = await this.teacher.answer({ group: chat, student: t.jid, studentName: msg.pushName, question: c.question, quoted: c.quoted, image, auto: !!c.auto, remember: !c.noQuote && !c.owner, unlimited: !!c.owner });
    if (res.failed) this.logger.warn({ error: res.failed }, 'AI could not answer');
    if (res.skipped) {
      this.teacher.noteLine(chat, this.speaker(msg, c.owner), c.question);
      return { ai: 'skipped' };
    }
    if (!res.text) return { ai: 'not set up' };
    // Auto-answers stay quiet when limited, so a busy group is not spammed.
    if (res.limited && c.auto) return { ai: 'limited' };
    this.teacher.noteLine(chat, c.noQuote ? 'Student' : this.speaker(msg, c.owner), c.question);
    if (!res.limited && !res.failed) this.store.tally(ids.isGroup(chat) ? chat : null, 'answers');
    if (!res.limited) this.teacher.noteLine(chat, 'Assistant', res.text);
    await this.send(chat, `🤖 ${res.text}`, {
      quoted: c.noQuote ? undefined : msg,
      onSent: (id) => this.markAiAnswer(id)
    });
    return { ai: res.limited ? 'limited' : 'answered' };
  }

  async moderate(c) {
    const { msg, chat, group, sender, s, senderAdmin, fresh } = c;
    this.store.state.stats.scanned++;

    if (!group || s.antibug) {
      const r = analyzeMessage(msg.message, { thresholds: this.thresholds });
      let sev = r.severity;
      if (RANK[sev] >= RANK.medium && this.repeat.add(sender[0], 1, this.thresholds.burstWindowMs) > this.thresholds.burstCount) {
        sev = worse(sev, 'high');
      }
      // Admins may tag everyone or post long notices; real payloads score higher.
      if (RANK[sev] >= (senderAdmin ? RANK.high : RANK.medium)) return this.onBug(c, r, sev);
    }
    if (!group) return null;

    if (s.antibot && fresh) {
      const hit = this.bots.check(chat, msg, sender, this.store.isKnownBot(chat, sender));
      if (hit) return this.onBotReply(c, hit);
    }
    if (senderAdmin) return null;

    if (this.store.isMuted(chat, sender)) {
      if (ids.isBotAdmin(this.sock, c.meta)) await this.deleteForEveryone(chat, msg.key);
      return { reason: 'muted', action: 'deleted' };
    }

    let reason = null;
    let keys = [msg.key];
    let warn = true;
    let word;
    if (s.antitag && policy.isStatusTag(msg.message)) reason = 'tagging this group in a status is not allowed';
    else if (policy.hasLink(msg.message, s.antilink)) reason = s.antilink === 'all' ? 'links are not allowed here' : 'invite links and channel promotions are not allowed here';
    else if (s.antiword && (word = findWord(policy.visibleText(msg.message), s.words))) reason = 'that word is not allowed here';
    else if (s.antispam && fresh && !c.reaction) {
      const f = this.flood.hit(chat, sender[0], msg.key, policy.visibleText(msg.message), s);
      if (f) {
        reason = f.kind === 'flood' ? 'too many messages too fast' : 'repeating the same message';
        keys = f.keys;
        warn = f.warn;
      }
    }
    // The AI is asked only about messages that already look like a scam.
    if (!reason && s.antiscam && fresh && !c.reaction && this.teacher && policy.looksScammy(policy.visibleText(msg.message))) {
      if (await this.teacher.isScam(policy.visibleText(msg.message)).catch(() => false)) reason = 'that looks like a scam';
    }
    if (!reason) return null;

    if (!ids.isBotAdmin(this.sock, c.meta)) {
      this.logger.warn({ chat, reason }, 'rule broken but the bot is not an admin');
      return { reason, action: 'not admin' };
    }
    for (const k of keys) await this.deleteForEveryone(chat, k);
    const action = warn ? await this.punish(chat, sender, reason, c.meta) : 'deleted';
    this.store.incident({ type: 'rule', group: chat, name: printable(c.meta.subject), who: ids.label(sender), detail: word ? `${reason} (${printable(word)})` : reason, action });
    return { reason, action };
  }

  /** another bot answered a command: delete both, warn the caller, remove the bot */
  async onBotReply(c, hit) {
    const { msg, chat, sender, meta } = c;
    const { command } = hit;
    const botAdmin = ids.isBotAdmin(this.sock, meta);
    const done = [];
    this.bots.forget(chat, command.id);
    this.store.bump('bots');

    if (botAdmin) {
      if (await this.deleteForEveryone(chat, msg.key)) done.push('reply deleted');
      await this.deleteForEveryone(chat, command.key);
    }
    const responder = this.member(meta, sender);
    const seenBefore = this.store.markBot(chat, responder.all);

    if (botAdmin && !command.punished && !this.isOwner(command.sender)) {
      done.push(`caller ${await this.punish(chat, command.sender, hit.selfBot ? 'running a bot in this group is not allowed' : 'calling bots in this group is not allowed', meta, 'cmd')}`);
    }
    // A separate bot account is removed on a second catch, or at once when
    // quoting, speed and bot-only traits all agree (score 5 or more).
    if (botAdmin && !hit.selfBot && !responder.admin && !this.isOwner(responder.all) && (hit.score >= 5 || seenBefore)) {
      this.store.ban(chat, responder.all);
      if (await this.kick(chat, responder.jid)) done.push('bot removed');
    }
    const action = this.config.dryRun ? 'dry-run' : done.join(', ') || 'detected only';
    this.store.incident({ type: 'bot', group: chat, name: printable((meta && meta.subject) || ''), who: `${ids.label(sender)}${hit.selfBot ? '' : ` (called by ${ids.label(command.sender)})`}`, detail: `bot reply, evidence ${hit.score}`, action });
    return { bot: true, score: hit.score, action };
  }

  async onBug(c, result, sev) {
    const { msg, chat, group, sender, meta, senderAdmin, s } = c;
    const botAdmin = group && ids.isBotAdmin(this.sock, meta);
    const done = [];
    // An edit has its own id; the message people see is the one it points at.
    const edited = msg.message.protocolMessage && msg.message.protocolMessage.key;
    const seen = edited && edited.id ? { ...msg, key: { ...msg.key, id: edited.id } } : msg;
    this.store.bump('bugs');
    this.logger.warn({ chat, who: ids.label(sender), sev, reasons: result.reasons.map((r) => r.code) }, 'bug message');

    // For the whole group first, then for the linked account itself.
    if (botAdmin && (await this.deleteForEveryone(chat, seen.key))) done.push('deleted for everyone');
    if (await this.deleteForMe(seen)) done.push('deleted for me');

    if (botAdmin && !senderAdmin) {
      const t = this.member(meta, sender);
      if (sev === 'critical') {
        if (!this.config.dryRun) this.store.ban(chat, t.all);
        if (await this.kick(chat, t.jid)) done.push('removed and banned');
      } else if (sev === 'high') {
        done.push(await this.punish(chat, sender, 'your message looked like a crash/bug message', meta));
      }
    }
    if (this.config.blockAttackers && !this.config.dryRun && sev === 'critical') {
      if (await this.queue.run('block', () => this.sock.updateBlockStatus(sender[0], 'block'))) done.push('blocked');
    }

    const action = this.config.dryRun ? 'dry-run' : done.join(', ') || 'detected only';
    const detail = result.reasons.map((r) => r.code).join(', ');
    this.store.incident({ type: 'bug', group: chat, name: group ? printable((meta && meta.subject) || '') : 'private chat', who: ids.label(sender), detail, severity: sev, action });
    await this.alert([
      `🚨 *${this.config.botName}* caught a ${sev} bug message`,
      `From: ${ids.label(sender)}`,
      `Where: ${group ? printable((meta && meta.subject) || chat) : 'private chat'}`,
      `Why: ${detail}`,
      `Done: ${action}`,
      group && !botAdmin ? 'Make me a group admin so I can delete it for everyone.' : ''
    ].filter(Boolean));

    if (group && s.antiraid && RANK[sev] >= RANK.high && this.attacks.add(chat, 1, 60000) >= 3) {
      this.attacks.reset(chat);
      await this.lockdown(chat, 'several bug messages in one minute');
    }
    return { severity: sev, action };
  }

  // ------------------------------------------------------------- group events

  /** a number from a country the group does not allow; unknown numbers pass */
  fakeNumber(s, who) {
    if (!s.antifake || !s.allowedCodes) return false;
    const phone = ids.phoneOf(who);
    return !!phone && !s.allowedCodes.split(',').some((code) => phone.startsWith(code));
  }

  async onParticipants(u) {
    try {
      this.metaCache.delete(u.id);
      const s = this.store.settings(u.id);
      if (!s.enabled) return;
      const self = ids.selfIds(this.sock);
      const people = (u.participants || []).filter((p) => !ids.overlaps(ids.participantIds(p), self));
      if (!people.length) return;

      if (u.action === 'remove') {
        for (const p of people) for (const i of ids.participantIds(p)) this.store.clearInactive(u.id, i);
        if (s.goodbye && people.length <= 5) {
          const gone = people.map((p) => ids.participantIds(p)[0]);
          await this.send(u.id, `👋 Goodbye ${gone.map((j) => `@${j.split('@')[0]}`).join(' ')}`, { mentions: gone });
        }
        return;
      }
      if (u.action !== 'add') return;
      const meta = await this.meta(u.id, true);
      const botAdmin = ids.isBotAdmin(this.sock, meta);

      const welcome = [];
      for (const p of people) {
        const t = this.member(meta, ids.participantIds(p));
        this.store.joined(u.id, t.jid); // new members get the full grace period
        let why = null;
        if (this.store.isBanned(u.id, t.all)) why = 'banned member rejoined';
        else if (this.fakeNumber(s, t.all)) why = 'number from a country not allowed here';
        if (botAdmin && why && !this.isOwner(t.all)) {
          await this.kick(u.id, t.jid);
          this.store.incident({ type: 'join', group: u.id, name: printable(meta.subject), who: ids.label(t.all), detail: why, action: 'removed' });
        } else {
          welcome.push(t.jid);
        }
      }
      if (s.antiraid && this.joins.add(u.id, people.length, s.raidSeconds * 1000) >= s.raidJoins) {
        this.joins.reset(u.id);
        await this.lockdown(u.id, 'too many people joined at once');
      } else if (s.welcome && welcome.length && welcome.length <= 5 && !this.store.isLocked(u.id)) {
        const tags = welcome.map((j) => `@${j.split('@')[0]}`).join(' ');
        await this.send(u.id, `👋 Welcome ${tags}${s.rules ? `\n\n*Rules*\n${s.rules}` : ''}`, { mentions: welcome });
      }
    } catch (e) {
      this.logger.error({ error: e.message }, 'join check failed');
    }
  }

  /** requests to join a group that needs approval */
  async onJoinRequest(r) {
    try {
      if (!r || r.action !== 'created' || !ids.isGroup(r.id)) return;
      const s = this.store.settings(r.id);
      if (!s.enabled) return;
      const who = ids.uniq([r.participant, r.participantPn]);
      let why = null;
      if (this.store.isBanned(r.id, who)) why = 'banned';
      else if (this.fakeNumber(s, who)) why = 'number from a country not allowed here';
      if (!why || this.config.dryRun) return;
      if (await this.queue.run('reject', () => this.sock.groupRequestParticipantsUpdate(r.id, [r.participant], 'reject'))) {
        this.store.incident({ type: 'join', group: r.id, name: '', who: ids.label(who), detail: `join request: ${why}`, action: 'rejected' });
      }
    } catch (e) {
      this.logger.error({ error: e.message }, 'join request check failed');
    }
  }

  async onGroups(updates) {
    for (const u of updates || []) {
      if (!u || !u.id) continue;
      this.metaCache.delete(u.id);
      for (const field of ['subject', 'desc']) {
        if (typeof u[field] !== 'string') continue;
        const r = analyzeMessage({ conversation: u[field] }, { thresholds: this.thresholds });
        if (RANK[r.severity] < RANK.medium) continue;
        const what = field === 'desc' ? 'description' : 'name';
        this.store.incident({ type: 'bug', group: u.id, name: '', who: '-', detail: `group ${what} contains a bug payload`, severity: r.severity, action: 'owner alerted' });
        await this.alert([`🚨 A group ${what} was changed to a bug payload. Change it back from WhatsApp Web.`]);
      }
    }
  }
}

module.exports = { Guard, ActionQueue, withTimeout, localClock, zonedToUtc };
