'use strict';

const ids = require('./ids');
const policy = require('./policy');
const { analyzeMessage } = require('./detector');
const { BOUNDS } = require('./store');
const { atRisk } = require('./inactivity');
const { findWord } = require('./botwatch');
const { parseWhen } = require('./when');
const memory = require('./memory');

/**
 * Who may use a command:
 *   public - everyone (only .rules)
 *   admin  - the owner, plus group admins when access is set to "admins"
 *   owner  - the owner only, always
 */
const NUMBERS = { warnlimit: 'warnLimit', floodcount: 'floodCount', floodseconds: 'floodSeconds', raidjoins: 'raidJoins', lockminutes: 'lockMinutes', inactivedays: 'inactiveDays' };
const SWITCHES = {
  shield: ['enabled', 'all protection in this group'],
  antibug: ['antibug', 'crash/bug messages'],
  antispam: ['antispam', 'floods and repeated messages'],
  antiraid: ['antiraid', 'mass joins and attacks'],
  antitag: ['antitag', 'status mentions of the group'],
  antibot: ['antibot', 'other bots and people calling them'],
  antiword: ['antiword', 'banned words'],
  antifake: ['antifake', 'numbers from other countries'],
  antiscam: ['antiscam', 'scams, checked by the AI'],
  ai: ['ai', 'AI teacher answers questions'],
  autoanswer: ['aiAuto', 'answer any question, no tag needed'],
  studentclasses: ['studentClasses', 'students may ask for a class'],
  inactivity: ['inactivity', 'nudge, warn and remove silent members'],
  weekly: ['weeklyChampion', 'Sunday: student of the week'],
  reminders: ['reminders', '"class in 10 minutes" reminders'],
  dailyclass: ['dailyOn', 'the daily class (keeps its time and syllabus)'],
  autoschedule: ['autoSchedule', 'daily close/open (keeps its times)'],
  anonymous: ['anonQuestions', 'anonymous questions from private chats (.anon)'],
  pictures: ['pictureQuestions', 'students asking about pictures'],
  studentcommands: ['studentCommands', '.leaderboard, .points and .summary for students'],
  welcome: ['welcome', 'welcome message'],
  goodbye: ['goodbye', 'goodbye message']
};

const COMMANDS = [];
function def(name, level, category, usage, run, opts = {}) {
  COMMANDS.push({ name, level, category, usage, run, aliases: opts.aliases || [], group: opts.group !== false });
}

const on = (v) => (v ? '✅' : '❌');
const at = (jid) => `@${jid.split('@')[0]}`;

/** who the command is about: reply, tag, or typed number */
function target(msg, args, meta) {
  const ctx = policy.contextInfo(msg.message);
  let found = [];
  if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length) found = [ctx.mentionedJid[0]];
  else if (ctx.participant) found = [ctx.participant];
  else {
    const n = args.join('').replace(/[^0-9]/g, '');
    if (n.length >= 7 && n.length <= 15) found = [`${n}@s.whatsapp.net`];
  }
  let base = ids.uniq(found);
  if (!base.length) return null;
  let member = ids.findParticipant(meta, base);
  // In groups that hide numbers, the digits shown for a member are a private id.
  if (!member && /@s\.whatsapp\.net$/.test(base[0])) {
    const hidden = [`${base[0].split('@')[0]}@lid`];
    member = ids.findParticipant(meta, hidden);
    if (member) base = hidden;
  }
  return {
    member,
    jid: member ? ids.normalize(member.id) : base[0],
    ids: member ? ids.uniq([...base, ...ids.participantIds(member)]) : base,
    admin: !!member && (member.admin === 'admin' || member.admin === 'superadmin')
  };
}

const NEED_TARGET = 'Reply to the person, tag them, or add their number.';
const NOT_ADMIN = '❌ WhatsApp refused that. Am I a group admin?';

// ------------------------------------------------------------------ general

def('menu', 'admin', 'General', 'show this list', async (x) => x.reply(menu(x)), { aliases: ['help', 'commands'], group: false });
def('ping', 'admin', 'General', 'check the bot is awake', async (x) => {
  const ms = Math.max(0, Date.now() - Number(x.msg.messageTimestamp || 0) * 1000);
  await x.reply(`🏓 Pong (${ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : 'delayed'})`);
}, { group: false });
def('uptime', 'admin', 'General', 'how long the bot has run', async (x) => {
  const m = Math.floor((Date.now() - x.guard.startedAt) / 60000);
  await x.reply(`⏱️ Running for ${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h ${m % 60}m`);
}, { group: false });
def('rules', 'public', 'General', 'show the group rules', async (x) => x.reply(x.s.rules ? `📜 *Rules*\n${x.s.rules}` : 'No rules have been set.'));

// ------------------------------------------------------------------ protection

