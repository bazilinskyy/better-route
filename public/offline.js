'use strict';
// The page without a connection, its own side (sw.js is the worker's). BRNet: whether the planner can be reached (a
// banner over the sheet says when it cannot; 'connectionchange' on document when that changes), and the answers kept for
// such a time, in Cache Storage as br-data-1, each with when it came; state.js decides what is kept. Also: starting the
// worker, telling it which of the page's own files were loaded before it was there, and signing out, which removes
// everything kept. Without HTTPS (or this computer itself) a browser offers none of this: the page then works as before.

const BRNet = (() => {
  const DATA = 'br-data-1';
  const PRIVATE = [DATA, 'br-page-1'], ALL = [...PRIVATE, 'br-tiles-1', 'br-lib-1'];  // the names sw.js has too
  const MAX_AGE = 30 * 864e5;  // as long as a login lasts without a visit (config "login_days")
  const PROBE = 20000;
  let failed = false, was = false, timer = null, banner = null;

  const offline = () => failed || navigator.onLine === false;
  const at = name => new URL(`kept/${encodeURIComponent(name)}`, location.href).href;  // only a name in the store

  function tell() {
    const now = offline();
    if (now === was) return;
    was = now;
    if (banner) banner.hidden = !now;
    clearTimeout(timer);
    if (now) timer = setTimeout(probe, PROBE);
    document.dispatchEvent(new CustomEvent('connectionchange', { detail: now }));
  }
  const lost = () => { failed = true; tell(); };
  const found = () => { failed = false; tell(); };

  // while the planner cannot be reached: ask now and then
  async function probe() {
    clearTimeout(timer);
    if (!offline()) return;
    if (!document.hidden) {
      try {
        const res = await fetch('api/config', { cache: 'no-store' });
        if (res.status === 401 || (res.ok && await res.json())) { found(); return; }
      } catch (_) { /* still not */ }
    }
    timer = setTimeout(probe, PROBE);
  }

  // every one of these does nothing where there is no store, or it is full
  async function save(name, data) {
    try { await (await caches.open(DATA)).put(at(name), new Response(JSON.stringify({ at: Date.now(), data }))); } catch (_) { /* not kept */ }
  }
  async function read(name) {
    try {
      const res = await (await caches.open(DATA)).match(at(name)), kept = res && await res.json();
      return kept && Date.now() - kept.at < MAX_AGE ? kept : null;
    } catch (_) { return null; }
  }
  async function drop(name) {
    try { await (await caches.open(DATA)).delete(at(name)); } catch (_) { /* none */ }
  }
  // everything: the map tiles too (signing out); else what is yours: the answers and the pages (the login is over)
  async function wipe(everything) {
    try { await Promise.all((everything ? ALL : PRIVATE).map(n => caches.delete(n))); } catch (_) { /* no store */ }
  }

  addEventListener('offline', tell);
  addEventListener('online', () => { failed = false; tell(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && offline()) probe(); });

  document.addEventListener('DOMContentLoaded', () => {
    banner = document.createElement('p');
    banner.id = 'offline-banner';
    banner.setAttribute('role', 'status');
    banner.textContent = 'No connection: new routes, forecasts and saving wait for one.';
    banner.hidden = !offline();
    document.getElementById('sheet').prepend(banner);
    tell();
  });

  // Signing out. The server's answer (Clear-Site-Data) clears the browser too, but not every browser does all of it
  document.addEventListener('click', async e => {
    const link = e.target.closest && e.target.closest('a[href="logout"]');
    if (!link) return;
    e.preventDefault();
    if (offline()) { alert('No connection: signing out needs a connection.'); return; }
    await wipe(true);
    try { for (const k of Object.keys(localStorage)) if (k.startsWith('better-route')) localStorage.removeItem(k); } catch (_) { /* storage is off */ }
    location.href = 'logout';
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* works with a connection only */ });
    // the first visit loads its files before there is a worker: it is told what they were, and keeps those
    addEventListener('load', () => setTimeout(async () => {
      try {
        const worker = (await navigator.serviceWorker.ready).active;
        worker.postMessage({ keep: [location.href, ...performance.getEntriesByType('resource').map(r => r.name)] });
      } catch (_) { /* no worker */ }
    }, 1500));
  }

  return { get offline() { return offline(); }, lost, found, save, read, drop, wipe };
})();
