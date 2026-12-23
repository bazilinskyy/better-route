'use strict';
// The worker (public/sw.js) run with a fake Cache Storage and a fake network: what it keeps, what it never keeps, and
// what removes what was kept.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = 'https://planner.example/routes/';
const TILE = 'https://tile.openstreetmap.org/12/1/2.png';

function worker() {
  const stores = new Map(), on = {}, asked = [];
  const open = async name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name), url = k => (typeof k === 'string' ? k : k.url);
    return { match: async k => (m.has(url(k)) ? m.get(url(k)).clone() : undefined), put: async (k, res) => { m.delete(url(k)); m.set(url(k), res); },
      delete: async k => m.delete(url(k)), keys: async () => [...m.keys()] };
  };
  const net = { answer: () => ({}) };
  const context = {
    URL, Headers, Response, setTimeout: (f, ms) => setTimeout(f, ms / 1000), Date, Promise, Number, Set,
    caches: { open, delete: async name => stores.delete(name) },
    fetch: async request => {
      const url = typeof request === 'string' ? request : request.url;
      asked.push(url);
      const a = net.answer(url);
      if (a === null) throw new TypeError('fetch failed');
      const res = new Response(a.body ?? 'x', { status: a.status ?? 200, headers: a.headers });
      // what a browser says of an answer, which a made-up one does not
      Object.defineProperties(res, { type: { value: a.type ?? (url.startsWith(ROOT) ? 'basic' : 'cors') }, redirected: { value: a.redirected ?? false } });
      return res;
    },
    self: { location: { href: `${ROOT}sw.js` }, addEventListener: (type, f) => { on[type] = f; }, skipWaiting: () => {}, clients: { claim: async () => {} } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8'), context);
  // the answer to a request, after everything it set going; undefined: left to the browser
  async function get(url, mode = 'cors') {
    let answer;
    const waits = [];
    on.fetch({ request: { url, mode, method: 'GET' }, respondWith: p => { answer = p; }, waitUntil: p => waits.push(p) });
    const res = await answer;
    await Promise.all(waits);
    return res;
  }
  const keys = name => [...(stores.get(name) || new Map()).keys()];
  return { get, keys, net, asked, on, stores };
}

test('own files: from the server, else the kept copy', async () => {
  const w = worker();
  w.net.answer = () => ({ body: 'one' });
  await w.get(`${ROOT}state.js`);
  w.net.answer = () => ({ body: 'two' });
  assert.strictEqual(await (await w.get(`${ROOT}state.js`)).text(), 'two');
  w.net.answer = () => null;
  assert.strictEqual(await (await w.get(`${ROOT}state.js`)).text(), 'two');
  w.net.answer = () => ({ status: 530, body: 'tunnel' });
  assert.strictEqual(await (await w.get(`${ROOT}state.js`)).text(), 'two');
  w.net.answer = () => null;
  assert.strictEqual((await w.get(`${ROOT}never.js`)).status, 503);
});

test('never kept: the API, the login pages, redirects and refusals', async () => {
  const w = worker();
  assert.strictEqual(await w.get(`${ROOT}api/routes`), undefined);
  assert.strictEqual(await w.get(`${ROOT}login.css`), undefined);
  assert.strictEqual(await w.get('https://tile.waymarkedtrails.org/hiking/1/2/3.png'), undefined);
  await w.get(`${ROOT}login?next=%2Froutes%2F`, 'navigate');
  assert.deepStrictEqual(w.keys('br-page-1'), []);  // with a query too
  await w.get(`${ROOT}logout`, 'navigate');
  w.net.answer = () => ({ redirected: true });
  await w.get(`${ROOT}a.js`);
  w.net.answer = () => ({ status: 404 });
  await w.get(`${ROOT}b.js`);
  assert.deepStrictEqual(w.keys('br-page-1'), []);
});

test('the login over or signed out: what was kept goes', async () => {
  const w = worker();
  const fill = async () => { w.net.answer = () => ({}); await w.get(ROOT, 'navigate'); await w.get(TILE); };
  for (const over of [{ status: 401 }, { type: 'opaqueredirect' }]) {
    await fill();
    w.net.answer = () => over;
    await w.get(ROOT, 'navigate');
    assert.deepStrictEqual([w.keys('br-page-1'), w.keys('br-tiles-1')], [[], [TILE]]);
  }
  await fill();
  w.net.answer = () => null;  // signing out without a connection removes it too
  assert.match(await (await w.get(`${ROOT}logout`, 'navigate')).text(), /still signed in/);
  assert.deepStrictEqual([w.keys('br-page-1'), w.keys('br-tiles-1')], [[], []]);
});

test('a kept page older than a login is not shown', async () => {
  const w = worker();
  w.stores.set('br-page-1', new Map([[ROOT, new Response('old', { headers: { 'x-kept-at': String(Date.now() - 31 * 864e5) } })]]));
  w.net.answer = () => null;
  assert.strictEqual((await w.get(ROOT, 'navigate')).status, 503);
});

test('tiles: kept while fresh, the old one without a connection, the oldest dropped', async () => {
  const w = worker();
  w.net.answer = () => ({ body: 'tile', headers: { 'Cache-Control': 'max-age=3600' } });
  await w.get(TILE);
  w.net.answer = () => null;
  assert.strictEqual(await (await w.get(TILE)).text(), 'tile');
  assert.strictEqual(w.asked.length, 1);
  w.stores.get('br-tiles-1').set(TILE, new Response('stale', { headers: { 'x-kept-at': '1', 'Cache-Control': 'max-age=3600' } }));
  assert.strictEqual(await (await w.get(TILE)).text(), 'stale');
  assert.strictEqual(w.asked.length, 2);

  const full = worker(), tiles = new Map(Array.from({ length: 3010 }, (_, i) => [`t${i}`, new Response('')]));
  full.stores.set('br-tiles-1', tiles);
  await full.get(TILE);
  assert.strictEqual(tiles.size, 3000);
  assert.ok(!tiles.has('t10') && tiles.has('t11') && tiles.has(TILE));
});

test('the files loaded before the worker was there are kept, and nothing else it is told', async () => {
  const w = worker(), waits = [];
  w.on.message({ data: { keep: [`${ROOT}?a=1`, `${ROOT}map.js`, `${ROOT}api/config`, `${ROOT}login`, 'https://elsewhere.example/x.js'] }, waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  assert.deepStrictEqual(w.keys('br-page-1').sort(), [ROOT, `${ROOT}map.js`]);
});

test('not installed when it may not fetch from elsewhere', async () => {
  const install = async w => { let done; w.on.install({ waitUntil: p => { done = p; } }); await done; };
  const blocked = worker();
  blocked.net.answer = () => null;
  await assert.rejects(install(blocked));
  const w = worker();
  await install(w);
  assert.strictEqual(w.keys('br-lib-1').length, 1);
});