def('status', 'admin', 'Protection', 'what is switched on', async (x) => {
  const { s, meta, guard } = x;
  const st = guard.store.state.stats;
  await x.reply([
    `🛡️ *${guard.config.botName}*${guard.config.dryRun ? ' (test mode)' : ''}`,
    `I am an admin here: ${on(ids.isBotAdmin(guard.sock, meta))}`,
    `Who can command me: ${guard.store.state.access === 'owner' ? 'owner only' : 'owner and group admins'}`,
    `Protection: ${on(s.enabled)}`,
    `Bugs ${on(s.antibug)}  Spam ${on(s.antispam)}  Raids ${on(s.antiraid)}  Tags ${on(s.antitag)}`,
    `Bots ${on(s.antibot)}  Words ${on(s.antiword)}  Foreign numbers ${on(s.antifake)}${s.antifake ? ` (allowed: ${s.allowedCodes || 'none set'})` : ''}`,
    `Links: ${s.antilink}`,
    `Warnings before removal: ${s.warnLimit}`,
    `Flood: ${s.floodCount} messages in ${s.floodSeconds}s`,
    s.autoClose || s.autoOpen ? `Schedule: close ${s.autoClose || '-'}, open ${s.autoOpen || '-'} (${guard.store.state.timezone})` : '',
    `So far: ${st.bugs} bugs, ${st.bots || 0} bot replies, ${st.deleted} deleted, ${st.kicked} removed`
  ].filter(Boolean).join('\n'));
});
for (const [cmd, [name, what]] of Object.entries(SWITCHES)) {
  def(cmd, 'admin', 'Protection', `on/off - ${what}`, async (x) => {
    const v = x.arg;
    if (v !== 'on' && v !== 'off') return x.reply(`Use ${x.p}${cmd} on or ${x.p}${cmd} off. Now: ${x.s[name] ? 'on' : 'off'}`);
    x.store.set(x.chat, name, v === 'on');
    const extra = cmd === 'antiword' && v === 'on' && !x.s.words.length ? `\nAdd words with ${x.p}addword` : cmd === 'antifake' && v === 'on' && !x.s.allowedCodes ? `\nSet allowed country codes with ${x.p}allowcc 234` : '';
    return x.reply(`${v === 'on' ? '✅' : '❌'} ${cmd} is ${v}.${extra}`);
  });
}
def('antilink', 'admin', 'Protection', 'off / invites / all', async (x) => {
  const v = x.arg === 'on' ? 'invites' : x.arg;
  await x.reply(x.store.set(x.chat, 'antilink', v) ? `🔗 antilink: ${v}` : `Use ${x.p}antilink off, invites or all. Now: ${x.s.antilink}`);
});
def('addword', 'admin', 'Protection', 'word - ban a word', async (x) => {
  const add = x.rest.split(/[,\n]/).map((w) => w.trim()).filter(Boolean);
  if (!add.length) return x.reply(`Use ${x.p}addword word1, word2`);
  x.store.set(x.chat, 'words', [...x.s.words, ...add]);
  if (!x.s.antiword) x.store.set(x.chat, 'antiword', true);
  return x.reply(`✅ Banned words: ${x.store.settings(x.chat).words.length}. antiword is on.`);
});
def('delword', 'admin', 'Protection', 'word - allow a word again', async (x) => {
  const del = x.rest.toLowerCase().split(/[,\n]/).map((w) => w.trim());
  x.store.set(x.chat, 'words', x.s.words.filter((w) => !del.includes(w)));
  await x.reply(`✅ Banned words: ${x.store.settings(x.chat).words.length}`);
});
def('words', 'admin', 'Protection', 'list banned words', async (x) => {
  await x.reply(x.s.words.length ? `🚫 *Banned words* (${x.s.antiword ? 'on' : 'off'})\n${x.s.words.join(', ')}` : `No banned words. Add some with ${x.p}addword`);
});
def('allowcc', 'admin', 'Protection', '234,233 - country codes allowed to join', async (x) => {
  if (x.arg === 'off') {
    x.store.set(x.chat, 'antifake', false);
    return x.reply('❌ Foreign number filter is off.');
  }
  if (!x.store.set(x.chat, 'allowedCodes', x.rest) || !x.store.settings(x.chat).allowedCodes) return x.reply(`Use ${x.p}allowcc 234 or ${x.p}allowcc 234,233`);
  x.store.set(x.chat, 'antifake', true);
  return x.reply(`✅ Only numbers starting with ${x.store.settings(x.chat).allowedCodes} can join. Others are removed or refused.`);
});
def('set', 'admin', 'Protection', 'warnlimit 3 (also floodcount, floodseconds, raidjoins, lockminutes)', async (x) => {
  const key = Object.hasOwn(NUMBERS, x.arg) ? NUMBERS[x.arg] : null;
  if (key && x.store.set(x.chat, key, Number(x.args[1]))) return x.reply(`✅ ${x.arg} = ${x.args[1]}`);
  const range = key ? ` (${BOUNDS[key][0]}-${BOUNDS[key][1]})` : '';
  return x.reply(`Use ${x.p}set <name> <number>${range}. Names: ${Object.keys(NUMBERS).join(', ')}`);
});
def('scan', 'admin', 'Protection', 'reply to a message to test it', async (x) => {
  const q = policy.contextInfo(x.msg.message).quotedMessage;
  if (!q) return x.reply(`Reply to a message with ${x.p}scan`);
  const r = analyzeMessage(q, { thresholds: x.guard.thresholds });
  return x.reply(r.flagged ? `🚨 ${r.severity} (${r.score}/100)\n${r.reasons.map((y) => `• ${y.code}: ${y.detail}`).join('\n')}` : `✅ Clean (${r.score}/100)`);
}, { group: false });

// ------------------------------------------------------------------ members

function memberCommand(name, usage, run, opts = {}) {
  def(name, 'admin', 'Members', usage, async (x) => {
    const t = target(x.msg, x.args, x.meta);
    if (!t) return x.reply(NEED_TARGET);
    const self = ids.overlaps(t.ids, ids.selfIds(x.guard.sock));
    const owner = x.guard.isOwner(t.ids);
    if (opts.protect && (self || owner || t.admin)) return x.reply('I will not do that to an admin, the owner or myself.');
    if (opts.protectOwner && (self || owner)) return x.reply('I will not do that to the owner or myself.');
    return run(x, t, `@${t.jid.split('@')[0]}`, { mentions: [t.jid] });
  });
}
memberCommand('kick', 'remove a member', async (x, t, name, tag) => x.reply((await x.guard.kick(x.chat, t.jid)) ? `👢 ${name} removed.` : NOT_ADMIN, tag), { protect: true });
memberCommand('ban', 'remove and keep out', async (x, t, name, tag) => {
  x.store.ban(x.chat, t.ids);
  if (t.member && !(await x.guard.kick(x.chat, t.jid))) return x.reply(`Banned, but I could not remove them now. ${NOT_ADMIN}`);
  return x.reply(`🚫 ${name} is banned.`, tag);
}, { protect: true });
memberCommand('unban', 'allow back in', async (x, t, name, tag) => x.reply(x.store.unban(x.chat, t.ids) ? `✅ ${name} can join again.` : `${name} is not banned here.`, tag));
memberCommand('warn', 'give a warning', async (x, t) => { await x.guard.punish(x.chat, t.ids, 'warned by the owner', x.meta); }, { protect: true });
memberCommand('unwarn', 'clear all warnings', async (x, t, name, tag) => {
  x.store.clearStrikes(x.chat, t.ids);
  return x.reply(`✅ Warnings cleared for ${name}.`, tag);
});
memberCommand('warnings', 'see warnings', async (x, t, name, tag) => {
  const lim = x.s.warnLimit;
  return x.reply(`${name}: rules ${x.store.strikes(x.chat, t.ids, 'rule')}/${lim}, commanding bots ${x.store.strikes(x.chat, t.ids, 'cmd')}/${lim}`, tag);
});
memberCommand('mute', 'minutes - delete their messages for a while', async (x, t, name, tag) => {
  const mins = Number(x.args.find((a) => /^\d+$/.test(a) && a.length <= 4)) || 30;
  x.store.mute(x.chat, t.ids, Math.min(mins, 7 * 1440));
  return x.reply(`🔇 ${name} is muted for ${mins} minutes. Their messages will be deleted.`, tag);
}, { protect: true });
memberCommand('unmute', 'let them talk again', async (x, t, name, tag) => x.reply(x.store.unmute(x.chat, t.ids) ? `🔊 ${name} can talk again.` : `${name} is not muted.`, tag));
memberCommand('promote', 'make admin', async (x, t, name, tag) => x.run('promote', () => x.sock.groupParticipantsUpdate(x.chat, [t.jid], 'promote'), `⬆️ ${name} is now an admin.`, tag));
memberCommand('demote', 'remove admin', async (x, t, name, tag) => x.run('demote', () => x.sock.groupParticipantsUpdate(x.chat, [t.jid], 'demote'), `⬇️ ${name} is no longer an admin.`, tag), { protectOwner: true });
def('add', 'admin', 'Members', 'number - add someone', async (x) => {
  const n = x.rest.replace(/[^0-9]/g, '');
  if (n.length < 7 || n.length > 15) return x.reply(`Use ${x.p}add 2348012345678`);
  let status = '';
  const ok = await x.guard.queue.run('add', async () => {
    const res = await x.sock.groupParticipantsUpdate(x.chat, [`${n}@s.whatsapp.net`], 'add');
    status = String((Array.isArray(res) && res[0] && res[0].status) || '200');
  });
  if (!ok) return x.reply(NOT_ADMIN);
  const why = { 200: `✅ Added +${n}.`, 403: `+${n} only lets contacts add them. Send them the link with ${x.p}link.`, 408: `+${n} left recently. Send them the link.`, 409: `+${n} is already here.` };
  return x.reply(why[status] || `WhatsApp answered ${status}.`);
});
def('del', 'admin', 'Members', 'reply to delete a message', async (x) => {
  const ctx = policy.contextInfo(x.msg.message);
  if (!ctx.stanzaId) return x.reply(`Reply to a message with ${x.p}del`);
  const mine = ids.overlaps(ids.uniq([ctx.participant]), ids.selfIds(x.sock));
  if (!(await x.guard.deleteForEveryone(x.chat, { remoteJid: x.chat, id: ctx.stanzaId, participant: ctx.participant, fromMe: mine }))) await x.reply(`❌ Could not delete it. ${NOT_ADMIN}`);
  await x.guard.deleteForEveryone(x.chat, x.msg.key);
}, { aliases: ['delete'] });

