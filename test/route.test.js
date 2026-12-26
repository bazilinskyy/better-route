'use strict';
// route.js without the network: a fake getJSON with a small synthetic BRouter answer; a temporary data folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const routes = require('../route');

// 0.001 degrees of latitude is about 111 m; heights go up 100 m, down 40 m, with a 2 m wiggle that must not count
const GEOJSON = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString',
  coordinates: [[10, 50, 100], [10, 50.001, 150], [10, 50.002, 148], [10, 50.003, 200], [10, 50.004], [10, 50.005, 160]] } }] };

function setup(t, answer = async () => GEOJSON, more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const route = routes.create({
    dataDir: dir, userAgent: 'test-agent', spacing: 0,
    getJSON: async (url, headers) => { calls.push({ url, headers }); return answer(calls.length, url); },
    ...more
  });
  return { dir, calls, route };
}

const WAYPOINTS = [[50, 10], [50.005, 10]];

test('plan gives the route shape, distances and climbing', async t => {
  const { route, calls } = setup(t);
  const r = await route.plan(WAYPOINTS, 'trail');
  assert.strictEqual(r.sport, 'trail');
  assert.strictEqual(r.pts.length, 6);
  assert.deepStrictEqual(r.pts[0], [50, 10, 100]);
  assert.strictEqual(r.pts[4][2], 200);  // a missing height is the one before
  assert.strictEqual(r.km.length, r.pts.length);
  assert.strictEqual(r.km[0], 0);
  assert.ok(Math.abs(r.km[5] - 0.556) < 0.003, `length ${r.km[5]}`);
  assert.strictEqual(r.gain, 100);
  assert.strictEqual(r.loss, 40);
  assert.match(calls[0].url, /lonlats=10\.000000,50\.000000%7C10\.000000,50\.005000&profile=hiking-mountain&alternativeidx=0&format=geojson$/);
  assert.strictEqual(calls[0].headers['User-Agent'], 'test-agent');
});

test('the second call is answered from the cache; sport and alternative are asked anew', async t => {
  const { route, calls } = setup(t);
  const first = await route.plan(WAYPOINTS, 'ride');
  assert.deepStrictEqual(await route.plan(WAYPOINTS, 'ride'), first);
  assert.strictEqual(calls.length, 1);
  await route.plan(WAYPOINTS, 'run');
  await route.plan(WAYPOINTS, 'ride', { alternative: 2 });
  assert.strictEqual(calls.length, 3);
  assert.match(calls[2].url, /profile=fastbike&alternativeidx=2/);
});

test('bad input and a failing server', async t => {
  const { route, calls } = setup(t, async () => { throw new Error('down'); });
  await assert.rejects(route.plan([[50, 10]], 'ride'), { status: 400 });
  await assert.rejects(route.plan(WAYPOINTS, 'swim'), { status: 400 });
  await assert.rejects(route.plan(WAYPOINTS, 'ride', { alternative: 4 }), { status: 400 });
  assert.strictEqual(calls.length, 0);
  await assert.rejects(route.plan(WAYPOINTS, 'ride'), { status: 502 });
});

test('a server that gave up is asked once more', async t => {
  const { route, calls } = setup(t, async n => { if (n === 1) throw new Error('killed by thread-priority-watchdog'); return GEOJSON; });
  await route.plan(WAYPOINTS, 'ride');
  assert.strictEqual(calls.length, 2);
});

