'use strict';
// style.js checking itself, on made-up activities: the record, the correction from recent form, the ranges.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../style.js');
const { judge, studied, likely } = S.internals;

const DAY = 86400, START = 1.7e9;
const temp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const within = (x, want, by, what = '') => assert.ok(Math.abs(x - want) <= by, `${what} ${x}, wanted about ${want}`);
// the same "noise" at every run, between -1 and 1
const noise = k => { const x = Math.sin(k * 127.1) * 43758.5453; return 2 * (x - Math.floor(x)) - 1; };

// runs on the flat at 5 min/km, times pace(k)
const run = (k, pace = 1) => {
  const distance = 6 + k % 9, moving_time = Math.round(300 * distance * pace);
  return { id: 100 + k, name: 'Secret name', sport: 'Run', start: START + 3 * k * DAY, distance, elevation: 0, moving_time, elapsed_time: Math.round(moving_time * 1.05) };
};
const cairnOf = acts => ({ activities: () => acts, trackIds: () => [], track: () => null });
const make = (acts, dataDir, now = START + 1000 * DAY) => S.create({ cairn: cairnOf(acts), dataDir, log: () => {}, now: () => now * 1000 });
const record = (k, off, more = {}) => ({ id: k, sport: 'run', start: START + k * DAY, km: 10, gain: 0,
  predicted: { moving: 3000, elapsed: 3300 }, actual: { moving: 3000 * off, elapsed: 3300 * off }, ...more });
const flat = { sport: 'run', pts: Array.from({ length: 401 }, (_, i) => [45 + i * 25 / 111320, 7, 5]), km: Array.from({ length: 401 }, (_, i) => i * 0.025) };

test('the record: predicted only from what came before, without names, and only what is new is added', async t => {
  const dataDir = temp(t), acts = Array.from({ length: 100 }, (_, k) => run(k, k < 70 ? 1 : 0.8));
  const s = make(acts.slice(0, 90), dataDir);
  assert.strictEqual(s.checks().ready, false);
  assert.strictEqual(await s.check(), 50);  // the first 40 have too little before them
  assert.strictEqual(await s.check(), 0);
  assert.strictEqual(s.checks().ready, true);
  const file = path.join(dataDir, 'checks.json'), text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /Secret/);
  const first = s.records().find(r => r.id === 170);  // the first faster one: the fit does not know yet
  within(first.predicted.moving / first.actual.moving, 1.25, 0.03);

  const before = JSON.parse(text).records, again = make(acts, dataDir);
  assert.strictEqual(await again.check(), 10);
  assert.deepStrictEqual(again.records().slice(0, 50), before);
  // the same as a fit on what is older gives
  const old = make(acts.slice(0, 90), temp(t)), r = again.records().find(x => x.id === 190);
  old.fit();
  within(old.duration({ ...flat, km: flat.km }).moving / 10, r.predicted.moving / r.km, 3);
});

test('an activity corrected or removed later is recorded again or dropped', async t => {
  const dataDir = temp(t), acts = Array.from({ length: 60 }, (_, k) => run(k));
  await make(acts, dataDir).check();
  const changed = acts.filter(a => a.id !== 150).map(a => (a.id === 155 ? { ...a, moving_time: a.moving_time + 60, elapsed_time: a.elapsed_time + 60 } : a));
  const s = make(changed, dataDir);
  assert.strictEqual(await s.check(), 1);
  assert.strictEqual(s.records().length, 19);
  assert.strictEqual(s.records().find(r => r.id === 155).actual.moving, changed.find(a => a.id === 155).moving_time);
});

test('rides are checked on their own tracks', async t => {
  const tracks = Array.from({ length: 50 }, (_, k) => {
    const pts = Array.from({ length: 800 }, (_, i) => [45 + i * 25 / 111320, 7]), alt = pts.map((_, i) => 500 + 40 * Math.sin(i / 25 + k));
    return { start: START + k * DAY, pts, alt, t: pts.map((_, i) => i * 3.5) };
  });
  const acts = tracks.map((tr, k) => ({ id: k + 1, sport: 'Ride', start: tr.start, distance: 20, moving_time: 1, elapsed_time: 1, elevation: 0 }));
  const s = S.create({ cairn: { activities: () => acts, trackIds: () => acts.map(a => a.id), track: id => tracks[id - 1] }, dataDir: temp(t), log: () => {} });
  assert.strictEqual(await s.check(), 10);
  const r = s.records()[0];
  within(r.km, 20, 0.1);
  within(r.predicted.moving / r.actual.moving, 1, 0.05);
});