// ------------------------------------------------------------------ group

def('lock', 'admin', 'Group', 'only admins can talk', async (x) => {
  x.store.lockUntil(x.chat, 0);
  return x.run('lock', () => x.sock.groupSettingUpdate(x.chat, 'announcement'), '🔒 Only admins can send messages now.');
}, { aliases: ['close', 'mutegroup'] });
def('unlock', 'admin', 'Group', 'everyone can talk', async (x) => {
  x.store.lockUntil(x.chat, 0);
  return x.run('unlock', () => x.sock.groupSettingUpdate(x.chat, 'not_announcement'), '🔓 Everyone can send messages.');
}, { aliases: ['open', 'unmutegroup'] });
for (const [name, key, verb] of [['autoclose', 'autoClose', 'close'], ['autoopen', 'autoOpen', 'open']]) {
  def(name, 'admin', 'Group', `22:00 or off - ${verb} every day`, async (x) => {
    const v = x.arg === 'off' ? '' : x.arg;
    if (!x.store.set(x.chat, key, v)) return x.reply(`Use ${x.p}${name} 22:00 (24-hour time) or ${x.p}${name} off`);
    return x.reply(v ? `⏰ I will ${verb} the group every day at ${v} (${x.store.state.timezone}).` : `⏰ Daily ${verb} is off.`);
  });
}
def('tagall', 'admin', 'Group', 'text - mention everyone', async (x) => {
  const people = x.meta.participants.map((p) => ids.normalize(p.id));
  await x.guard.send(x.chat, `📢 ${x.rest || 'Attention everyone'}\n\n${people.map(at).join(' ')}`, { mentions: people });
}, { aliases: ['everyone'] });
def('hidetag', 'admin', 'Group', 'text - notify everyone without the list', async (x) => {
  if (!x.rest) return x.reply(`Use ${x.p}hidetag your message`);
  await x.guard.send(x.chat, x.rest, { mentions: x.meta.participants.map((p) => ids.normalize(p.id)) });
  if (!x.remote) await x.guard.deleteForEveryone(x.chat, x.msg.key);
}, { aliases: ['announce'] });
def('admins', 'admin', 'Group', 'list the admins', async (x) => {
  const list = x.meta.participants.filter((p) => p.admin).map((p) => ids.normalize(p.id));
  await x.reply(`👮 *Admins* (${list.length})\n${list.map(at).join('\n')}`, { mentions: list });
});
def('groupinfo', 'admin', 'Group', 'facts about this group', async (x) => {
  const m = x.meta;
  const made = m.creation ? new Date(m.creation * 1000).toDateString() : 'unknown';
  await x.reply([
    `ℹ️ *${m.subject}*`,
    `Members: ${m.participants.length} (${m.participants.filter((p) => p.admin).length} admins)`,
    `Created: ${made}`,
    `Messages: ${m.announce ? 'admins only' : 'everyone'}`,
    `Edit info: ${m.restrict ? 'admins only' : 'everyone'}`,
    `Join approval: ${m.joinApprovalMode ? 'on' : 'off'}`,
    m.desc ? `\n${String(m.desc).slice(0, 500)}` : ''
  ].filter(Boolean).join('\n'));
}, { aliases: ['info'] });
def('link', 'admin', 'Group', 'get the invite link', async (x) => {
  let code;
  const ok = await x.guard.queue.run('link', async () => { code = await x.sock.groupInviteCode(x.chat); });
  await x.reply(ok && code ? `https://chat.whatsapp.com/${code}` : NOT_ADMIN);
});
def('resetlink', 'admin', 'Group', 'make the old link stop working', async (x) => x.run('resetlink', () => x.sock.groupRevokeInvite(x.chat), '✅ The old invite link no longer works.'), { aliases: ['revoke'] });
def('setname', 'admin', 'Group', 'text - rename the group', async (x) => {
  if (!x.rest || x.rest.length > 100) return x.reply(`Use ${x.p}setname New name (up to 100 characters)`);
  return x.run('setname', () => x.sock.groupUpdateSubject(x.chat, x.rest), '✅ Group renamed.');
});
def('setdesc', 'admin', 'Group', 'text - change the description', async (x) => {
  if (x.rest.length > 2000) return x.reply('That is too long (2000 characters at most).');
  return x.run('setdesc', () => x.sock.groupUpdateDescription(x.chat, x.rest || undefined), '✅ Description updated.');
});
def('setrules', 'admin', 'Group', 'text - save the rules', async (x) => {
  if (!x.rest) return x.reply(`Use ${x.p}setrules followed by the rules.`);
  x.store.set(x.chat, 'rules', x.rest);
  return x.reply('✅ Rules saved. Members can see them with .rules');
});
def('requests', 'admin', 'Group', 'people waiting to join', async (x) => {
  let list = [];
  const ok = await x.guard.queue.run('requests', async () => { list = await x.sock.groupRequestParticipantsList(x.chat); });
  if (!ok) return x.reply(NOT_ADMIN);
  if (!list.length) return x.reply('Nobody is waiting to join.');
  const who = list.map((r) => ids.normalize(r.phone_number || r.jid)).filter(Boolean);
  return x.reply(`🚪 *Waiting to join* (${list.length})\n${who.map(at).join('\n')}\n\n${x.p}approve all · ${x.p}reject all · or add a number`, { mentions: who });
});
for (const action of ['approve', 'reject']) {
  def(action, 'admin', 'Group', `all or number - ${action} join requests`, async (x) => {
    let list = [];
    const ok = await x.guard.queue.run('requests', async () => { list = await x.sock.groupRequestParticipantsList(x.chat); });
    if (!ok) return x.reply(NOT_ADMIN);
    const n = x.rest.replace(/[^0-9]/g, '');
    const pick = x.arg === 'all' ? list : list.filter((r) => n && `${r.phone_number || ''}${r.jid || ''}`.includes(n));
    if (!pick.length) return x.reply(`Nobody matched. Use ${x.p}${action} all or ${x.p}${action} 2348012345678`);
    return x.run(action, () => x.sock.groupRequestParticipantsUpdate(x.chat, pick.map((r) => r.jid), action), `✅ ${action === 'approve' ? 'Approved' : 'Rejected'} ${pick.length}.`);
  });
}
def('active', 'admin', 'Group', 'who talks the most', async (x) => {
  const { since, counts } = x.store.activity(x.chat);
  const top = x.meta.participants.map((p) => [ids.normalize(p.id), (counts[ids.normalize(p.id)] || {}).n || 0])
    .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (!top.length) return x.reply('No messages counted yet.');
  return x.reply(`📊 *Most active* since ${new Date(since).toDateString()}\n${top.map(([j, n], i) => `${i + 1}. ${at(j)} - ${n}`).join('\n')}`, { mentions: top.map(([j]) => j) });
});
def('inactive', 'admin', 'Group', 'who has not said anything', async (x) => {
  const { since, counts } = x.store.activity(x.chat);
  const quiet = x.meta.participants.filter((p) => !p.admin && !(counts[ids.normalize(p.id)] || {}).n).map((p) => ids.normalize(p.id))
    .filter((j) => !ids.overlaps([j], ids.selfIds(x.sock)));
  if (!quiet.length) return x.reply('Everyone has said something.');
  return x.reply(`💤 *Silent* since ${new Date(since).toDateString()} (${quiet.length})\n${quiet.slice(0, 50).map(at).join('\n')}${quiet.length > 50 ? '\n…' : ''}`, { mentions: quiet.slice(0, 50) });
});
def('poll', 'admin', 'Group', 'Question | option | option', async (x) => {
  const [q, ...opts] = x.rest.split('|').map((v) => v.trim()).filter(Boolean);
  if (!q || opts.length < 2 || opts.length > 12) return x.reply(`Use ${x.p}poll Question | Option 1 | Option 2 (2 to 12 options)`);
  await x.guard.sendContent(x.chat, { poll: { name: q.slice(0, 250), values: opts.map((o) => o.slice(0, 100)), selectableCount: 1 } });
});

