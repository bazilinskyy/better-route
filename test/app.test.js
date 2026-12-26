'use strict';
// The API with fakes for the modules that need the network or cairn's data; route.js's saved routes in a temporary folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { create, fileName, webAddress } = require('../app');
const routes = require('../route');
const { decode } = require('../fit');

const PTS = Array.from({ length: 11 }, (_, i) => [45 + i * 0.01, 6, 500 + i * 10]);
const NOW = Date.parse('2026-07-14T00:00:00Z');

async function setup(t, more = {}) {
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
      result: (id, n) => (id === 'j1' && n === 0 ? { name: 'A', sport: 'ride', pts: PTS, km: PTS.map((_, i) => i) } : null), stop: id => id === 'j1' },
    ...more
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

test('closed stretches on the day of the start, and none known without the module', async t => {
  const stretch = { from: 1, to: 2, i: 1, j: 2, name: 'Pass', level: 'closed', text: 'Pass: closed' };
  const { ask } = await setup(t, { closed: { along: async () => day => ({ known: true, stretches: day === '2026-12-24' ? [stretch] : [] }) } });
  const at = async local => (await ask('closures', 'POST', { route: ROUTE, local })).json;
  assert.deepStrictEqual((await at('2026-12-24T08:30')).stretches, [stretch]);
  assert.deepStrictEqual((await at('2026-07-14T08:30')).stretches, []);
  assert.strictEqual((await ask('closures', 'POST', { route: ROUTE, local: 'noon' })).status, 400);
  assert.strictEqual((await (await setup(t)).ask('closures', 'POST', { route: ROUTE, local: '2026-12-24T08:30' })).json.known, false);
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
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/);
  assert.doesNotMatch(html, /<script(?![^>]* src=)/);
  const status = await new Promise(done => http.get({ port, host: '127.0.0.1', path: '/routes/', headers: { host: 'evil.example' } }, r => { r.resume(); done(r.statusCode); }));
  assert.strictEqual(status, 403);
});

test('the link to cairn: only a web address, and none by default', async t => {
  assert.deepStrictEqual((await (await setup(t)).ask('config')).json, { cairn_url: '', signed_in: false, garmin: false });
  assert.strictEqual((await (await setup(t, { cairnUrl: 'https://cairn.example.com' })).ask('config')).json.cairn_url, 'https://cairn.example.com/');
  assert.strictEqual(webAddress('http://127.0.0.1:1234/x'), 'http://127.0.0.1:1234/x');
  for (const bad of ['javascript:alert(1)', 'cairn.example.com', '//cairn.example.com', 7]) assert.throws(() => webAddress(bad), /cairn_url/);
});

test('a change asked for by another site is refused', async t => {
  const { base } = await setup(t);
  const from = async (site, method) => (await fetch(`${base}api/routes/none`, { method, headers: { 'Sec-Fetch-Site': site } })).status;
  assert.strictEqual(await from('cross-site', 'DELETE'), 403);
  assert.strictEqual(await from('same-origin', 'DELETE'), 404);
  assert.strictEqual(await from('cross-site', 'GET'), 404);
});

test('how good the predictions were is passed on', async t => {
  const checks = { ready: true, working: false, sports: {}, recent: [] };
  const { ask } = await setup(t, { style: { checks: () => checks } });
  assert.deepStrictEqual((await ask('checks')).json, checks);
});

