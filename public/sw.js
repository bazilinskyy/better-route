'use strict';
// The worker that lets the page open without a connection (offline.js starts it). It keeps:
// - the page's own files, whatever they are, as they are loaded: from the server when it answers within a few seconds,
//   else the kept copy. Never the login or logout pages, the API, a redirect or a refusal; a refusal or a redirect to
//   the login means the login is over, and what is yours is removed.
// - Leaflet (its address names the version, so a kept copy is used first).
// - the map tiles that were looked at, at most TILE_CAP, the oldest dropped. A tile is used while the tile server says it
//   is fresh, then asked for again; the old one serves only when that fails. Nothing is fetched ahead: the tile usage
//   policy of openstreetmap.org allows no prefetching and no "download for offline".
// It also shows the notifications the server pushes (push.js sends them, notify.js turns them on). Each push is shown,
// with words of its own when it cannot be read: iOS ends a subscription that receives pushes and shows nothing. A tap
// brings up the page's Tomorrow panel. Each push is also told to the open pages, which show it themselves (notify.js):
// iOS may show no notification while the app is on screen. Signing out ends the subscription.

const PAGE = 'br-page-1', LIB = 'br-lib-1', TILES = 'br-tiles-1', DATA = 'br-data-1';  // offline.js has these too
const ROOT = new URL('./', self.location.href).href;  // .../routes/
const LEAFLET = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/';
const TILE = /^https:\/\/(tile\.openstreetmap\.org|[abc]\.tile\.opentopomap\.org)\/\d+\/\d+\/\d+\.png$/;
const TILE_CAP = 3000, TRIM_EVERY = 50;
const WAIT = 4000, TILE_WAIT = 5000;  // ms before a kept copy is used instead
const MAX_AGE = 30 * 864e5;  // a page kept longer ago than a login lasts is not shown
const WEEK = 7 * 864e5;      // a tile's life when its server does not say