// ------------------------------------------------------------------ AI teacher

const AI_OFF = 'The AI teacher is not set up yet. The owner adds a free AI key in the hosting settings (see the README).';

def('ask', 'public', 'AI teacher', 'question - ask the AI teacher (or tag me)', async (x) => {
  const t = x.guard.teacher;
  if (!t || !t.ready) return x.owner ? x.reply(AI_OFF) : null;
  if (!x.s.ai) return x.owner ? x.reply(`The AI teacher is off here. Turn it on with ${x.p}ai on`) : null;
  if (!x.rest) return x.reply(`Ask like this: ${x.p}ask What is photosynthesis?`);
  const q = policy.contextInfo(x.msg.message).quotedMessage;
  return x.guard.askAi({ ...x, question: x.rest, quoted: q ? policy.visibleText(q) : '' });
});
def('topic', 'admin', 'AI teacher', 'subject - what this group studies', async (x) => {
  x.store.set(x.chat, 'aiTopic', x.rest);
  return x.reply(x.rest ? `📚 This group studies: ${x.rest}` : '📚 Topic cleared.');
});
def('lesson', 'admin', 'AI teacher', 'topic - post a short lesson', async (x) => {
  const t = x.guard.teacher;
  if (!t || !t.ready) return x.reply(AI_OFF);
  if (!x.rest) return x.reply(`Use ${x.p}lesson fractions`);
  try {
    return x.guard.send(x.chat, `📘 ${await t.lesson(x.chat, x.rest)}`);
  } catch (e) {
    return x.reply('🤖 The AI could not write that lesson right now. Try again in a minute.');
  }
});
def('quiz', 'admin', 'AI teacher', 'topic - a scored quiz; students reply with a letter', async (x) => {
  const t = x.guard.teacher;
  if (!t || !t.ready) return x.reply(AI_OFF);
  if (!x.rest) return x.reply(`Use ${x.p}quiz fractions`);
  let q;
  try {
    q = { ...(await t.quiz(x.chat, x.rest)), topic: x.rest };
  } catch (e) {
    return x.reply('🤖 The AI could not make a quiz right now. Try again in a minute.');
  }
  await x.guard.classroom.postQuiz(x.chat, q);
  return null;
});
def('reveal', 'admin', 'AI teacher', 'close the quiz now and show the answer', async (x) => {
  const r = await x.guard.classroom.reveal(x.chat);
  if (r.error) return x.reply(r.error === 'No quiz yet.' ? `No quiz yet. Start one with ${x.p}quiz topic` : r.error);
  return null;
});

// Everyone may look at the scores; once a minute per group, so it cannot be spammed.
const lastBoard = new Map();
function boardCooldown(x) {
  const last = lastBoard.get(x.chat) || 0;
  if (!x.owner && Date.now() - last < 60000) return true;
  lastBoard.set(x.chat, Date.now());
  return false;
}
def('leaderboard', 'public', 'Points', 'top students', async (x) => {
  if (!x.owner && !x.s.studentCommands) return null;
  if (boardCooldown(x)) return null;
  const top = x.store.leaderboard(x.chat, 10);
  if (!top.length) return x.reply('No points yet. Join a class or answer a quiz to get on the board!');
  const medal = ['🥇', '🥈', '🥉'];
  const lines = top.map((r, i) => `${medal[i] || `${i + 1}.`} ${at(r.member)}: *${r.points}* pts (${r.correct}/${r.quizzes} quizzes, ${r.classes} classes)`);
  return x.reply(`🏆 *Leaderboard*\n${lines.join('\n')}`, { mentions: top.map((r) => r.member) });
}, { aliases: ['top', 'board'] });
def('points', 'public', 'Points', 'your own points', async (x) => {
  if (!x.owner && !x.s.studentCommands) return null;
  const me = x.guard.member(x.meta, x.sender).jid;
  const r = x.store.pointsOf(x.chat, me);
  return x.reply(`⭐ ${at(me)}: *${r.points}* points. Quizzes right: ${r.correct} of ${r.quizzes}. Classes: ${r.classes}.`, { mentions: [me] });
}, { aliases: ['mypoints', 'score'] });
def('attendance', 'admin', 'Points', 'who came to recent classes', async (x) => {
  const log = x.store.classLog(x.chat).slice(0, 5);
  if (!log.length) return x.reply('No classes yet.');
  const lines = log.map((c) => `📘 *${c.topic}* (${new Date(c.at).toDateString()}): ${c.attendees.length} present${c.attendees.length ? `\n${c.attendees.slice(0, 30).map(at).join(' ')}` : ''}`);
  return x.reply(`🧾 *Attendance*\n\n${lines.join('\n\n')}`, { mentions: [...new Set(log.flatMap((c) => c.attendees.slice(0, 30)))] });
});
// ------------------------------------------------------------------ inactive members

