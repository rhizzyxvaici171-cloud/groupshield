'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { shouldIgnore, watchedGroups } = require('../src/inbox');
const { Health } = require('../src/health');
const { Store } = require('../src/store');

const memStorage = () => {
  const mem = new Map();
  return { mem, get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => mem.set(k, v), keys: () => [], flushSoon: () => {} };
};

test('only the groups the bot looks after are read', () => {
  const watched = new Set(['1@g.us']);
  assert.equal(shouldIgnore('1@g.us', { watched }), false, 'a group where it is admin');
  assert.equal(shouldIgnore('2@g.us', { watched }), true, 'a group where it is a plain member');
  assert.equal(shouldIgnore('2349000000000@s.whatsapp.net', { watched }), false, 'direct chats always');
  assert.equal(shouldIgnore('123@lid', { watched }), false, 'direct chats with hidden numbers too');
  assert.equal(shouldIgnore('2@g.us', { watched, allGroups: true }), false, 'the owner can switch every group on');
  assert.equal(shouldIgnore('2@g.us', { watched: null }), false, 'nothing is dropped before the group list is known');
  assert.equal(shouldIgnore('status@broadcast', {}), true, 'statuses are never commands');
  assert.equal(shouldIgnore('1@newsletter', { allGroups: true }), true, 'channels are never commands');
  assert.equal(shouldIgnore(undefined, { watched }), false);
});

test('groups the owner has set up are read even where the bot is not admin', () => {
  const store = new Store(memStorage());
  assert.equal(watchedGroups(store), null, 'unknown until the first group list');
  store.setWatched(['1@g.us']);
  store.set('2@g.us', 'ai', true);
  store.addClass('3@g.us', { topic: 'Nmap', at: Date.now() + 3600000 });
  store.count('4@g.us', 'x@s.whatsapp.net'); // just chatting there does not count
  const w = watchedGroups(store);
  assert.deepEqual([...w].sort(), ['1@g.us', '2@g.us', '3@g.us']);
});

test('a stuck line of incoming messages is noticed, a moving one is not', () => {
  const h = new Health();
  const t0 = 1_000_000;
  h.arrived(t0);
  assert.equal(h.stuckMs(t0 + 10 * 60000), 0, 'one message with no result is not enough');
  h.arrived(t0 + 1000);
  h.arrived(t0 + 2000);
  assert.equal(h.stuckMs(t0 + 6 * 60000), 6 * 60000, 'three in, none out for six minutes');
  h.processed();
  assert.equal(h.stuckMs(t0 + 7 * 60000), 0, 'it moved');
  h.arrived(t0);
  h.arrived(t0);
  h.arrived(t0);
  h.connected();
  assert.equal(h.stuckMs(t0 + 7 * 60000), 0, 'a new connection starts clean');
  h.ignored();
  assert.equal(h.snapshot().ignored, 1);
});

test('busy groups do not rewrite the whole state on every message', () => {
  const storage = memStorage();
  let writes = 0;
  const set = storage.set;
  storage.set = (k, v) => { writes++; set(k, v); };
  const store = new Store(storage);
  for (let i = 0; i < 200; i++) store.count('1@g.us', `${i}@s.whatsapp.net`);
  assert.equal(writes, 0, 'waits a moment and writes once');
  store.writeNow();
  assert.equal(writes, 1);
  assert.ok(JSON.parse(storage.get('app:state')).groups['1@g.us'].activity['5@s.whatsapp.net']);
  store.setGlobal('allGroups', true);
  assert.equal(writes, 2, 'settings are written at once');
  assert.equal(store.setGlobal('allGroups', 'yes'), false);
  store.setWatched(['b@g.us', 'a@g.us']);
  store.setWatched(['a@g.us', 'b@g.us']);
  assert.equal(writes, 3, 'the same admin list is not written again');
});

test('stanzas the library leaves unanswered are counted', () => {
  const h = new Health();
  h.unhandled('status', 'media');
  h.unhandled('status', 'media');
  h.unhandled('status', 'text');
  const u = h.snapshot().unhandled;
  assert.equal(u['status/media'].n, 2);
  assert.equal(u['status/text'].n, 1);
  for (let i = 0; i < 30; i++) h.unhandled(`t${i}`);
  assert.ok(Object.keys(h.snapshot().unhandled).length <= 20, 'kept small');
});
