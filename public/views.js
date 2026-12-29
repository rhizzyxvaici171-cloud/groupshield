/** Every page of the dashboard, built from one state object. */

import {
  el, api, act, toast, button, sureButton, toggle, field, select, draft, clearDraft, ago, plural, hhmm, minutesOf, section, empty, barChart
} from './ui.js';

export const STATUS = {
  starting: 'Starting', scan: 'Not linked', connecting: 'Connecting', connected: 'Protecting',
  replaced: 'Running elsewhere', banned: 'Refused by WhatsApp'
};

const cmd = (g, text) => api('do', { group: g.id, text });
/** run a command and show what the bot answered */
const tell = (btn, g, text) => act(btn, () => cmd(g, text), (r) => (r.results || []).join(' ').replace(/[*_]/g, '').slice(0, 200) || 'Done');
const saveGroup = (g, name, value, note = 'Saved') => act(null, () => api('group', { id: g.id, name, value }), note);
const saveGlobal = (name, value) => act(null, () => api('global', { name, value }), 'Saved');
const linkTo = (g, tab) => `#groups/${encodeURIComponent(g.id)}${tab ? `/${tab}` : ''}`;

// ------------------------------------------------------------------ today

/** what the bot will do today, in the owner's time zone */
function planOf(s) {
  const day = s.clock.day;
  const out = [];
  const add = (at, text, g, kind, tab) => at && out.push({ at: minutesOf(at), text, group: g ? g.name : '', kind, href: g ? linkTo(g, tab) : '#settings' });
  const local = (label) => (String(label).startsWith(day) ? String(label).slice(11, 16) : '');
  for (const g of s.groups) {
    const x = g.settings;
    if (x.autoSchedule) {
      add(x.autoOpen, 'Opens the group', g, 'group', 'group');
      add(x.autoClose, 'Closes the group', g, 'group', 'group');
    }
    if (x.inactivity && x.enabled) {
      add(x.nudgeTime, 'Reminds silent members', g, 'people', 'group');
      if (g.atRisk && g.atRisk.warned) add(x.removeTime, `Removes ${plural(g.atRisk.warned, 'silent member')}`, g, 'people', 'students');
    }
    if (x.dailyTime && x.dailyOn && x.syllabus.length && (!x.dailyUntil || day <= x.dailyUntil)) {
      const done = s.clock.minutes >= minutesOf(x.dailyTime);
      add(x.dailyTime, done ? 'Daily class' : `Teaches ${g.nextTopic || 'the next topic'}`, g, 'class', 'class');
    }
    for (const c of g.classes) add(local(c.label), `Teaches ${c.topic}`, g, 'class', 'class');
    for (const p of g.posts || []) add(local(p.label), `Posts: ${p.text.slice(0, 60)}`, g, 'group', 'group');
    if (g.homework && local(g.homework.label)) add(local(g.homework.label), 'Homework closes', g, 'class', 'class');
  }
  if (s.switches && s.switches.reportOn) add(s.reportTime, 'Sends you the evening report', null, 'owner');
  return out.sort((a, b) => a.at - b.at);
}

function dayStrip(s) {
  const plan = planOf(s);
  const now = s.clock.minutes;
  const next = plan.find((p) => p.at >= now);
  const wait = next ? next.at - now : 0;
  const live = s.groups.find((g) => g.liveClass);
  const head = live ? `Teaching ${live.liveClass.topic} in ${live.name}`
    : next ? `${next.text} ${wait < 1 ? 'now' : wait < 60 ? `in ${plural(wait, 'minute')}` : `at ${hhmm(next.at)}`}`
      : plan.length ? 'Nothing more planned today' : 'Nothing planned today';
  return el('section', { className: 'cloth', aria: { label: 'Today' } },
    el('h1', {}, head),
    el('p', {}, live ? `${live.liveClass.stage === 'waiting' ? `${live.liveClass.reacted} of ${live.liveClass.needed} people have reacted.` : 'The class is running.'}` : next && next.group ? next.group : plan.length ? 'The bot keeps guarding your groups all night.' : 'Set a daily class, opening times or a message, and they will show here.'),
    el('div', { className: 'strip', role: 'img', aria: { label: `It is ${hhmm(now)}. ${plan.length} planned: ${plan.map((p) => `${hhmm(p.at)} ${p.text}`).join(', ') || 'nothing'}` } },
      el('div', { className: 'strip-done', vars: { to: now / 1440 } }),
      plan.map((p) => el('i', { className: `pin ${p.kind}${p.at < now ? ' past' : ''}`, vars: { at: p.at / 1440 }, title: `${hhmm(p.at)} ${p.text}` })),
      el('b', { className: 'now', vars: { at: now / 1440 } }, el('span', {}, hhmm(now)))),
    el('div', { className: 'hours', aria: { hidden: 'true' } }, ['00', '06', '12', '18', '24'].map((h) => el('span', {}, h))),
    plan.length ? el('ol', { className: 'plan' }, plan.map((p) => el('li', { className: p.at < now ? 'past' : p === next ? 'next' : '' },
      el('time', {}, hhmm(p.at)), el('a', { href: p.href }, el('i', { className: `key ${p.kind}` }), el('span', {}, p.text), p.group ? el('small', {}, p.group) : null)))) : null);
}

