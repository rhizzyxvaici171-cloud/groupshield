'use strict';

/**
 * Live classes in a group.
 *
 *   1. Someone starts a class on a topic (owner command, a student tagging the
 *      bot with "teach us ...", or the daily schedule).
 *   2. The bot asks who is online and waits for enough reactions.
 *   3. It teaches the topic in short parts, a minute or so apart, then posts
 *      a quiz poll and reveals the answer a few minutes later.
 */

const ids = require('./ids');

const DEFAULTS = {
  inviteTimeoutMs: 20 * 60000, // give up if not enough people react in 20 minutes
  partGapMs: 60000,            // pause between lesson parts, so people can read and ask
  revealAfterMs: 3 * 60000,    // quiz answer
  studentClassesPerDay: 3
};

// "teach us XSS", "can you explain SQL injection", "give us a class on Linux"
const TEACH = /^(?:please\s+|pls\s+|abeg\s+)?(?:can|could|would)?\s*(?:you\s+)?(?:please\s+)?(?:teach|explain|give\s+(?:us|me)\s+(?:a\s+)?(?:class|lesson)\s+(?:on|about)|start\s+(?:a\s+)?(?:class|lesson)\s+(?:on|about))\s+(?:us|me|the\s+class)?\s*(?:about|on)?\s*(.{2,120}?)[\s?.!]*$/i;

function teachRequest(text) {
  const m = String(text || '').trim().match(TEACH);
  return m && m[1] ? m[1].trim() : null;
}

class Classroom {
  constructor({ guard, timing = {} }) {
    this.guard = guard;
    this.t = { ...DEFAULTS, ...timing };
    this.sessions = new Map(); // group -> session
    this.requests = new Map(); // `${group}|${day}` -> student-started classes today
  }

  get teacher() {
    return this.guard.teacher;
  }

  active(group) {
    return this.sessions.get(group) || null;
  }

  /** a student asked; limited so the free AI quota lasts */
  canStudentStart(group) {
    const key = `${group}|${new Date().toISOString().slice(0, 10)}`;
    return (this.requests.get(key) || 0) < this.t.studentClassesPerDay;
  }

  countStudentStart(group) {
    const key = `${group}|${new Date().toISOString().slice(0, 10)}`;
    this.requests.set(key, (this.requests.get(key) || 0) + 1);
    if (this.requests.size > 500) this.requests.delete(this.requests.keys().next().value);
  }

  /** post the "who is online?" invite */
  async announce(group, topic, { by = 'the teacher', quoted } = {}) {
    if (this.active(group)) return { error: `A class on "${this.active(group).topic}" is already running.` };
    const s = this.guard.store.settings(group);
    const needed = s.classMin;
    const session = { topic, stage: 'waiting', needed, reactors: new Set(), inviteId: null, timers: [], by };
    this.sessions.set(group, session);
    await this.guard.send(group, [
      `📢 *Class time!*`,
      `Topic: *${topic}*`,
      '',
      `Who is online? *React to this message* (👍 or any emoji).`,
      `I'll start when ${needed} ${needed === 1 ? 'person reacts' : 'people react'}.`
    ].join('\n'), { quoted, onSent: (id) => { session.inviteId = id; } });
    session.timers.push(setTimeout(() => this.expire(group, session), this.t.inviteTimeoutMs));
    return { ok: true };
  }

  async expire(group, session) {
    if (this.sessions.get(group) !== session || session.stage !== 'waiting') return;
    this.end(group);
    await this.guard.send(group, `⏰ Only ${session.reactors.size} of ${session.needed} reacted, so the class on *${session.topic}* is postponed. Ask me again later.`);
  }

  /** a reaction arrived; start once enough people are in */
  async onReaction(group, reactedId, reactor, emoji) {
    const session = this.sessions.get(group);
    if (!session || session.stage !== 'waiting' || !reactedId || reactedId !== session.inviteId || !reactor) return;
    if (ids.overlaps([reactor], ids.selfIds(this.guard.sock))) return;
    if (emoji) session.reactors.add(reactor);
    else session.reactors.delete(reactor);
    if (session.reactors.size >= session.needed) await this.start(group);
  }

  /** teach now, whoever has reacted */
  async start(group) {
    const session = this.sessions.get(group);
    if (!session || session.stage !== 'waiting') return { error: 'No class is waiting to start.' };
    session.stage = 'teaching';
    session.timers.forEach(clearTimeout);
    session.timers = [];
    const n = session.reactors.size;
    await this.guard.send(group, `✅ ${n ? `${n} ${n === 1 ? 'person is' : 'people are'} here.` : 'Starting now.'} Let's learn *${session.topic}*! Ask questions any time: tag me or reply to my messages.`);

    let plan;
    try {
      plan = await this.teacher.classPlan(group, session.topic);
    } catch (e) {
      this.guard.logger.warn({ error: e.message }, 'class plan failed');
      this.end(group);
      await this.guard.send(group, '🤖 Sorry, I could not prepare the class right now. Please try again in a few minutes.');
      return { error: 'plan failed' };
    }
    this.run(group, session, plan);
    return { ok: true };
  }

  /** post the parts one by one, then the quiz */
  run(group, session, plan) {
    const steps = plan.parts.map((p, i) => async () => {
      await this.guard.send(group, `📘 *Part ${i + 1} of ${plan.parts.length}: ${p.title}*\n\n${p.text}`, { onSent: (id) => this.guard.markAiAnswer(id) });
      this.teacher.noteLine(group, 'Assistant', `${p.title}: ${p.text}`);
    });
    if (plan.quiz) {
      steps.push(async () => {
        this.guard.quizzes.set(group, plan.quiz);
        await this.guard.sendContent(group, { poll: { name: `🧠 Quick check: ${plan.quiz.question}`, values: plan.quiz.options, selectableCount: 1 } });
      });
    }
    steps.push(async () => {
      await this.guard.send(group, `🎓 That's the class on *${session.topic}*. Well done! Any questions? Tag me or reply to any part.${plan.quiz ? ' I will reveal the quiz answer in a few minutes.' : ''}`);
      if (plan.quiz) {
        session.timers.push(setTimeout(async () => {
          if (this.guard.quizzes.get(group) !== plan.quiz) return;
          await this.guard.send(group, `✅ *Quiz answer:* ${plan.quiz.options[plan.quiz.answer]}${plan.quiz.why ? `\n${plan.quiz.why}` : ''}`);
        }, this.t.revealAfterMs));
      }
      this.sessions.delete(group);
    });

    let i = 0;
    session.done = new Promise((resolve) => {
      const next = async () => {
        if (session.cancelled) return resolve();
        try {
          await steps[i]();
        } catch (e) {
          this.guard.logger.warn({ error: e.message }, 'class step failed');
        }
        i++;
        if (i < steps.length) session.timers.push(setTimeout(next, this.t.partGapMs));
        else resolve();
      };
      next();
    });
  }

  end(group) {
    const s = this.sessions.get(group);
    if (!s) return false;
    s.cancelled = true;
    s.timers.forEach(clearTimeout);
    this.sessions.delete(group);
    return true;
  }
}

module.exports = { Classroom, teachRequest, DEFAULTS };
