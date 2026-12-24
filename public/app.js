/** The dashboard: signing in, moving between pages, the command box, refreshing. */

import { $, el, api, session, button } from './ui.js';
import { today, groups, group, teacher, shield, settings, connection, STATUS } from './views.js';

const PAGES = [
  ['today', 'Today', 'M4 5h16v15H4zM4 10h16M9 3v4M15 3v4'],
  ['groups', 'Groups', 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2.5 19c.5-3.5 2.5-5 5.5-5s5 1.5 5.5 5M16 11a2.5 2.5 0 1 0 0-5M16.5 14c2.5.2 4.2 1.7 4.7 5'],
  ['teacher', 'Teacher', 'M3 8.5 12 4l9 4.5L12 13zM7 11v5c2.5 2.5 7.5 2.5 10 0v-5M21 8.5V15'],
  ['shield', 'Shield', 'M12 3l7.5 2.8v5.7c0 4.5-3 7.7-7.5 9.5-4.5-1.8-7.5-5-7.5-9.5V5.8zM9 12l2.2 2.2L15.2 10'],
  ['settings', 'Settings', 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.8v4.400M9 14.8v4.400']
];

let state = null;
let timer = null;
let drawn = '';
let waitingRedraw = false;

const route = () => {
  const parts = (location.hash.slice(1) || 'today').split('/').map(decodeURIComponent);
  return PAGES.some(([id]) => id === parts[0]) ? parts : ['today'];
};

function icon(d) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  svg.append(p);
  return svg;
}

function draw(force = false) {
  if (!state) return;
  const parts = route();
  // Times that tick on their own must not cause a redraw.
  const { now, clock, health, ...steady } = state;
  const sig = JSON.stringify([parts, steady, clock && clock.day]);
  if (sig === drawn && !force) return;
  const view = $('view');
  const at = document.activeElement;
  // Never pull the page away from under someone who is typing.
  if (!force && view.contains(at) && at.matches('input:not([type=checkbox]), textarea, select')) {
    waitingRedraw = true;
    return;
  }
  waitingRedraw = false;
  const moved = !drawn || JSON.stringify(JSON.parse(drawn)[0]) !== JSON.stringify(parts);
  drawn = sig;
  const g = parts[0] === 'groups' && parts[1] ? state.groups.find((x) => x.id === parts[1]) : null;
  const page = g ? group(state, g, parts[2] || 'class') : { today, groups, teacher, shield, settings }[parts[0]](state);
  view.replaceChildren(...[page].flat());
  for (const a of $('nav').querySelectorAll('a')) {
    if (a.hash === `#${parts[0]}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (moved) window.scrollTo(0, 0);
}

function frame() {
  $('login').hidden = true;
  $('dash').hidden = false;
  $('bot-name').textContent = state.name;
  document.title = state.name;
  const link = $('link-state');
  link.dataset.state = state.status;
  link.textContent = `${STATUS[state.status] || state.status}${state.dryRun ? ', test mode' : ''}`;
  const n = $('notice');
  n.hidden = !state.error;
  n.textContent = state.error || '';
  // The command box: which group it speaks about.
  const pick = $('desk-group');
  const sig = JSON.stringify(state.groups.map((g) => [g.id, g.name]));
  if (pick.dataset.sig !== sig) {
    const keep = pick.value;
    pick.dataset.sig = sig;
    pick.replaceChildren(el('option', { value: '', textContent: 'Any group' }), ...state.groups.map((g) => el('option', { value: g.id, textContent: g.name })));
    pick.value = state.groups.some((g) => g.id === keep) ? keep : state.groups.length === 1 ? state.groups[0].id : '';
  }
  // The connection list shows running times, so it refreshes in place.
  const live = $('connection');
  if (live) live.replaceChildren(...connection(state));
}

async function load(force = false) {
  clearTimeout(timer);
  let wait = 10000;
  try {
    state = await api('state');
    frame();
    draw(force === true);
    if (state.status !== 'connected') wait = 3000;
  } catch (e) {
    if (!$('login').hidden) return;
    $('notice').hidden = false;
    $('notice').textContent = e.message;
  }
  clearTimeout(timer);
  timer = setTimeout(load, document.hidden ? 60000 : wait);
}

session.reload = load;
session.onEnd = () => {
  clearTimeout(timer);
  $('dash').hidden = true;
  $('login').hidden = false;
};

$('nav').append(...PAGES.map(([id, name, d]) => el('li', {}, el('a', { href: `#${id}` }, icon(d), el('span', {}, name)))));
window.addEventListener('hashchange', () => {
  const [page, id] = route();
  if (page === 'groups' && id) $('desk-group').value = id;
  draw(true);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('dash').hidden) load(); });
document.addEventListener('focusout', () => { if (waitingRedraw) setTimeout(draw, 150); });

// ------------------------------------------------------------ the command box

const box = $('desk-text');
const grow = () => { box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight, 180)}px`; };
box.addEventListener('input', grow);
box.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('desk').requestSubmit(); }
});

function answer(r) {
  const out = $('desk-out');
  out.hidden = false;
  const close = button('Close', () => { out.hidden = true; });
  const steps = (r.steps || []).length ? el('ul', { className: 'steps' }, r.steps.map((s) => el('li', {}, el('code', {}, s.text), s.group ? ` in ${s.group}` : ''))) : null;
  if (r.confirm) {
    out.replaceChildren(...[
      el('p', {}, el('b', {}, 'This needs your yes:')), steps,
      el('div', { className: 'actions' },
        button('Go ahead', (b) => ask({ confirm: r.confirm }, b), { quiet: false }),
        button('Leave it', () => { out.hidden = true; }))].filter(Boolean));
    return;
  }
  out.replaceChildren(...[r.say ? el('p', { className: 'said' }, r.say) : null, steps, ...(r.results || []).map((t) => el('p', { className: 'said' }, t)), el('div', { className: 'actions' }, close)].filter(Boolean));
}

async function ask(body, btn) {
  const out = $('desk-out');
  out.hidden = false;
  out.replaceChildren(el('p', { className: 'thinking' }, 'Working on it'));
  btn.disabled = true;
  try {
    const r = await api('do', body);
    answer(r);
    if (!r.confirm) { box.value = ''; grow(); }
    load();
  } catch (e) {
    out.replaceChildren(el('p', { className: 'problem' }, e.message));
  }
  btn.disabled = false;
}

$('desk').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!box.value.trim()) return box.focus();
  return ask({ text: box.value, group: $('desk-group').value }, $('desk-go'));
});

// ------------------------------------------------------------ signing in

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  $('login-error').textContent = '';
  try {
    await api('login', { password: $('password').value });
    $('password').value = '';
    await load();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
  btn.disabled = false;
});

load();