test('recent form corrects new predictions, and only where that has helped', () => {
  const next = list => judge(list, 'moving').next(START + list.length * DAY);
  const faster = Array.from({ length: 80 }, (_, k) => record(k, k < 50 ? 1 + 0.03 * noise(k) : 0.9 + 0.03 * noise(k)));
  within(next(faster).factor, 0.92, 0.03);
  // nothing but noise: the correction would only add to it
  const j = judge(Array.from({ length: 200 }, (_, k) => record(k, 1 + (k % 2 ? 0.05 : -0.05))), 'moving');
  assert.strictEqual(j.on, false);
  assert.strictEqual(j.next(START + 200 * DAY).factor, 1);
  // too few to tell, though all of them say the same
  const few = next(faster.slice(50, 60));
  assert.strictEqual(few.factor, 1);
  assert.ok(few.lately < 0 && few.lately > Math.log(0.9), 'pulled towards none');
  assert.ok(next(Array.from({ length: 80 }, (_, k) => record(k, 0.4))).factor >= Math.exp(-0.15) - 1e-9, 'held within bounds');
  // form of long ago says little
  const late = judge(faster, 'moving').next(START + 1000 * DAY);
  assert.ok(late.factor > 0.99);
});

test('each correction in the record was worked out from earlier activities only', () => {
  const list = Array.from({ length: 120 }, (_, k) => record(k, k < 60 ? 1 : 0.88)), all = judge(list, 'moving');
  assert.deepStrictEqual(judge(list.slice(0, 90), 'moving').factor, all.factor.slice(0, 90));
  assert.strictEqual(all.factor[60], 1);
});

test('the range holds two thirds of the record, and a long one leans on the longest', () => {
  const list = Array.from({ length: 200 }, (_, k) => record(k, 1 + 0.1 * noise(k))), s = studied(list);
  const l = likely(s, 'run', { moving: 3000, elapsed: 3300 }), inside = list.slice(-150).filter(r => r.actual.moving >= l.moving[0] && r.actual.moving <= l.moving[1]).length;
  within(inside / 150, 2 / 3, 0.12);
  assert.ok(l.elapsed[0] < 3300 && l.elapsed[1] > 3300);
  assert.strictEqual(likely(s, 'run', { moving: 20000, elapsed: 22000 }).from, 40);
  assert.strictEqual(likely(studied(list.slice(0, 10)), 'run', { moving: 3000, elapsed: 3300 }), null);
  assert.strictEqual(likely(s, 'ride', { moving: 3000, elapsed: 3300 }), null);
  // trail runs with hardly a record of their own: hilly runs stand in
  assert.strictEqual(likely(s, 'trail', { moving: 3000, elapsed: 3300 }), null);
  assert.ok(likely(studied(list.map(r => ({ ...r, gain: 400 }))), 'trail', { moving: 3000, elapsed: 3300 }));
});

test('the correction reaches the times of a route, and what the page is told has no ids', async t => {
  const acts = Array.from({ length: 160 }, (_, k) => run(k, k < 120 ? 1 : 0.88)), now = START + 480 * DAY;
  const s = make(acts, temp(t), now), plain = s.duration(flat);
  assert.strictEqual(plain.likely, null);
  await s.check();
  const d = s.duration(flat), { correction, text } = s.describe('run').checks;
  assert.ok(correction.moving < 0.95 && correction.moving > 0.86, `correction ${correction.moving}`);
  within(d.moving / plain.moving, correction.moving, 0.002);
  assert.ok(d.likely.moving[0] <= d.moving && d.moving <= d.likely.moving[1]);
  const line = s.timeline(flat, START), still = s.timeline(flat, START, { breaks: false });
  within(line.t.at(-1) - START, d.elapsed, 1);
  within(still.t.at(-1) - START, d.moving, 1);
  assert.match(text, /^Your last 20 runs: half of them within \d+% on moving time.*faster.*corrected for that/);
  const c = s.checks();
  assert.strictEqual(c.recent.length, 30);
  assert.ok(c.recent[0].date > c.recent[29].date);
  assert.deepStrictEqual(Object.keys(c.recent[0]), ['date', 'sport', 'km', 'gain', 'predicted', 'actual']);
  assert.match(c.sports.ride.text, /No rides checked yet/);
});
