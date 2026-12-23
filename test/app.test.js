'use strict';
// The API with fakes for the modules that need the network or cairn's data; route.js's saved routes in a temporary folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { create, fileName } = require('../app');
const routes = require('../route');
const { decode } = require('../fit');

const PTS = Array.from({ length: 11 }, (_, i) => [45 + i * 0.01, 6, 500 + i * 10]);
const NOW = Date.parse('2026-07-14T00:00:00Z');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-app-'));
  const timeline = (r, start) => ({ t: r.km.map(k => start + Math.round(k * 200)), breaks: [{ km: 8, at: start + 1000, minutes: 20 }] });
  const calls = [];
  const app = create({
    log: () => {}, now: () => NOW,
    cairn: { activities: () => [], trackIds: () => [], places: () => [{ name: 'Hut', lat: 45, lon: 6 }], climbs: () => [{ id: 'Q1', name: 'Col <b>x</b>', lat: 45.05, lon: 6, ele: 550, links: 9 }] },
    route: routes.create({ dataDir: dir, userAgent: 'test', spacing: 0, getJSON: async () => ({ features: [{ geometry: { coordinates: PTS.map(p => [p[1], p[0], p[2]]) } }] }) }),
    style: { timeline, timelineFor: r => start => timeline(r, start), duration: () => ({ moving: 2000, elapsed: 3200 }),
      describe: sport => { if (sport !== 'ride') throw Object.assign(new Error('unknown sport'), { status: 400 }); return { sport }; } },
    wx: { along: async (r, tl) => { calls.push('along'); return r.pts.map((_, i) => ({ i, km: r.km[i], t: tl.t[i], offset: 7200 })); }, summary: () => ({ score: 0.8, why: ['dry and calm'] }),
      bestStart: async (_r, _t, { from }) => [{ start: from, score: 0.7, why: [] }] },
    fresh: { novelty: () => ({ share: 1, newKm: 11, totalKm: 11, fresh: [], stretches: [{ from: 0, to: 10, km: 11 }] }) },
    suggest: { start: q => { if (!q.sport) throw Object.assign(new Error('sport?'), { status: 400 }); return { id: 'j1' }; }, view: id => (id === 'j1' ? { id, state: 'running', results: [] } : null),
      result: (id, n) => (id === 'j1' && n === 0 ? { name: 'A', sport: 'ride', pts: PTS, km: PTS.map((_, i) => i) } : null), stop: id => id === 'j1' }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.on('listening', done));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/routes/`;
  const ask = async (url, method = 'GET', body) => {
    const res = await fetch(`${base}api/${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buf); } catch (_) { /* a file */ }
    return { status: res.status, headers: res.headers, buf, json };
  };
  return { base, ask, port: server.address().port, calls };
}

const ROUTE = { sport: 'ride', pts: PTS };

test('weather, best starts and new roads, by key after the first time', async t => {
  const { ask } = await setup(t);
  const planned = (await ask('plan', 'POST', { waypoints: [[45, 6], [45.1, 6]], sport: 'ride' })).json;
  assert.ok(planned.key);
  const w = await ask('weather', 'POST', { key: planned.key, local: '2026-07-14T08:30' });
  assert.strictEqual(w.status, 200);
  assert.strictEqual(w.json.start, Date.parse('2026-07-14T06:30:00Z') / 1000);
  assert.strictEqual(w.json.local, '2026-07-14T08:30');
  assert.strictEqual(w.json.wx.length, PTS.length);
  assert.deepStrictEqual(w.json.summary.why, ['dry and calm']);
  assert.strictEqual(w.json.timeline.breaks[0].minutes, 20);
  const best = await ask('best', 'POST', { key: planned.key, days: 2 });
  assert.deepStrictEqual(best.json.days.map(d => d.local), ['2026-07-14T06:00', '2026-07-15T06:00']);
  assert.strictEqual((await ask('novelty', 'POST', { route: ROUTE })).json.share, 1);
});

