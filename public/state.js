'use strict';
// What the page's scripts share, in one global: BR. The working route is BR.route ({ sport, pts, km, gain, loss }, or
// null), drawn from BR.waypoints; it is kept in localStorage, so it is still there after a reload.
// Events on document: "routechange" (detail: BR.route) when the route changes or goes, "routehover" (detail: the
// point's index in pts, or null) when a point of it is pointed at, "startchange" when the start time changes. Set the
// route only through BR.setRoute, the start only through BR.setStart.
//
// Requests are made here (BR.api, BR.routeCall), and so is what happens without a connection (offline.js keeps the
// answers): what was last received about your places, saved routes and the current route is given again, marked with
// .kept (true) and .at (when it came; every answer has it), and BR.asOf says so in words. A request that has no kept
// answer fails with .offline (true). Nothing that changes something is ever answered from what was kept.
//
// Also the tabs and panels of the sheet, folding it, and the height you drag it to.

const BR = (() => {
  const KEY = 'better-route';
  const BR = {
    route: null, waypoints: [], sport: 'ride',
    savedId: null, name: '',  // the saved route this is, if it is one
    stale: false,             // the route is not (yet) the one of the waypoints
    map: null,                // the Leaflet map (map.js)
    start: null,              // when you set off: { day: '2026-07-14', minutes: 510 }, as the clock is at the route's start
    pick: null                // a function that takes the next tap on the map ([lat, lon]) instead of drawing (map.js)
  };

  try {
    const kept = JSON.parse(localStorage.getItem(KEY));
    for (const k of ['route', 'waypoints', 'sport', 'savedId', 'name', 'stale']) if (kept && kept[k] !== undefined) BR[k] = kept[k];
  } catch (_) { /* nothing kept, or storage is off */ }

  BR.persist = () => {
    try {
      const { route, waypoints, sport, savedId, name, stale } = BR;
      localStorage.setItem(KEY, JSON.stringify({ route, waypoints, sport, savedId, name, stale }));
    } catch (_) { /* full or off: the route is lost on reload only */ }
  };

  BR.setRoute = route => {
    BR.route = route;
    BR.persist();
    document.dispatchEvent(new CustomEvent('routechange', { detail: route }));
  };

  BR.hover = i => document.dispatchEvent(new CustomEvent('routehover', { detail: i }));

  // an answer that says the login is over: to the login page and back here (the route is kept); never settles then, so
  // nothing is shown as failed while the page leaves
  BR.signedIn = async res => {
    if (res.status !== 401 || !res.headers.get('X-Better-Route-Login')) return;
    await BRNet.wipe(false);  // what was kept is not for who is signed out
    location.href = `login?next=${encodeURIComponent(location.pathname + location.search)}`;
    await new Promise(() => {});
  };

  const noConnection = () => Object.assign(new Error('No connection: this needs a connection.'), { offline: true });
  // the phone or the tunnel gave up waiting, after about a minute: handled as no answer (.offline), but the connection
  // is not said to be lost
  const SLOW_MS = 40000;
  const tooSlow = () => Object.assign(new Error('This took too long and was given up: try again.'), { offline: true, slow: true });

  // one request, as it is
  async function send(url, method = 'GET', body, signal) {
    let res;
    const began = Date.now();
    try {
      res = await fetch(`api/${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body), signal });
    } catch (_) { throw Date.now() - began > SLOW_MS && navigator.onLine !== false && !(signal && signal.aborted) ? tooSlow() : noConnection(); }
    await BR.signedIn(res);
    const data = await res.json().catch(() => null);
    // not ours: the tunnel's own page when it cannot reach the planner or waited too long for it, or an answer cut off
    if (data === null && (res.ok || res.status >= 500)) throw [504, 524].includes(res.status) ? tooSlow() : noConnection();
    if (!res.ok || data === null) throw Object.assign(new Error((data && data.error) || `The planner does not answer (${res.status}), try again`), { status: res.status });
    return data;
  }

  // answers that are not changes, and may be given again later
  const KEEP = /^(config|climbs|places|checks|briefing|style\/\w+|routes(\/[\w-]+)?)$/;
  // about a route (BR.routeCall), and how long a weak signal is waited for when there is a kept answer (ms)
  const ROUTE_KEEP = { weather: 20000, novelty: 20000, best: 30000, closures: 60000, pois: 60000 };

  const mark = (data, at, kept) => (data && typeof data === 'object'
    ? Object.defineProperties(data, { at: { value: at, configurable: true }, kept: { value: kept, configurable: true } }) : data);
  // half an answer (a map server did not answer) does not take the place of a whole one
  const worse = (data, old) => Boolean(old) && ((data.partial && !old.data.partial) || (data.known === false && Boolean(old.data.known)));

  // run(signal) makes the request; name: what its answer is kept as, or null for one that is not kept
  async function keeping(name, wait, run) {
    const old = name ? await BRNet.read(name) : null;
    if (old && navigator.onLine === false) return mark(old.data, old.at, true);
    const stop = new AbortController(), timer = old ? setTimeout(() => stop.abort(), wait) : null;
    try {
      const data = await run(stop.signal);
      BRNet.found();
      if (name && !worse(data, old)) BRNet.save(name, data);
      return mark(data, Date.now(), false);
    } catch (e) {
      if (e.offline) {
        if (!e.slow) BRNet.lost();
        if (old) return mark(old.data, old.at, true);
      } else if (e.status) {
        BRNet.found();
        if (name && e.status === 404) BRNet.drop(name);
      }
      throw e;
    } finally { clearTimeout(timer); }
  }

  // a saved route was made, changed or deleted: what is kept of it, and the list, follow
  function changed(url, method, data) {
    const id = method === 'POST' ? data.id : url.split('/')[1];
    if (method === 'DELETE') BRNet.drop(`routes/${id}`);
    else if (data.pts) BRNet.save(`routes/${id}`, data);
    BR.api('routes').catch(() => { /* the kept list stays */ });
  }

  BR.api = async (url, method = 'GET', body) => {
    const data = await keeping(method === 'GET' && KEEP.test(url) ? url : null, 8000, signal => send(url, method, body, signal));
    if (method !== 'GET' && /^routes(\/[\w-]+)?$/.test(url)) changed(url, method, data);
    return data;
  };

  // which route an answer is about: its sport and points, in short
  const printed = new WeakMap();
  function print(r) {
    if (!printed.has(r)) {
      const text = JSON.stringify([r.sport, r.pts]);
      let h = 2166136261;
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
      printed.set(r, `${text.length}-${h >>> 0}`);
    }
    return printed.get(r);
  }

  // as BR.api, about the working route: the server knows it by its key, and is sent its points only when it does not
  BR.routeCall = async (url, more = {}, call = send) => {
    const r = BR.route;
    const keep = call === send && Object.hasOwn(ROUTE_KEEP, url);
    return keeping(keep ? `${url}:${print(r)}` : null, ROUTE_KEEP[url], async signal => {
      const post = async body => {
        try { return await call(url, 'POST', { ...more, ...body }, signal); } catch (e) {
          if (e instanceof TypeError && /fetch|network|load/i.test(e.message)) throw noConnection();  // a caller's own fetch
          throw e;
        }
      };
      if (r.key) {
        try { return await post({ key: r.key }); } catch (e) { if (e.status !== 409) throw e; }
      }
      const answer = await post({ route: { sport: r.sport, pts: r.pts } });
      if (answer.key && BR.route === r) r.key = answer.key;
      return answer;
    });
  };

  // 'No connection: weather as of 14:20 today', for what is shown of an answer that came at `at`
  BR.asOf = (what, at) => {
    const d = new Date(at), today = d.toDateString() === new Date().toDateString();
    return `No connection: ${what} as of ${BR.clock(d.getHours() * 60 + d.getMinutes())} ${today ? 'today' : `on ${BR.dayName(dayOf(d))}`}`;
  };

  // --- the start time ---

  const pad = n => String(n).padStart(2, '0');
  const dayOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  // the day so many days from now, by the phone's clock
  BR.day = (ahead = 0) => { const d = new Date(); d.setDate(d.getDate() + ahead); return dayOf(d); };
  BR.clock = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  BR.local = () => `${BR.start.day}T${BR.clock(BR.start.minutes)}`;
  // 'Thu 24 Dec'
  BR.dayName = day => new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
  BR.hours = seconds => { const m = Math.round(seconds / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad(m % 60)}`; };
  BR.setStart = (day, minutes) => {
    BR.start = { day, minutes };
    try { localStorage.setItem(`${KEY}-start`, JSON.stringify(BR.start)); } catch (_) { /* storage is off */ }
    document.dispatchEvent(new CustomEvent('startchange', { detail: BR.start }));
  };
  try { BR.start = JSON.parse(localStorage.getItem(`${KEY}-start`)); } catch (_) { /* none kept */ }
  if (!BR.start || !(BR.start.day >= BR.day())) {  // none, or over: the next half hour, or tomorrow morning
    const d = new Date(), soon = Math.ceil((d.getHours() * 60 + d.getMinutes()) / 30) * 30;
    BR.start = soon <= 14 * 60 ? { day: BR.day(), minutes: Math.max(soon, 6 * 60) } : { day: BR.day(1), minutes: 9 * 60 };
  }

  // an element with its properties and children; text always goes in as text, never as HTML
  BR.el = (tag, props = {}, ...children) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...children.filter(c => c != null && c !== ''));
    return e;
  };

  // open a panel of the sheet: 'profile', 'saved', 'suggestions', 'pace', 'week' or 'tomorrow'.
  // Each panel opened is a step in the browser's history, named in the address (#week): on a phone, where the page
  // runs as an app without a browser's buttons, the back gesture leads to the panel before, and a link can name one.
  let shown = null, stepping = false;  // stepping: going where the history says, which is no new step
  BR.openPanel = name => {
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('open', p.id === `panel-${name}`));
    document.querySelectorAll('#tabs button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.panel === name)));
    document.getElementById('sheet-body').scrollTop = 0;
    if (shown && shown !== name && !stepping) try { history.pushState({ panel: name }, '', `#${name}`); } catch (_) { /* a page that may not */ }
    shown = name;
    BR.fold(false);
  };
  // the panel the address names (the first one when it names none), opened as a tap on its tab, so that it loads
  function step() {
    const named = location.hash.slice(1);
    const tab = [...document.querySelectorAll('#tabs button')].find(b => b.dataset.panel === named) || document.querySelector('#tabs button');
    if (tab.dataset.panel === shown) return;
    stepping = true;
    try { tab.click(); } finally { stepping = false; }
  }
  addEventListener('popstate', step);
  addEventListener('DOMContentLoaded', step);  // once every panel's script listens to its tab

  // A link to another site opens beside this page, never in its place: as an app on a phone there is no way back
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (a && a.origin !== location.origin && !a.target) Object.assign(a, { target: '_blank', rel: 'noopener noreferrer' });
  }, true);
  // iOS can leave the page pushed up after the keyboard closes, with the map and the tabs out of reach
  addEventListener('focusout', () => setTimeout(() => { if (!/^(INPUT|SELECT|TEXTAREA)$/.test((document.activeElement || {}).tagName || '')) scrollTo(0, 0); }, 100));
  // folded, the sheet is its summary and tabs only and the map has the screen: by Close, the summary, or the open tab
  // (or by dragging the summary down)
  const isFolded = () => document.getElementById('sheet').classList.contains('folded');
  // Dragging the summary up or down sets the sheet's height, kept as a share of the window's; dragged down to near its
  // folded height, it folds. A movement of less than SLOP is a tap
  const HEIGHT_KEY = `${KEY}-sheet`, SHEET_MIN = 120, MAP_MIN = 120, SNAP = 60, SLOP = 6;
  const sheet = document.getElementById('sheet'), body = document.getElementById('sheet-body'), head = document.getElementById('summary');
  let share = null, drag = null, dragged = false;
  try { const v = Number(localStorage.getItem(HEIGHT_KEY)); if (v > 0 && v < 1) share = v; } catch (_) { /* storage is off */ }
  // what the sheet is without its body, as when folded
  const headHeight = () => {
    const css = getComputedStyle(sheet);
    return [...sheet.children].reduce((sum, c) => sum + (c === body ? 0 : c.offsetHeight), parseFloat(css.paddingBottom) + parseFloat(css.borderTopWidth));
  };
  const limited = (h, least = Math.max(SHEET_MIN, headHeight())) => Math.max(least, Math.min(h, innerHeight - MAP_MIN));
  // h px, or null for the height style.css gives it
  const size = h => Object.assign(sheet.style, h === null ? { height: '', maxHeight: '' } : { height: `${h}px`, maxHeight: 'none' });
  const fit = () => size(share === null || isFolded() ? null : limited(share * innerHeight));
  addEventListener('resize', fit);

  head.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return;
    dragged = false;
    drag = { id: e.pointerId, y: e.clientY, from: sheet.offsetHeight, folded: isFolded(), moved: false };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const up = drag.y - e.clientY;
    if (!drag.moved) {
      if (Math.abs(up) < SLOP || (drag.folded && up < 0)) return;  // folded, there is nothing to drag down
      drag.moved = true;
      if (drag.folded) BR.fold(false);
    }
    drag.least = headHeight();
    drag.h = limited(drag.from + up, drag.least);
    size(drag.h);
  });
  // done: kept is false when the browser took the pointer away, and then all is as before
  function drop(e, kept) {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved, folded, h, least } = drag;
    drag = null;
    dragged = moved;
    if (!moved) return;
    if (!kept) { if (folded) BR.fold(true); else fit(); return; }
    if (h < least + SNAP) { BR.fold(true); return; }
    share = h / innerHeight;
    try { localStorage.setItem(HEIGHT_KEY, String(share)); } catch (_) { /* storage is off */ }
  }
  head.addEventListener('pointerup', e => drop(e, true));
  head.addEventListener('pointercancel', e => drop(e, false));

  BR.fold = folded => {
    sheet.classList.toggle('folded', folded);
    document.getElementById('summary').setAttribute('aria-expanded', String(!folded));
    document.getElementById('fold').hidden = folded;
    document.querySelectorAll('#tabs button').forEach(b => b.setAttribute('aria-pressed', String(!folded && b.dataset.panel === shown)));
    fit();
  };
  document.getElementById('fold').addEventListener('click', () => BR.fold(true));

  document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', e => {
    if (e.isTrusted && b.dataset.panel === shown && !isFolded()) BR.fold(true); else BR.openPanel(b.dataset.panel);
  }));
  head.addEventListener('click', e => {
    const after = dragged && e.detail !== 0;  // the click that ends a drag (a key's click has no detail)
    dragged = false;
    if (!after) BR.fold(!isFolded());
  });
  BR.openPanel('profile');

  // the links that depend on the server's settings: cairn's address (config "cairn_url") and "Sign out"
  BR.cairn = '';
  BR.api('config').then(c => {
    BR.cairn = c.cairn_url;
    const home = document.getElementById('home');
    if (BR.cairn) { home.href = BR.cairn; home.hidden = false; }
    document.getElementById('signout').hidden = !c.signed_in;
  }).catch(() => { /* neither link is shown */ });

  return BR;
})();
