'use strict';
// suggest.js, starts.js and popular.js without the network or anyone's data: a fake BRouter that joins the points with
// straight lines, weather that is wet to the east, and a few invented climbs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const suggests = require('../suggest');
const starts = require('../starts');
const populars = require('../popular');
const { distances } = require('../route');

const START = [45, 6], NOW = Date.parse('2026-07-14T00:00:00Z');
const CLIMBS = [
  { id: 'Q1', name: 'Col de Test', lat: 45, lon: 5.8, ele: 2000, links: 30 },
  { id: 'Q2', name: 'Wet Pass', lat: 45, lon: 6.2, ele: 2000, links: 30 },
  { id: 'Q3', name: 'Little Hill', lat: 45.1, lon: 6, ele: 900, links: 2 },
  { id: 'Q4', name: 'Far Away', lat: 50, lon: 6, ele: 900, links: 90 }
];
const ASK = { sport: 'ride', start: START, km: 45, from: '2026-07-14', until: '2026-07-15' };

function straight(waypoints, sport) {
  const pts = [];
  for (let i = 1; i < waypoints.length; i++) {
    const [a, b] = [waypoints[i - 1], waypoints[i]];
    for (let j = i > 1 ? 1 : 0; j <= 40; j++) pts.push([a[0] + (b[0] - a[0]) * j / 40, a[1] + (b[1] - a[1]) * j / 40, 500 + 500 * Math.sin(Math.PI * j / 40)]);
  }
  return { sport, pts, km: distances(pts), gain: 500, loss: 500 };
}

function setupWx() {
  return {
    along: async (r, timeline) => {
      const wet = Math.max(...r.pts.map(p => p[1])) > 6.05;
      return r.pts.map((p, i) => ({ i, km: r.km[i], t: timeline.t[i], temp: 15, rain: wet && i > 5 ? 3 : 0, prob: 0, head: i < r.pts.length / 2 ? 20 : -20, cross: 0, sky: 'cloud', day: true, offset: 7200 }));
    },
    bestStart: async (r, at, { from }) => [{ start: from, score: Math.max(...r.pts.map(p => p[1])) > 6.05 ? 0.2 : 0.9, why: ['dry and calm'] }]
  };
}

function setup(more = {}) {
  const calls = [];
  const deps = {
    pause: 0, now: () => NOW, log: () => {},
    route: { plan: async (waypoints, sport, opts) => { calls.push({ waypoints, sport, opts }); return more.plan ? more.plan(waypoints, sport, opts, calls.length) : straight(waypoints, sport); } },
    style: {
      timelineFor: r => start => ({ t: r.km.map(k => start + k * 180), breaks: [] }),
      timeline: (r, start) => ({ t: r.km.map(k => start + k * 180), breaks: [] }),
      duration: r => ({ moving: r.km[r.km.length - 1] * 180, elapsed: r.km[r.km.length - 1] * 180 })
    },
    wx: setupWx(),
    fresh: { novelty: () => ({ share: 0.92 }), has: () => false },
    cairn: { climbs: () => CLIMBS, ascents: () => ({}), activities: () => [], ground: null },
    ...more.deps
  };
  return { suggest: suggests.create(deps), calls };
}

async function finished(suggest, ask) {
  const { id } = suggest.start(ask);
  await suggest.wait(id);
  return suggest.view(id);
}