/** things only the owner can put right, worst first */
function needs(s) {
  const out = [];
  const add = (text, href, label) => out.push(el('li', {}, el('p', {}, text), el('a', { className: 'btn quiet', href }, label)));
  const h = s.health || {};
  if (!s.me && s.status !== 'starting') add('WhatsApp is not linked, so nothing is protected.', '#settings', 'Link it');
  if (s.ai && !s.ai.ready) add('The AI teacher has no key, so it cannot answer or teach.', '#teacher', 'Add a free key');
  if (h.hosted && h.storage !== 'postgres') add('Everything is lost when the server restarts, because no database is set.', '#settings', 'See connection');
  if (h.hosted && h.outside && !h.outside.steady && s.now - h.startedAt > 45 * 60000) add('Nothing outside visits the bot, so if the host puts it to sleep it stays asleep and misses classes.', '#settings', 'See how to fix it');
  if (h.aiError && s.now - h.aiError.at < 3600000) add(`The AI had a problem ${ago(h.aiError.at, s.now)}.`, '#teacher', 'Check the key');
  if (s.dryRun) add('Test mode is on: the bot sees attacks but deletes and removes nothing.', '#settings', 'Settings');
  for (const g of s.groups) {
    const used = g.settings.ai || g.settings.inactivity || g.settings.autoClose;
    if (!g.botAdmin && used) add(`The bot is not an admin in ${g.name}, so it cannot delete or remove there.`, linkTo(g), 'Open group');
    if (g.atRisk && g.atRisk.warned) add(`${plural(g.atRisk.warned, 'silent member')} in ${g.name} will be removed at ${g.settings.removeTime}.`, linkTo(g, 'students'), 'See who');
    if (g.settings.dailyTime && g.settings.dailyOn && !g.settings.syllabus.length) add(`${g.name} has a daily class but no topics.`, linkTo(g, 'class'), 'Add topics');
  }
  return out;
}

const incidentRow = (i) => el('li', { className: `log ${i.type}` },
  el('div', {}, el('b', {}, INCIDENT[i.type] || i.type), el('span', {}, ` ${i.who && i.who !== '-' ? i.who : ''}`), el('p', {}, [i.detail, i.action].filter(Boolean).join('. Result: '))),
  el('small', {}, i.name ? `${i.name}, ${ago(Date.parse(i.at))}` : ago(Date.parse(i.at))));
const INCIDENT = { bug: 'Crash message', bot: 'Other bot', rule: 'Rule broken', join: 'Join refused', raid: 'Attack', class: 'Class missed', inactive: 'Inactive' };

export function today(s) {
  const todo = needs(s);
  const sum = (k) => (s.days || []).slice(-1)[0]?.[k] || 0;
  return [
    dayStrip(s),
    el('div', { className: 'cols' },
      el('div', {},
        todo.length ? section('Needs you', null, el('ul', { className: 'needs' }, todo)) : null,
        section('Latest actions', el('a', { href: '#shield' }, 'See all'),
          s.incidents.length ? el('ul', { className: 'logs' }, s.incidents.slice(0, 5).map(incidentRow)) : empty('Nothing to report. When the bot deletes, warns or removes someone, it is written here.'))),
      el('div', {},
        section('Messages in your groups', null, barChart(s.days || [], 'messages', { unit: 'message', label: 'Messages per day, last 14 days' })),
        section('So far today', null, el('dl', { className: 'facts' },
          [['Questions answered by the AI', sum('answers')], ['Messages deleted', sum('deleted')], ['Warnings given', sum('warned')], ['People removed', sum('kicked')], ['Crash messages stopped', sum('bugs')]]
            .map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v)))))))
  ];
}

// ------------------------------------------------------------------ groups

export function groups(s) {
  const list = [...s.groups].sort((a, b) => b.botAdmin - a.botAdmin || b.settings.ai - a.settings.ai || b.members - a.members);
  const guarded = list.filter((g) => g.botAdmin);
  const rest = list.filter((g) => !g.botAdmin);
  const row = (g) => {
    const x = g.settings;
    const week = (g.days || []).slice(-7).reduce((n, d) => n + d.messages, 0);
    const does = [
      g.liveClass ? `Class running: ${g.liveClass.topic}` : '',
      x.ai ? (x.dailyTime && x.dailyOn && x.syllabus.length ? `Teaches daily at ${x.dailyTime}` : 'AI teacher on') : '',
      g.closed ? 'Closed to members' : ''
    ].filter(Boolean).join('. ');
    return el('li', {}, el('a', { className: 'grow', href: linkTo(g) },
      el('span', { className: 'gname' }, el('b', {}, g.name), el('small', {}, does || (g.botAdmin ? 'Protection only' : 'The bot can only watch'))),
      el('span', { className: 'gnum' }, plural(g.members, 'member')),
      el('span', { className: 'gnum' }, week ? `${plural(week, 'message')} this week` : 'Quiet this week')));
  };
  return [
    el('div', { className: 'title' }, el('h1', {}, 'Groups'), button('Refresh list', (b) => act(b, () => api('refresh', {}), 'List refreshed'))),
    guarded.length ? el('ul', { className: 'glist' }, guarded.map(row))
      : empty(s.status === 'connected' ? 'The bot guards no group yet. In WhatsApp, make this number an admin of a group, then refresh the list.' : 'Your groups appear here once WhatsApp is linked.', s.status === 'connected' ? null : el('a', { className: 'btn', href: '#settings' }, 'Link WhatsApp')),
    rest.length ? el('details', { className: 'more' }, el('summary', {}, `${plural(rest.length, 'group')} where the bot is not an admin`), el('ul', { className: 'glist' }, rest.map(row))) : null
  ].filter(Boolean);
}

const TABS = [['class', 'Class'], ['students', 'Students'], ['protection', 'Protection'], ['group', 'Group']];

export function group(s, g, tab) {
  const body = { class: classTab, students: studentsTab, protection: protectionTab, group: groupTab }[tab] || classTab;
  const note = el('p', { className: 'gmeta' }, `${plural(g.members, 'member')}. ${g.closed ? 'Only admins can talk.' : 'Everyone can talk.'}${g.botAdmin ? '' : ' Make the bot an admin so it can act here.'}`);
  return [
    el('a', { className: 'back', href: '#groups' }, 'All groups'),
    el('div', { className: 'title' }, el('h1', {}, g.name),
      el('div', { className: 'actions' }, g.closed ? button('Open group', (b) => tell(b, g, `${s.prefix}unlock`)) : button('Close group', (b) => tell(b, g, `${s.prefix}lock`)))),
    note,
    el('nav', { className: 'tabs', aria: { label: 'Group pages' } }, TABS.map(([id, name]) => {
      const a = el('a', { href: linkTo(g, id) }, name);
      if (id === tab) a.setAttribute('aria-current', 'page');
      return a;
    })),
    ...[body(s, g)].flat().filter(Boolean)
  ];
}