for (const [name, key, what] of [['nudgetime', 'nudgeTime', 'daily check (reminders and warnings)'], ['removetime', 'removeTime', 'removal of warned members']]) {
  def(name, 'admin', 'Members', `16:00 - time of the ${what}`, async (x) => {
    if (!x.store.set(x.chat, key, x.arg)) return x.reply(`Use ${x.p}${name} 16:00 (24-hour time). Now: ${x.s[key]}`);
    return x.reply(`⏰ ${name === 'removetime' ? 'Warned members who stay silent are removed' : 'Inactive members are checked'} every day at ${x.arg} (${x.store.state.timezone}).`);
  });
}
def('atrisk', 'admin', 'Members', 'who has been reminded or warned', async (x) => {
  const r = atRisk(x.store, x.chat);
  if (!r.nudged.length && !r.warned.length) {
    return x.reply(x.s.inactivity ? '✅ Nobody is at risk right now.' : `Inactivity checks are off. Turn them on with ${x.p}inactivity on`);
  }
  const tz = x.store.state.timezone || 'UTC';
  const lines = ['😴 *Inactive members*'];
  if (r.warned.length) lines.push('', `⚠️ Warned (${r.warned.length}):`, ...r.warned.map((w) => `${at(w.member)} - removal ${new Date(w.removeAt).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit' })}`));
  if (r.nudged.length) lines.push('', `📣 Reminded (${r.nudged.length}):`, r.nudged.map(at).join(' '));
  lines.push('', `${x.p}spare @person cancels it for someone.`);
  return x.reply(lines.join('\n'), { mentions: [...r.nudged, ...r.warned.map((w) => w.member)] });
});
memberCommand('spare', 'cancel the reminder or warning for someone', async (x, t, name, tag) => {
  for (const i of t.ids) x.store.touch(x.chat, i);
  x.store.touch(x.chat, t.jid);
  return x.reply(`🕊️ ${name} is safe. Their inactivity count starts again today.`, tag);
});

// ------------------------------------------------------------------ anonymous questions

const anonLast = new Map();
def('anon', 'public', 'AI teacher', 'question - (in private) ask the group anonymously', async (x) => {
  if (x.group) {
    await x.guard.deleteForEveryone(x.chat, x.msg.key);
    return x.guard.send(x.sender[0], `🤫 To ask anonymously, send it to me here in private: ${x.p}anon your question`);
  }
  const groups = [];
  for (const [jid, hit] of x.guard.metaCache) {
    const meta = hit && hit.meta;
    const gs = x.store.settings(jid);
    if (!meta || !gs.ai || !gs.enabled || !gs.anonQuestions) continue;
    if (ids.findParticipant(meta, x.sender)) groups.push({ jid, name: meta.subject || 'a group' });
  }
  if (!groups.length) return x.reply('I could not find a class group of yours where the AI teacher is on.');
  let pick = groups[0];
  let question = x.rest;
  if (groups.length > 1) {
    const n = Number(x.args[0]);
    if (!Number.isInteger(n) || n < 1 || n > groups.length) {
      return x.reply(`Which group? Start with its number:\n${groups.map((g, i) => `${i + 1}. ${g.name}`).join('\n')}\n\nExample: ${x.p}anon 1 your question`);
    }
    pick = groups[n - 1];
    question = x.args.slice(1).join(' ');
  }
  if (question.length < 5) return x.reply(`Write your question after ${x.p}anon`);
  if (Date.now() - (anonLast.get(x.sender[0]) || 0) < 5 * 60000) return x.reply('One anonymous question every 5 minutes, please.');
  // The same checks as the group: no payloads, links or banned words get through anonymously.
  const ps = x.store.settings(pick.jid);
  if (analyzeMessage({ conversation: question }).flagged || policy.hasLink({ conversation: question }, ps.antilink) || findWord(question.toLowerCase(), ps.antiword ? ps.words : [])) {
    return x.reply('That question cannot be posted. Please rephrase it.');
  }
  anonLast.set(x.sender[0], Date.now());
  await x.guard.send(pick.jid, `🙋 *Anonymous question*\n${question.slice(0, 1000)}`);
  await x.reply(`✅ Posted in ${pick.name} without your name. The answer will appear there.`);
  // The real sender counts for limits, but is never shown or quoted.
  return x.guard.askAi({ msg: { key: { remoteJid: pick.jid, id: 'anon' }, pushName: 'a student', message: {} }, chat: pick.jid, sender: x.sender, meta: null, question, quoted: '', noQuote: true });
}, { group: false });

def('savenote', 'owner', 'AI teacher', 'reply to a message to add it to the course notes', async (x) => {
  const q = policy.contextInfo(x.msg.message).quotedMessage;
  const text = q ? policy.visibleText(q).replace(/^🤖\s*/, '').trim() : '';
  if (!text) return x.reply(`Reply to a message with ${x.p}savenote`);
  const now = (x.store.state.ai && x.store.state.ai.notes) || '';
  const next = `${now}\n${text}`.trim();
  if (next.length > 30000) return x.reply('The notes are full (30,000 characters). Remove some on the dashboard.');
  x.store.setAi('notes', next);
  return x.reply(`📒 Saved to the course notes (${next.length.toLocaleString()} of 30,000 characters). The AI will use it from now on.`);
}, { group: false });

def('resetpoints', 'owner', 'Points', 'clear the points in this group', async (x) => {
  x.store.resetPoints(x.chat);
  return x.reply('🧹 Points cleared. A fresh start!');
});
def('summary', 'public', 'AI teacher', 'catch up on the recent discussion', async (x) => {
  const t = x.guard.teacher;
  if (!t || !t.ready || !x.s.ai) return null;
  if (!x.owner && !x.s.studentCommands) return null;
  if (!x.owner && !t.canSummarize(x.chat)) return x.reply('🤖 I summarized just now. Scroll up, or try again in a few minutes.');
  const text = await t.summary(x.chat).catch(() => null);
  return x.reply(text ? `📝 *Catch-up*\n${text}` : '🤖 There is not much to summarize yet.');
}, { aliases: ['catchup', 'recap'] });
def('teach', 'admin', 'AI teacher', 'topic - start a live class (asks who is online first)', async (x) => {
  const t = x.guard.teacher;
  if (!t || !t.ready) return x.reply(AI_OFF);
  if (!x.rest) return x.reply(`Use ${x.p}teach SQL injection`);
  // Switches on the AI teacher and auto-answer for the group, then asks who is online.
  const r = await x.guard.startClass(x.chat, x.rest.slice(0, 120), { by: 'owner' });
  if (r.error) return x.reply(`${r.error} End it with ${x.p}endclass`);
  return null;
}, { aliases: ['class'] });
def('start', 'admin', 'AI teacher', 'start the waiting class now', async (x) => {
  const r = await x.guard.classroom.start(x.chat);
  if (r.error) return x.reply(r.error);
  return null;
});
def('endclass', 'admin', 'AI teacher', 'stop the class', async (x) => {
  return x.reply(x.guard.classroom.end(x.chat) ? '🛑 Class ended.' : 'No class is running.');
});
def('classsize', 'admin', 'AI teacher', 'number - reactions needed to start', async (x) => {
  if (!x.store.set(x.chat, 'classMin', Number(x.arg))) return x.reply(`Use ${x.p}classsize 3 (1 to 50). Now: ${x.s.classMin}`);
  return x.reply(`✅ A class starts when ${x.arg} ${x.arg === '1' ? 'person reacts' : 'people react'}.`);
});