test('a loop: climbs and directions, dry before wet, with reasons', async () => {
  const { suggest, calls } = setup();
  const job = await finished(suggest, ASK);
  assert.strictEqual(job.state, 'done');
  assert.ok(calls.length <= suggests.MAX_REQUESTS && calls.length >= 5, `${calls.length} requests`);
  for (const { waypoints } of calls) { assert.deepStrictEqual(waypoints[0], START); assert.deepStrictEqual(waypoints[waypoints.length - 1], START); }
  assert.ok(calls.some(c => c.waypoints.some(p => p[1] === 5.8)), 'a climb is a candidate');
  assert.ok(calls.some(c => c.waypoints.length === 4 && !c.waypoints.slice(1, 3).some(p => CLIMBS.some(x => x.lon === p[1]))), 'a direction is one');
  assert.ok(!calls.some(c => c.waypoints.some(p => p[0] === 50)), 'a climb out of reach is not');
  const dry = job.results.findIndex(r => r.name === 'Col de Test'), wet = job.results.findIndex(r => r.name === 'Wet Pass');
  assert.ok(dry >= 0 && (wet < 0 || dry < wet), 'the dry one ranks first');
  const { score, local } = job.results[dry];
  assert.ok(score.total > 0 && score.total <= 1);
  assert.strictEqual(score.weather, 0.9);
  assert.strictEqual(score.novelty, 0.92);
  assert.strictEqual(score.popularity, null);
  assert.ok(score.why.includes('Col de Test, 2,000 m, famous'));
  assert.ok(score.why.includes('92% new road'));
  assert.ok(score.why.includes('dry all the way if you start on Tue 14 Jul at 06:00'), score.why.join('; '));
  assert.ok(score.why.includes('headwind on the way out, tailwind home'));
  assert.strictEqual(local, '2026-07-14T06:00');  // at the place: two hours ahead of UTC
  const whole = suggest.result(job.id, job.results[dry].n);
  assert.strictEqual(whole.pts.length, whole.km.length);
  assert.strictEqual(job.results[dry].pts, undefined);
  assert.strictEqual(suggest.result(job.id, 99), null);
});

test('high up in the cold months: warned of and ranked lower, the same roads in summer are not', async () => {
  const high = { plan: (w, sport) => { const r = straight(w, sport); r.pts.forEach(p => { p[2] += 1800; }); return r; } };
  const warned = j => j.results.some(r => r.score.why.some(x => /closed roads/.test(x)));
  const summer = await finished(setup(high).suggest, ASK), winter = await finished(setup(high).suggest, { ...ASK, from: '2026-12-24', until: '2026-12-24' });
  assert.ok(!warned(summer) && warned(winter));
  assert.ok(winter.results[0].score.total < summer.results[0].score.total);
});

// everything west of 5.95 is closed; from: until which day
const closing = (until = '9999') => {
  const words = day => (day <= until ? 'closed Nov to May' : null);
  return {
    at: async p => day => (p[1] < 5.95 ? words(day) : null),
    along: async r => day => ({ known: true, stretches: r.pts.some(p => p[1] < 5.95) && words(day) ? [{ i: 0, j: r.pts.length - 1, level: 'closed', short: 'West Road, closed Nov to May', text: 'x' }] : [] })
  };
};

test('a closed road: its routes are left out and told apart, or go on a day it is open', async () => {
  const { suggest, calls } = setup({ deps: { closed: closing() } }), job = await finished(suggest, ASK);
  assert.ok(job.results.length > 0);
  for (const r of job.results) assert.ok(suggest.result(job.id, r.n).pts.every(p => p[1] >= 5.95));
  assert.deepStrictEqual(job.left.find(l => l.name === 'Col de Test'), { name: 'Col de Test', why: ['Col de Test, closed Nov to May'] });
  assert.ok(!calls.some(c => c.waypoints.some(p => p[1] === 5.8)), 'BRouter is not asked for a closed pass');
  assert.strictEqual(new Set(job.left.flatMap(l => l.why)).size, job.left.flatMap(l => l.why).length);

  const later = await finished(setup({ deps: { closed: closing('2026-07-14') } }).suggest, ASK), col = later.results.find(r => r.name === 'Col de Test');
  assert.strictEqual(col.local, '2026-07-15T06:00');
  assert.ok(!later.left.length);

  const all = { at: async () => () => 'closed', along: async r => () => ({ known: true, stretches: [{ i: 0, j: r.pts.length - 1, level: 'closed', short: 'All, closed', text: 'x' }] }) };
  const none = await finished(setup({ deps: { closed: all } }).suggest, ASK);
  assert.strictEqual(none.state, 'done');
  assert.ok(!none.results.length && none.left.length);
});

test('closed roads are waited for only so long in one search', async () => {
  const withins = [];
  const slow = async (o = {}) => { withins.push(o.within); await new Promise(done => setTimeout(done, Math.min(o.within, 30))); };
  const closed = { at: async (_p, _s, _r, o) => { await slow(o); return () => null; }, along: async (_r, o) => { await slow(o); return () => ({ known: false, stretches: [] }); } };
  const job = await finished(setup({ deps: { closed, closedMs: 40 } }).suggest, ASK);
  assert.ok(job.results.length >= 3);
  assert.strictEqual(withins[0], 40);
  assert.ok(withins.length > 4 && withins.slice(3).every(w => w === 1), `${withins}`);  // used up: what is known at once
});