// ---- class

function classTab(s, g) {
  const x = g.settings;
  if (!s.ai || !s.ai.ready) return empty('The AI teacher needs a free key before it can teach here.', el('a', { className: 'btn', href: '#teacher' }, 'Add a key'));
  const k = (n) => `${g.id}:${n}`;
  const topic = draft(k('topic'), el('input', { placeholder: 'SQL injection', maxLength: 120 }));
  const when = draft(k('when'), el('input', { type: 'datetime-local' }));
  const wait = el('input', { type: 'checkbox', checked: true });
  const sent = () => { clearDraft(k('topic'), k('when')); topic.value = ''; when.value = ''; };
  const start = button('Start now', (b) => {
    if (topic.value.trim().length < 2) { toast('Write a topic first.', true); topic.focus(); return; }
    act(b, async () => { await api('class', { id: g.id, action: 'now', topic: topic.value, wait: wait.checked }); sent(); }, wait.checked ? 'Asked the group who is online' : 'Class started');
  }, { quiet: false });
  const plan = button('Schedule', (b) => {
    if (topic.value.trim().length < 2 || !when.value) { toast('Write a topic and pick a date and time.', true); return; }
    act(b, async () => { await api('class', { id: g.id, action: 'schedule', topic: topic.value, at: when.value, wait: wait.checked }); sent(); }, 'Class scheduled');
  });

  const live = g.liveClass;
  const liveBox = live ? el('div', { className: 'live' },
    el('div', {}, el('b', {}, live.topic), el('p', {}, live.stage === 'waiting' ? `Waiting for people: ${live.reacted} of ${live.needed} have reacted.` : 'Teaching now.')),
    live.stage === 'waiting' ? button('Start anyway', (b) => act(b, () => api('class', { id: g.id, action: 'start' }), 'Class started')) : null,
    sureButton('End class', 'Click again to end', (b) => act(b, () => api('class', { id: g.id, action: 'end' }), 'Class ended'))) : null;

  return [
    el('div', { className: 'toggles' },
      toggle(x.ai, 'AI teacher', 'Answers when tagged, on .ask, or when someone replies to it.', (v) => saveGroup(g, 'ai', v)),
      toggle(x.aiAuto, 'Answer without being tagged', 'It decides which messages are meant for the teacher.', (v) => saveGroup(g, 'aiAuto', v))),
    el('div', { className: 'cols' },
      el('div', {},
        section('Teach a class', null, liveBox,
          el('div', { className: 'form' }, field('Topic', topic, { wide: true }), field(`When (${s.timezone})`, when), el('div', { className: 'actions' }, start, plan)),
          el('label', { className: 'check' }, wait, 'Ask who is online first'),
          g.classes.length ? el('ul', { className: 'rows' }, g.classes.map((c) => el('li', {}, el('span', {}, el('b', {}, c.topic), el('small', {}, c.label)),
            sureButton('Cancel', 'Click again', (b) => act(b, () => api('class', { id: g.id, action: 'cancel', classId: c.id }), 'Class cancelled'))))) : null),
        homework(s, g),
        section('Quick quiz', null, quizForm(s, g))),
      el('div', {},
        syllabus(s, g),
        section('Hard for this group', null, (g.hard || []).length
          ? [el('ul', { className: 'hard' }, g.hard.map((t) => el('li', {}, el('span', {}, t.topic), el('small', {}, plural(t.students, 'student'))))), button('Teach the first one again', (b) => tell(b, g, `${s.prefix}revise`))]
          : empty('Nothing stands out yet. Quizzes and questions show the bot what is hard.')),
        section('Past classes', null, (g.log || []).length
          ? el('ul', { className: 'rows' }, g.log.map((c) => el('li', {}, el('span', {}, el('b', {}, c.topic), el('small', {}, `${ago(c.at)}, ${plural(c.present, 'person', 'people')} came`)))))
          : empty('No class has been held here yet.'))))
  ];
}

function quizForm(s, g) {
  const topic = draft(`${g.id}:quiz`, el('input', { placeholder: 'IP addresses', maxLength: 200 }));
  return el('div', { className: 'form' }, field('Topic', topic, { wide: true }), el('div', { className: 'actions' }, button('Post a quiz', (b) => {
    if (topic.value.trim().length < 2) { toast('Write a topic first.', true); return; }
    act(b, async () => { const r = await cmd(g, `${s.prefix}quiz ${topic.value}`); clearDraft(`${g.id}:quiz`); return r; }, (r) => (/could not/.test(r.results.join()) ? r.results[0] : 'Quiz posted in the group'));
  })));
}

function homework(s, g) {
  if (g.homework) {
    return section('Homework', null, el('div', { className: 'note' }, el('p', {}, g.homework.text), el('small', {}, `${plural(g.homework.answers, 'person', 'people')} answered.${g.homework.label ? ` Due ${g.homework.label}.` : ' No end time.'}`)),
      sureButton('Close and post results', 'Click again to close', (b) => tell(b, g, `${s.prefix}homework off`)));
  }
  const text = draft(`${g.id}:hw`, el('textarea', { rows: 2, maxLength: 1500, placeholder: 'In your own words: what is an IP address, and how do you find yours?' }));
  const due = draft(`${g.id}:hwdue`, el('input', { type: 'datetime-local' }));
  return section('Homework', null, el('p', { className: 'hint' }, 'Students reply to it in the group. The AI marks each answer and gives points.'),
    el('div', { className: 'form' }, field('Task', text, { wide: true }), field('Due (optional)', due), el('div', { className: 'actions' }, button('Set homework', (b) => {
      if (text.value.trim().length < 5) { toast('Write the task first.', true); return; }
      act(b, async () => {
        const r = await cmd(g, `${s.prefix}homework ${due.value ? `${due.value.replace('T', ' ')} ` : ''}${text.value}`);
        clearDraft(`${g.id}:hw`, `${g.id}:hwdue`);
        return r;
      }, (r) => (r.results[0].startsWith('✅') ? 'Homework posted in the group' : r.results[0]));
    }))));
}