const whenHelp = (x, name, what) => `Use ${x.p}${name} 2026-12-26 17:00 ${what} (or: tomorrow 17:00, 17:00, in 2h)`;
def('schedule', 'admin', 'AI teacher', '2026-12-26 17:00 topic - one class at a set time', async (x) => {
  const w = parseWhen(x.rest, x.store.state.timezone || 'UTC');
  if (!w || !w.rest) return x.reply(whenHelp(x, 'schedule', 'SQL injection'));
  if (w.at < Date.now()) return x.reply('That time has already passed.');
  if (w.at > Date.now() + 90 * 86400000) return x.reply('Pick a time within the next 90 days.');
  const cls = x.store.addClass(x.chat, { topic: w.rest, at: w.at, label: w.label });
  return x.reply(cls ? `🗓️ Class on *${cls.topic}* set for ${cls.label}.` : 'The topic must be 2 to 120 characters, and up to 30 classes can wait per group.');
});
def('classes', 'admin', 'AI teacher', 'classes waiting to start', async (x) => {
  const list = x.store.scheduledClasses(x.chat);
  const daily = x.s.dailyTime && x.s.dailyOn && x.s.syllabus.length ? `Every day at ${x.s.dailyTime}${x.s.dailyUntil ? ` until ${x.s.dailyUntil}` : ''}. Next: ${x.store.peekTopic(x.chat)}` : '';
  if (!list.length && !daily) return x.reply(`No classes planned. ${whenHelp(x, 'schedule', 'topic')}`);
  return x.reply(['🗓️ *Classes*', daily, ...list.map((c, i) => `${i + 1}. ${c.label}: ${c.topic}`), list.length ? `\nCancel one with ${x.p}cancelclass 1` : ''].filter(Boolean).join('\n'));
});
def('cancelclass', 'admin', 'AI teacher', 'number - cancel a scheduled class (numbers from classes)', async (x) => {
  const c = x.store.scheduledClasses(x.chat)[Number(x.arg) - 1];
  if (!c) return x.reply(`Use ${x.p}cancelclass 1. See the numbers with ${x.p}classes`);
  x.store.removeClass(x.chat, c.id);
  return x.reply(`🗑️ Cancelled: ${c.topic} (${c.label}).`);
});
def('homework', 'admin', 'AI teacher', '[2026-12-27 18:00] task - set homework the AI marks; off closes it', async (x) => {
  const now = x.store.homework(x.chat);
  if (!x.rest) return x.reply(now ? `📝 Open homework: ${now.text}\n${now.due ? `Due ${now.label}. ` : ''}${Object.keys(now.answers).length} answered. Close it with ${x.p}homework off` : `Use ${x.p}homework tomorrow 18:00 Explain what an IP address is, in your own words.`);
  if (x.arg === 'off') return (await x.guard.classroom.closeHomework(x.chat)) ? null : x.reply('No homework is open.');
  if (!x.guard.teacher || !x.guard.teacher.ready) return x.reply(AI_OFF);
  if (now) return x.reply(`Homework is already open. Close it first with ${x.p}homework off`);
  const w = parseWhen(x.rest, x.store.state.timezone || 'UTC');
  const text = (w ? w.rest : x.rest).slice(0, 1500);
  if (text.length < 5) return x.reply('Write the task after the time.');
  if (w && w.at < Date.now()) return x.reply('That time has already passed.');
  if (!x.s.ai) x.store.set(x.chat, 'ai', true);
  await x.guard.classroom.setHomework(x.chat, { text, due: w ? w.at : 0, label: w ? w.label : '' });
  return null;
});
def('submit', 'public', 'AI teacher', 'answer - hand in homework (or reply to it)', async (x) => {
  if (!x.s.ai || !x.guard.teacher || !x.guard.teacher.ready) return null;
  if (!x.store.homework(x.chat)) return x.reply('No homework is open right now.');
  await x.guard.classroom.onHomework(x, x.rest);
  return null;
});
def('progress', 'public', 'Points', '[person] - what someone knows and should revise', async (x) => {
  if (!x.owner && !x.s.studentCommands) return null;
  const t = x.owner || x.admin ? target(x.msg, x.args, x.meta) : null;
  const who = t ? t.jid : x.guard.member(x.meta, x.sender).jid;
  const rec = memory.record(x.store, x.chat, who);
  const r = x.store.pointsOf(x.chat, who);
  const strong = memory.strongTopics(rec, 5);
  const weak = memory.weakTopics(rec, 5);
  return x.reply([
    `📈 ${at(who)}`,
    `*${r.points}* points, ${r.classes} classes, ${r.correct} of ${r.quizzes} quizzes right`,
    rec && rec.level ? `Level: ${rec.level}` : '',
    strong.length ? `Good at: ${strong.join(', ')}` : '',
    weak.length ? `Revise: ${weak.join(', ')}` : '',
    !strong.length && !weak.length ? 'Ask questions and answer quizzes, and I will learn what to help with.' : ''
  ].filter(Boolean).join('\n'), { mentions: [who] });
});
def('forgetme', 'public', 'Points', 'erase what the AI remembers about you', async (x) => {
  const me = x.guard.member(x.meta, x.sender).jid;
  const had = memory.forget(x.store, x.chat, me);
  if (x.guard.teacher) x.guard.teacher.turns.delete(`${x.chat}|${me}`);
  return x.reply(had ? '🧽 Done. I have forgotten what I learned about you here. Your points stay.' : 'I have nothing saved about you here.');
});
def('hardtopics', 'admin', 'AI teacher', 'what the group finds hard', async (x) => {
  const list = memory.groupTopics(x.store, x.chat).filter((t) => t.score > 0).slice(0, 8);
  if (!list.length) return x.reply('Nothing stands out yet. Quizzes and questions show me what is hard.');
  return x.reply(`🧩 *Hard for this group*\n${list.map((t, i) => `${i + 1}. ${t.topic}: ${t.weak} ${t.weak === 1 ? 'student' : 'students'} struggling`).join('\n')}\n\nTeach the first one again with ${x.p}revise`);
});
def('revise', 'admin', 'AI teacher', 'a class on what the group finds hardest', async (x) => {
  const t = memory.groupTopics(x.store, x.chat).find((e) => e.score > 0);
  if (!t) return x.reply('Nothing stands out as hard yet. Give a quiz first.');
  const r = await x.guard.startClass(x.chat, `Revision: ${t.topic}`, { by: 'owner' });
  return r.error ? x.reply(r.error) : null;
});
def('post', 'admin', 'Group', '2026-12-26 09:00 text - post a message at a set time (start the text with @all to notify everyone)', async (x) => {
  const w = parseWhen(x.rest, x.store.state.timezone || 'UTC');
  if (!w || !w.rest) return x.reply(whenHelp(x, 'post', 'Class starts by 6 today'));
  if (w.at < Date.now()) return x.reply('That time has already passed.');
  if (w.at > Date.now() + 90 * 86400000) return x.reply('Pick a time within the next 90 days.');
  const everyone = /^@all\b/i.test(w.rest);
  const post = x.store.addPost(x.chat, { text: w.rest.replace(/^@all\b\s*/i, ''), at: w.at, label: w.label, everyone });
  return x.reply(post ? `🕒 I will post that on ${post.label}${everyone ? ' and notify everyone' : ''}.` : 'Up to 30 messages can wait per group.');
});
def('posts', 'admin', 'Group', 'messages waiting to be posted', async (x) => {
  const list = x.store.posts(x.chat);
  return x.reply(list.length ? `🕒 *Waiting to be posted*\n${list.map((p, i) => `${i + 1}. ${p.label}: ${p.text.slice(0, 120)}`).join('\n')}\n\nCancel one with ${x.p}cancelpost 1` : 'No messages are waiting.');
});
def('cancelpost', 'admin', 'Group', 'number - cancel a waiting message (numbers from posts)', async (x) => {
  const p = x.store.posts(x.chat)[Number(x.arg) - 1];
  if (!p) return x.reply(`Use ${x.p}cancelpost 1. See the numbers with ${x.p}posts`);
  x.store.removePost(x.chat, p.id);
  return x.reply('🗑️ Cancelled. It will not be posted.');
});
def('do', 'owner', 'General', 'say it in your own words - or start with "Shield, ..."', async (x) => {
  if (!x.guard.brain.ready) return x.reply(AI_OFF);
  if (!x.rest) return x.reply(`Use ${x.p}do close the group and set a class on Nmap tomorrow at 5pm`);
  const r = await x.guard.brain.hear({ ...x, text: `shield ${x.rest}` });
  return r && r.question ? x.guard.askAi({ ...x, question: r.question, quoted: '' }) : r;
}, { group: false });
def('daily', 'admin', 'AI teacher', '18:00 [until 2027-01-06] or off - a class every day from the syllabus', async (x) => {
  const usage = `Use ${x.p}daily 18:00, ${x.p}daily 18:00 until 2027-01-06, or ${x.p}daily off`;
  const [time = '', word, date] = x.rest.split(/\s+/);
  const v = time.toLowerCase() === 'off' ? '' : time;
  if (word && (word.toLowerCase() !== 'until' || !date)) return x.reply(usage);
  if (!x.store.set(x.chat, 'dailyTime', v)) return x.reply(usage);
  if (!x.store.set(x.chat, 'dailyUntil', v ? date || '' : '')) return x.reply(usage);
  if (!v) return x.reply('⏰ Daily class is off.');
  const extra = x.s.syllabus.length ? '' : `\nAdd topics first: ${x.p}syllabus Topic one; Topic two; Topic three`;
  const end = date ? `, until ${date},` : '';
  return x.reply(`⏰ Every day at ${v} (${x.store.state.timezone})${end} I'll start a class on the next syllabus topic.${extra}`);
});
def('syllabus', 'admin', 'AI teacher', 'topic; topic; topic - the daily class order', async (x) => {
  if (!x.rest) {
    const list = x.s.syllabus;
    return x.reply(list.length ? `📚 *Syllabus* (${list.length})\n${list.map((t, i) => `${i + 1}. ${t}`).join('\n')}` : `No syllabus yet. Use ${x.p}syllabus Networking basics; Linux; Nmap; Web basics`);
  }
  x.store.set(x.chat, 'syllabus', x.rest);
  const g = x.store._group(x.chat);
  g.syllabusNext = 0;
  x.store.save(true);
  return x.reply(`✅ Saved ${x.store.settings(x.chat).syllabus.length} topics. The daily class starts from topic 1.`);
});
def('persona', 'owner', 'AI teacher', 'text - how you teach and talk', async (x) => {
  if (!x.rest) return x.reply(`Describe how you teach, for example:\n${x.p}persona I teach JSS2 maths. I am patient, use Nigerian everyday examples, and always ask a check question.\n\nNow: ${x.store.state.ai && x.store.state.ai.persona ? x.store.state.ai.persona : '(not set)'}`);
  x.store.setAi('persona', x.rest);
  return x.reply('✅ Saved. The AI teacher will teach like this.');
}, { group: false });
def('myname', 'owner', 'AI teacher', 'name - what students call you', async (x) => {
  if (!x.rest) return x.reply(`Use ${x.p}myname Mr. Rhizzy`);
  x.store.setAi('teacher', x.rest);
  return x.reply(`✅ The AI will introduce itself as ${x.rest}'s assistant.`);
}, { group: false });
def('note', 'owner', 'AI teacher', 'text - add to the course notes', async (x) => {
  if (!x.rest) return x.reply(`Use ${x.p}note followed by lesson notes, facts or answers you want the AI to use.`);
  const now = (x.store.state.ai && x.store.state.ai.notes) || '';
  const next = `${now}\n${x.rest}`.trim();
  if (next.length > 30000) return x.reply('The notes are full (30,000 characters). Remove some on the dashboard.');
  x.store.setAi('notes', next);
  return x.reply(`✅ Added. Notes: ${next.length.toLocaleString()} of 30,000 characters.`);
}, { group: false });
def('notes', 'owner', 'AI teacher', 'see how much is in the notes', async (x) => {
  const n = (x.store.state.ai && x.store.state.ai.notes) || '';
  return x.reply(n ? `📒 Notes: ${n.length.toLocaleString()} of 30,000 characters.\nStarts with: ${n.slice(0, 300)}${n.length > 300 ? '…' : ''}\n\nEdit them on the dashboard, or ${x.p}clearnotes` : `No notes yet. Add some with ${x.p}note`);
}, { group: false });
def('clearnotes', 'owner', 'AI teacher', 'delete all course notes', async (x) => {
  x.store.setAi('notes', '');
  return x.reply('🗑️ Notes cleared.');
}, { group: false });
def('forgetstyle', 'owner', 'AI teacher', 'forget the writing samples it learned from you', async (x) => {
  if (x.store.state.ai) x.store.state.ai.style = [];
  x.store.save(true);
  return x.reply('✅ Forgotten. It will learn your style again from your next messages.');
}, { group: false });