test('snow known from the forecast replaces the winter guess, a failing closed.js brings it back', async () => {
  const plan = (w, sport) => { const r = straight(w, sport); r.pts.forEach(p => { p[2] += 1800; }); return r; }, winter = { ...ASK, from: '2026-12-24', until: '2026-12-24' };
  const wx = snow => ({ ...setupWx(), hazards: async () => ({ snow, storms: null, warnings: [] }) });
  const open = { at: async () => () => null, along: async () => () => ({ known: true, stretches: [] }) };
  const best = async deps => (await finished(setup({ plan, deps }).suggest, winter)).results[0].score;
  const bare = await best({ closed: open, wx: wx({ likelyKm: 0, deepKm: 0, possibleKm: 0 }) }), deep = await best({ closed: open, wx: wx({ likelyKm: 20, deepKm: 12, possibleKm: 0 }) });
  const blind = await best({ closed: { at: async () => { throw new Error('busy'); }, along: async () => { throw new Error('busy'); } }, wx: wx({ likelyKm: 0, deepKm: 0, possibleKm: 0 }) });
  assert.ok(!bare.why.some(x => /cold months|snow/.test(x)));
  assert.ok(deep.why.includes('snow likely on the ground for 20 km') && deep.total < bare.total);
  assert.ok(blind.why.some(x => /cold months/.test(x)) && blind.total < bare.total);
});

test('to a destination: the direct way, its alternatives and climbs near it', async () => {
  const to = [45, 5.6], { suggest, calls } = setup();
  const job = await finished(suggest, { sport: 'ride', start: START, to, from: '2026-07-14' });
  assert.strictEqual(job.state, 'done');
  assert.deepStrictEqual(calls[0].waypoints, [START, to]);
  assert.deepStrictEqual([...new Set(calls.map(c => c.opts.alternative))].sort(), [0, 1, 2]);
  assert.ok(calls.some(c => c.waypoints.length > 2));
  assert.ok(calls.every(c => c.waypoints[c.waypoints.length - 1] === to || c.waypoints[c.waypoints.length - 1][1] === 5.6));
  assert.ok(job.results.length >= 1);
});

test('a failing request drops its candidate, failing popularity and weather only their part', async () => {
  const { suggest, calls } = setup({
    plan: (w, sport, _o, n) => { if (n % 2) throw new Error('target island'); return straight(w, sport); },
    deps: { popular: { network: async () => { throw new Error('busy'); }, share: () => { throw new Error('busy'); } },
      wx: { along: async () => { throw new Error('down'); }, bestStart: async () => { throw new Error('down'); } } }
  });
  const job = await finished(suggest, ASK);
  assert.strictEqual(job.state, 'done');
  assert.ok(job.results.length > 0 && job.results.length < calls.length);
  assert.strictEqual(job.results[0].score.weather, null);
  assert.strictEqual(job.results[0].score.popularity, null);
  assert.ok(job.results[0].score.total > 0);
  assert.ok(job.results[0].score.why.includes('the forecast could not be read'));

  const none = await finished(setup({ plan: () => { throw new Error('no track found'); } }).suggest, ASK);
  assert.strictEqual(none.state, 'failed');
  assert.match(none.error, /no track found/);
});

test('progress is told and a job can be stopped, by hand or by the next one', async () => {
  let go;
  const { suggest, calls } = setup({ plan: (w, sport, _o, n) => (n < 2 ? straight(w, sport) : new Promise(done => { go = () => done(straight(w, sport)); })) });
  const { id } = suggest.start(ASK);
  while (calls.length < 2) await new Promise(setImmediate);
  const during = suggest.view(id);
  assert.strictEqual(during.state, 'running');
  assert.strictEqual(during.requests, 2);
  assert.match(during.step, /^Routing: /);
  assert.strictEqual(during.results.length, 1);
  assert.strictEqual(suggest.stop(id), true);
  assert.strictEqual(suggest.view(id).state, 'stopped');
  go();
  await suggest.wait(id);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(suggest.view(id).results.length, 1);  // what it had stays

  const a = suggest.start(ASK), b = suggest.start(ASK);
  assert.strictEqual(suggest.view(a.id).state, 'stopped');
  suggest.stop(b.id);
  assert.strictEqual(suggest.stop('none'), false);
  assert.strictEqual(suggest.view('none'), null);
});

