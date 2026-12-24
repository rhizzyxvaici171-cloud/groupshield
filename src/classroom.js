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
const memory = require('./memory');
const policy = require('./policy');

const DEFAULTS = {
  inviteTimeoutMs: 20 * 60000, // give up if not enough people react in 20 minutes
  partGapMs: 60000,            // pause between lesson parts, so people can read and ask
  quizOpenMs: 4 * 60000,       // how long a quiz takes answers before it is revealed
  studentClassesPerDay: 3
};
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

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
    // Attendance: everyone who said they were online earns a point.
    const attendees = [...session.reactors];
    for (const m of attendees) this.guard.store.addPoints(group, m, { points: 1, classes: 1 });
    this.guard.store.logClass(group, { topic: session.topic, by: session.by, attendees });
    await this.guard.send(group, `✅ ${n ? `${n} ${n === 1 ? 'person is' : 'people are'} here (+1 point each).` : 'Starting now.'} Let's learn *${session.topic}*! Ask questions any time: tag me or reply to my messages.`);

    let plan;
    try {
      plan = await this.teacher.classPlan(group, session.topic);
      if (plan.quiz) plan.quiz.topic = session.topic;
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
    if (plan.quiz) steps.push(() => this.postQuiz(group, plan.quiz, 'Quick check'));
    steps.push(async () => {
      await this.guard.send(group, `🎓 That's the class on *${session.topic}*. Well done! Any questions? Tag me or reply to any part.${plan.quiz ? ' Answer the quiz above for points.' : ''}`);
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

  // ------------------------------------------------------------ quizzes

  /**
   * A quiz students answer by replying with a letter. Answers are collected
   * quietly (a 📝 reaction, so nobody can copy), then revealed with points:
   * 3 for a correct answer, 2 more for the fastest, 1 for trying.
   */
  async postQuiz(group, q, label = 'Quiz') {
    this.closeQuiz(group);
    const letters = q.options.map((o, i) => `${LETTERS[i]}) ${o}`).join('\n');
    const quiz = { topic: '', ...q, id: null, answers: new Map(), openUntil: Date.now() + this.t.quizOpenMs };
    this.guard.quizzes.set(group, quiz);
    const minutes = Math.max(1, Math.round(this.t.quizOpenMs / 60000));
    await this.guard.send(group, `🧠 *${label}:* ${q.question}\n\n${letters}\n\n_Reply with the letter. You have ${minutes} minute${minutes === 1 ? '' : 's'}. Points for correct answers, extra for the fastest!_`, {
      onSent: (id) => { quiz.id = id; }
    });
    quiz.timer = setTimeout(() => this.reveal(group).catch(() => {}), this.t.quizOpenMs);
    return quiz;
  }

  /** a student's message while a quiz is open; true when it was an answer */
  async onAnswer(group, msg, member, text) {
    const quiz = this.guard.quizzes.get(group);
    if (!quiz || quiz.closed || Date.now() > quiz.openUntil) return false;
    const m = String(text || '').trim().match(/^\(?([a-f])\)?[.)!]?$/i);
    if (!m) return false;
    const index = LETTERS.indexOf(m[1].toUpperCase());
    if (index >= quiz.options.length) return false;
    if (!quiz.answers.has(member)) quiz.answers.set(member, { index, at: Date.now() });
    await this.guard.queue.run('react', () => this.guard.sock.sendMessage(group, { react: { text: '📝', key: msg.key } }));
    return true;
  }

  closeQuiz(group) {
    const q = this.guard.quizzes.get(group);
    if (q && q.timer) clearTimeout(q.timer);
  }

  /** close the quiz, post the answer and give points */
  async reveal(group) {
    const quiz = this.guard.quizzes.get(group);
    if (!quiz) return { error: 'No quiz yet.' };
    if (quiz.closed) return { error: 'That quiz is already revealed.' };
    quiz.closed = true;
    this.closeQuiz(group);
    const entries = [...quiz.answers.entries()].sort((a, b) => a[1].at - b[1].at);
    const right = entries.filter(([, a]) => a.index === quiz.answer).map(([m]) => m);
    for (const [m, a] of entries) {
      const correct = a.index === quiz.answer;
      this.guard.store.addPoints(group, m, { points: correct ? 3 : 1, quizzes: 1, correct: correct ? 1 : 0 });
      if (quiz.topic) memory.quizResult(this.guard.store, group, m, quiz.topic, correct);
    }
    if (right[0]) this.guard.store.addPoints(group, right[0], { points: 2 });
    const tag = (j) => `@${j.split('@')[0]}`;
    const lines = [`✅ *Answer: ${LETTERS[quiz.answer]}) ${quiz.options[quiz.answer]}*`];
    if (quiz.why) lines.push(quiz.why);
    if (entries.length) {
      lines.push('');
      if (right[0]) lines.push(`⚡ Fastest: ${tag(right[0])} (+5)`);
      if (right.length > 1) lines.push(`🎯 Also correct: ${right.slice(1, 20).map(tag).join(' ')} (+3)`);
      lines.push(`${right.length} of ${entries.length} got it right.${right.length < entries.length ? ' Everyone who tried gets +1.' : ''}`);
    } else {
      lines.push('', 'Nobody answered this time.');
    }
    await this.guard.send(group, lines.join('\n'), { mentions: right.slice(0, 20) });
    return { ok: true };
  }

  // ------------------------------------------------------------ homework

  /** post a task; students reply to that message and the AI marks each answer */
  async setHomework(group, { text, due = 0, label = '' }) {
    this.guard.store.setHomework(group, { text, due, label });
    await this.guard.send(group, `📝 *Homework*\n${text}\n\n${due ? `Due: ${label}\n` : ''}*Reply to this message with your answer.* I will mark it and give you points (up to 5). You can try twice; your best mark counts.`, {
      onSent: (id) => {
        const hw = this.guard.store.homework(group);
        if (hw) hw.messageId = id;
        this.guard.store.save(true);
      }
    });
  }

  /** a reply to the homework message, or .submit; true when it was handled */
  async onHomework(c, answer = null) {
    const { store } = this.guard;
    const hw = store.homework(c.chat);
    if (!hw) return false;
    const ctx = policy.contextInfo(c.msg.message);
    if (answer === null) {
      if (!hw.messageId || ctx.stanzaId !== hw.messageId || c.text.startsWith(this.guard.config.prefix)) return false;
      answer = c.text;
    }
    const reply = (t) => this.guard.send(c.chat, t, { quoted: c.msg });
    if (answer.trim().length < 3) {
      await reply('📝 Write your answer as text in your reply, so I can mark it.');
      return true;
    }
    const student = this.guard.member(c.meta, c.sender).jid;
    const before = hw.answers[student] || { score: -1, tries: 0 };
    if (before.tries >= 2) {
      await reply(`📝 You have used both tries. Your mark is ${before.score}/10.`);
      return true;
    }
    let r;
    try {
      r = await this.teacher.mark({ group: c.chat, student, studentName: c.msg.pushName, task: hw.text, answer });
    } catch (e) {
      this.guard.logger.warn({ error: e.message }, 'homework could not be marked');
      await reply('📝 I could not mark that right now. Send it again in a few minutes; this try was not counted.');
      return true;
    }
    if (r.error) {
      await reply(`📝 ${r.error}`);
      return true;
    }
    const best = Math.max(before.score, r.score);
    hw.answers[student] = { score: best, tries: before.tries + 1, at: Date.now() };
    const points = Math.round(best / 2) - Math.round(Math.max(0, before.score) / 2);
    if (points > 0) store.addPoints(c.chat, student, { points });
    store.save(true);
    await this.guard.send(c.chat, `📝 *${r.score}/10*${points > 0 ? ` (+${points} point${points === 1 ? '' : 's'})` : ''}\n${r.feedback}${before.tries ? '' : '\n\n_You can try once more to improve it._'}`, {
      quoted: c.msg, onSent: (id) => this.guard.markAiAnswer(id)
    });
    return true;
  }

  /** stop taking answers and post how it went */
  async closeHomework(group) {
    const hw = this.guard.store.homework(group);
    if (!hw) return false;
    this.guard.store.setHomework(group, null);
    const all = Object.entries(hw.answers).sort((a, b) => b[1].score - a[1].score || a[1].at - b[1].at);
    const tag = (j) => `@${j.split('@')[0]}`;
    const lines = [`📝 *Homework closed:* ${hw.text.slice(0, 150)}`];
    if (all.length) {
      const avg = all.reduce((n, [, a]) => n + a.score, 0) / all.length;
      lines.push('', `${all.length} ${all.length === 1 ? 'person' : 'people'} answered, average ${avg.toFixed(1)}/10.`, ...all.slice(0, 3).map(([m, a], i) => `${['🥇', '🥈', '🥉'][i]} ${tag(m)} ${a.score}/10`));
    } else lines.push('', 'Nobody answered this time. The next one is a fresh chance!');
    await this.guard.send(group, lines.join('\n'), { mentions: all.slice(0, 3).map(([m]) => m) });
    return true;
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
