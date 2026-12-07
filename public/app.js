'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

/**
 * A group's settings, as sections of switches. Each switch may own settings
 * shown under it, greyed out while it is off (they are kept for later).
 * [setting, label, hint, [owned settings]]
 */
const SECTIONS = [
  ['Protection', [
    ['enabled', 'All protection in this group', 'The main switch. Off = the bot only watches.'],
    ['antibug', 'Crash and bug messages', 'Deleted for everyone; the sender is warned or removed.'],
    ['antispam', 'Spam and floods', 'Bursts and repeated messages.', ['floodCount', 'floodSeconds']],
    ['antiraid', 'Raids and mass joins', 'Locks the group for a while.', ['raidJoins', 'lockMinutes']],
    ['antitag', 'Status tags of the group', '"This group was mentioned" spam.'],
    ['antibot', 'Other bots', 'Deletes their replies; warns whoever called them.'],
    ['antiword', 'Banned words', '', ['words']],
    ['antifake', 'Numbers from other countries', 'Removed on join, join requests refused.', ['allowedCodes']]
  ], ['antilink', 'warnLimit']],
  ['AI teacher', [
    ['ai', 'AI teacher', 'Answers .ask, tags and replies to its answers.', ['aiTopic']],
    ['aiAuto', 'Answer questions without a tag', 'Any student message that looks like a question.'],
    ['pictureQuestions', 'Questions about pictures', 'Needs the Gemini key.'],
    ['anonQuestions', 'Anonymous questions', 'Students send .anon to the bot privately.'],
    ['studentCommands', 'Students can use .leaderboard, .points and .summary']
  ]],
  ['Classes', [
    ['studentClasses', 'Students can ask for a class', '"@bot teach us XSS", up to 3 a day.'],
    ['reminders', 'Reminder 10 minutes before a class'],
    ['dailyOn', 'Daily class', 'The next syllabus topic, every day.', ['dailyTime', 'dailyUntil', 'syllabus']],
    ['weeklyChampion', 'Student of the week', 'Sundays at 18:00.']
  ], ['classMin']],
  ['Inactive members', [
    ['inactivity', 'Remind, warn and remove inactive members', 'Silent for the set days: reminded. Silent again: warned, then removed at the set time. Admins are never removed.', ['inactiveDays', 'nudgeTime', 'removeTime']]
  ]],
  ['Group', [
    ['autoSchedule', 'Close and open every day', 'Only admins can talk while closed.', ['autoClose', 'autoOpen']],
    ['welcome', 'Welcome new members', 'With the rules.', ['rules']],
    ['goodbye', 'Say goodbye when someone leaves']
  ]]
];

/** how each setting is edited */
const FIELDS = {
  floodCount: ['number', 'Messages'], floodSeconds: ['number', 'Within seconds'],
  raidJoins: ['number', 'Joins per minute'], lockMinutes: ['number', 'Lock for minutes'],
  warnLimit: ['number', 'Warnings before removal'], classMin: ['number', 'Reactions needed to start a class'],
  inactiveDays: ['number', 'Days of silence per step'],
  nudgeTime: ['time', 'Check and remind at'], removeTime: ['time', 'Remove warned members at'],
  autoClose: ['time', 'Close at'], autoOpen: ['time', 'Open at'], dailyTime: ['time', 'Class at'], dailyUntil: ['date', 'Last class on (empty: no end)'],
  aiTopic: ['text', 'Subject of this group', 'e.g. Ethical Hacking'],
  allowedCodes: ['text', 'Allowed country codes', '234, 233'],
  words: ['area', 'Words (comma separated)', 'scam, idiot'],
  rules: ['area', 'Rules', 'Shown with .rules and the welcome message'],
  syllabus: ['area', 'Syllabus, one topic per line', 'Networking basics\nLinux\nNmap'],
  antilink: ['links', 'Links']
};
const STATUS = {
  starting: 'Starting', scan: 'Not linked', connecting: 'Connecting', connected: 'Protecting',
  replaced: 'Running elsewhere', banned: 'Refused by WhatsApp'
};

let timer = null;
let drawnGroups = '';
let drawnControl = '';
let drawnAi = '';
const openCards = new Set(); // group cards left open across refreshes
const classLists = new Map(); // group id -> its class list, refreshed on every poll

