'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../style.js');

const quiet = () => {};
const DEG = 111320;
const START = 1.8e9;
const within = (x, want, share, what) => assert.ok(Math.abs(x / want - 1) < share, `${what || ''} ${x}, wanted about ${want}`);

// the made-up rider: metres per second on a gradient
const rule = g => (g >= 0 ? 8 / (1 + 25 * g) : Math.min(12, 8 - 80 * g));

// a road straight north: points every 25 m, height(x) in m
function road(length, height) {
  const pts = [];
  for (let x = 0; x <= length; x += 25) pts.push([45 + x / DEG, 7, height(x)]);
  return pts;
}
const hills = (k, wave = 4000 + 700 * (k % 5), high = 40 + 12 * (k % 7)) => x => 500 + high * Math.sin(2 * Math.PI * x / wave + k);

// ridden by the rule, with a stop of `pause` seconds every hour
function ride(pts, speed = rule, pause = 600) {
  const t = [0];
  let moved = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i][0] - pts[i - 1][0]) * DEG, dt = d / speed((pts[i][2] - pts[i - 1][2]) / d);
    const stop = Math.floor((moved + dt) / 3600) > Math.floor(moved / 3600) ? pause : 0;
    moved += dt;
    t.push(t[i - 1] + dt + stop);
  }
  return { start: START, t, pts: pts.map(p => [p[0], p[1]]), alt: pts.map(p => p[2]), pw: [], hr: [], moved };
}

function fakeCairn(tracks, summaries = []) {
  const sports = [...tracks.map(t => ({ sport: t.sport || 'Ride', track: t })), ...summaries];
  const acts = sports.map((s, i) => ({ id: i + 1, start: START, distance: 1, moving_time: 1, elapsed_time: 1, elevation: 0, ...s }));
  return { activities: () => acts, trackIds: () => tracks.map((_, i) => i + 1), track: id => tracks[id - 1] || null };
}
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'style-'));
const make = cairn => S.create({ cairn, dataDir: temp(), log: quiet });
const asRoute = (pts, sport = 'ride') => ({ sport, pts, km: pts.map((_, i) => i * 0.025) });

const rides = Array.from({ length: 60 }, (_, k) => ride(road(45000 + 2500 * (k % 20), hills(k))));
const rider = make(fakeCairn(rides));

test('smoothing keeps a steady slope and flattens noise', () => {
  const slope = Array.from({ length: 100 }, (_, i) => i * 3), s = S.smooth(slope, 50);
  assert.ok(Math.abs(s[51] - s[50] - 3) < 1e-9);
  const n = S.smooth(slope.map((_, i) => (i % 2 ? 4 : -4)), 50);
  assert.ok(Math.max(...n.slice(10, 90).map(Math.abs)) < 0.2);
});

test('cells: length, gradient, bends', () => {
  const c = S.cells(road(5000, x => x * 0.06).map(p => p.slice(0, 2)), road(5000, x => x * 0.06).map(p => p[2]));
  within(c.length, 5000, 0.001);
  assert.strictEqual(c.n, 100);
  within(c.grade[50], 0.06, 0.01);
  assert.ok(c.turn[50] < 1e-6);
  const zigzag = Array.from({ length: 100 }, (_, i) => [45 + (i * 100) / DEG, 7 + (Math.floor(i / 2) % 2) * 0.003]);
  assert.ok(S.cells(zigzag, zigzag.map(() => null)).turn[50] > 0.2);
});

test('the speed the power gives falls with the gradient, down to pushing', () => {
  const v = [0, 0.03, 0.06, 0.1, 0.15].map(g => S.climbSpeed(2.5, g));
  for (let i = 1; i < v.length; i++) assert.ok(v[i] < v[i - 1]);
  assert.strictEqual(S.climbSpeed(2.5, 0.4), 1);
});

test('the fit finds the rule the rides were made with', () => {
  const m = rider.fit().models.ride;
  assert.strictEqual(m.tracks, 60);
  for (const g of [-0.06, -0.03, 0, 0.03, 0.06]) within(1 / S.fromBins(m.pace, g), rule(g), 0.08, `at ${g}`);
  const fresh = road(60000, hills(3, 5200, 70)), real = ride(fresh);
  within(rider.duration(asRoute(fresh)).moving, real.moved, 0.04, 'moving');
  within(rider.duration(asRoute(fresh)).elapsed, real.t.at(-1), 0.12, 'elapsed');
  assert.ok(rider.describe('ride').error.all.moving.median < 0.04);
});

test('a timeline: one time per point, starting at the start, always later', () => {
  const pts = road(70000, hills(2));
  pts.splice(500, 0, pts[500]);  // twice the same point
  const route = { sport: 'ride', pts, km: pts.map((_, i) => (i - (i > 500 ? 1 : 0)) * 0.025) };
  for (const breaks of [true, false]) {
    const { t } = rider.timeline(route, START, { breaks });
    assert.strictEqual(t.length, pts.length);
    assert.strictEqual(t[0], START);
    for (let i = 1; i < t.length; i++) assert.ok(t[i] > t[i - 1], `point ${i}`);
  }
  const at = rider.timelineFor(route);
  within(at(START + 3600).t[900] - at(START).t[900], 3600, 1e-6);
});