test('save, list, get, change and remove', async t => {
  const { route } = setup(t);
  assert.deepStrictEqual(route.list(), []);
  const planned = await route.plan(WAYPOINTS, 'run');
  const saved = route.save({ name: ' Test loop ', sport: 'run', waypoints: WAYPOINTS, pts: planned.pts });
  assert.strictEqual(saved.name, 'Test loop');
  assert.deepStrictEqual(saved.km, planned.km);
  assert.strictEqual(saved.gain, 100);
  assert.deepStrictEqual(route.get(saved.id), saved);
  assert.deepStrictEqual(route.list().map(r => [r.id, r.name, r.gain]), [[saved.id, 'Test loop', 100]]);
  const changed = route.save({ id: saved.id, name: 'Other' });
  assert.strictEqual(changed.created, saved.created);
  assert.deepStrictEqual(changed.pts, saved.pts);
  assert.strictEqual(route.get(saved.id).name, 'Other');
  assert.throws(() => route.save({ name: '', sport: 'run', pts: planned.pts }), { status: 400 });
  assert.throws(() => route.save({ id: 'nothing', name: 'x' }), { status: 404 });
  assert.strictEqual(route.get('../../etc/passwd'), null);
  assert.strictEqual(route.remove(saved.id), true);
  assert.strictEqual(route.remove(saved.id), false);
  assert.deepStrictEqual(route.list(), []);
});

test('auto marks a route saved by itself', t => {
  const { route } = setup(t);
  const pts = [[50, 10, 100], [50.005, 10, 110]];
  const listed = id => route.list().find(r => r.id === id);
  const made = route.save({ name: 'Ride 1 km', sport: 'ride', pts, auto: true });
  assert.strictEqual(made.auto, true);
  assert.strictEqual(route.get(made.id).auto, true);
  assert.strictEqual(listed(made.id).auto, true);
  assert.strictEqual(route.save({ id: made.id, pts }).auto, true);  // not sent: kept
  const named = route.save({ id: made.id, name: 'Loop', auto: false });
  assert.ok(!('auto' in named));
  assert.ok(!('auto' in route.get(made.id)));
  assert.ok(!('auto' in listed(made.id)));
  assert.ok(!('auto' in route.save({ id: made.id, name: 'Still named' })));
  assert.strictEqual(route.save({ id: made.id, auto: true }).auto, true);
  for (const auto of [undefined, false, 'yes', 1]) assert.ok(!('auto' in route.save({ name: 'x', sport: 'ride', pts, auto })));
});

// the same line with BRouter's table of way tags: each row ends at a point of the line
const row = (i, tags) => [String(GEOJSON.features[0].geometry.coordinates[i][0] * 1e6), String(Math.round(GEOJSON.features[0].geometry.coordinates[i][1] * 1e6)), tags];
const TAGGED = { features: [{ ...GEOJSON.features[0], properties: { messages: [['Longitude', 'Latitude', 'WayTags'],
  row(1, 'highway=primary surface=asphalt'), row(2, 'reversedirection=yes highway=primary_link'),
  row(3, 'highway=track tracktype=grade2'), row(5, 'highway=path sac_scale=alpine_hiking')] } }] };

test('way tags become stretches and a summary, kept in the cache and with a saved route', async t => {
  const { route, calls } = setup(t, async () => TAGGED);
  const r = await route.plan(WAYPOINTS, 'trail');
  assert.deepStrictEqual(r.ways.map(w => [w.kind, w.surface, w.sac]), [['main', 'paved', undefined], ['track', 'gravel', undefined], ['path', 'rough', 4]]);
  assert.deepStrictEqual([r.ways[0].from, r.ways[0].to, r.ways[2].to], [0, r.km[2], r.km[5]]);
  for (const [k, share] of Object.entries({ paved: 0.4, gravel: 0.2, rough: 0.4 })) assert.ok(Math.abs(r.surfaces.surface[k] - share) < 0.005, k);
  assert.strictEqual(r.surfaces.sac, 4);
  assert.strictEqual(r.surfaces.mainKm, 0.22);
  assert.deepStrictEqual(await route.plan(WAYPOINTS, 'trail'), r);
  assert.strictEqual(calls.length, 1);
  const saved = route.save({ name: 'x', sport: 'trail', pts: r.pts, ways: r.ways });
  assert.deepStrictEqual(route.get(saved.id).ways, r.ways);
  assert.deepStrictEqual(route.get(saved.id).surfaces, r.surfaces);
  assert.deepStrictEqual(route.save({ id: saved.id, name: 'y' }).ways, r.ways);
  assert.ok(!('ways' in route.save({ id: saved.id, pts: r.pts })));  // new points without their ways
  assert.ok(!('ways' in route.save({ name: 'z', sport: 'trail', pts: r.pts.slice(0, 3), ways: r.ways })));  // of another line
});