// main() in a copy of the program, with a config and secret of its own; it must stop before it listens
test('it does not start open to other machines without a usable password', t => {
  const from = path.join(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of fs.readdirSync(from)) if (f.endsWith('.js') || f === 'default.config') fs.copyFileSync(path.join(from, f), path.join(dir, f));
  fs.symlinkSync(path.join(from, 'node_modules'), path.join(dir, 'node_modules'));
  const start = (config, secret) => {
    fs.writeFileSync(path.join(dir, 'config'), JSON.stringify({ port: 0, cairn_dir: dir, ...config }));
    fs.rmSync(path.join(dir, 'secret'), { force: true });
    if (secret !== undefined) fs.writeFileSync(path.join(dir, 'secret'), secret);
    const r = spawnSync(process.execPath, ['app.js'], { cwd: dir, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.doesNotMatch(r.stdout, /better-route on/);
    return r.stderr;
  };
  const open = { host: '0.0.0.0' };
  assert.match(start(open), /no usable password/);
  assert.match(start({ host: '' }), /no usable password/);
  for (const secret of ['{}', '{"password": ""}', '{"passwords": []}', '{"passwords": ["", 5, null]}', '{"Password": "x"}']) assert.match(start(open, secret), /no usable password/);
  assert.match(start(open, '{"password": 1234}'), /is ignored[^]*no usable password/);
  assert.match(start(open, '["x"]'), /secret must be/);
  const broken = start({}, '{"password": sesame}');
  assert.match(broken, /not valid JSON/);
  assert.doesNotMatch(broken, /sesame/);
  assert.match(start({ login_days: 'x' }), /login_days/);
  assert.match(start({ cairn_url: 'javascript:1' }), /cairn_url/);
});

test('places along a route, and in an export when asked', async t => {
  const places = [{ kind: 'water', name: 'Fountain', km: 3 }, { kind: 'hut', name: 'Refuge', km: 6 }, { kind: 'toilets', name: 'WC', km: 7 },
    ...Array.from({ length: 60 }, (_, i) => ({ kind: 'food', name: `Cafe ${i}`, km: i / 6 }))];
  let looked = 0;
  const { ask } = await setup(t, { pois: { near: async () => { looked++; return { places, partial: false }; } } });
  const found = await ask('pois', 'POST', { route: ROUTE });
  assert.strictEqual(found.json.places.length, places.length);
  assert.ok(found.json.key);
  const types = async body => decode((await ask('export', 'POST', { route: ROUTE, format: 'fit', ...body })).buf).messages.filter(m => m.num === 32).map(m => m.fields[5]);
  const without = await types({});
  assert.strictEqual(looked, 1);
  const withThem = await types({ pois: true });
  assert.ok(withThem.includes(3) && withThem.includes(36));
  assert.ok(withThem.filter(x => x === 4).length <= 8);
  assert.ok(withThem.length > without.length && withThem.length <= 40);
});

test('the week: days of a route with closures, then the assignment; an unreadable forecast is said', async t => {
  const closed = { along: async () => day => ({ known: true, stretches: day === '2026-07-14' ? [{ level: 'closed', text: 'Pass: closed' }] : [] }) };
  const { ask } = await setup(t, { closed });
  const got = (await ask('week/route', 'POST', { route: ROUTE, from: '2026-07-14', days: 2 })).json;
  assert.deepStrictEqual([got.forecast, got.closures, got.days.map(d => d.closed)], [true, true, [['Pass: closed'], []]]);
  const plan = await ask('week', 'POST', { days: ['2026-07-14', '2026-07-15'], routes: [{ id: 'a', name: 'A', days: got.days }] });
  assert.deepStrictEqual(plan.json.days.map(d => d.id), [null, 'a']);
  assert.strictEqual((await ask('week/route', 'POST', { route: ROUTE, from: '2026-07-14', days: 8 })).status, 400);
  assert.strictEqual((await ask('week', 'POST', {})).status, 400);
  const down = await setup(t, { wx: { along: async () => { throw new Error('fetch failed'); }, bestStart: async () => { throw new Error('fetch failed'); } } });
  const none = (await down.ask('week/route', 'POST', { route: ROUTE, from: '2026-07-14', days: 1 })).json;
  assert.deepStrictEqual([none.forecast, none.closures, none.days[0].score], [false, false, null]);
});

test('the worker is asked about anew each time and may fetch what it keeps; the page may start it', async t => {
  const { base } = await setup(t);
  const csp = (await fetch(base)).headers.get('content-security-policy');
  assert.match(csp, /worker-src 'self'(;|$)/);
  assert.match(csp, /manifest-src 'self'(;|$)/);
  assert.match(csp, /connect-src 'self';/);  // the page itself: still only its own server
  const sw = await fetch(`${base}sw.js`);
  assert.strictEqual(sw.status, 200);
  assert.match(sw.headers.get('content-type'), /javascript/);
  assert.strictEqual(sw.headers.get('cache-control'), 'no-cache');
  assert.match(sw.headers.get('content-security-policy'), /connect-src 'self' https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/leaflet\/1\.9\.4\/ https:\/\/tile\.openstreetmap\.org/);
  const manifest = await fetch(`${base}manifest.webmanifest`);
  assert.match(manifest.headers.get('content-type'), /manifest\+json/);
  for (const icon of (await manifest.json()).icons) assert.strictEqual((await fetch(new URL(icon.src, base))).status, 200);
});

test('from elsewhere and not signed in: the icons only', async t => {
  const auth = require('../auth').create({ password: 'sesame-test' });
  const { base } = await setup(t, { auth });
  const get = async p => (await fetch(`${base}${p}`, { redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.9' } })).status;
  for (const icon of ['icon.svg', 'icon-180.png', 'icon-512.png']) assert.strictEqual(await get(icon), 200);
  for (const file of ['sw.js', 'manifest.webmanifest', 'offline.js']) assert.strictEqual(await get(file), 401);
});

test('the briefing: its state, settings, making one and an idea; not there without the module', async t => {
  const asked = [];
  const brief = {
    status: async () => ({ settings: { on: true }, stay: null, making: null, briefing: null }),
    update: input => { if (input.at === 'noon') throw Object.assign(new Error('at must be a time'), { status: 400 }); return { on: false }; },
    start: async day => { asked.push(day); if (asked.length > 1) throw Object.assign(new Error('a briefing is being made'), { status: 409 }); return { making: { day: '2026-07-15', step: 'Starting' } }; },
    idea: (day, n) => (day === '2026-07-15' && n === 1 ? { name: 'New loop', sport: 'ride', pts: PTS, km: PTS.map((_, i) => i) } : null)
  };
  const { ask } = await setup(t, { brief });
  assert.strictEqual((await ask('briefing')).json.settings.on, true);
  assert.deepStrictEqual((await ask('briefing/settings', 'PUT', { on: false })).json, { on: false });
  assert.strictEqual((await ask('briefing/settings', 'PUT', { at: 'noon' })).status, 400);
  const made = await ask('briefing', 'POST', { day: '2026-07-15' });
  assert.deepStrictEqual([made.status, made.json.making.day, asked[0]], [202, '2026-07-15', '2026-07-15']);
  assert.strictEqual((await ask('briefing', 'POST', {})).status, 409);
  assert.ok((await ask('briefing/2026-07-15/1')).json.key);
  assert.strictEqual((await ask('briefing/2026-07-15/0')).status, 404);
  const without = await setup(t);
  for (const [url, method] of [['briefing'], ['briefing/settings', 'PUT'], ['briefing', 'POST'], ['briefing/2026-07-15/1']]) {
    assert.strictEqual((await without.ask(url, method, method && {})).status, 404);
  }
});

test('a route that takes too long is said to, in time; asked again it is there', async t => {
  let slow = true;
  const answer = { sport: 'ride', pts: PTS, km: PTS.map((_, i) => i), gain: 0, loss: 0 };
  const { ask } = await setup(t, { planMs: 30, route: { plan: () => new Promise(done => setTimeout(done, slow ? 200 : 0, answer)), get: () => null, list: () => [] } });
  const late = await ask('plan', 'POST', { waypoints: [[45, 6], [45.1, 6]], sport: 'ride' });
  assert.strictEqual(late.status, 504);
  assert.match(late.json.error, /took too long/);
  slow = false;
  const now = await ask('plan', 'POST', { waypoints: [[45, 6], [45.1, 6]], sport: 'ride' });
  assert.strictEqual(now.status, 200);
  assert.ok(now.json.key);
});

test('notifications: the key, a device added and removed, a test message; not there without the module', async t => {
  const seen = [], sends = [];
  const push = { key: () => 'KEY', count: () => seen.filter(s => s[0] === 'add').length, add: s => { if (!s) throw Object.assign(new Error('not an address of a push service'), { status: 400 }); seen.push(['add', s]); },
    recent: () => sends,
    remove: e => { seen.push(['remove', e]); return true; }, send: async m => { seen.push(['send', m]); return { sent: 1, gone: 0, failed: 0 }; } };
  const { ask } = await setup(t, { push });
  assert.deepStrictEqual((await ask('push')).json, { key: 'KEY', devices: 0, last: null });
  sends.push({ at: 1, tag: 'test', sent: 1, gone: 0, failed: 0 }, { at: 2, tag: 'briefing', sent: 0, gone: 0, failed: 1 });
  assert.deepStrictEqual((await ask('push')).json.last, sends[1]);
  assert.strictEqual((await ask('push', 'POST', {})).status, 400);
  assert.deepStrictEqual((await ask('push', 'POST', { subscription: { endpoint: 'https://web.push.apple.com/x' } })).json, { ok: true, devices: 1 });
  assert.deepStrictEqual((await ask('push/test', 'POST', {})).json, { sent: 1, gone: 0, failed: 0 });
  assert.strictEqual(seen[1][1].url, './#tomorrow');
  assert.deepStrictEqual((await ask('push', 'DELETE', { endpoint: 'https://web.push.apple.com/x' })).json, { ok: true });
  assert.deepStrictEqual(seen[2], ['remove', 'https://web.push.apple.com/x']);
  const none = await setup(t);
  assert.strictEqual((await none.ask('push')).status, 404);
});