const after = ms => new Promise(done => setTimeout(done, ms, null));
const plain = url => url.split(/[?#]/)[0];
const own = url => (url.startsWith(ROOT) ? url.slice(ROOT.length) : null);
const isFile = path => path !== null && !/^(api|log(in|out))([/.]|$)/i.test(path);
const age = res => Date.now() - Number(res.headers.get('x-kept-at') || 0);

async function put(name, key, res) {
  const headers = new Headers(res.headers);
  headers.set('x-kept-at', String(Date.now()));
  const copy = new Response(await res.blob(), { status: 200, headers });
  await (await caches.open(name)).put(key, copy);
}
const match = async (name, key) => (await caches.open(name)).match(key, { ignoreVary: true });
const wipe = everything => Promise.all((everything ? [PAGE, DATA, TILES, LIB] : [PAGE, DATA]).map(n => caches.delete(n)));
const good = res => res.status === 200 && res.type !== 'opaque' && !res.redirected;
const said = text => new Response(text, { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// the server first; the kept copy when it does not answer in time, or only a tunnel's error page does
async function page(event, request, key) {
  const net = fetch(request);
  event.waitUntil(net.then(async res => {
    if (res.type === 'opaqueredirect' || res.status === 401) await wipe(false);
    else if (good(res)) await put(PAGE, key, res.clone());
  }).catch(() => {}));
  let old = await match(PAGE, key);
  if (old && age(old) > MAX_AGE) old = undefined;
  if (!old) return net.catch(() => said('No connection, and no copy of this page is kept here yet.\n'));
  const first = await Promise.race([net.catch(() => null), after(WAIT)]);
  return first && first.status < 500 ? first : old;
}

async function library(event, url) {
  const old = await match(LIB, url);
  if (old) return old;
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (good(res)) event.waitUntil(put(LIB, url, res.clone()).catch(() => {}));
  return res;
}

let puts = 0;
async function trim() {
  if (puts++ % TRIM_EVERY) return;
  const cache = await caches.open(TILES), keys = await cache.keys();  // the oldest put first
  await Promise.all(keys.slice(0, Math.max(0, keys.length - TILE_CAP)).map(k => cache.delete(k)));
}

const fresh = res => {
  const max = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  return age(res) < (max ? Number(max[1]) * 1000 : WEEK);
};

async function tile(event, request) {
  const { url } = request, old = await match(TILES, url);
  if (old && fresh(old)) return old;
  // as CORS (the tile servers allow it): an opaque answer would count as megabytes against the phone's storage
  const net = fetch(url, { mode: 'cors', credentials: 'omit' });
  event.waitUntil(net.then(async res => {
    if (good(res)) { await put(TILES, url, res.clone()); await trim(); }
  }).catch(() => {}));
  if (!old) return net.catch(() => fetch(request));
  const first = await Promise.race([net.catch(() => null), after(TILE_WAIT)]);
  return first && first.ok ? first : old;
}

// signing out: the server is told first, while the login still holds, then the browser's subscription ends
async function quit() {
  const sub = await self.registration?.pushManager?.getSubscription();
  if (!sub) return;
  const told = fetch(`${ROOT}api/push`, { method: 'DELETE', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
  await Promise.race([told.catch(() => {}), after(WAIT)]);
  await sub.unsubscribe();
}

async function login(event, path) {
  if (/^logout/i.test(path)) {
    await quit().catch(() => {});
    await wipe(true);
    return fetch(event.request).catch(() => said('No connection: the copies kept on this phone are removed, but you are still signed in. Open this again with a connection to sign out.\n'));
  }
  const res = await fetch(event.request);
  if (res.status === 200) await wipe(false);  // the login form: you are signed out
  return res;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const { url } = request, path = own(plain(url));
  if (TILE.test(url)) event.respondWith(tile(event, request));
  else if (url.startsWith(LEAFLET)) event.respondWith(library(event, url));
  else if (isFile(path)) event.respondWith(page(event, request, plain(url)));
  else if (request.mode === 'navigate' && /^log(in|out)$/i.test(path ?? '')) event.respondWith(login(event, path));
});

// the files the page loaded before this worker was there
self.addEventListener('message', event => {
  const list = (event.data && Array.isArray(event.data.keep) ? event.data.keep : []).filter(u => typeof u === 'string').map(plain);
  event.waitUntil(Promise.all([...new Set(list)].map(async url => {
    const lib = url.startsWith(LEAFLET);
    if (!lib && !isFile(own(url))) return;
    const name = lib ? LIB : PAGE;
    if (await match(name, url)) return;
    const res = await fetch(url, lib ? { mode: 'cors', credentials: 'omit' } : { credentials: 'same-origin' });
    if (good(res)) await put(name, url, res);
  }).map(p => p.catch(() => {}))));
});

async function show(data) {
  let message = null;
  try { message = data.json(); } catch (_) { /* none, or not JSON: the plain words below */ }
  const text = v => (typeof v === 'string' ? v : '');
  const { title, body, url, tag } = message || {};
  const shown = {
    title: text(title) || 'better-route',
    body: text(body) || (text(title) ? '' : 'There is news about your trip: open the planner.'),
    url: text(url), tag: text(tag)
  };
  await self.registration.showNotification(shown.title, {
    body: shown.body, icon: 'icon-180.png', data: { url: shown.url },
    ...(shown.tag ? { tag: shown.tag, renotify: true } : {})  // it takes the old one's place, and is still announced
  });
  await tell({ ...shown, at: Date.now() }).catch(() => {});
}

// the open windows of the page (not the login or another site's)
const windows = async () => (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(c => isFile(own(plain(c.url))));
const tell = async pushed => (await windows()).forEach(c => c.postMessage({ pushed }));

async function open(url) {
  const [here] = await windows();
  if (here) {
    await here.focus().catch(() => {});
    here.postMessage({ show: 'tomorrow' });
    return;
  }
  let to = ROOT;
  try { to = new URL(url || './', ROOT).href; } catch (_) { /* the front page */ }
  await self.clients.openWindow(to.startsWith(ROOT) ? to : ROOT);
}

self.addEventListener('push', event => event.waitUntil(show(event.data)));
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(open(event.notification.data && event.notification.data.url));
});

// It only takes over when it may fetch from elsewhere: served with the page's own rules (a server not yet restarted for
// SW_CSP in app.js) it could fetch neither Leaflet nor a tile, so then it is not installed at all
self.addEventListener('install', event => event.waitUntil((async () => {
  const url = `${LEAFLET}leaflet.min.css`, res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!good(res)) throw new Error('Leaflet cannot be fetched');
  await put(LIB, url, res);
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