// ------------------------------------------------------------------ owner

def('access', 'owner', 'Owner', 'owner / admins - who can command me', async (x) => {
  if (!x.store.setGlobal('access', x.arg)) return x.reply(`Use ${x.p}access owner (only you) or ${x.p}access admins (you and group admins). Now: ${x.store.state.access}`);
  return x.reply(x.arg === 'owner' ? '🔐 Only the owner can command me now. Everyone else gets a warning.' : '🔓 Group admins can use my group commands too.');
}, { group: false });
for (const [name, add] of [['addowner', true], ['delowner', false]]) {
  def(name, 'owner', 'Owner', `number - ${add ? 'add' : 'remove'} a co-owner`, async (x) => {
    const t = target(x.msg, x.args, x.meta);
    const phone = t && ids.phoneOf(t.ids);
    if (!phone) return x.reply(`Use ${x.p}${name} 2348012345678 (their number, not a tag, if their number is hidden).`);
    const now = x.store.state.owners;
    x.store.setGlobal('owners', add ? [...now, phone] : now.filter((n) => n !== phone));
    return x.reply(add ? `👑 +${phone} is now an owner.` : `+${phone} is no longer an owner.`);
  }, { group: false });
}
def('owners', 'owner', 'Owner', 'list owners', async (x) => {
  const list = x.guard.ownerNumbers();
  await x.reply(`👑 *Owners*\nThe linked number${list.length ? `\n${list.map((n) => `+${n}`).join('\n')}` : ''}`);
}, { group: false });
for (const [name, add] of [['trust', true], ['untrust', false]]) {
  def(name, 'owner', 'Owner', add ? 'never moderate this person' : 'moderate this person again', async (x) => {
    const t = target(x.msg, x.args, x.meta);
    if (!t) return x.reply(NEED_TARGET);
    if (add) x.store.whitelist(t.ids);
    else x.store.unwhitelist(t.ids);
    return x.reply(add ? '✅ Trusted. I will not moderate them.' : '✅ No longer trusted.');
  }, { group: false });
}
def('trusted', 'owner', 'Owner', 'list trusted people', async (x) => {
  const list = x.store.state.whitelist;
  await x.reply(list.length ? list.map((i) => `• ${i.split('@')[0]}`).join('\n') : 'Nobody is trusted yet.');
}, { group: false });
def('timezone', 'owner', 'Owner', 'Africa/Lagos - for daily open/close', async (x) => {
  const tz = x.args[0] || '';
  if (!x.store.setGlobal('timezone', tz)) return x.reply(`Use ${x.p}timezone Africa/Lagos (a name like Europe/London). Now: ${x.store.state.timezone}`);
  return x.reply(`🌍 Time zone set to ${tz}.`);
}, { group: false });