const editing = new Set();
function syllabus(s, g) {
  const x = g.settings;
  const list = x.syllabus;
  const time = el('input', { type: 'time', value: x.dailyTime, on: { change: () => saveGroup(g, 'dailyTime', time.value) } });
  const until = el('input', { type: 'date', value: x.dailyUntil, on: { change: () => saveGroup(g, 'dailyUntil', until.value) } });
  const need = numberField(s, g, 'classMin');
  const head = [
    toggle(x.dailyOn, 'One class every day', x.dailyTime ? 'Takes the next topic below.' : 'Pick a time to begin.', (v) => saveGroup(g, 'dailyOn', v)),
    el('div', { className: 'form' }, field('Class at', time), field('Last day (empty: no end)', until), field('People needed to start', need))
  ];
  if (editing.has(g.id) || !list.length) {
    const area = draft(`${g.id}:syll`, el('textarea', { rows: 12, value: list.join('\n'), placeholder: 'What the internet is\nHow to stay safe online\nInstalling Kali on a phone or laptop' }));
    return section('Course plan', null, head, field('One topic per line', area, { wide: true, hint: 'Saving starts again from topic 1.' }), el('div', { className: 'actions' },
      button('Save topics', (b) => act(b, async () => { await api('group', { id: g.id, name: 'syllabus', value: area.value }); editing.delete(g.id); clearDraft(`${g.id}:syll`); }, 'Topics saved'), { quiet: false }),
      list.length ? button('Cancel', () => { editing.delete(g.id); clearDraft(`${g.id}:syll`); act(null, async () => {}); }) : null));
  }
  const at = (g.topicNumber || 1) - 1;
  const from = Math.max(0, Math.min(at - 2, list.length - 7));
  const item = (t, i) => el('li', { value: i + 1, className: i < at ? 'done' : i === at ? 'next' : '' }, t, i === at ? el('small', {}, 'Next class') : null);
  return section('Course plan', button('Edit topics', () => { editing.add(g.id); act(null, async () => {}); }), head,
    el('p', { className: 'hint' }, `${at} of ${list.length} topics taught.`),
    el('progress', { max: list.length, value: at, aria: { label: 'Topics taught' } }),
    el('ol', { className: 'topics' }, list.slice(from, from + 7).map((t, i) => item(t, from + i))),
    list.length > 7 ? el('details', { className: 'more' }, el('summary', {}, `All ${list.length} topics`), el('ol', { className: 'topics' }, list.map(item))) : null);
}

// ---- students

const look = { q: '', sort: 'points', open: null, cache: new Map() };

function studentsTab(s, g) {
  const box = el('div', {});
  const list = el('div', {});
  const q = el('input', { type: 'search', value: look.q, placeholder: 'Name or number', on: { input: () => { look.q = q.value; paint(); } } });
  const sort = select([['points', 'Most points'], ['last', 'Active latest'], ['silent', 'Silent longest'], ['stage', 'About to be removed']], look.sort, (v) => { look.sort = v; paint(); });
  const paint = () => {
    const all = look.cache.get(g.id);
    if (!all) { list.replaceChildren(el('p', { className: 'thinking' }, 'Reading the member list')); return; }
    const want = look.q.trim().toLowerCase();
    let rows = all.filter((p) => !want || `${p.name} ${p.phone} ${p.id}`.toLowerCase().includes(want));
    const rank = { warned: 0, reminded: 1, '': 2 };
    rows = rows.slice().sort({
      points: (a, b) => b.points - a.points || b.last - a.last, last: (a, b) => b.last - a.last,
      silent: (a, b) => a.last - b.last, stage: (a, b) => rank[a.stage] - rank[b.stage] || a.last - b.last
    }[look.sort]);
    list.replaceChildren(rows.length ? el('ul', { className: 'people' }, rows.slice(0, 200).map((p) => person(s, g, p, paint))) : empty(want ? 'Nobody matches that.' : 'No members to show yet.'),
      rows.length > 200 ? el('p', { className: 'hint' }, `Showing 200 of ${rows.length}. Search to find someone.`) : '');
  };
  paint();
  api('students', { id: g.id }).then((r) => { look.cache.set(g.id, r.students); paint(); }).catch((e) => list.replaceChildren(el('p', { className: 'problem' }, e.message)));
  box.append(el('div', { className: 'form filter' }, field('Find someone', q), field('Order by', sort)), list);
  return [box];
}

function person(s, g, p, repaint) {
  const open = look.open === p.id;
  const label = p.name || (p.phone ? `+${p.phone}` : `Hidden number ${p.id.slice(-4)}`);
  const head = el('button', { type: 'button', className: 'person', aria: { expanded: String(open) }, on: { click: () => { look.open = open ? null : p.id; repaint(); } } },
    el('span', { className: 'who' }, el('b', {}, label), el('small', {}, p.admin ? 'Admin' : p.stage === 'warned' ? `Will be removed at ${g.settings.removeTime}` : p.stage === 'reminded' ? 'Reminded to be active' : `Seen ${ago(p.last)}`)),
    p.stage ? el('i', { className: `flag ${p.stage}`, title: p.stage }) : null,
    el('span', { className: 'pts' }, plural(p.points, 'point')));
  if (!open) return el('li', {}, head);
  const n = p.phone || p.id;
  const run = (text) => (b) => tell(b, g, `${s.prefix}${text}`).then(() => { look.cache.delete(g.id); });
  const line = (k, v) => (v ? el('div', {}, el('dt', {}, k), el('dd', {}, v)) : null);
  return el('li', { className: 'open' }, head, el('div', { className: 'detail' },
    el('dl', { className: 'facts' },
      line('Number', p.phone ? `+${p.phone}` : 'Hidden by WhatsApp'), line('Level', p.level), line('Good at', p.strong.join(', ')), line('Should revise', p.weak.join(', ')),
      line('The AI knows', p.facts.join('; ')), line('Classes', String(p.classes)), line('Quizzes', p.quizzes ? `${p.correct} of ${p.quizzes} right` : ''), line('Messages', p.messages.toLocaleString())),
    p.admin ? null : el('div', { className: 'actions' },
      button('Warn', run(`warn ${n}`)),
      button('Mute 1 hour', run(`mute ${n} 60`)),
      p.stage ? button('Spare them', run(`spare ${n}`)) : null,
      sureButton('Remove', 'Click again to remove', run(`kick ${n}`)))));
}