test('guesses where the tags say little', () => {
  const of = text => Object.values(routes.wayOf(text)).join(' ');
  assert.strictEqual(of('highway=secondary'), 'road paved');
  assert.strictEqual(of('highway=track'), 'track gravel');
  assert.strictEqual(of('highway=track tracktype=grade5'), 'track rough');
  assert.strictEqual(of('highway=footway'), 'path unknown');
  assert.strictEqual(of('highway=path bicycle=designated surface=asphalt'), 'cycleway paved');
  assert.strictEqual(of('highway=residential smoothness=horrible'), 'quiet rough');
  assert.strictEqual(of('highway=steps sac_scale=hiking'), 'steps paved 1');
  assert.strictEqual(of('route=ferry'), 'ferry unknown');
});

test('the BRouter on this computer is asked first, and the public one when it cannot answer', async t => {
  const HERE = 'http://127.0.0.1:17777/brouter';
  const wanted = [], logs = [];
  let have = true, works = true;
  const segments = { needed: () => ['E10_N50'], ready: () => have, want: names => { wanted.push(...names); } };
  const { route, calls } = setup(t, async (_n, url) => {
    if (!url.startsWith(HERE)) return GEOJSON;
    if (!works) throw new Error('BRouter: datafile E10_N45.rd5 not found');
    return GEOJSON;
  }, { local: HERE, segments, log: m => logs.push(m) });

  // several routes at once only here, with the map files; a run fewer, as it may ask twice
  assert.deepStrictEqual(['ride', 'run', 'trail', 'swim'].map(sport => route.atOnce(WAYPOINTS, sport)), [3, 2, 3, 1]);
  have = false;
  assert.strictEqual(route.atOnce(WAYPOINTS, 'ride'), 1);
  have = true;
  assert.strictEqual(setup(t, async () => GEOJSON).route.atOnce(WAYPOINTS, 'ride'), 1);  // no BRouter here
  assert.strictEqual(setup(t, async () => GEOJSON, { local: HERE }).route.atOnce(WAYPOINTS, 'ride'), 3);  // taken to have all files

  await route.plan(WAYPOINTS, 'ride');
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:17777\/brouter\?lonlats=.*&profile=fastbike&alternativeidx=0&format=geojson$/);
  assert.deepStrictEqual(calls[0].headers, {});
  assert.strictEqual(route.asked(), 0);
  await route.plan(WAYPOINTS, 'ride');  // kept, whoever gave it
  assert.strictEqual(calls.length, 1);

  have = false;  // the region's map is not here: fetched for the next time, the public server now
  await route.plan(WAYPOINTS, 'run');
  assert.deepStrictEqual(wanted, ['E10_N50']);
  assert.match(calls[1].url, /^https:\/\/brouter\.de\/brouter\?/);
  assert.strictEqual(calls[1].headers['User-Agent'], 'test-agent');
  assert.strictEqual(route.asked(), 1);

  have = true;
  works = false;  // it names a file it lacks after all
  await route.plan(WAYPOINTS, 'trail');
  assert.deepStrictEqual(wanted, ['E10_N50', 'E10_N45']);
  assert.strictEqual(calls.length, 4);
  assert.strictEqual(route.asked(), 2);
  assert.deepStrictEqual(logs, []);
});

test('a BRouter here that has the map and finds no way in time: the public server is not asked for it', async t => {
  const HERE = 'http://127.0.0.1:17777/brouter', logs = [];
  const { route, calls } = setup(t, async () => { throw new Error('no answer in time'); }, { local: HERE, log: m => logs.push(m) });
  await assert.rejects(route.plan(WAYPOINTS, 'ride'), e => e.status === 502 && /no route found in time/.test(e.message));
  await assert.rejects(route.plan(WAYPOINTS, 'run'), e => e.status === 502);
  assert.ok(calls.length >= 2 && calls.every(c => c.url.startsWith(HERE)));
  assert.strictEqual(route.asked(), 0);
  assert.ok(logs.every(m => /no answer in time/.test(m)) && logs.length === calls.length);
});

