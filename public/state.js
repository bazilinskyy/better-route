'use strict';
// What the page's scripts share, in one global: BR. The working route is BR.route ({ sport, pts, km, gain, loss }, or
// null), drawn from BR.waypoints; it is kept in localStorage, so it is still there after a reload.
// Events on document: "routechange" (detail: BR.route) when the route changes or goes, "routehover" (detail: the
// point's index in pts, or null) when a point of it is pointed at, "startchange" when the start time changes. Set the
// route only through BR.setRoute, the start only through BR.setStart.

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
    location.href = `login?next=${encodeURIComponent(location.pathname + location.search)}`;
    await new Promise(() => {});
  };

  BR.api = async (url, method = 'GET', body) => {
    const res = await fetch(`api/${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    await BR.signedIn(res);
    const data = await res.json().catch(() => null);
    // an answer that is not ours (the tunnel's own page) says little to you
    if (!res.ok || data === null) throw Object.assign(new Error((data && data.error) || `The planner does not answer (${res.status}), try again`), { status: res.status });
    return data;
  };

  // as BR.api, about the working route: the server knows it by its key, and is sent its points only when it does not
  BR.routeCall = async (url, more = {}, call = BR.api) => {
    const r = BR.route;
    const send = body => call(url, 'POST', { ...more, ...body });
    if (r.key) {
      try { return await send({ key: r.key }); } catch (e) { if (e.status !== 409) throw e; }
    }
    const answer = await send({ route: { sport: r.sport, pts: r.pts } });
    if (answer.key && BR.route === r) r.key = answer.key;
    return answer;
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

  // open a panel of the sheet: 'profile', 'saved' or 'suggestions'
  BR.openPanel = name => {
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('open', p.id === `panel-${name}`));
    document.querySelectorAll('#tabs button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.panel === name)));
    document.getElementById('sheet-body').scrollTop = 0;
    BR.fold(false);
  };
  BR.fold = folded => {
    document.getElementById('sheet').classList.toggle('folded', folded);
    document.getElementById('summary').setAttribute('aria-expanded', String(!folded));
  };

  document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => BR.openPanel(b.dataset.panel)));
  document.getElementById('summary').addEventListener('click', () => BR.fold(!document.getElementById('sheet').classList.contains('folded')));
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