// ---- protection and group

const NUMBERS = {
  warnLimit: 'Warnings before removal', floodCount: 'Messages', floodSeconds: 'Within seconds', raidJoins: 'Joins in a minute',
  lockMinutes: 'Lock for minutes', classMin: 'People needed to start', inactiveDays: 'Days of silence per step'
};
function numberField(s, g, name) {
  const [min, max] = s.bounds[name];
  const i = el('input', { type: 'number', min, max, value: g.settings[name], on: { change: () => {
    const v = Number(i.value);
    if (!Number.isInteger(v) || v < min || v > max) { toast(`Use a whole number from ${min} to ${max}.`, true); i.value = g.settings[name]; return; }
    saveGroup(g, name, v);
  } } });
  return i;
}
const num = (s, g, name) => field(NUMBERS[name], numberField(s, g, name));
function textField(g, name, label, props = {}) {
  const v = Array.isArray(g.settings[name]) ? g.settings[name].join(', ') : g.settings[name];
  const i = el(props.rows ? 'textarea' : 'input', { value: v, ...props, on: { change: () => saveGroup(g, name, i.value) } });
  return field(label, i, { wide: true });
}
const timeField = (g, name, label) => {
  const i = el('input', { type: 'time', value: g.settings[name], on: { change: () => saveGroup(g, name, i.value) } });
  return field(label, i);
};

/** a switch and the settings that belong to it */
function rule(g, name, label, hint, ...own) {
  const on = !!g.settings[name];
  return el('div', { className: `rule${on ? '' : ' off'}` }, toggle(on, label, hint, (v) => saveGroup(g, name, v, v ? 'Switched on' : 'Switched off')),
    own.length && on ? el('div', { className: 'form' }, own) : null);
}

function protectionTab(s, g) {
  const x = g.settings;
  return [
    rule(g, 'enabled', 'Protect this group', x.enabled ? 'Everything switched on below is active.' : 'Off: nothing below is active.'),
    el('div', { className: `cols${x.enabled ? '' : ' asleep'}` },
      el('div', {},
        section('Attacks', null,
          rule(g, 'antibug', 'Crash and bug messages', 'Deletes them and removes the sender.'),
          rule(g, 'antiraid', 'Mass joining', 'Locks the group for a while.', num(s, g, 'raidJoins'), num(s, g, 'lockMinutes')),
          rule(g, 'antibot', 'Other bots', 'Deletes their replies and warns whoever called them.'),
          rule(g, 'antifake', 'Foreign numbers', 'Only the country codes you allow can join.', textField(g, 'allowedCodes', 'Allowed country codes', { placeholder: '234, 233' })))),
      el('div', {},
        section('Behaviour', null,
          rule(g, 'antispam', 'Flooding and repeats', 'Deletes the burst and warns.', num(s, g, 'floodCount'), num(s, g, 'floodSeconds')),
          el('div', { className: 'rule' }, field('Links', select([['off', 'Allow all links'], ['invites', 'Block group invites and channel adverts'], ['all', 'Block every link']], x.antilink, (v) => saveGroup(g, 'antilink', v)))),
          rule(g, 'antiscam', 'Scams', 'The AI checks messages that look like fake jobs, investments or giveaways. Needs the AI key.'),
          rule(g, 'antiword', 'Banned words', 'Deletes the message and warns.', textField(g, 'words', 'Words, separated by commas', { rows: 2, placeholder: 'scam, idiot' })),
          rule(g, 'antitag', 'Tagging the group in a status', 'Deletes the notice and warns.'),
          el('div', { className: 'rule' }, el('div', { className: 'form' }, num(s, g, 'warnLimit')))))),
  ];
}

