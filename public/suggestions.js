'use strict';
// The suggestions panel: from where (your position, a point on the map, a stay of a trip in cairn), a loop or to a
// destination, the sport, how far or how long and which days; then the server's search as it goes on, and its routes as
// cards, best first, with the reasons, and below them what was left out for a closed road. A tap loads one, with its start time. The search is known by its id, kept in
// localStorage: a phone that slept, or a page opened again, goes on with it.

(() => {
  const box = document.getElementById('suggestions'), KEY = 'better-route-search';
  const POLL = 2500;
  const at = { from: null, to: null };     // the points chosen on the map or found by the phone
  let search = null, timer = null, tries = 0, marks = L.layerGroup().addTo(BR.map);

  const option = (value, textContent) => BR.el('option', { value, textContent });
  const field = (text, ...inputs) => BR.el('label', { className: 'field' }, BR.el('span', { textContent: text }), ...inputs);
  const from = BR.el('select', {}, option('me', 'My position'), option('map', 'A point on the map'));
  const to = BR.el('select', {}, option('loop', 'Loop, back to the start'), option('map', 'To a point on the map'));
  const sport = BR.el('select', {}, option('ride', 'Ride'), option('run', 'Run'), option('trail', 'Trail'));
  const size = BR.el('input', { type: 'number', inputMode: 'decimal', min: 1, max: 400, step: 'any' });
  const unit = BR.el('select', { ariaLabel: 'Unit' }, option('km', 'km'), option('hours', 'hours'));
  const days = BR.el('select', {}, option('0-0', 'Today'), option('1-1', 'Tomorrow'), option('0-2', 'Next 3 days'), option('0-6', 'Next 7 days'));
  const go = BR.el('button', { type: 'button', className: 'main', textContent: 'Suggest routes' });
  const halt = BR.el('button', { type: 'button', textContent: 'Stop', hidden: true });
  const say = BR.el('p', { className: 'note', role: 'status' }), bar = BR.el('progress', { max: 1, value: 0, hidden: true }), cards = BR.el('ol', { id: 'cards' });
  const left = BR.el('ul', { className: 'left-out' });
  const form = BR.el('div', { id: 'suggest-form' }, field('From', from), field('Where', to), field('Sport', sport), field('How far', size, unit), field('When', days));
  box.append(form, BR.el('div', { className: 'row' }, go, halt), bar, say, cards, left);

  const USUAL = { ride: 80, run: 12, trail: 15 };
  sport.value = BR.sport;
  size.value = USUAL[sport.value];
  days.value = '0-2';
  sport.addEventListener('change', () => { if (unit.value === 'km') size.value = USUAL[sport.value]; });
  unit.addEventListener('change', () => { size.value = unit.value === 'km' ? USUAL[sport.value] : sport.value === 'ride' ? 4 : 2; });

  BR.api('places').then(places => {
    for (const p of places) {
      const text = [p.name, p.place !== p.name && p.place, BR.dayName(p.start)].filter(Boolean).join(', ');
      for (const s of [from, to]) s.append(Object.assign(option(`${p.lat},${p.lon}`, s === to ? `To ${text}` : text)));
    }
  }).catch(() => { /* without your places, then */ });

  function draw() {
    marks.clearLayers();
    for (const [k, kind, html] of [['from', 'first', '<span>S</span>'], ['to', 'last', '<span>E</span>']]) {
      if (!at[k]) continue;
      const m = L.marker(at[k], { draggable: true, icon: L.divIcon({ className: `waypoint ${kind}`, html, iconSize: [40, 40] }) }).addTo(marks);
      m.on('dragend', () => { const p = m.getLatLng().wrap(); at[k] = [p.lat, p.lng]; });
    }
  }
  // the map asks for a tap; the sheet folds away for it
  function pick(select, key) {
    at[key] = null;
    draw();
    if (select.value !== 'map') return;
    BR.fold(true);
    BR.status(key === 'from' ? 'Tap the map where you start' : 'Tap the map where you want to go');
    BR.pick = p => { at[key] = p; draw(); BR.openPanel('suggestions'); };
  }
  from.addEventListener('change', () => pick(from, 'from'));
  to.addEventListener('change', () => pick(to, 'to'));

  const here = () => new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('This browser does not tell where you are: choose a point on the map')); return; }
    navigator.geolocation.getCurrentPosition(p => resolve([p.coords.latitude, p.coords.longitude]),
      e => reject(new Error(e.code === 1 ? 'Your position is not shared with this page: allow it, or choose a point on the map' : 'Your position was not found: choose a point on the map')),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 300000 });
  });
  async function pointOf(select, key) {
    if (select.value === 'loop') return null;
    if (select.value === 'me') { say.textContent = 'Finding you ...'; at.from = await here(); draw(); return at.from; }
    if (select.value === 'map') { if (at[key]) return at[key]; pick(select, key); return undefined; }  // undefined: asked now
    return select.value.split(',').map(Number);
  }

  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const start = await pointOf(from, 'from');
      if (!start) return;
      const end = await pointOf(to, 'to');
      if (end === undefined) return;
      const [first, last] = days.value.split('-').map(Number), value = parseFloat(size.value);
      if (!(value > 0) && !end) { say.textContent = 'How far should it be?'; return; }
      const body = { sport: sport.value, start, to: end, from: BR.day(first), until: BR.day(last), ...(value > 0 ? { [unit.value]: value } : {}) };
      cards.replaceChildren();
      left.replaceChildren();
      const { id } = await BR.api('suggestions', 'POST', body);
      follow(id);
    } catch (e) { say.textContent = e.message; } finally { if (!search) go.disabled = false; }
  });
  halt.addEventListener('click', () => { if (search) BR.api(`suggestions/${search}`, 'DELETE').then(poll, e => { say.textContent = e.message; }); });

  function follow(id) {
    search = id;
    tries = 0;
    try { localStorage.setItem(KEY, id); } catch (_) { /* storage is off */ }
    go.disabled = true;
    halt.hidden = bar.hidden = false;
    bar.value = 0;
    say.textContent = 'Starting ...';
    poll();
  }
  function over() {
    search = null;
    go.disabled = false;
    halt.hidden = bar.hidden = true;
  }

  async function poll() {
    clearTimeout(timer);
    const id = search;
    if (!id) return;
    let job;
    try { job = await BR.api(`suggestions/${id}`); } catch (e) {
      if (search !== id) return;
      if (e.status === 404 || (!e.offline && ++tries > 20)) {  // without a connection: waited for
        try { localStorage.removeItem(KEY); } catch (_) { /* storage is off */ }
        say.textContent = e.status === 404 ? '' : e.message;
        over();
      } else timer = setTimeout(poll, POLL * 2);  // no signal for a moment: the search goes on without us
      return;
    }
    if (search !== id) return;
    tries = 0;
    show(id, job.results);
    left.replaceChildren(...(job.note ? [BR.el('li', { textContent: job.note })] : []), ...(job.left || []).map(l => BR.el('li', { textContent: `Left out: ${l.why.join('; ')}` })));
    if (job.state === 'running') {
      bar.value = job.requests / job.of;
      say.textContent = `${job.step} (${job.requests} of at most ${job.of})`;
      timer = setTimeout(poll, POLL);
      return;
    }
    over();
    say.textContent = job.state === 'failed' ? job.error : job.results.length ? '' : (job.left || []).length ? 'Nothing found: what was left out is below.' : 'Nothing found.';
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  function show(id, results) {
    cards.replaceChildren(...results.map(r => {
      const facts = [`${r.length.toFixed(0)} km`, `${r.gain} m up`, BR.hours(r.duration.elapsed), r.local && `${BR.dayName(r.local.slice(0, 10))} ${r.local.slice(11)}`];
      const card = BR.el('button', { type: 'button', className: 'card' },
        BR.el('span', { className: 'points', textContent: Math.round(r.score.total * 100), title: 'Score out of 100' }),
        BR.el('strong', { textContent: r.name }), BR.el('small', { textContent: facts.filter(Boolean).join(' · ') }),
        BR.el('ul', {}, ...r.score.why.map(textContent => BR.el('li', { textContent }))));
      card.addEventListener('click', async () => {
        card.disabled = true;
        try {
          const route = await BR.api(`suggestions/${id}/${r.n}`);
          marks.clearLayers();
          if (r.local) BR.setStart(r.local.slice(0, 10), +r.local.slice(11, 13) * 60 + +r.local.slice(14, 16));
          BR.load({ ...route, id: null });
          BR.openPanel('profile');
        } catch (e) { say.textContent = e.message; }
        card.disabled = false;
      });
      return BR.el('li', {}, card);
    }));
  }

  try { const kept = localStorage.getItem(KEY); if (kept) follow(kept); } catch (_) { /* storage is off */ }
})();