test('a run that takes long here is drawn with the trail profile meanwhile, and is the running one once that has come', async t => {
  const HERE = 'http://127.0.0.1:17777/brouter';
  const STEEP = JSON.parse(JSON.stringify(GEOJSON));
  STEEP.features[0].geometry.coordinates[1] = [10.001, 50.001, 180];
  let release, quick = false;
  const worked = new Promise(done => { release = done; });
  const { route, calls } = setup(t, async (_n, url) => {
    if (!/profile=hiking-beta/.test(url)) return STEEP;
    if (!quick) await worked;
    return GEOJSON;
  }, { local: HERE, slow: 20 });
  const profiles = () => calls.map(c => /profile=([\w-]+)/.exec(c.url)[1]);

  const first = await route.plan(WAYPOINTS, 'run');
  assert.deepStrictEqual([first.sport, first.stand_in, first.pts[1][1]], ['run', 'trail', 10.001]);
  assert.deepStrictEqual(profiles(), ['hiking-beta', 'hiking-mountain']);
  assert.ok(calls.every(c => c.url.startsWith(HERE)));
  // asked again while the running one is still worked out: that one is not asked a second time
  assert.strictEqual((await route.plan(WAYPOINTS, 'run')).stand_in, 'trail');
  assert.deepStrictEqual(profiles(), ['hiking-beta', 'hiking-mountain', 'hiking-mountain']);

  release();
  await new Promise(done => setTimeout(done, 20));
  const real = await route.plan(WAYPOINTS, 'run');
  assert.deepStrictEqual([real.stand_in, real.pts[1][1]], [undefined, 10]);
  assert.strictEqual(calls.length, 3);  // kept when it came
  // the trail route itself was not kept under the run's name, and a trail run is asked as itself
  assert.strictEqual((await route.plan(WAYPOINTS, 'trail')).stand_in, undefined);
  assert.strictEqual(calls.length, 4);

  // a run that is answered in time is the running one, and a ride is waited for however long it takes
  quick = true;
  const far = [[50, 10], [50.01, 10]];
  assert.strictEqual((await route.plan(far, 'run')).stand_in, undefined);
  assert.deepStrictEqual(profiles().slice(4), ['hiking-beta']);
  assert.strictEqual(route.asked(), 0);
});

test('a slow run whose stand-in finds no way is waited for itself; a BRouter here that is down sends it to the public server', async t => {
  const HERE = 'http://127.0.0.1:17777/brouter';
  const logs = [];
  let down = false;
  const { route, calls } = setup(t, async (_n, url) => {
    if (!url.startsWith(HERE)) return GEOJSON;
    if (down) throw new Error('connect ECONNREFUSED 127.0.0.1:17777');
    if (/profile=hiking-beta/.test(url)) return new Promise(done => setTimeout(done, 60, GEOJSON));
    throw new Error('BRouter: no track found');
  }, { local: HERE, slow: 10, log: m => logs.push(m) });
  const r = await route.plan(WAYPOINTS, 'run');
  assert.strictEqual(r.stand_in, undefined);
  assert.ok(calls.length === 2 && calls.every(c => c.url.startsWith(HERE)));
  assert.strictEqual(route.asked(), 0);
  assert.strictEqual(logs.length, 1);

  // what it says with the map at hand stands, for any sport
  await assert.rejects(route.plan(WAYPOINTS, 'trail'), e => e.status === 502 && /no track found/.test(e.message));
  assert.strictEqual(route.asked(), 0);

  down = true;
  assert.ok((await route.plan(WAYPOINTS, 'ride')).pts.length);
  assert.match(calls[calls.length - 1].url, /^https:\/\/brouter\.de\/brouter\?.*profile=fastbike/);
  assert.strictEqual(route.asked(), 1);
});