function groupTab(s, g) {
  const text = draft(`${g.id}:post`, el('textarea', { rows: 3, maxLength: 2000, placeholder: 'Class starts by 6 today. Come with your questions.' }));
  const when = draft(`${g.id}:postat`, el('input', { type: 'datetime-local' }));
  const everyone = el('input', { type: 'checkbox' });
  const done = () => { clearDraft(`${g.id}:post`, `${g.id}:postat`); text.value = ''; when.value = ''; };
  const ok = () => { if (text.value.trim().length < 2) { toast('Write the message first.', true); return false; } return true; };
  return el('div', { className: 'cols' },
    el('div', {},
      section('Message the group', null,
        el('div', { className: 'form' }, field('Message', text, { wide: true }), field('Post at (empty: now)', when),
          el('div', { className: 'actions' }, button('Post', (b) => ok() && act(b, async () => {
            if (when.value) await api('post', { id: g.id, action: 'add', text: text.value, at: when.value, everyone: everyone.checked });
            else await api('message', { id: g.id, text: text.value, everyone: everyone.checked });
            const later = !!when.value;
            done();
            return later;
          }, (later) => (later ? 'Message scheduled' : 'Message posted')), { quiet: false }))),
        el('label', { className: 'check' }, everyone, 'Notify every member'),
        (g.posts || []).length ? el('ul', { className: 'rows' }, g.posts.map((p) => el('li', {}, el('span', {}, el('b', {}, p.text.slice(0, 140)), el('small', {}, `${p.label}${p.everyone ? ', notifies everyone' : ''}`)),
          sureButton('Cancel', 'Click again', (b) => act(b, () => api('post', { id: g.id, action: 'cancel', postId: p.id }), 'Message cancelled'))))) : null),
      section('Opening hours', null, rule(g, 'autoSchedule', 'Close and open every day', 'Only admins can talk while it is closed.', timeField(g, 'autoClose', 'Close at'), timeField(g, 'autoOpen', 'Open at'))),
      section('Activity', null, barChart(g.days || [], 'messages', { unit: 'message', label: 'Messages per day in this group' }))),
    el('div', {},
      section('Silent members', null, rule(g, 'inactivity', 'Remind, warn, then remove', 'Each step comes after the set days of silence. Admins are never removed.', num(s, g, 'inactiveDays'), timeField(g, 'nudgeTime', 'Check at'), timeField(g, 'removeTime', 'Remove at'))),
      section('People', null,
        rule(g, 'welcome', 'Welcome new members', 'With the rules below.'),
        rule(g, 'goodbye', 'Say goodbye when someone leaves'),
        textField(g, 'rules', 'Group rules', { rows: 4, maxLength: 2000, placeholder: 'Respect everyone. No adverts.' })),
      section('What students may do', null,
        rule(g, 'studentClasses', 'Ask for a class', 'By tagging the bot: "teach us XSS".'),
        rule(g, 'studentCommands', 'Use .leaderboard, .points, .progress and .summary'),
        rule(g, 'anonQuestions', 'Ask without their name', 'By sending .anon to the bot in private.'),
        rule(g, 'pictureQuestions', 'Ask about pictures', 'Needs a Gemini key.'),
        rule(g, 'weeklyChampion', 'Student of the week', 'Announced on Sunday evening.'),
        rule(g, 'reminders', 'Reminder 10 minutes before class'),
        textField(g, 'aiTopic', 'Subject of this group', { placeholder: 'Ethical hacking', maxLength: 200 }))));
}

// ------------------------------------------------------------------ teacher

const KEY_HELP = {
  groq: ['console.groq.com', 'API Keys, then Create API Key'],
  gemini: ['aistudio.google.com', 'Get API key, then Create API key'],
  openrouter: ['openrouter.ai', 'Keys, then Create Key']
};
const NAMES = { groq: 'Groq', gemini: 'Google Gemini', openrouter: 'OpenRouter' };

function keyBox(slot, title, hint, now, first) {
  const help = el('small', { className: 'hint' });
  const tell2 = (v) => { help.textContent = `Free key: open ${KEY_HELP[v][0]}, choose ${KEY_HELP[v][1]}.`; };
  const provider = select(Object.entries(NAMES), now && NAMES[now.provider] ? now.provider : first, tell2);
  tell2(provider.value);
  const key = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: now ? 'Paste a new key to replace it' : 'Paste the key here' });
  const store = (b, value, note) => act(b, async () => { await api('aikey', { slot, provider: provider.value, key: value }); key.value = ''; }, note);
  return el('div', { className: 'keybox' }, el('div', { className: 'keyhead' }, el('b', {}, title), el('span', { className: now ? 'good' : 'muted' }, now ? `${NAMES[now.provider] || now.provider} ${now.hint}${now.source === 'environment' ? ', from hosting' : ''}` : 'Not set')),
    el('p', { className: 'hint' }, hint),
    el('div', { className: 'form' }, field('Service', provider), field('Key', key)), help,
    el('div', { className: 'actions' },
      button('Save key', (b) => (key.value.trim() ? store(b, key.value, 'Key saved') : toast('Paste a key first.', true))),
      now ? button('Test', async (b) => {
        b.disabled = true;
        b.textContent = 'Testing';
        try { const r = await api('aitest', { slot }); toast(r.message, !r.ok); } catch (e) { toast(e.message, true); }
        b.disabled = false;
        b.textContent = 'Test';
      }) : null,
      now && now.source === 'dashboard' ? sureButton('Remove', 'Click again', (b) => store(b, '', 'Key removed')) : null));
}

function writing(name, label, hint, value, rows, max, placeholder) {
  const count = el('small', { className: 'count' }, `${value.length.toLocaleString()} of ${max.toLocaleString()}`);
  const area = draft(`ai:${name}`, el('textarea', { rows, maxLength: max, value, placeholder }));
  const save = button('Save', (b) => act(b, async () => { await api('ai', { name, value: area.value }); clearDraft(`ai:${name}`); }, 'Saved. The next answer uses it.'), { quiet: false });
  const sync = () => { save.disabled = area.value === value; count.textContent = `${area.value.length.toLocaleString()} of ${max.toLocaleString()}`; };
  area.addEventListener('input', sync);
  sync();
  return section(label, null, el('p', { className: 'hint' }, hint), el('label', { className: 'field wide' }, el('span', { className: 'sr' }, label), area), el('div', { className: 'actions' }, save, count));
}

