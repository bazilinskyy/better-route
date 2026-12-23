'use strict';
// The Tomorrow panel: the evening-before briefing of a trip (brief.js). Where and for which day, the headline pick with
// its start and the window around it, the other picks, or why tomorrow is a rest day; a button that makes one now, and
// its settings, saved as they are changed. "Open" loads a route with its start time. While one is being made the panel
// asks again every few seconds. Without a connection the last one received is shown, and says from when it is.

(() => {
  const box = document.getElementById('tomorrow'), panel = document.getElementById('panel-tomorrow');
  const POLL = 5000;
  const SPORTS = { ride: 'Ride', run: 'Run', trail: 'Trail run' };
  let timer = null, asked = null, loaded = 0;  // asked: the day of the one asked for here

  const option = (value, textContent) => BR.el('option', { value, textContent });
  const where = BR.el('p', { id: 'brief-where' }), old = BR.el('p', { className: 'note old' });
  const out = BR.el('div', { id: 'brief-out' });
  const which = BR.el('select', { ariaLabel: 'For which day' }, option(1, 'Tomorrow'), option(0, 'Today'));
  const go = BR.el('button', { type: 'button', className: 'main', textContent: 'Make it now' });
  const say = BR.el('p', { className: 'note', role: 'status' });

  const on = BR.el('input', { type: 'checkbox' }), at = BR.el('input', { type: 'time', min: '12:00', max: '23:00' });
  const sports = Object.entries(SPORTS).map(([sport, name]) => ({
    sport,
    on: BR.el('input', { type: 'checkbox' }),
    hours: BR.el('input', { type: 'number', inputMode: 'decimal', min: 0.5, max: 24, step: 0.5, ariaLabel: `${name}: hours` }),
    name
  }));
  const settings = BR.el('fieldset', { id: 'brief-settings', hidden: true },
    BR.el('label', {}, on, BR.el('span', { textContent: 'Brief me on the evenings of a trip' })),
    BR.el('label', {}, BR.el('span', { textContent: 'At' }), at),
    BR.el('p', { className: 'note', textContent: 'New routes to suggest, and how long:' }),
    ...sports.map(s => BR.el('div', { className: 'row' }, BR.el('label', {}, s.on, BR.el('span', { textContent: s.name })), s.hours, BR.el('span', { textContent: 'hours' }))));
  const saved = BR.el('p', { className: 'note', role: 'status' });
  box.append(where, old, out, BR.el('div', { className: 'row' }, which, go), say, settings, saved);

  const isOpen = () => panel.classList.contains('open');
  const longDay = day => new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' }).replace(',', '');
  const before = day => new Date(Date.parse(`${day}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
  // tomorrow as it is at the stay, when one is known; else by this phone's clock
  const tomorrowOf = d => (d.stay ? d.stay.day : BR.day(1));

  async function open(briefing, p, button) {
    button.disabled = true;
    try {
      const route = p.kind === 'saved' ? await BR.api(`routes/${p.id}`) : { ...await BR.api(`briefing/${briefing.day}/${p.n}`), id: null };
      if (p.local) BR.setStart(p.local.slice(0, 10), +p.local.slice(11, 13) * 60 + +p.local.slice(14, 16));
      BR.load(route);
      BR.openPanel('profile');
    } catch (e) { say.textContent = `This route cannot be opened: ${e.message}`; }
    button.disabled = false;
  }

  function card(briefing, p) {
    const head = p.n === briefing.headline, line = (textContent, className) => BR.el('small', { textContent, ...(className ? { className } : {}) });
    // a pick that does not fit the day has a least bad start, not a good one (one made before this said has no fits)
    const start = p.local && (p.fits === false ? `At best a start at ${p.local.slice(11)}`
      : `Start ${p.local.slice(11)}${p.window.from !== p.window.to ? `, ${p.window.from} to ${p.window.to} is as good` : ''}`);
    const facts = [SPORTS[p.sport], `${Math.round(p.km)} km`, `${p.gain} m up`, `about ${BR.hours(p.hours * 3600)}`, p.kind === 'saved' ? 'saved route' : 'new'];
    const score = p.score === null ? '' : `${Math.round(p.score * 100)}/100`;
    const button = BR.el('button', { type: 'button', textContent: 'Open', ariaLabel: `Open ${p.name}` });
    button.addEventListener('click', () => open(briefing, p, button));
    return BR.el('li', { className: head ? 'head' : '' }, BR.el('div', {},
      BR.el('strong', { textContent: p.name }),
      start && line(start),
      line(facts.join(' · ')),
      line([score, ...p.why].filter(Boolean).join(' · ')),
      ...p.closed.map(t => line(t, 'shut')),
      ...p.warnings.map(t => line(t, 'warning')),
      ...p.notes.map(t => line(t))), button);
  }

  function show(d) {
    const b = d.briefing, stay = d.stay;
    // the day of the briefing shown, else the one one would be made for
    const day = b ? b.day : stay && stay.day, from = b ? b.stay.name : stay && stay.name;
    const tomorrow = tomorrowOf(d), word = day === tomorrow ? 'Tomorrow, ' : day === before(tomorrow) ? 'Today, ' : '';
    where.textContent = day ? `${word}${longDay(day)}, from ${from}`
      : 'The briefing is made on the evenings of a trip, from the stays cairn knows. It knows none for tomorrow.';
    old.textContent = d.kept ? `${BR.asOf('briefing', d.at)}.` : '';

    const parts = [];
    if (b) {
      const picks = [...b.picks].sort((x, y) => (y.n === b.headline) - (x.n === b.headline));
      if (b.headline === null) parts.push(BR.el('p', { className: 'note old', textContent: `A rest day: ${b.rest}` }));
      parts.push(BR.el('ul', { id: 'brief-picks' }, ...picks.map(p => card(b, p))));
      parts.push(...b.notes.map(textContent => BR.el('p', { className: 'note', textContent })));
      const made = new Date(b.made).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      parts.push(BR.el('p', { className: 'note', textContent: `Made ${made}. Scores out of 100.` }));
    } else if (day) parts.push(BR.el('p', { className: 'note', textContent: `Nothing made yet. It is made at ${d.settings.at}${d.settings.on ? '' : ', when switched on below'}.` }));
    out.replaceChildren(...parts);
  }

  // the settings as the server has them; not over a field being typed in
  function fill(s) {
    settings.hidden = false;
    const set = (e, key, value) => { if (document.activeElement !== e) e[key] = value; };
    set(on, 'checked', s.on);
    set(at, 'value', s.at);
    for (const x of sports) {
      set(x.on, 'checked', s.sports[x.sport].on);
      set(x.hours, 'value', s.sports[x.sport].hours);
    }
  }

  function progress(d) {
    const m = d.making;
    go.disabled = Boolean(m) || Boolean(d.kept);
    if (m) {
      asked = m.day;
      say.textContent = `Making the briefing of ${BR.dayName(m.day)} (this takes minutes): ${m.step} ...`;
    } else if (asked) {
      say.textContent = d.briefing && d.briefing.day === asked ? '' : 'It could not be made: try again, or see the server\'s log.';
      asked = null;
    }
  }

  async function load() {
    clearTimeout(timer);
    const mine = ++loaded;
    let d;
    try { d = await BR.api('briefing'); } catch (e) {
      if (mine !== loaded) return;
      say.textContent = e.offline ? 'No connection, and no briefing is kept here.' : `The briefing cannot be read: ${e.message}`;
      if (asked && isOpen()) timer = setTimeout(load, POLL);
      return;
    }
    if (mine !== loaded) return;
    if (!asked) say.textContent = '';
    fill(d.settings);
    show(d);
    progress(d.kept ? { ...d, making: null } : d);
    if (d.making && !d.kept && isOpen()) timer = setTimeout(load, POLL);
  }

  go.addEventListener('click', async () => {
    go.disabled = true;
    say.textContent = 'Starting ...';
    try {
      const tomorrow = tomorrowOf(await BR.api('briefing')), day = +which.value ? tomorrow : before(tomorrow);
      const { making } = await BR.api('briefing', 'POST', { day });
      asked = making ? making.day : day;
      load();
    } catch (e) {
      say.textContent = e.message;
      go.disabled = false;
    }
  });

  async function save() {
    const body = { on: on.checked, at: at.value, sports: Object.fromEntries(sports.map(x => [x.sport, { on: x.on.checked, hours: parseFloat(x.hours.value) }])) };
    try {
      await BR.api('briefing/settings', 'PUT', body);
      saved.textContent = 'Saved.';
    } catch (e) { saved.textContent = `Not saved: ${e.message}`; }
  }
  for (const e of [on, at, ...sports.flatMap(x => [x.on, x.hours])]) e.addEventListener('change', save);

  document.querySelector('#tabs [data-panel="tomorrow"]').addEventListener('click', load);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isOpen()) load(); });
  // a notification of the briefing leads here
  const fromLink = () => { if (location.hash === '#tomorrow') { BR.openPanel('tomorrow'); load(); } };
  addEventListener('hashchange', fromLink);
  fromLink();
})();