test('with a BRouter here several candidates are routed at once, and no more than it takes', async () => {
  let flying = 0, most = 0, total = 0;
  const held = [];
  const route = {
    atOnce: (points, sport) => { assert.deepStrictEqual(points, [START, START]); assert.strictEqual(sport, 'ride'); return 3; },
    plan: (w, sport) => { total++; most = Math.max(most, ++flying); return new Promise(done => held.push(() => { flying--; done(straight(w, sport)); })); }
  };
  const { suggest } = setup({ deps: { route } });
  const { id } = suggest.start(ASK);
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  assert.strictEqual(flying, 3);  // three asked for, the fourth waits for one of them
  const during = suggest.view(id);
  assert.strictEqual(during.requests, 3);
  assert.match(during.step, /^Routing: .+, .+, .+/);  // all three are named
  const pump = setInterval(() => { if (held.length) held.shift()(); }, 1);
  await suggest.wait(id);
  clearInterval(pump);
  const done = suggest.view(id);
  assert.strictEqual(done.state, 'done');
  assert.strictEqual(most, 3);
  assert.strictEqual(done.requests, total);
  assert.ok(total <= suggests.MAX_REQUESTS, `${total}`);
  assert.ok(done.results.length >= 3, `${done.results.length}`);
  assert.strictEqual(new Set(done.results.map(r => r.name)).size, done.results.length);  // none twice

  // a router that takes one at a time, or does not say: as before, one after another
  for (const atOnce of [() => 1, undefined]) {
    let now = 0, top = 0;
    const one = { atOnce, plan: async (w, sport) => { top = Math.max(top, ++now); await new Promise(setImmediate); now--; return straight(w, sport); } };
    assert.ok((await finished(setup({ deps: { route: one } }).suggest, ASK)).results.length >= 3);
    assert.strictEqual(top, 1);
  }
});

test('a candidate the BRouter here does not route in time is left behind, the others are found', async () => {
  const logs = [];
  let n = 0;
  const route = { atOnce: () => 3, plan: (w, sport) => (++n === 2 ? new Promise(() => {}) : Promise.resolve(straight(w, sport))) };
  const { suggest } = setup({ deps: { route, patience: 20, log: m => logs.push(m) } });
  const done = await finished(suggest, ASK);
  assert.strictEqual(done.state, 'done');
  assert.ok(done.results.length >= 3, `${done.results.length}`);
  assert.deepStrictEqual(logs.filter(m => /too long/.test(m)).length, 1);
});

test('once the public server had to be asked, its requests go one at a time again', async () => {
  let flying = 0, asked = 0;
  const starts = [];  // how many were going when each began
  const route = {
    atOnce: () => 3, asked: () => asked,
    plan: async (w, sport) => { starts.push(flying++); for (let i = 0; i < 5; i++) await new Promise(setImmediate); asked++; flying--; return straight(w, sport); }
  };
  const done = await finished(setup({ deps: { route } }).suggest, ASK);
  assert.ok(done.results.length >= 3);
  assert.deepStrictEqual(starts.slice(0, 3), [0, 1, 2]);  // not known yet: route.js spaces these itself
  assert.ok(starts.length > 4 && starts.slice(3).every(n => n === 0), `${starts}`);
});

test('a loop that came back much too short is tried again no further out than what was asked', async () => {
  // every loop with two corners is answered with a stub of 2 km towards the first: the second try of a triangle must
  // not reach for the horizon
  const stub = (w, sport) => {
    if (w.length !== 4) return straight(w, sport);
    const d = Math.hypot((w[1][0] - w[0][0]) * 111.2, (w[1][1] - w[0][1]) * 78.6), f = 2 / d;
    return straight([w[0], [w[0][0] + (w[1][0] - w[0][0]) * f, w[0][1] + (w[1][1] - w[0][1]) * f]], sport);
  };
  const { suggest, calls } = setup({ plan: stub });
  const job = await finished(suggest, ASK);
  assert.ok(job.results.length && !job.results.some(r => /^Loop/.test(r.name)), job.results.map(r => r.name).join());  // and the stubs are no suggestions
  const far = Math.max(...calls.flatMap(c => c.waypoints.map(p => Math.hypot((p[0] - START[0]) * 111.2, (p[1] - START[1]) * 78.6))));
  assert.ok(calls.some(c => c.waypoints.length === 4));
  assert.ok(far < ASK.km / 2, `${far.toFixed(0)} km from the start`);
});