export function teacher(s) {
  const ai = s.ai;
  if (!ai) return [el('h1', {}, 'Teacher'), empty('The bot is starting. This page fills in a moment.')];
  const name = el('input', { value: ai.teacher, maxLength: 60, placeholder: 'Rhizzy', on: { change: () => act(null, () => api('ai', { name: 'teacher', value: name.value }), 'Saved') } });
  return [
    el('div', { className: 'title' }, el('h1', {}, 'Teacher')),
    el('p', { className: 'lead' }, ai.ready ? `It has answered ${ai.today.toLocaleString()} of ${ai.dailyLimit.toLocaleString()} free questions today, and learned your style from ${plural(ai.styleSamples, 'message')}.` : 'Add one free key and the bot can answer questions, teach classes and understand what you type at the top.'),
    el('div', { className: 'cols' },
      el('div', {},
        ai.ready ? writing('persona', 'How you teach and talk', 'The AI follows this in every answer.', ai.persona, 10, 3000, 'I am patient and friendly. I start from zero and explain with everyday things.') : null,
        ai.ready ? writing('notes', 'Course notes', 'The AI picks the parts that fit each question and prefers them over what it knows. Start a section with # so it finds things faster.', ai.notes, 18, 30000, '# Networking\nIP address: the number that finds a device on a network.') : null),
      el('div', {},
        section('Keys', null,
          keyBox('primary', 'Main key', 'Used first for everything.', ai.keys.primary, 'groq'),
          keyBox('fallback', 'Backup key', 'Used when the main one runs out. Gemini also reads pictures.', ai.keys.fallback, 'gemini'),
          el('p', { className: 'hint' }, 'Keys are stored encrypted and never shown again.')),
        section('Your name', null, field('What students call you', name)),
        section('Learning from you', null, toggle(s.switches.learnStyle, 'Copy how I write', 'Learns from your own messages in the groups.', (v) => saveGlobal('learnStyle', v)))))
  ];
}

// ------------------------------------------------------------------ shield

let filter = 'all';
export function shield(s) {
  const st = s.stats || {};
  const kinds = [...new Set(s.incidents.map((i) => i.type))];
  const holder = el('div', {});
  const paint = () => {
    const rows = s.incidents.filter((i) => filter === 'all' || i.type === filter);
    holder.replaceChildren(rows.length ? el('ul', { className: 'logs' }, rows.map(incidentRow)) : empty('Nothing here yet.'));
  };
  if (filter !== 'all' && !kinds.includes(filter)) filter = 'all';
  paint();
  return [
    el('div', { className: 'title' }, el('h1', {}, 'Shield')),
    el('p', { className: 'lead' }, `Since ${st.since ? new Date(st.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'the start'} it has checked ${plural(st.scanned || 0, 'message')}, deleted ${(st.deleted || 0).toLocaleString()}, given ${plural(st.warned || 0, 'warning')} and removed ${plural(st.kicked || 0, 'person', 'people')}.`),
    el('div', { className: 'cols' },
      section('What happened', kinds.length > 1 ? el('label', { className: 'inline' }, el('span', { className: 'sr' }, 'Show'), select([['all', 'Everything'], ...kinds.map((k) => [k, INCIDENT[k] || k])], filter, (v) => { filter = v; paint(); })) : null, holder),
      el('div', {},
        section('Deleted messages', null, barChart(s.days || [], 'deleted', { unit: 'message', label: 'Messages deleted per day, last 14 days' })),
        section('Strictness everywhere', null,
          toggle(s.switches && s.switches.dryRun, 'Test mode', 'Sees and writes down everything, but deletes and removes nothing.', (v) => saveGlobal('dryRun', v)),
          toggle(s.switches && s.switches.blockAttackers, 'Block attackers', 'Also blocks people who send crash messages, on your own number.', (v) => saveGlobal('blockAttackers', v)),
          el('p', { className: 'hint' }, 'The rules of each group are on its Protection page.'))))
  ];
}

// ------------------------------------------------------------------ settings

const CLOSE_CODES = {
  401: 'logged out from the phone', 403: 'account refused', 405: 'version refused', 408: 'timed out', 428: 'connection lost',
  440: 'another copy took over', 500: 'bad session', 503: 'WhatsApp unavailable', 515: 'normal restart'
};

/** rows of [ok, what, how]; ok null = only information */
export function connection(s) {
  const h = s.health;
  if (!h) return [el('li', {}, 'The bot is starting.')];
  const now = s.now;
  const on = s.status === 'connected';
  const rows = [
    [on, 'WhatsApp', on ? `Connected, since ${ago(h.connectedAt, now)}` : STATUS[s.status] || s.status],
    [!on || (h.lastProbe && now - h.lastProbe < 6 * 60000) || now - h.connectedAt < 4 * 60000, 'Answers when asked', h.lastProbe ? ago(h.lastProbe, now) : 'First check within 2 minutes'],
    [!on || now - Math.max(h.lastFrameAt || 0, h.connectedAt || 0) < 30 * 60000, 'Delivers messages', h.lastFrameAt ? `Last one ${ago(h.lastFrameAt, now)}` : 'Nothing yet'],
    [!(h.waitingSince && h.waiting >= 3 && now - h.waitingSince > 120000), 'Messages waiting', h.waitingSince && h.waiting >= 3 ? `${h.waiting}, oldest ${ago(h.waitingSince, now)}` : 'None'],
    [h.sendFailures < 2, 'Last message sent', `${ago(h.lastOut, now)}${h.sendFailures ? `, ${h.sendFailures} failed in a row` : ''}`],
    [h.decryptFailsHour < 5, 'Unreadable messages', h.decryptFailsHour ? `${h.decryptFailsHour} in the last hour` : 'None'],
    [h.storage === 'postgres' || !h.hosted, 'Saved in', h.storage === 'postgres' ? 'Database, survives restarts' : h.hosted ? 'Server disk, lost on restart. Add DATABASE_URL.' : 'This computer'],
    [s.keepAwake || !h.hosted, 'Kept awake', s.keepAwake ? 'Yes' : h.hosted ? 'No' : 'Not needed here'],
    h.hosted && h.outside ? [h.outside.steady, 'Woken from outside', h.outside.steady ? `Yes, last visit ${ago(h.outside.last, now)}` : `${h.outside.last ? `Last visit ${ago(h.outside.last, now)}, too rare` : 'No visits yet'}. Add a free monitor at uptimerobot.com for ${location.origin}/healthz, every 5 minutes.`] : null,
    [!h.aiError || now - h.aiError.at > 3600000, 'AI', h.aiError && now - h.aiError.at < 3600000 ? `${ago(h.aiError.at, now)}: ${h.aiError.message}` : 'No problems in the last hour']
  ].filter(Boolean);
  const more = [
    ['Reconnects', h.reconnects ? `${h.reconnects}, last ${ago(h.lastReconnect.at, now)}: ${h.lastReconnect.reason}` : 'None needed'],
    ['Running since', h.startedAt ? ago(h.startedAt, now) : 'unknown'],
    ['Last restart', h.lastStop ? `${ago(h.lastStop.at, now)}: ${h.lastStop.reason}` : 'No clean stop recorded'],
    h.offline ? ['Last time offline', `${Math.round((h.offline.to - h.offline.from) / 60000)} minutes, back ${ago(h.offline.to, now)}`] : null,
    ['Memory', h.memoryMb ? `${h.memoryMb} MB` : 'unknown'],
    ['WhatsApp version', h.waVersion || 'not chosen yet'],
    ['Last drop', h.lastClose ? `${ago(h.lastClose.at, now)}, ${CLOSE_CODES[h.lastClose.code] || 'reason unknown'} (${h.lastClose.code})` : 'None'],
    ['Encryption keys ready', h.preKeys ?? 'checking'],
    ['Marked active', h.activeError || (h.activeAt ? ago(h.activeAt, now) : 'checking')],
    ['Skipped messages', s.switches && s.switches.allGroups ? 'Reading every group' : `${(h.ignored || 0).toLocaleString()} from groups it does not guard`],
    ['Odd notices answered', Object.entries(h.unhandled || {}).map(([k, v]) => `${k} ${v.n}`).join(', ') || 'None']
  ].filter(Boolean);
  return [
    ...rows.map(([ok, k, v]) => el('li', { className: ok ? 'fine' : 'wrong' }, el('i', { title: ok ? 'Fine' : 'Needs a look' }), el('b', {}, k), el('span', {}, v))),
    ...more.map(([k, v]) => el('li', { className: 'info' }, el('i', {}), el('b', {}, k), el('span', {}, String(v))))
  ];
}