test('an answer that ends by closing the connection, as a BRouter of your own gives it, is read whole', async t => {
  // long, so that it comes in many pieces
  const big = JSON.parse(JSON.stringify(GEOJSON));
  big.features[0].properties.filler = 'x'.repeat(3e6);
  const body = JSON.stringify(big);
  const server = http.createServer((req, res) => {
    const bad = req.url.includes('nowhere');
    res.useChunkedEncodingByDefault = false;  // no length and no chunks: the end of the connection is the end
    res.writeHead(bad ? 400 : 200, { Connection: 'close', 'Content-Type': bad ? 'text/plain' : 'application/vnd.geo+json' });
    if (bad) return res.end('datafile E10_N50.rd5 not found\n');
    for (let i = 0; i < body.length; i += 65536) res.write(body.slice(i, i + 65536));
    res.end();
  }).listen(0, '127.0.0.1');
  await new Promise(done => server.on('listening', done));
  t.after(() => server.close());
  const here = `http://127.0.0.1:${server.address().port}/brouter`;
  const { route } = setup(t, undefined, { getJSON: undefined, local: here });
  const all = await Promise.all([0, 1, 2, 3].map(i => route.plan([[50, 10], [50.005 + i / 1000, 10]], 'ride')));
  assert.ok(all.every(r => r.pts.length === 6));
  assert.strictEqual(route.asked(), 0);
  await assert.rejects(routes.fetchJSON(`${here}?nowhere`, {}), e => e.status === 502 && e.message === 'BRouter: datafile E10_N50.rd5 not found');
  server.close();
  await assert.rejects(routes.fetchJSON(`${here}?gone`, {}), e => e.status === 502 || e.code === 'ECONNREFUSED');
});

test('reach: whether the BRouter here finds a way, in time, without the cache or the public server', async t => {
  const HERE = 'http://127.0.0.1:17777/brouter', logs = [];
  let mode = 'way';
  const { route, calls, dir } = setup(t, async (_n, url) => {
    assert.ok(url.startsWith(HERE), url);
    if (mode === 'none') throw new Error('BRouter: target island detected for section 0');
    if (mode === 'slow') return new Promise(done => setTimeout(done, 200, GEOJSON));
    if (mode === 'file') throw new Error('BRouter: datafile E10_N45.rd5 not found');
    if (mode === 'down') throw new Error('connect ECONNREFUSED');
    return GEOJSON;
  }, { local: HERE, log: m => logs.push(m) });
  const got = await route.reach(WAYPOINTS[0], WAYPOINTS[1], 'trail', 1000);
  assert.strictEqual(got.ok, true);
  assert.deepStrictEqual(got.pts[0], [50, 10]);
  assert.match(calls[0].url, /lonlats=10\.000000,50\.000000%7C10\.000000,50\.005000&profile=hiking-mountain/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'cache', 'brouter')), false);  // nothing kept
  mode = 'none';
  assert.deepStrictEqual(await route.reach(WAYPOINTS[0], WAYPOINTS[1], 'trail', 1000), { ok: false });
  mode = 'slow';
  assert.deepStrictEqual(await route.reach(WAYPOINTS[0], WAYPOINTS[1], 'run', 20), { ok: false });
  mode = 'file';
  assert.strictEqual(await route.reach(WAYPOINTS[0], WAYPOINTS[1], 'trail', 1000), null);
  mode = 'down';
  assert.strictEqual(await route.reach(WAYPOINTS[0], WAYPOINTS[1], 'trail', 1000), null);
  assert.deepStrictEqual(logs, []);  // asked quietly
  assert.strictEqual(route.asked(), 0);
  assert.strictEqual(await setup(t).route.reach(WAYPOINTS[0], WAYPOINTS[1], 'trail', 1000), null);  // no BRouter here
  await new Promise(done => setTimeout(done, 220));
});