test('a spur to a corner of a loop is cut off, a loop without one stays as it is', () => {
  const line = (a, b, n) => Array.from({ length: n }, (_, i) => [a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n, 100]);
  const A = [45, 6], B = [45, 6.05], dead = [45, 6.08], C = [45.05, 6.05];
  const make = corners => { const pts = [...corners.slice(1).flatMap((c, i) => line(corners[i], c, 30)), [...corners[corners.length - 1], 100]]; return { sport: 'ride', pts, km: distances(pts), gain: 0, loss: 0 }; };
  const cut = suggests.cutSpurs(make([A, B, dead, B, C, A]), [dead, C]);
  assert.ok(Math.max(...cut.route.pts.map(p => p[1])) < 6.052);
  assert.ok(Math.abs(cut.via[0][1] - 6.05) < 0.002);
  assert.deepStrictEqual(cut.via[1], C);
  assert.strictEqual(cut.route.km.length, cut.route.pts.length);
  const whole = make([A, B, C, A]);
  assert.strictEqual(suggests.cutSpurs(whole, [B, C]).route, whole);
});

test('what is asked is checked', () => {
  const { suggest } = setup();
  for (const wrong of [undefined, { ...ASK, sport: 'swim' }, { ...ASK, start: [1] }, { ...ASK, km: 9999 }, { ...ASK, km: '45' }, { ...ASK, km: undefined },
    { ...ASK, from: 'today' }, { ...ASK, until: '2026-07-01' }, { ...ASK, to: START }, { ...ASK, to: [10, 10] }]) {
    assert.throws(() => suggest.start(wrong), e => e.status === 400);
  }
});

test('starts: local times, days, and none in the past', async () => {
  assert.strictEqual(starts.epoch('2026-07-14T08:30', 7200), Date.parse('2026-07-14T06:30:00Z') / 1000);
  assert.strictEqual(starts.epoch('2026-07-14T25:00', 0), null);
  assert.deepStrictEqual(starts.days('2026-02-27', '2026-03-01'), ['2026-02-27', '2026-02-28', '2026-03-01']);
  const windows = [];
  const s = starts.create({ now: () => Date.parse('2026-07-14T10:05:00Z'), style: { timelineFor: () => () => null },
    wx: { bestStart: async (_r, _t, w) => { windows.push(w); return [{ start: w.from, score: 1, why: [] }]; }, along: async () => { throw new Error('down'); } } });
  const list = await s.perDay({}, ['2026-07-13', '2026-07-14', '2026-07-15'], 7200);
  assert.deepStrictEqual(list.map(d => d.local), ['2026-07-14T12:30', '2026-07-15T06:00']);
  assert.strictEqual(windows.length, 2);
  assert.strictEqual(await s.offsetOf({ sport: 'ride', pts: [[0, 31, 0]] }), 7200);  // by the longitude
});

test('popular: the share on signed routes, asked for once, and nothing when the source fails', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-popular-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const geometry = [];
  for (let i = 0; i <= 20; i++) geometry.push({ lat: 45, lon: 6 + i * 0.005 });
  let asked = 0;
  const make = getJSON => populars.create({ dataDir: dir, log: () => {}, getJSON });
  const net = await make(async () => { asked++; return { elements: [{ type: 'way', id: 1, geometry }] }; }).network(START, 5, 'ride');
  await make(async () => { asked++; throw new Error('not again'); }).network(START, 5, 'ride');
  assert.strictEqual(asked, 1);
  const p = make();
  assert.ok(p.share({ pts: [[45, 6], [45, 6.05]] }, net) > 0.98);
  assert.strictEqual(p.share({ pts: [[45.03, 6], [45.03, 6.05]] }, net), 0);
  const half = p.share({ pts: [[45, 6], [45, 6.05], [45.0353, 6.05]] }, net);
  assert.ok(half > 0.45 && half < 0.55, `${half}`);
  assert.strictEqual(p.share({ pts: [[48, 6], [48, 6.05]] }, net), null);  // outside what was asked for
  assert.strictEqual(await make(async () => { throw new Error('busy'); }).network([10, 10], 5, 'run'), null);
  assert.strictEqual(p.share({ pts: [[45, 6], [45, 6.05]] }, null), null);
});