test('what is wrong is said, with its status', async t => {
  const { ask } = await setup(t);
  const status = async (...a) => { const r = await ask(...a); assert.ok(r.json.error); return r.status; };
  assert.strictEqual(await status('weather', 'POST', { key: 'gone', local: '2026-07-14T08:30' }), 409);
  assert.strictEqual(await status('weather', 'POST', { route: ROUTE, local: 'noon' }), 400);
  assert.strictEqual(await status('weather', 'POST', {}), 400);
  assert.strictEqual(await status('weather', 'POST', { route: { sport: 'ride', pts: [[1, 2]] }, local: '2026-07-14T08:30' }), 400);
  assert.strictEqual(await status('weather', 'POST', { route: { sport: '__proto__', pts: PTS }, local: '2026-07-14T08:30' }), 400);
  assert.strictEqual(await status('best', 'POST', { route: ROUTE, days: 99 }), 400);
  assert.strictEqual(await status('export', 'POST', { id: 'nope', format: 'gpx' }), 404);
  assert.strictEqual(await status('export', 'POST', { route: ROUTE, format: 'exe' }), 400);
  assert.strictEqual(await status('import', 'POST', { text: 'hello' }), 400);
  assert.strictEqual(await status('style/swim'), 400);
  assert.strictEqual(await status('nothing'), 404);
});

test('export and import: file names are safe, summits and breaks are course points', async t => {
  const { ask } = await setup(t);
  const out = await ask('export', 'POST', { route: ROUTE, format: 'gpx', name: '../Été "über" \r\nX', local: '2026-07-14T08:30' });
  assert.strictEqual(out.headers.get('content-disposition'), 'attachment; filename="Ete-uber-X.gpx"');
  assert.match(out.buf.toString(), /Col &lt;b&gt;x&lt;\/b&gt;/);
  assert.match(out.buf.toString(), /Break 20 min/);
  const back = (await ask('import', 'POST', { text: out.buf.toString() })).json;
  assert.deepStrictEqual(back.pts, PTS.map(p => [+p[0].toFixed(6), p[1], p[2]]));
  assert.strictEqual(back.sport, 'ride');
  assert.ok(back.key && back.km.length === PTS.length);

  const saved = (await ask('routes', 'POST', { name: 'Mine', sport: 'ride', pts: PTS })).json;
  const fit = await ask('export', 'POST', { id: saved.id, format: 'fit' });
  assert.strictEqual(fit.headers.get('content-disposition'), 'attachment; filename="Mine.fit"');
  assert.ok(decode(fit.buf).messages.some(m => m.num === 32));
  assert.strictEqual(fileName('../../'), 'route');
});

test('suggestions: start, poll, load one, stop; places', async t => {
  const { ask } = await setup(t);
  const started = await ask('suggestions', 'POST', { sport: 'ride' });
  assert.strictEqual(started.status, 202);
  assert.strictEqual((await ask(`suggestions/${started.json.id}`)).json.state, 'running');
  assert.ok((await ask('suggestions/j1/0')).json.key);
  assert.strictEqual((await ask('suggestions/j1/7')).status, 404);
  assert.strictEqual((await ask('suggestions/j1', 'DELETE')).status, 200);
  assert.strictEqual((await ask('suggestions/other')).status, 404);
  assert.strictEqual((await ask('suggestions', 'POST', {})).status, 400);
  assert.strictEqual((await ask('places')).json[0].name, 'Hut');
});

test('the page allows only its own scripts, and another host name is refused', async t => {
  const { base, port } = await setup(t);
  const page = await fetch(base), html = await page.text();
  assert.match(page.headers.get('content-security-policy'), /script-src 'self' https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/leaflet\/1\.9\.4\//);
  assert.doesNotMatch(html, /<script(?![^>]* src=)/);
  const status = await new Promise(done => http.get({ port, host: '127.0.0.1', path: '/routes/', headers: { host: 'evil.example' } }, r => { r.resume(); done(r.statusCode); }));
  assert.strictEqual(status, 403);
});