test('breaks come, can be switched off and scaled', () => {
  const route = asRoute(road(100000, hills(1))), { moving } = rider.duration(route);
  const on = rider.timeline(route, START), off = rider.timeline(route, START, { breaks: false }), half = rider.timeline(route, START, { breaks: 0.5 });
  assert.ok(on.breaks.length >= 2);
  for (const b of on.breaks) {
    assert.ok(b.km > 0 && b.km < 100 && b.minutes >= 3 && b.at > START && b.at < on.t.at(-1));
    const before = on.t[Math.floor(b.km / 0.025)], after = on.t[Math.floor(b.km / 0.025) + 1];
    assert.ok(after - before > b.minutes * 60 - 40, 'the times after a break include it');
  }
  assert.deepStrictEqual(off.breaks, []);
  within(off.t.at(-1) - START, moving, 0.001);
  within(half.t.at(-1) - off.t.at(-1), (on.t.at(-1) - off.t.at(-1)) / 2, 0.01);
});

test('a break goes to the top of a climb that is near', () => {
  const c = S.cells(road(40000, x => (x < 22000 ? x * 0.03 : 660 - (x - 22000) * 0.03)), road(40000, x => (x < 22000 ? x * 0.03 : 660 - (x - 22000) * 0.03)).map(p => p[2]));
  assert.strictEqual(S.tops(c.ele).length, 1);
  const ends = Array.from({ length: c.n + 1 }, (_, i) => i * 9), breaks = { short: 0, total: { from: 0, perHour: 10 }, count: { from: 0, perHour: 0.5 }, longest: 0.5 };
  const [b, ...more] = S.placeBreaks(breaks, c, ends);
  assert.strictEqual(more.length, 0);
  within(b.i * c.step, 22000, 0.01);
  within(b.minutes, 10 * c.n * 9 / 3600, 0.001);
});

const summit = asRoute(road(20000, x => (x < 10000 ? x * 0.08 : 1600 - x * 0.08)));
const halves = t => [t[400] - t[0], t[800] - t[400]];

test('up takes longer than down', () => {
  for (const sport of ['ride', 'run', 'trail']) {
    const [up, down] = halves(rider.timeline({ ...summit, sport }, START, { breaks: false }).t);
    assert.ok(up > down * 1.2, sport);
  }
});

test('nothing recorded: sane speeds, no crash', () => {
  const s = make(fakeCairn([]));
  const kmh = (sport, g) => s.describe(sport).speeds.find(x => x.grade === g).kmh;
  assert.ok(kmh('ride', 0) > 18 && kmh('ride', 0) < 32);
  assert.ok(kmh('ride', 9) > 5 && kmh('ride', 9) < 14);
  assert.ok(kmh('run', 0) > 8 && kmh('run', 0) < 14);
  assert.ok(kmh('trail', 20) > 2 && kmh('trail', 20) < 6);
  const [up, down] = halves(s.timeline(summit, START).t);
  assert.ok(up > down && up + down < 3 * 3600);
  assert.throws(() => s.timeline({ ...summit, sport: 'swim' }, START), { status: 400 });
  // no heights, two points, one point
  assert.strictEqual(s.timeline({ sport: 'ride', pts: [[45, 7, null], [45.1, 7, null]], km: [0, 11.1] }, START).t.length, 2);
  assert.deepStrictEqual(s.timeline({ sport: 'run', pts: [[45, 7, 10]], km: [0] }, START), { t: [START], breaks: [] });
});

test('on foot without tracks: learned from the summaries', () => {
  // 5 min/km on the flat, 1 s more per metre climbed
  const runs = Array.from({ length: 200 }, (_, k) => {
    const distance = 5 + k % 7, elevation = (k % 10) * 4 * distance, moving_time = 300 * distance + elevation;
    return { sport: 'Run', distance, elevation, moving_time, elapsed_time: moving_time * 1.05 };
  });
  const s = make(fakeCairn([], runs)), d = s.describe('run');
  assert.strictEqual(d.from, 'summaries');
  within(d.speeds.find(x => x.grade === 0).kmh, 12, 0.04);
  assert.ok(d.error.all.moving.median < 0.03, `error ${d.error.all.moving.median}`);
  const flat = asRoute(road(10000, () => 5), 'run');
  within(s.duration(flat).moving, 3000, 0.04);
});

test('tracks on foot are used once there are any', () => {
  const slow = g => rule(g) / 4;
  const tracks = Array.from({ length: 40 }, (_, k) => ({ ...ride(road(10000, hills(k)), slow), sport: 'TrailRun' }));
  const s = make(fakeCairn(tracks)), d = s.describe('trail');
  assert.strictEqual(d.from, 'tracks');
  within(d.speeds.find(x => x.grade === 0).kmh, 7.2, 0.1);
});

test('the fitted model is kept, and made again when the activities change', () => {
  const dataDir = temp(), cairn = fakeCairn(rides.slice(0, 20));
  let reads = 0;
  const counted = c => ({ ...c, track: id => { reads++; return c.track(id); } });
  const first = S.create({ cairn: counted(cairn), dataDir, log: quiet }).fit();
  assert.strictEqual(reads, 20);
  assert.deepStrictEqual(S.create({ cairn: counted(cairn), dataDir, log: quiet }).fit().models, JSON.parse(JSON.stringify(first.models)));
  assert.strictEqual(reads, 20);
  assert.strictEqual(S.create({ cairn: counted(fakeCairn(rides.slice(0, 21))), dataDir, log: quiet }).fit().models.ride.tracks, 21);
  assert.strictEqual(reads, 41);
});