function linkBox(s) {
  const phone = draft('phone', el('input', { inputMode: 'tel', placeholder: '2348012345678', autocomplete: 'off' }));
  const out = el('output', { className: 'code' });
  return section('Link your WhatsApp', null, el('div', { className: 'linkgrid' },
    el('div', {}, el('p', {}, 'On your phone open WhatsApp, Linked devices, Link a device, then scan this.'),
      s.qr ? el('img', { className: 'qr', src: s.qr, alt: 'QR code to link WhatsApp', width: 280, height: 280 }) : el('p', { className: 'thinking' }, 'Waiting for WhatsApp to send a code')),
    el('div', {}, el('p', {}, 'Or choose "Link with phone number instead" on your phone and type a code.'),
      field('Your number, with country code', phone),
      el('div', { className: 'actions' }, button('Get a code', async (b) => {
        b.disabled = true;
        out.textContent = 'Asking WhatsApp';
        try { out.textContent = (await api('pair', { phone: phone.value })).code; } catch (e) { out.textContent = ''; toast(e.message, true); }
        b.disabled = false;
      })), out)));
}

export function settings(s) {
  const stuck = !s.me && ['connecting', 'replaced', 'banned'].includes(s.status);
  const owners = el('input', { value: (s.owners || []).join(', '), inputMode: 'tel', placeholder: '2348012345678', on: { change: () => saveGlobal('owners', owners.value) } });
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const tz = el('input', { value: s.timezone || '', on: { change: () => saveGlobal('timezone', tz.value.trim()) } });
  tz.setAttribute('list', 'zones');
  const report = el('input', { type: 'time', value: s.reportTime || '21:00', on: { change: () => saveGlobal('reportTime', report.value) } });
  const sw = s.switches || {};
  return [
    el('div', { className: 'title' }, el('h1', {}, 'Settings')),
    s.status === 'scan' ? linkBox(s) : null,
    el('div', { className: 'cols' },
      el('div', {},
        section('Connection', s.me ? button('Reconnect', (b) => act(b, () => api('reconnect', {}), 'Reconnecting with the same login'), { title: 'Nothing is unlinked' }) : null,
          el('p', { className: 'hint' }, s.me ? `Linked to +${s.me}.` : 'No number is linked.'),
          el('ul', { id: 'connection', className: 'connection' }, connection(s)))),
      el('div', {},
        section('Who is in charge', null, el('div', { className: 'form' },
          field('Who can command the bot', select([['owner', 'Only owners'], ['admins', 'Owners and group admins']], s.access, (v) => saveGlobal('access', v)), { wide: true }),
          field('Other owner numbers', owners, { wide: true, hint: `With country code, separated by commas. The linked number is always an owner.${(s.envOwners || []).length ? ` Also from hosting: ${s.envOwners.join(', ')}.` : ''}` }))),
        section('Your day', null, el('div', { className: 'form' }, field('Time zone', tz), field('Evening report at', report)),
          el('datalist', { id: 'zones' }, zones.map((z) => el('option', { value: z }))),
          toggle(sw.reportOn, 'Send me the evening report', 'Classes, attendance, top students and what was blocked.', (v) => saveGlobal('reportOn', v))),
        section('Reading', null, toggle(sw.allGroups, 'Read every group', 'Off is faster: only groups where the bot is an admin, or that you set up.', (v) => saveGlobal('allGroups', v))),
        section('Sign out', null, el('div', { className: 'actions' },
          button('Sign out of this dashboard', () => api('logout', {}).catch(() => {}).then(() => window.location.reload())),
          s.me || stuck ? sureButton(s.me ? 'Unlink WhatsApp' : 'Get a new QR code', 'Click again to confirm', (b) => act(b, () => api('unlink', { confirm: 'unlink' }), 'Done. A new QR code appears in a few seconds.')) : null),
        s.me ? el('p', { className: 'hint' }, 'Unlinking stops the bot in every group until you scan a new code.') : null)))
  ].filter(Boolean);
}
