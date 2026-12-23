'use strict';
// The saved routes (kept on the server). The working route is saved by itself about 2 s after its last change, as an
// "automatic" route with a name made up here; typing a name and pressing Save makes it a named one. An automatic route
// follows the changes; a named one is never overwritten by itself: a change to it makes a new automatic route. The
// panel lists the saved routes, opens and deletes them.

(() => {
  const form = document.getElementById('save-form'), name = document.getElementById('save-name');
  const button = document.getElementById('save'), list = document.getElementById('saved-list');
  const WAIT = 2000, KEY = 'better-route-synced';
  const SPORTS = { ride: 'Ride', run: 'Run', trail: 'Trail' };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MADE_UP = /^(Ride|Run|Trail) \d+ km, \d{1,2} [A-Z][a-z]{2} \d\d:\d\d$/;

  const element = (tag, props) => Object.assign(document.createElement(tag), props);
  const note = text => list.replaceChildren(element('p', { textContent: text }));
  let trouble = '';  // why the last automatic save failed
  const troubleNote = () => element('p', { className: 'trouble', textContent: trouble });

  // --- what is where ---

  // a short print of a route's content, to see whether it changed
  function print(sport, waypoints, pts) {
    const text = JSON.stringify([sport, waypoints || [], pts.map(p => [p[0], p[1], p[2] ?? null])]);
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${h >>> 0}`;
  }
  const printNow = () => print(BR.route.sport, BR.waypoints, BR.route.pts);

  // what the server was last seen to have of the working route: { id, print }; id null: deleted here, leave it be
  let synced = null;
  try { synced = JSON.parse(localStorage.getItem(KEY)); } catch (_) { /* none kept */ }
  function setSynced(value) {
    synced = value;
    try { localStorage.setItem(KEY, JSON.stringify(value)); } catch (_) { /* storage is off */ }
  }

  // Undo can bring back another route's waypoints (the very same array): whose they were
  const owners = new WeakMap(), gone = new Set();
  let seen = BR.waypoints;
  let generation = 0;  // goes up when the working route becomes another one
  const own = (waypoints, id, title) => { if (waypoints.length >= 2) owners.set(waypoints, { id, name: title }); };

  // one write to the server at a time
  let chain = Promise.resolve(), queued = false, timer = null, filled = name.value;
  function inTurn(job) {
    const result = chain.then(job);
    chain = result.catch(() => {});
    return result;
  }

  const fill = () => {
    if (document.activeElement !== name && (name.value === '' || name.value === filled)) name.value = filled = BR.name;
  };

  // the answer to a save becomes the working route's, unless that is another route by now
  function adopt(saved, sent) {
    own(sent.waypoints, saved.id, saved.name);
    if (sent.generation !== generation) return;
    Object.assign(BR, { savedId: saved.id, name: saved.name });
    setSynced({ id: saved.id, print: sent.print });
    BR.persist();
    fill();
  }

  const snapshot = () => ({
    generation, id: BR.savedId, waypoints: BR.waypoints, sport: BR.route.sport, pts: BR.route.pts,
    km: BR.route.km[BR.route.km.length - 1], ways: BR.route.ways, print: printNow()
  });
  const bodyOf = (s, more) => ({ sport: s.sport, waypoints: s.waypoints, pts: s.pts, ways: s.ways, ...more });
  // the server's copy of a route, null when it is deleted
  // a kept copy is not the server's: nothing is written on the strength of it
  const stored = id => BR.api(`routes/${id}`).then(
    r => { if (r.kept) throw Object.assign(new Error('No connection: saving needs a connection.'), { offline: true }); return r; },
    e => { if (e.status === 404) return null; throw e; });

  function madeUp(sport, km, when) {
    const two = n => String(n).padStart(2, '0');
    return `${SPORTS[sport]} ${Math.round(km)} km, ${when.getDate()} ${MONTHS[when.getMonth()]} ${two(when.getHours())}:${two(when.getMinutes())}`;
  }

  // --- saving by itself ---

  // true when something was written
  async function store() {
    if (!BR.route || BR.stale || BR.route.pts.length < 2) return false;
    const s = snapshot();
    // nothing new since it was saved, opened or deleted
    if (synced && synced.id === s.id && synced.print === s.print) return false;
    let title = BR.name;
    if (s.id) {
      const old = await stored(s.id);
      if (s.generation !== generation) return false;
      if (old && print(old.sport, old.waypoints, old.pts) === s.print) { setSynced({ id: s.id, print: s.print }); return false; }
      if (old && old.auto) {
        const next = MADE_UP.test(old.name) ? madeUp(s.sport, s.km, new Date(old.created)) : old.name;
        try {
          adopt(await BR.api(`routes/${s.id}`, 'PUT', bodyOf(s, { name: next, auto: true })), s);
          return true;
        } catch (e) { if (e.status !== 404) throw e; }
        if (s.generation !== generation) return false;
      } else if (old) {
        title = `${old.name.replace(/ \(changed\)$/, '').slice(0, 110)} (changed)`;
      }
    }
    adopt(await BR.api('routes', 'POST', bodyOf(s, { name: title || madeUp(s.sport, s.km, new Date()), auto: true })), s);
    return true;
  }

  // a change that comes while one is being saved is saved once, after it
  function autosave() {
    clearTimeout(timer);
    timer = null;
    if (queued) return;
    queued = true;
    inTurn(async () => {
      queued = false;
      try {
        if (!await store()) return;
        trouble = '';
        list.querySelectorAll('p.trouble').forEach(p => p.remove());
        if (document.getElementById('panel-saved').classList.contains('open')) await refresh();
      } catch (e) {
        trouble = `Not saved yet: ${e.message}`;
        list.querySelectorAll('p.trouble').forEach(p => p.remove());
        list.prepend(troubleNote());
      }
    });
  }

  // --- the panel ---

  async function refresh() {
    let routes;
    try { routes = await BR.api('routes'); } catch (e) { note(`The saved routes cannot be read: ${e.message}`); return; }
    const items = routes.map(r => {
      const li = element('li', { className: [r.id === BR.savedId && 'current', r.auto && 'auto'].filter(Boolean).join(' ') });
      const open = element('button', { type: 'button', className: 'open', textContent: r.name });
      open.append(element('small', { textContent: `${r.sport} · ${r.length.toFixed(1)} km · ${r.gain} m up · ${r.created.slice(0, 10)}` }));
      open.addEventListener('click', async () => {
        if (timer) autosave();  // the route being left, first
        try {
          BR.load(await inTurn(() => BR.api(`routes/${r.id}`)));
          BR.openPanel('profile');
        } catch (e) { alert(e.offline ? 'No connection: this route was not opened before, so it needs a connection.' : e.message); }
      });
      const del = element('button', { type: 'button', textContent: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm(`Delete "${r.name}"?`)) return;
        try {
          await inTurn(async () => {
            await BR.api(`routes/${r.id}`, 'DELETE');
            gone.add(r.id);
            if (BR.savedId !== r.id) return;
            // the line stays on the map, but is not saved again until it changes
            Object.assign(BR, { savedId: null, name: '' });
            setSynced(BR.route && !BR.stale ? { id: null, print: printNow() } : null);
            BR.persist();
            fill();
          });
          refresh();
        } catch (e) { alert(e.message); }
      });
      li.append(open, del);
      return li;
    });
    if (!items.length) items.push(element('p', { textContent: 'No saved routes yet.' }));
    if (trouble) items.unshift(troubleNote());
    if (routes.kept) items.unshift(element('p', { textContent: `${BR.asOf('list', routes.at)}.` }));
    list.replaceChildren(...items);
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const title = name.value.trim();
    if (!title) { name.focus(); return; }
    if (!BR.route || BR.stale) return;
    clearTimeout(timer);
    timer = null;
    const s = snapshot();
    button.disabled = true;
    try {
      await inTurn(async () => {
        const id = s.generation === generation ? BR.savedId : s.id;  // a save before this one may have made it
        const old = id ? await stored(id) : null;
        // an automatic route gets its name; a named one is changed under its own name, else this is a new one
        const update = old && (old.auto || title === old.name);
        adopt(await BR.api(update ? `routes/${id}` : 'routes', update ? 'PUT' : 'POST',
          bodyOf(s, update ? { name: title, auto: false } : { name: title })), s);
      });
      trouble = '';
      if (s.generation === generation) name.value = filled = BR.name;
      await refresh();
    } catch (err) { alert(`Not saved: ${err.message}`); }
    button.disabled = !BR.route || BR.stale;
  });

  // opening a route (from here, a file or a suggestion) makes it another one
  const load = BR.load;
  BR.load = route => {
    generation++;
    if (!owners.has(BR.waypoints)) own(BR.waypoints, BR.savedId, BR.name);
    if (route.id) setSynced({ id: route.id, print: print(route.sport, route.waypoints, route.pts) });
    else setSynced(null);
    name.value = filled = '';
    load(route);
    own(BR.waypoints, BR.savedId, BR.name);
    seen = BR.waypoints;
  };

  document.addEventListener('routechange', () => {
    button.disabled = !BR.route || BR.stale;
    clearTimeout(timer);
    timer = null;
    if (!BR.route) {
      generation++;
      seen = BR.waypoints;
      if (!BR.waypoints.length) setSynced(null);
    } else if (!BR.stale && BR.waypoints !== seen) {
      seen = BR.waypoints;
      const was = owners.get(seen);
      if (was && was.id !== BR.savedId) {  // Undo went back to another route
        generation++;
        const there = was.id && !gone.has(was.id);
        Object.assign(BR, { savedId: there ? was.id : null, name: there ? was.name : '' });
        BR.persist();
      }
    }
    fill();
    if (!BR.savedId) list.querySelectorAll('li.current').forEach(li => li.classList.remove('current'));
    if (BR.route && !BR.stale) timer = setTimeout(autosave, WAIT);
  });

  document.querySelector('#tabs button[data-panel="saved"]').addEventListener('click', refresh);
  // back again: save what waited, and read the list anew
  document.addEventListener('connectionchange', () => {
    if (BRNet.offline) return;
    if (BR.route && !BR.stale) autosave();
    refresh();
  });
  refresh();
})();
