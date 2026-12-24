/** Small building blocks shared by every page of the dashboard. */

export const $ = (id) => document.getElementById(id);

/** el('p', { className: 'x' }, 'text', child, ...) - falsy children are skipped */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (k === 'aria' || k === 'data') for (const [a, x] of Object.entries(v)) node.setAttribute(`${k}-${a}`, x);
    else if (k === 'vars') for (const [a, x] of Object.entries(v)) node.style.setProperty(`--${a}`, x);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.flat(3).filter((c) => c || c === 0));
  return node;
}

/** set when the session has ended; app.js shows the sign-in page */
export const session = { onEnd() {}, reload: async () => {} };

export async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
  } catch {
    throw new Error('Cannot reach the bot. Check your internet, or wait a minute if it is restarting.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') session.onEnd();
  if (!res.ok) throw new Error(data.error || 'The bot is restarting. Try again in a minute.');
  return data;
}

let toastTimer;
export function toast(text, bad = false) {
  const t = $('toast');
  t.textContent = text;
  t.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, bad ? 7000 : 2600);
}

/** run something for a button: busy while it works, a toast when it is done */
export async function act(btn, fn, done) {
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (done) toast(typeof done === 'function' ? done(r) : done);
    await session.reload(true);
    return r;
  } catch (e) {
    toast(e.message, true);
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function button(label, onClick, { quiet = true, danger = false, disabled = false, title } = {}) {
  return el('button', { type: 'button', className: `btn${quiet ? ' quiet' : ''}${danger ? ' danger' : ''}`, textContent: label, disabled, title, on: { click: (e) => onClick(e.currentTarget) } });
}

/** a button that asks once more before it acts */
export function sureButton(label, sure, onClick, opts = {}) {
  let armed = null;
  const b = button(label, () => {
    if (armed) {
      clearTimeout(armed);
      armed = null;
      b.textContent = label;
      b.classList.remove('armed');
      return onClick(b);
    }
    b.textContent = sure;
    b.classList.add('armed');
    armed = setTimeout(() => { armed = null; b.textContent = label; b.classList.remove('armed'); }, 5000);
    return null;
  }, { danger: true, ...opts });
  return b;
}

export function toggle(checked, label, hint, onChange) {
  const box = el('input', { type: 'checkbox', className: 'switch', role: 'switch', checked: !!checked, on: { change: () => onChange(box.checked, box) } });
  return el('label', { className: 'toggle' }, box, el('span', {}, el('b', {}, label), hint ? el('small', {}, hint) : null));
}

export function field(label, input, { wide = false, hint } = {}) {
  return el('label', { className: `field${wide ? ' wide' : ''}` }, el('span', {}, label), input, hint ? el('small', {}, hint) : null);
}

export function select(options, value, onChange) {
  const s = el('select', { on: { change: () => onChange && onChange(s.value, s) } }, options.map(([v, t]) => el('option', { value: v, textContent: t, selected: v === value })));
  return s;
}

/** half-written text survives a page redraw */
const drafts = new Map();
export function draft(key, input) {
  if (drafts.has(key)) input.value = drafts.get(key);
  input.addEventListener('input', () => drafts.set(key, input.value));
  return input;
}
export const clearDraft = (...keys) => keys.forEach((k) => drafts.delete(k));

export function ago(ts, now = Date.now()) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

export const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
export const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
export const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const shortDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function section(title, aside, ...children) {
  return el('section', { className: 'block' }, el('div', { className: 'block-head' }, el('h2', {}, title), aside), ...children);
}

export const empty = (text, extra) => el('div', { className: 'empty' }, el('p', {}, text), extra);

/** one series of bars, one per day, with the value on hover, focus and tap */
export function barChart(days, key, { unit, label }) {
  const max = Math.max(1, ...days.map((d) => d[key] || 0));
  const total = days.reduce((n, d) => n + (d[key] || 0), 0);
  if (!total) return empty(`No ${unit}s counted yet. This fills up from today.`);
  const read = el('p', { className: 'chart-read' });
  const rest = () => { read.textContent = `${plural(total, unit)} in ${days.length} days. Busiest: ${plural(max, unit)}.`; };
  rest();
  const show = (d) => { read.textContent = `${shortDay(d.day)}: ${plural(d[key] || 0, unit)}`; };
  return el('figure', { className: 'chart', aria: { label } }, read,
    el('div', { className: 'bars', on: { pointerleave: rest } }, days.map((d, i) => el('button', {
      type: 'button', className: `bar${i === days.length - 1 ? ' today' : ''}`, vars: { h: (d[key] || 0) / max },
      aria: { label: `${shortDay(d.day)}: ${plural(d[key] || 0, unit)}` },
      on: { pointerenter: () => show(d), focus: () => show(d), blur: rest, click: () => show(d) }
    }))),
    el('div', { className: 'bar-axis', aria: { hidden: 'true' } }, el('span', {}, shortDay(days[0].day)), el('span', {}, 'Today')));
}