async function api(path, body) {
  const res = await fetch(`/api/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') showLogin();
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

function showLogin() {
  clearTimeout(timer);
  $('dash').hidden = true;
  $('login').hidden = false;
}

async function saveGlobal(name, value) {
  try {
    await api('global', { name, value });
    $('notice').textContent = '';
  } catch (e) {
    $('notice').textContent = e.message;
  }
  drawnControl = '';
  load();
}

function controlCard(s) {
  const access = el('select');
  for (const [v, t] of [['owner', 'Owner only'], ['admins', 'Owner and group admins']]) {
    access.append(el('option', { value: v, textContent: t, selected: s.access === v }));
  }
  access.addEventListener('change', () => saveGlobal('access', access.value));
  const owners = el('input', { value: s.owners.join(', '), placeholder: '2348012345678, 447700900123', inputMode: 'tel' });
  owners.addEventListener('change', () => saveGlobal('owners', owners.value));
  const tz = el('input', { value: s.timezone, placeholder: 'Africa/Lagos' });
  tz.addEventListener('change', () => saveGlobal('timezone', tz.value.trim()));
  const report = el('input', { type: 'time', value: s.reportTime || '21:00' });
  report.addEventListener('change', () => saveGlobal('reportTime', report.value));
  const sw = s.switches || {};
  const row = (key, label, hint, owned) => {
    const box = owned ? el('div', { className: 'owned' }, owned) : '';
    const setOff = (on) => {
      if (!owned) return;
      box.classList.toggle('off', !on);
      for (const i of box.querySelectorAll('input')) i.disabled = !on;
    };
    setOff(!!sw[key]);
    return el('div', { className: 'setting' },
      el('label', { className: 'switchrow' }, switchEl(sw[key], label, (on) => { setOff(on); saveGlobal(key, on); }),
        el('span', {}, el('b', { textContent: label }), el('small', { textContent: hint }))),
      box);
  };
  const fixed = s.envOwners.length ? `Also owners from OWNER_NUMBERS: ${s.envOwners.join(', ')}. ` : '';
  return el('div', { className: 'card' },
    el('div', { className: 'fields' },
      el('label', {}, 'Who can command the bot', access),
      el('label', {}, 'Owner numbers, with country code', owners),
      el('label', {}, 'Time zone', tz),
      el('p', { className: 'hint wide', textContent: `${fixed}The linked number is always an owner.` })),
    el('section', { className: 'gsection' },
      el('h3', { textContent: 'Bot-wide switches' }),
      row('reportOn', 'Evening report to me', 'Classes, attendance, top students, what protection caught.', el('label', {}, 'Send at', report)),
      row('learnStyle', 'Learn my writing style', 'The AI copies how you write from your messages in the groups.'),
      row('dryRun', 'Test mode', 'Detects and logs everything, but deletes and removes nothing. Good for a first day.'),
      row('blockAttackers', 'Block attackers', 'Also blocks people who send critical crash messages, on the linked number.'),
      row('allGroups', 'Read every group', 'Off: the bot reads only groups where it is an admin, and groups you have set up here; the rest are skipped unread so your commands are answered fast. On: every group, which can make the bot slow on a free server.')));
}

async function saveAi(name, value) {
  try {
    await api('ai', { name, value });
    $('notice').textContent = '';
  } catch (e) {
    $('notice').textContent = e.message;
  }
  drawnAi = '';
  load();
}

const KEY_HELP = {
  groq: 'Free key: console.groq.com → API Keys → Create API Key',
  gemini: 'Free key: aistudio.google.com → Get API key → Create API key',
  openrouter: 'Free key: openrouter.ai → Keys → Create Key'
};

function keyRow(slot, label, current, defaultProvider) {
  const provider = el('select');
  for (const [v, t] of [['groq', 'Groq'], ['gemini', 'Google Gemini'], ['openrouter', 'OpenRouter']]) {
    provider.append(el('option', { value: v, textContent: t, selected: (current ? current.provider : defaultProvider) === v }));
  }
  const key = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: current ? `Saved (${current.hint}). Paste a new key to replace it.` : 'Paste your API key here' });
  const help = el('p', { className: 'hint', textContent: KEY_HELP[provider.value] });
  provider.addEventListener('change', () => { help.textContent = KEY_HELP[provider.value]; });
  const result = el('p', { className: 'hint', role: 'status', textContent: current ? `Saved (${current.hint}${current.source === 'environment' ? ', from Render settings' : ''}).` : 'Not set.' });
  const saveBtn = el('button', { type: 'button', textContent: 'Save' });
  const testBtn = el('button', { type: 'button', className: 'quiet', textContent: 'Test', disabled: !current });
  const clearBtn = el('button', { type: 'button', className: 'quiet', textContent: 'Remove', hidden: !current || current.source !== 'dashboard' });
  async function store(value) {
    try {
      await api('aikey', { slot, provider: provider.value, key: value });
      key.value = '';
      drawnAi = '';
      await load();
    } catch (e) {
      result.textContent = e.message;
    }
  }
  saveBtn.addEventListener('click', () => {
    if (!key.value.trim()) { result.textContent = 'Paste a key first.'; return; }
    store(key.value);
  });
  clearBtn.addEventListener('click', () => store(''));
  testBtn.addEventListener('click', async () => {
    result.textContent = 'Testing…';
    try {
      const r = await api('aitest', { slot });
      result.textContent = `${r.ok ? '✅' : '❌'} ${r.message}`;
    } catch (e) {
      result.textContent = e.message;
    }
  });
  return el('div', { className: 'keyrow' },
    el('b', { textContent: label }),
    el('div', { className: 'keyfields' }, provider, key, saveBtn, testBtn, clearBtn),
    help, result);
}

function aiCard(ai) {
  const keys = el('div', { className: 'card stack' },
    keyRow('primary', 'Main AI key', ai.keys.primary, 'groq'),
    keyRow('fallback', 'Backup AI key (optional, used when the main one runs out)', ai.keys.fallback, 'gemini'),
    el('p', { className: 'hint', textContent: 'Keys are stored encrypted and never shown again in full.' }));
  if (!ai.ready) return el('div', { className: 'stack' }, keys);
  const name = el('input', { value: ai.teacher, placeholder: 'Mr. Rhizzy', maxLength: 60 });
  name.addEventListener('change', () => saveAi('teacher', name.value));
  const persona = el('textarea', { rows: 4, maxLength: 3000, value: ai.persona, placeholder: 'I teach JSS2 maths. I am patient, I use everyday Nigerian examples, and I always end with a question to check understanding.' });
  persona.addEventListener('change', () => saveAi('persona', persona.value));
  const notes = el('textarea', { rows: 10, maxLength: 30000, value: ai.notes, placeholder: 'Paste lesson notes, definitions, worked answers, the scheme of work... The AI prefers these over general knowledge.' });
  const count = el('span', { className: 'hint', textContent: `${ai.notes.length.toLocaleString()} / 30,000` });
  notes.addEventListener('input', () => { count.textContent = `${notes.value.length.toLocaleString()} / 30,000`; });
  notes.addEventListener('change', () => saveAi('notes', notes.value));
  return el('div', { className: 'stack' }, keys, el('div', { className: 'card stack' },
    el('p', { className: 'hint usage', textContent: `Using ${ai.providers.join(', then ')}. ${ai.today} of ${ai.dailyLimit} free questions used today. Learned from ${ai.styleSamples} of your messages.` }),
    el('label', {}, 'Your name, as students call you', name),
    el('label', {}, 'How you teach and talk', persona),
    el('label', {}, el('span', { className: 'row' }, 'Course notes', count), notes),
    el('p', { className: 'hint', textContent: 'Switch it on per group below. Students ask with .ask, by tagging the bot, or by replying to its answer.' })));
}

async function save(id, name, value) {
  try {
    await api('group', { id, name, value });
    $('notice').textContent = '';
  } catch (e) {
    $('notice').textContent = e.message;
    drawnGroups = '';
    load();
  }
}

/** an on/off switch; onChange gets the new value */
function switchEl(checked, label, onChange) {
  const box = el('input', { type: 'checkbox', className: 'switch', checked: !!checked, role: 'switch' });
  box.setAttribute('aria-label', label);
  box.addEventListener('change', () => onChange(box.checked));
  return box;
}

/** one setting's editor */
function fieldFor(g, name, bounds) {
  const s = g.settings;
  const [type, label, placeholder] = FIELDS[name];
  let input;
  if (type === 'links') {
    input = el('select');
    for (const [v, t] of [['off', 'Allow all links'], ['invites', 'Block invite links and channel promotions'], ['all', 'Block every link']]) {
      input.append(el('option', { value: v, textContent: t, selected: s.antilink === v }));
    }
    input.addEventListener('change', () => save(g.id, name, input.value));
  } else if (type === 'number') {
    const [min, max] = bounds[name];
    input = el('input', { type: 'number', min, max, value: s[name] });
    input.addEventListener('change', () => save(g.id, name, Number(input.value)));
  } else if (type === 'time') {
    input = el('input', { type: 'time', value: s[name] });
    input.addEventListener('change', () => save(g.id, name, input.value));
  } else if (type === 'date') {
    input = el('input', { type: 'date', value: s[name] });
    input.addEventListener('change', () => save(g.id, name, input.value));
  } else if (type === 'area') {
    const value = name === 'words' ? s.words.join(', ') : name === 'syllabus' ? s.syllabus.join('\n') : s[name];
    input = el('textarea', { rows: name === 'syllabus' ? 4 : 2, value, placeholder: placeholder || '' });
    input.addEventListener('change', () => save(g.id, name, input.value));
  } else {
    input = el('input', { value: s[name], placeholder: placeholder || '', maxLength: 200 });
    input.addEventListener('change', () => save(g.id, name, input.value));
  }
  return el('label', { className: type === 'area' ? 'wide' : '' }, label, input);
}

function groupCard(g, bounds) {
  const s = g.settings;
  const sections = SECTIONS.map(([title, switches, loose = []]) => {
    const rows = switches.map(([name, label, hint, owned = []]) => {
      const box = el('div', { className: 'owned' }, ...owned.map((f) => fieldFor(g, f, bounds)));
      const setOff = (on) => {
        box.classList.toggle('off', !on);
        for (const i of box.querySelectorAll('input, select, textarea')) i.disabled = !on;
      };
      const sw = switchEl(s[name], label, (on) => {
        setOff(on);
        save(g.id, name, on);
      });
      setOff(!!s[name]);
      return el('div', { className: 'setting' },
        el('label', { className: 'switchrow' }, sw, el('span', {}, el('b', { textContent: label }), hint ? el('small', { textContent: hint }) : '')),
        owned.length ? box : '');
    });
    const extra = loose.length ? el('div', { className: 'owned' }, ...loose.map((f) => fieldFor(g, f, bounds))) : '';
    return el('section', { className: 'gsection' }, el('h3', { textContent: title }), ...rows, extra);
  });

  const badge = el('span', { className: g.botAdmin ? 'badge ok' : 'badge bad', textContent: g.botAdmin ? 'Bot is admin' : 'Make the bot an admin' });
  const card = el('details', { className: 'card', open: openCards.has(g.id) },
    el('summary', {}, el('b', { textContent: g.name }), el('span', { className: 'hint', textContent: `${g.members} members` }), badge),
    classBlock(g),
    ...sections);
  card.addEventListener('toggle', () => (card.open ? openCards.add(g.id) : openCards.delete(g.id)));
  return card;
}

/** start a class now or at a set time; the list part refreshes on its own */
function classBlock(g) {
  const topic = el('input', { placeholder: 'Topic, e.g. SQL injection', maxLength: 120 });
  const when = el('input', { type: 'datetime-local' });
  const wait = el('input', { type: 'checkbox', checked: true });
  const msg = el('p', { className: 'hint', role: 'status' });
  const act = async (body, done) => {
    msg.textContent = 'Working…';
    try {
      await api('class', { id: g.id, ...body });
      msg.textContent = done;
      if (body.action !== 'cancel') topic.value = '';
      when.value = '';
      load();
    } catch (e) {
      msg.textContent = e.message;
    }
  };
  const schedule = el('button', { type: 'button', textContent: 'Schedule' });
  schedule.addEventListener('click', () => {
    if (!topic.value.trim() || !when.value) { msg.textContent = 'Write a topic and pick a date and time.'; return; }
    act({ action: 'schedule', topic: topic.value, at: when.value, wait: wait.checked }, '✅ Scheduled. The AI teacher and auto-answer switch on when it starts.');
  });
  const now = el('button', { type: 'button', className: 'quiet', textContent: 'Start now' });
  now.addEventListener('click', () => {
    if (!topic.value.trim()) { msg.textContent = 'Write a topic first.'; return; }
    act({ action: 'now', topic: topic.value, wait: wait.checked }, wait.checked ? '✅ Asked who is online. The class starts when enough people react.' : '✅ Class started.');
  });
  const list = el('div', { className: 'classlist' });
  classLists.set(g.id, { list, act });
  fillClasses(g);
  return el('div', { className: 'classes' },
    el('b', { textContent: 'Classes' }),
    el('div', { className: 'classfields' }, topic, when, schedule, now),
    el('label', { className: 'check' }, wait, 'Ask who is online first (starts after enough reactions)'),
    msg, list);
}

function fillClasses(g) {
  const box = classLists.get(g.id);
  if (!box) return;
  const rows = [];
  if (g.liveClass) {
    const c = g.liveClass;
    const state = c.stage === 'waiting' ? `waiting: ${c.reacted} of ${c.needed} reacted` : 'teaching now';
    const go = el('button', { type: 'button', className: 'quiet', textContent: 'Start now', hidden: c.stage !== 'waiting' });
    go.addEventListener('click', () => box.act({ action: 'start' }, '✅ Started.'));
    const stop = el('button', { type: 'button', className: 'quiet danger', textContent: 'End' });
    stop.addEventListener('click', () => box.act({ action: 'end' }, 'Class ended.'));
    rows.push(el('div', { className: 'classrow live' }, el('span', { textContent: `🔴 ${c.topic} (${state})` }), go, stop));
  }
  for (const c of g.classes) {
    const cancel = el('button', { type: 'button', className: 'quiet', textContent: 'Cancel' });
    cancel.addEventListener('click', () => box.act({ action: 'cancel', classId: c.id }, 'Cancelled.'));
    rows.push(el('div', { className: 'classrow' }, el('span', { textContent: `🗓️ ${c.label}: ${c.topic}${c.wait ? '' : ' (starts at once)'}` }), cancel));
  }
  if (!rows.length) rows.push(el('p', { className: 'hint', textContent: 'No classes scheduled.' }));
  if (g.atRisk && (g.atRisk.nudged || g.atRisk.warned)) {
    rows.push(el('p', { className: 'hint', textContent: `😴 Inactive: ${g.atRisk.nudged} reminded, ${g.atRisk.warned} warned (removed at ${g.settings.removeTime}). Send .atrisk in the group for names.` }));
  }
  if (g.top && g.top.length) {
    rows.push(el('p', { className: 'hint', textContent: `🏆 ${g.top.map((r, i) => `${['🥇', '🥈', '🥉'][i]} +${r.member} (${r.points})`).join('   ')}` }));
  }
  box.list.replaceChildren(...rows);
}

function render(s) {
  $('login').hidden = true;
  $('dash').hidden = false;
  $('bot-name').textContent = s.name;
  document.title = s.name;
  $('status').textContent = (STATUS[s.status] || s.status) + (s.dryRun ? ' (test mode)' : '');
  $('status').dataset.state = s.status;
  if (s.error) $('notice').textContent = s.error;
  $('link').hidden = s.status !== 'scan';
  $('me').textContent = s.me ? `+${s.me}` : '';
  // Linked: "Unlink WhatsApp". Not linked and no QR code showing (stuck
  // connecting, refused...): the same button offers a fresh QR code.
  const stuck = !s.me && ['connecting', 'replaced', 'banned'].includes(s.status);
  $('unlink').hidden = !(['connected', 'connecting', 'replaced', 'banned'].includes(s.status) && (s.me || stuck));
  if (!unlinkArmed && !$('unlink').disabled) $('unlink').textContent = s.me ? 'Unlink WhatsApp' : 'Get a new QR code';
  $('qr').hidden = !s.qr;
  if (s.qr) $('qr').src = s.qr;

  $('tiles').replaceChildren(...[
    ['Bugs caught', s.stats.bugs], ['Messages deleted', s.stats.deleted], ['Warnings', s.stats.warned],
    ['Bot replies', s.stats.bots], ['Removed', s.stats.kicked], ['Lockdowns', s.stats.raids]
  ].map(([k, v]) => el('div', { className: 'tile' }, el('strong', { textContent: v || 0 }), el('span', { textContent: k }))));

  const aiSig = JSON.stringify(s.ai && [s.ai.ready, s.ai.teacher, s.ai.persona, s.ai.notes.length, s.ai.providers, s.ai.keys]);
  if (s.ai && aiSig !== drawnAi) {
    drawnAi = aiSig;
    $('ai').replaceChildren(aiCard(s.ai));
  }
  const usage = $('ai').querySelector('.usage');
  if (s.ai && s.ai.ready && usage) usage.textContent = `Using ${s.ai.providers.join(', then ')}. ${s.ai.today} of ${s.ai.dailyLimit} free questions used today. Learned from ${s.ai.styleSamples} of your messages.`;

  renderHealth(s);

  const control = JSON.stringify([s.access, s.owners, s.timezone, s.reportTime, s.switches]);
  if (s.access && control !== drawnControl) {
    drawnControl = control;
    $('control').replaceChildren(controlCard(s));
  }

  // Redraw only on change so an open panel or half-typed rule is not lost.
  const sig = JSON.stringify(s.groups.map((g) => [g.id, g.name, g.members, g.botAdmin, g.settings.ai, g.settings.aiAuto]));
  for (const g of s.groups) fillClasses(g);
  if (sig !== drawnGroups) {
    drawnGroups = sig;
    classLists.clear();
    $('groups').replaceChildren(...(s.groups.length
      ? s.groups.map((g) => groupCard(g, s.bounds))
      : [el('p', { className: 'hint', textContent: s.status === 'connected' ? 'Add this number to a group and make it an admin.' : 'Groups appear here once WhatsApp is linked.' })]));
  }

  $('incidents').replaceChildren(...(s.incidents.length ? s.incidents.map((i) => el('tr', {},
    el('td', { textContent: new Date(i.at).toLocaleString() }), el('td', { textContent: i.name || '' }),
    el('td', { textContent: i.who }), el('td', { textContent: i.detail }), el('td', { textContent: i.action })))
    : [el('tr', {}, el('td', { colSpan: 5, className: 'hint', textContent: 'Nothing yet.' }))]));
}

async function load() {
  clearTimeout(timer);
  let wait = 10000;
  try {
    const s = await api('state');
    render(s);
    if (s.status !== 'connected') wait = 3000;
  } catch (e) {
    if (!$('login').hidden) return;
    $('notice').textContent = 'Cannot reach the bot. Retrying.';
  }
  timer = setTimeout(load, wait);
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('login', { password: $('password').value });
    $('password').value = '';
    $('login-error').textContent = '';
    $('login').hidden = true;
    load();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});
$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('pair-code').textContent = 'Asking WhatsApp…';
  try {
    const { code } = await api('pair', { phone: $('phone').value });
    $('pair-code').textContent = code;
  } catch (err) {
    $('pair-code').textContent = err.message;
  }
});
// Two clicks: the first arms the button, the second (within 5 seconds) unlinks.
let unlinkArmed = null;
$('unlink').addEventListener('click', async () => {
  const btn = $('unlink');
  const label = btn.textContent;
  if (!unlinkArmed) {
    btn.textContent = 'Click again to confirm';
    btn.classList.add('armed');
    unlinkArmed = setTimeout(() => {
      unlinkArmed = null;
      btn.textContent = label;
      btn.classList.remove('armed');
    }, 5000);
    return;
  }
  clearTimeout(unlinkArmed);
  unlinkArmed = null;
  btn.disabled = true;
  btn.textContent = 'Working…';
  try {
    const r = await api('unlink', { confirm: 'unlink' });
    $('notice').textContent = r.remote ? 'Done. A new QR code will appear in a few seconds.' : 'Done here. A new QR code will appear in a few seconds. If the old device is still on your phone, remove it under Linked devices.';
  } catch (e) {
    $('notice').textContent = e.message;
  }
  btn.disabled = false;
  btn.textContent = 'Unlink WhatsApp';
  btn.classList.remove('armed');
  drawnGroups = '';
  load();
});
/** "3 min ago", "2 h ago" */
function ago(ts, now) {
  if (!ts) return 'not yet';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** what WhatsApp's disconnect codes mean */
const CLOSE_CODES = {
  401: 'logged out from the phone', 403: 'account refused by WhatsApp', 405: 'WhatsApp refused this version',
  408: 'connection timed out', 428: 'connection lost', 440: 'another copy took over', 500: 'bad session', 503: 'WhatsApp unavailable', 515: 'normal restart'
};

function renderHealth(s) {
  const h = s.health;
  $('reconnect').hidden = !h || !s.me;
  if (!h) return;
  const now = s.now || Date.now();
  const good = (ok) => (ok ? '✅' : '⚠️');
  const connected = s.status === 'connected';
  const probeOk = connected && h.lastProbe && now - h.lastProbe < 6 * 60000;
  const rows = [
    [good(connected), 'WhatsApp', connected ? `connected since ${ago(h.connectedAt, now)}` : STATUS[s.status] || s.status],
    [good(!connected || probeOk || now - h.connectedAt < 4 * 60000), 'Health check', h.lastProbe ? `WhatsApp answered ${ago(h.lastProbe, now)}` : 'first check within 2 minutes'],
    ['📥', 'Last message received', ago(h.lastIn, now)],
    [good(!connected || now - Math.max(h.lastFrameAt || 0, h.connectedAt || 0) < 30 * 60000), 'WhatsApp delivering', h.lastFrameAt ? `last delivery from any chat ${ago(h.lastFrameAt, now)}` : 'nothing delivered yet'],
    ['🧾', 'Unanswered notices', Object.keys(h.unhandled || {}).length ? Object.entries(h.unhandled).map(([k, v]) => `${k} ×${v.n}`).join(', ') + ' (now answered)' : 'none'],
    [good(!connected || (h.activeAt && !h.activeError)), 'Receiving', !connected ? 'not connected' : h.activeError ? `WhatsApp did not accept 'active': ${h.activeError}` : h.activeAt ? `marked active ${ago(h.activeAt, now)}` : 'checking'],
    [good(h.preKeys === null || h.preKeys === undefined || h.preKeys >= 30), 'Pre-keys on WhatsApp', h.preKeys === null || h.preKeys === undefined ? 'checking' : `${h.preKeys}${h.preKeysUploadedAt ? ` (topped up ${ago(h.preKeysUploadedAt, now)})` : ''}`],
    [good(!(h.waitingSince && h.waiting >= 3 && now - h.waitingSince > 2 * 60000)), 'Incoming line', h.waitingSince && h.waiting >= 3 ? `${h.waiting} messages waiting, the oldest arrived ${ago(h.waitingSince, now)}` : 'moving'],
    ['🙈', 'Skipped groups', s.switches && s.switches.allGroups ? 'none: reading every group' : `${h.ignored || 0} messages from groups where the bot is not admin, skipped unread`],
    [good(h.sendFailures < 2), 'Last message sent', `${ago(h.lastOut, now)}${h.sendFailures ? ` (${h.sendFailures} failed in a row)` : ''}`],
    [good(h.storage === 'postgres' || !h.hosted), 'Saved to', h.storage === 'postgres' ? 'database (survives restarts)' : h.hosted ? 'server disk: lost when the host restarts. Add DATABASE_URL!' : 'this computer'],
    [good(s.keepAwake || !h.hosted), 'Keep awake', s.keepAwake ? 'on' : h.hosted ? 'off' : 'not needed here'],
    [good(h.decryptFailsHour < 5), 'Unreadable messages', h.decryptFailsHour ? `${h.decryptFailsHour} in the last hour` : 'none'],
    ['🔁', 'Automatic reconnects', h.reconnects ? `${h.reconnects}, last ${ago(h.lastReconnect.at, now)} (${h.lastReconnect.reason})` : 'none needed'],
    [good(!h.lastClose || h.lastClose.code !== 405), 'WhatsApp version', `${h.waVersion || 'not chosen yet'}${h.lastClose ? ` · last drop ${ago(h.lastClose.at, now)}, code ${h.lastClose.code}${CLOSE_CODES[h.lastClose.code] ? ` (${CLOSE_CODES[h.lastClose.code]})` : ''}` : ''}`],
    [good(!h.aiError || now - h.aiError.at > 3600000), 'AI teacher', h.aiError && now - h.aiError.at < 3600000 ? `last problem ${ago(h.aiError.at, now)}: ${h.aiError.message}` : 'no problems in the last hour']
  ];
  $('health').replaceChildren(...rows.map(([icon, k, v]) => el('div', { className: 'hrow' }, el('span', { textContent: icon }), el('b', { textContent: k }), el('span', { textContent: v }))));
}

$('reconnect').addEventListener('click', async () => {
  const btn = $('reconnect');
  btn.disabled = true;
  try {
    await api('reconnect', {});
    $('notice').textContent = 'Reconnecting with the same login. This takes a few seconds.';
  } catch (e) {
    $('notice').textContent = e.message;
  }
  setTimeout(() => { btn.disabled = false; load(); }, 3000);
});

$('logout').addEventListener('click', () => api('logout', {}).catch(() => {}).then(showLogin));
$('refresh').addEventListener('click', () => api('refresh', {}).catch(() => {}).then(load));
load();
