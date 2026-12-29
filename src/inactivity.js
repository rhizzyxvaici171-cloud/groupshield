'use strict';

/**
 * Inactive members, step by step (only in groups where it is switched on):
 *
 *   1. silent for N days       -> tagged with a friendly "sit up" (morning check)
 *   2. still silent N more days -> warned: removed today at the removal time
 *   3. still silent at that time -> removed
 *
 * Any message or reaction at any step starts them over. Admins, owners,
 * trusted members and the bot itself are never touched. New members get N
 * days from the day they joined, and the bot only counts days it has watched:
 * time it was offline does not count.
 */

const ids = require('./ids');

const DAY = 24 * 3600000;
const MAX_REMOVALS_PER_DAY = 20; // a safety cap, in case something is wrong
const TAGS_PER_MESSAGE = 40;

function chunk(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

const tag = (j) => `@${j.split('@')[0]}`;

/** members the rules apply to */
function eligible(guard, jid, meta) {
  const self = ids.selfIds(guard.sock);
  return (meta.participants || [])
    .filter((p) => !p.admin)
    .map((p) => ({ jid: ids.normalize(p.id), all: ids.participantIds(p) }))
    .filter((m) => !ids.overlaps(m.all, self) && !guard.isOwner(m.all) && !guard.store.isWhitelisted(m.all));
}

/** the morning check: nudge the newly silent, warn the still silent */
async function morningCheck(guard, jid, { now = Date.now(), removeAt }) {
  const s = guard.store.settings(jid);
  const meta = await guard.meta(jid, true);
  if (!meta) return { error: 'no group info' };
  const g = guard.store.inactiveState(jid);
  const limit = s.inactiveDays * DAY;
  // Time the bot itself was off is not the member's silence.
  const silentFor = (since) => now - since - guard.store.offlineSince(since);
  const nudge = [];
  const warn = [];
  for (const m of eligible(guard, jid, meta)) {
    const state = g.inactive[m.jid];
    if (!state) {
      if (silentFor(guard.store.lastSeen(jid, m.jid)) >= limit) {
        nudge.push(m.jid);
        guard.store.setInactive(jid, m.jid, { stage: 'nudged', at: now });
      }
    } else if (state.stage === 'nudged' && silentFor(state.at) >= limit) {
      warn.push(m.jid);
      guard.store.setInactive(jid, m.jid, { stage: 'warned', at: now, removeAt });
    }
  }
  const botAdmin = ids.isBotAdmin(guard.sock, meta);
  for (const group of chunk(nudge, TAGS_PER_MESSAGE)) {
    await guard.send(jid, `📣 ${group.map(tag).join(' ')}\n\nWe haven't heard from you in ${s.inactiveDays} day${s.inactiveDays === 1 ? '' : 's'}. *Sit up!* 📚 Say hi, react to a message, ask a question or join the next class.`, { mentions: group });
  }
  const when = new Date(removeAt).toLocaleTimeString('en-GB', { timeZone: guard.store.state.timezone || 'UTC', hour: '2-digit', minute: '2-digit' });
  for (const group of chunk(warn, TAGS_PER_MESSAGE)) {
    await guard.send(jid, `⚠️ ${group.map(tag).join(' ')}\n\nStill no activity since the last reminder. *You will be removed today at ${when}* unless you send a message or react to one before then.`, { mentions: group });
  }
  if (warn.length && !botAdmin) await guard.alert([`⚠️ ${warn.length} inactive member(s) were warned in ${meta.subject}, but I am not an admin there, so I cannot remove them.`]);
  return { nudged: nudge, warned: warn };
}

/** at the removal time: remove the warned members who stayed silent */
async function removeWarned(guard, jid, { now = Date.now() } = {}) {
  const g = guard.store.inactiveState(jid);
  const due = Object.entries(g.inactive).filter(([, st]) => st.stage === 'warned' && st.removeAt && st.removeAt <= now).map(([m]) => m);
  if (!due.length) return { removed: [] };
  const meta = await guard.meta(jid, true);
  if (!meta || !ids.isBotAdmin(guard.sock, meta)) {
    await guard.alert([`⚠️ ${due.length} inactive member(s) are due for removal, but I am not an admin in that group.`]);
    return { removed: [], error: 'not admin' };
  }
  const still = new Set(eligible(guard, jid, meta).map((m) => m.jid));
  const removed = [];
  for (const m of due) {
    guard.store.clearInactive(jid, m);
    if (!still.has(m)) continue; // left, became admin, or was trusted in the meantime
    if (removed.length >= MAX_REMOVALS_PER_DAY) break;
    if (await guard.kick(jid, m)) removed.push(m);
  }
  if (removed.length) {
    guard.store.incident({ type: 'inactive', group: jid, name: String(meta.subject || ''), who: removed.map((r) => `+${r.split('@')[0]}`).join(', ').slice(0, 300), detail: 'no activity after a reminder and a warning', action: 'removed' });
    for (const group of chunk(removed, TAGS_PER_MESSAGE)) {
      await guard.send(jid, `👋 Removed for inactivity: ${group.map(tag).join(' ')}\nThey can be added back any time.`, { mentions: group });
    }
  }
  return { removed };
}

/** who is on the way out, for .atrisk and the dashboard */
function atRisk(store, jid) {
  const g = store.state.groups[jid];
  const list = Object.entries((g && g.inactive) || {});
  return {
    nudged: list.filter(([, s]) => s.stage === 'nudged').map(([m]) => m),
    warned: list.filter(([, s]) => s.stage === 'warned').map(([m, s]) => ({ member: m, removeAt: s.removeAt }))
  };
}

module.exports = { morningCheck, removeWarned, atRisk, DAY };
