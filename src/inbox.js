'use strict';

/**
 * Which chats the bot reads at all.
 *
 * The linked number is often a personal one that sits in a hundred groups or
 * more. Every message in every one of them has to be decrypted, one at a time,
 * before the next; on a small free server the line grows faster than it moves
 * and the owner's own commands wait behind thousands of strangers' messages.
 * So, unless told otherwise, the bot reads only the groups it looks after:
 * those where it is an admin, and those the owner has set up. Everything else
 * is acknowledged and dropped without being decrypted. Direct chats are always
 * read.
 */

const isGroup = (jid) => typeof jid === 'string' && jid.endsWith('@g.us');

/** chats that are never commands or members: statuses, broadcasts, channels */
const isNoise = (jid) => typeof jid === 'string' && (jid.endsWith('@broadcast') || jid.endsWith('@newsletter'));

/**
 * watched: the groups to read, or null while that is not known yet (before
 * the first group list); then nothing is dropped.
 */
function shouldIgnore(jid, { allGroups = false, watched = null } = {}) {
  if (!jid) return false;
  if (isNoise(jid)) return true;
  if (!isGroup(jid) || allGroups || !watched) return false;
  return !watched.has(jid);
}

/** the groups the owner has set up: anything changed from the defaults, or a class planned */
function configuredGroups(store) {
  const out = [];
  for (const [jid, g] of Object.entries(store.state.groups || {})) {
    if (!g) continue;
    const changed = g.settings && Object.keys(g.settings).length > 0;
    const planned = (Array.isArray(g.classes) && g.classes.length > 0) || (Array.isArray(g.scheduled) && g.scheduled.length > 0);
    if (changed || planned) out.push(jid);
  }
  return out;
}

/** the set shouldIgnore needs, from the saved admin list and the groups set up */
function watchedGroups(store) {
  const admin = store.state.watched;
  if (!Array.isArray(admin)) return null; // group list not read yet
  return new Set([...admin, ...configuredGroups(store)]);
}

module.exports = { shouldIgnore, watchedGroups, configuredGroups, isNoise };