// Bot-wide switches (owner only). Each keeps its other settings while off.
const GLOBAL_SWITCHES = {
  report: ['reportOn', 'your evening report'],
  learnstyle: ['learnStyle', 'the AI learning your writing style'],
  testmode: ['dryRun', 'test mode: detect and log, but delete and remove nothing'],
  blockattackers: ['blockAttackers', 'blocking critical attackers on the linked number'],
  allgroups: ['allGroups', 'reading every group, even where the bot is not an admin (slow on a free server)']
};
for (const [cmd, [key, what]] of Object.entries(GLOBAL_SWITCHES)) {
  def(cmd, 'owner', 'Owner', `on/off - ${what}`, async (x) => {
    const now = key === 'dryRun' || key === 'blockAttackers' ? !!x.guard.config[key] : key === 'allGroups' ? x.store.state[key] === true : x.store.state[key] !== false;
    if (x.arg !== 'on' && x.arg !== 'off') return x.reply(`Use ${x.p}${cmd} on or ${x.p}${cmd} off. Now: ${now ? 'on' : 'off'}`);
    const v = x.arg === 'on';
    x.store.setGlobal(key, v);
    if (key === 'dryRun' || key === 'blockAttackers') x.guard.config[key] = v;
    return x.reply(`${v ? '✅' : '❌'} ${what}: ${x.arg}.`);
  }, { group: false });
}

// ------------------------------------------------------------------ dispatch

const BY_NAME = new Map();
for (const c of COMMANDS) for (const n of [c.name, ...c.aliases]) BY_NAME.set(n, c);

function parse(text, prefix) {
  const body = text.slice(prefix.length).trimStart();
  const word = (body.split(/\s+/)[0] || '').toLowerCase();
  return { word, rest: body.slice(word.length).trim() };
}

function find(text, prefix) {
  if (!text.startsWith(prefix)) return null;
  const { word } = parse(text, prefix);
  return /^[a-z]{2,15}$/.test(word) ? BY_NAME.get(word) || null : null;
}

function allowed(cmd, { owner, admin, access }) {
  if (cmd.level === 'public' || owner) return true;
  return cmd.level === 'admin' && access === 'admins' && !!admin;
}

function menu(x) {
  const lines = [`🛡️ *${x.guard.config.botName}*`, `_${x.owner ? 'Owner' : 'Admin'} menu. Reply to a person, tag them or add their number where needed._`];
  let cat = '';
  for (const c of COMMANDS) {
    if (!allowed(c, { owner: x.owner, admin: x.admin, access: x.store.state.access }) || (!x.group && c.group)) continue;
    if (c.category !== cat) {
      cat = c.category;
      lines.push('', `*${cat}*`);
    }
    // "on/off - what it does" reads as arguments; a plain phrase is a description.
    lines.push(c.usage.includes(' - ') ? `${x.p}${c.name} ${c.usage}` : `${x.p}${c.name} - ${c.usage}`);
  }
  if (!x.group) lines.push('', '_Group commands appear when you use .menu inside a group._');
  return lines.join('\n');
}

async function handle(c) {
  const { guard, msg, chat, group, text, cmd } = c;
  const p = guard.config.prefix;
  const { rest } = parse(text, p);
  const args = rest ? rest.split(/\s+/) : [];
  const x = {
    ...c,
    p, rest, args,
    arg: (args[0] || '').toLowerCase(),
    store: guard.store,
    sock: guard.sock,
    s: group ? guard.store.settings(chat) : {},
    // The owner's plain words can come from another chat or the dashboard: c.say answers there.
    reply: c.say || ((t, extra = {}) => guard.send(chat, t, { quoted: c.replyTo || msg, ...extra })),
    run: async (name, fn, ok, extra) => x.reply((await guard.queue.run(name, fn)) ? ok : NOT_ADMIN, extra)
  };
  if (cmd.group && !group) return x.reply(`Use ${p}${cmd.name} inside the group.`);
  // Commands that act on members or settings work from fresh facts.
  if (group && cmd.level !== 'public') x.meta = (await guard.meta(chat, true)) || c.meta;
  if (group && !x.meta) return x.reply('I could not read this group. Try again in a moment.');
  // Someone demoted a moment ago loses admin commands at once.
  if (group && !c.owner && cmd.level === 'admin' && !ids.isAdmin(x.meta, c.sender)) return x.reply('⛔ Only the owner can command me.');
  await cmd.run(x);
  return true;
}

module.exports = { handle, find, allowed, target, menu, COMMANDS };