test('the first climb is routed while the signed routes of the area are still asked for', async () => {
  let known;
  const area = new Promise(done => { known = done; });
  const { suggest, calls } = setup({ deps: { popular: { network: () => area, share: () => 0.5 } } });
  const { id } = suggest.start(ASK);
  await new Promise(done => setTimeout(done, 30));
  assert.ok(calls.length >= 1);                            // routed already
  assert.strictEqual(suggest.view(id).results.length, 0);  // but not scored without the area
  assert.strictEqual(suggest.view(id).state, 'running');
  known({ area: [44, 5, 46, 7], cells: new Set(), spots: [] });
  await suggest.wait(id);
  const job = suggest.view(id);
  assert.strictEqual(job.state, 'done');
  assert.ok(job.results.length >= 3);
  assert.ok(job.results.every(r => r.score.popularity === 0.5));
});

// a BRouter here that can say whether a way leads to a point: reach(to) -> true or false
function withReach(leads, more = {}) {
  const calls = [], probes = [];
  const route = {
    plan: async (waypoints, sport) => { calls.push(waypoints); return straight(waypoints, sport); },
    reach: async (from, to) => {
      if (from[0] === to[0] && from[1] === to[1]) return { ok: true, pts: [more.snapped || from] };
      probes.push(to);
      return { ok: leads(to) };
    }
  };
  return { ...setup({ deps: { route } }), calls, probes };
}

test('on foot a corner no way leads to is tried nearer the start, and each point is asked about once', async () => {
  const s = withReach(to => to[0] <= 45.015);
  const job = await finished(s.suggest, { ...ASK, sport: 'trail', km: 12 });
  assert.strictEqual(job.state, 'done');
  assert.ok(job.results.length >= 3);
  assert.ok(s.probes.some(p => p[0] > 45.015));                              // some corners lay too far north
  assert.ok(s.calls.flat().every(p => p[0] <= 45.015));                      // none of them was routed through
  assert.ok(job.results.some(r => /north/.test(r.name)));                    // the loop to the north is there, smaller
  const keys = s.probes.map(p => p.map(v => v.toFixed(5)).join());
  assert.strictEqual(new Set(keys).size, keys.length);
});

test('on foot a summit no path leads to is left out and told; by bike nothing is asked about', async () => {
  const s = withReach(to => to[1] <= 6.15);
  const job = await finished(s.suggest, { ...ASK, sport: 'trail' });
  assert.strictEqual(job.state, 'done');
  assert.ok(job.left.some(l => l.why.includes('Wet Pass: no path was found to it')));
  assert.ok(s.calls.flat().every(p => p[1] <= 6.15));
  assert.ok(job.results.some(r => /Col de Test/.test(r.name)));
  const ride = withReach(() => false);
  assert.strictEqual((await finished(ride.suggest, ASK)).state, 'done');
  assert.deepStrictEqual(ride.probes, []);
});

test('on foot, when no point at all can be reached, the start is said to be cut off, and nothing is routed', async () => {
  const s = withReach(() => false);
  const job = await finished(s.suggest, { ...ASK, sport: 'trail' });
  assert.strictEqual(job.state, 'failed');
  assert.match(job.error, /cut off from the others/);
  assert.deepStrictEqual(s.calls, []);
});

test('a start far from any road is told', async () => {
  const far = withReach(() => true, { snapped: [45.003, 6] });
  assert.strictEqual((await finished(far.suggest, ASK)).note, 'The start is 350 m from the nearest road: the routes begin there.');
  assert.strictEqual((await finished(withReach(() => true).suggest, ASK)).note, '');
  assert.strictEqual((await finished(setup().suggest, ASK)).note, '');  // no BRouter here to ask
});
