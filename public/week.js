'use strict';
// The Week panel: which of your saved routes on which day of a trip, and when to start. You tick routes (the named ones
// are ticked, the automatic ones not), say from which day and for how many; each route is looked up by itself (api
// week/route: its best start and closed stretches per day), then the server fills the days (api week). Below the days,
// every route against every day with its score. A tap on a day opens its route with that start time.

(() => {
  const box = document.getElementById('week');
  const MAX_ROUTES = 12, MAX_DAYS = 7;
  const ticked = new Map();  // id -> what you chose, over the list's being read again
  let routes = [], busy = false;

  const day = BR.el('input', { type: 'date', ariaLabel: 'First day' });
  const count = BR.el('select', { ariaLabel: 'Number of days' }, ...Array.from({ length: MAX_DAYS }, (_, i) => BR.el('option', { value: i + 1, textContent: i ? `${i + 1} days` : '1 day' })));
  count.value = 5;
  const chosen = BR.el('fieldset', { id: 'week-routes', ariaLabel: 'Routes to plan' });
  const go = BR.el('button', { type: 'button', className: 'main', textContent: 'Plan the week' });
  const say = BR.el('p', { className: 'note', role: 'status' }), out = BR.el('div', { id: 'week-out' });
  box.append(chosen, BR.el('div', { className: 'row' }, BR.el('span', { textContent: 'From' }), day, count), BR.el('div', { className: 'row' }, go), say, out);

  const ids = () => routes.filter(r => ticked.get(r.id)).map(r => r.id);

  async function load() {
    day.min = BR.day();
    day.max = BR.day(15);
    if (!(day.value >= day.min)) day.value = day.min;
    if (busy) return;
    try { routes = await BR.api('routes'); } catch (e) { say.textContent = `The saved routes cannot be read: ${e.message}`; return; }
    // the named ones first, each kind newest first
    routes.sort((a, b) => Boolean(a.auto) - Boolean(b.auto));
    let n = ids().length;
    for (const r of routes) {
      if (ticked.has(r.id)) continue;
      const on = !r.auto && n < MAX_ROUTES;
      ticked.set(r.id, on);
      if (on) n++;
    }
    chosen.replaceChildren(...routes.map(r => {
      const check = BR.el('input', { type: 'checkbox', checked: ticked.get(r.id) });
      check.addEventListener('change', () => { ticked.set(r.id, check.checked); });
      return BR.el('label', {}, check, BR.el('span', {}, r.name, BR.el('small', { textContent: `${r.auto ? 'auto · ' : ''}${r.sport} · ${r.length.toFixed(1)} km · ${r.gain} m up` })));
    }));
    if (!routes.length) chosen.replaceChildren(BR.el('p', { className: 'note', textContent: 'No saved routes yet: draw one, or keep a suggestion, then plan here.' }));
  }

  async function open(id, local) {
    try {
      const route = await BR.api(`routes/${id}`);
      BR.setStart(local.slice(0, 10), +local.slice(11, 13) * 60 + +local.slice(14, 16));
      BR.load(route);
      BR.openPanel('profile');
    } catch (e) { say.textContent = `This route cannot be opened: ${e.message}`; }
  }

  const percent = x => Math.round(x * 100);
  const nameOf = day => new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long' });

  function show(plan, days, looked) {
    const by = new Map(looked.map(r => [r.id, r]));
    const lines = plan.days.map(d => {
      if (!d.id) return BR.el('li', {}, BR.el('div', { className: 'rest', textContent: `${BR.dayName(d.day)}: rest day, ${d.rest}` }));
      const r = by.get(d.id);
      const notes = [...d.notes, r.closures === true ? '' : r.closures === 'part' ? 'Closed roads are known for a part of this route only.' : 'Closed roads are not known: check them yourself.'];
      const line = BR.el('button', { type: 'button' },
        BR.el('strong', { textContent: `${BR.dayName(d.day)} ${d.local.slice(11)} · ${r.name}` }),
        BR.el('small', { textContent: `${percent(d.score)}/100 · ${d.why.join(', ')}` }),
        ...notes.filter(Boolean).map(textContent => BR.el('small', { textContent })));
      line.addEventListener('click', () => open(d.id, d.local));
      return BR.el('li', {}, line);
    });

    const cell = (r, d) => {
      const c = r.days.find(x => x.day === d), picked = plan.days.some(p => p.day === d && p.id === r.id);
      if (!c) return BR.el('td', { textContent: '?', title: 'not known' });
      if (c.closed.length) return BR.el('td', { className: 'shut', textContent: 'closed', title: c.closed.join(' ') });
      return BR.el('td', { className: picked ? 'picked' : '', textContent: c.over ? '–' : c.score === null ? '?' : percent(c.score), title: c.why.join(', ') });
    };
    const head = BR.el('tr', {}, BR.el('th', { textContent: '' }), ...days.map(d => BR.el('th', { scope: 'col', textContent: BR.dayName(d).split(' ').slice(0, 2).join(' ') })));
    const table = BR.el('table', {}, BR.el('thead', {}, head),
      BR.el('tbody', {}, ...looked.map(r => BR.el('tr', {}, BR.el('th', { scope: 'row', textContent: r.name, title: r.name }), ...days.map(d => cell(r, d))))));

    // why a route has no day, and what of it is closed
    const rest = plan.left.map(l => `${by.get(l.id).name}: ${l.why}`);
    for (const r of looked) {
      const shut = [...new Set(r.days.flatMap(c => c.closed))];
      if (shut.length && !plan.left.some(l => l.id === r.id)) rest.push(`${r.name}, closed on some days: ${shut.join(' ')}`);
    }
    out.replaceChildren(BR.el('ul', { id: 'week-days' }, ...lines), BR.el('div', { id: 'week-table' }, table),
      BR.el('p', { className: 'note', textContent: 'Scores out of 100. ? not known, – too late that day.' }),
      ...rest.map(textContent => BR.el('p', { className: 'note', textContent })));
  }

  go.addEventListener('click', async () => {
    const list = ids().map(id => routes.find(r => r.id === id)), n = +count.value, from = day.value;
    if (!list.length) { say.textContent = 'Tick the routes to plan first.'; return; }
    if (list.length > MAX_ROUTES) { say.textContent = `At most ${MAX_ROUTES} routes at a time: untick ${list.length - MAX_ROUTES}.`; return; }
    if (!from) { say.textContent = 'From which day?'; return; }
    // the days as dates of the calendar, whatever the phone's time zone does
    const days = Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 864e5).toISOString().slice(0, 10));
    go.disabled = busy = true;
    out.replaceChildren();
    const looked = [], trouble = [];
    try {
      for (const [i, r] of list.entries()) {
        say.textContent = `Looking at ${n > 1 ? `${nameOf(days[0])} to ${nameOf(days[n - 1])}` : nameOf(days[0])} for ${r.name} (${i + 1} of ${list.length}) ...`;
        try {
          const a = await BR.api('week/route', 'POST', { id: r.id, from, days: n });
          if (!a.forecast) trouble.push(`The forecast for ${r.name} could not be read.`);
          looked.push({ id: r.id, name: r.name, days: a.days, closures: a.closures });
        } catch (e) { trouble.push(`${r.name} is left out: ${e.message}`); }
      }
      if (!looked.length) { say.textContent = `Nothing could be looked up. ${trouble.join(' ')}`; return; }
      say.textContent = 'Filling the days ...';
      const plan = await BR.api('week', 'POST', { days, routes: looked.map(({ id, name, days: cells }) => ({ id, name, days: cells })) });
      show(plan, days, looked);
      const blind = looked.filter(r => r.closures !== true).map(r => r.name);
      if (blind.length) trouble.push(`Closed roads are not (all) known for ${blind.join(', ')}.`);
      say.textContent = trouble.length ? `${trouble.join(' ')} Plan again in a minute to fill the gaps.` : '';
    } catch (e) { say.textContent = `The week could not be planned: ${e.message}`; } finally { go.disabled = busy = false; }
  });

  document.querySelector('#tabs [data-panel="week"]').addEventListener('click', load);
})();
