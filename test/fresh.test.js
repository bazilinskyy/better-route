'use strict';
// Tests for fresh.js with a fake cairn: no network and no real data.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create } = require('../fresh');

const LAT0 = 46.0, LON0 = 7.0;
const M_LAT = 1 / 111195;                       // degrees of latitude per metre
const M_LON = 1 / (111195 * Math.cos(LAT0 * Math.PI / 180));  // degrees of longitude per metre at 46 N

function hav(a, b) {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// Points every `stepM` metres northward from (lat, lon).
function northLine(lat, lon, n, stepM = 111) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push([lat + i * stepM * M_LAT, lon]);
  return pts;
}

function route(sport, pts) {
  const km = [0];
  for (let i = 1; i < pts.length; i++) km.push(km[i - 1] + hav(pts[i - 1], pts[i]) / 1000);
  return { sport, pts: pts.map(p => [p[0], p[1], 0]), km };
}

function fakeCairn(acts) {
  return { activities: () => acts, ground: { decode: s => JSON.parse(s) } };
}

const act = (sport, pts) => ({ sport, path: JSON.stringify(pts) });

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-'));
}

test('a route that follows a past ride exactly has share 0', () => {
  const past = northLine(LAT0, LON0, 20);
  const f = create({ cairn: fakeCairn([act('Ride', past)]), dataDir: tmpDir() });
  const r = f.novelty(route('ride', past));
  assert.strictEqual(r.share, 0);
  assert.strictEqual(r.stretches.length, 0);
  assert.ok(r.fresh.every(v => v === false));
});

test('a route 50 km away has share 1 and one stretch covering it all', () => {
  const past = northLine(LAT0, LON0, 20);
  const far = northLine(LAT0 + 0.45, LON0, 20);  // about 50 km north
  const f = create({ cairn: fakeCairn([act('Ride', past)]), dataDir: tmpDir() });
  const r = f.novelty(route('ride', far));
  assert.strictEqual(r.share, 1);
  assert.strictEqual(r.stretches.length, 1);
  assert.strictEqual(r.stretches[0].from, 0);
  assert.strictEqual(r.stretches[0].to, far.length - 1);
  assert.ok(Math.abs(r.stretches[0].km - r.totalKm) < 1e-9);
  assert.ok(r.fresh.every(v => v === true));
});

test('a route that follows the past ride for half and then leaves has share about 0.5', () => {
  const past = northLine(LAT0, LON0, 10);
  // First half on the ride, then 100 m steps east from its last point.
  const pts = past.slice(0, 5);
  const leave = [];
  for (let i = 1; i <= 5; i++) leave.push([pts[4][0], LON0 + i * 100 * M_LON]);
  const f = create({ cairn: fakeCairn([act('Ride', past)]), dataDir: tmpDir() });
  const r = f.novelty(route('ride', pts.concat(leave)));
  assert.ok(r.share > 0.4 && r.share < 0.6, `share was ${r.share}`);
});

test('a route 15 m to the side of a past ride still counts as ridden', () => {
  const past = northLine(LAT0, LON0, 20);
  const side = past.map(p => [p[0], p[1] + 15 * M_LON]);
  const f = create({ cairn: fakeCairn([act('Ride', past)]), dataDir: tmpDir() });
  const r = f.novelty(route('ride', side));
  assert.strictEqual(r.share, 0);
});

test('a past Run only counts for a run route, unless any is set', () => {
  const past = northLine(LAT0, LON0, 20);
  const f = create({ cairn: fakeCairn([act('Run', past)]), dataDir: tmpDir() });
  assert.strictEqual(f.novelty(route('ride', past)).share, 1);
  assert.strictEqual(f.novelty(route('run', past)).share, 0);
  assert.strictEqual(f.novelty(route('trail', past)).share, 0);
  assert.strictEqual(f.novelty(route('ride', past), { any: true }).share, 0);
});

test('a VirtualRide is ignored', () => {
  const past = northLine(LAT0, LON0, 20);
  const f = create({ cairn: fakeCairn([act('VirtualRide', past)]), dataDir: tmpDir() });
  assert.strictEqual(f.novelty(route('ride', past)).share, 1);
});

test('activities without a path or with an empty path do not crash', () => {
  const past = northLine(LAT0, LON0, 5);
  const acts = [{ sport: 'Ride' }, { sport: 'Ride', path: '' }, { sport: 'Run', path: undefined }, act('Ride', past)];
  const f = create({ cairn: fakeCairn(acts), dataDir: tmpDir() });
  assert.strictEqual(f.novelty(route('ride', past)).share, 0);
  const far = northLine(LAT0 + 0.1, LON0, 5);
  assert.strictEqual(f.novelty(route('ride', far)).share, 1);
});

test('two past points 300 m apart mark the cells between them', () => {
  const past = [[LAT0, LON0], [LAT0 + 300 * M_LAT, LON0]];
  const f = create({ cairn: fakeCairn([act('Ride', past)]), dataDir: tmpDir() });
  const along = [[LAT0, LON0], [LAT0 + 150 * M_LAT, LON0], [LAT0 + 300 * M_LAT, LON0]];
  assert.strictEqual(f.novelty(route('ride', along)).share, 0);
});

test('cache: a second create with the same input loads from disk; a new activity rebuilds', () => {
  const dir = tmpDir();
  const past = northLine(LAT0, LON0, 20);
  const acts = [act('Ride', past)];
  const first = create({ cairn: fakeCairn(acts), dataDir: dir });
  const built = first.build();
  assert.ok(fs.existsSync(path.join(dir, 'fresh.json')));
  assert.ok(fs.existsSync(path.join(dir, 'fresh-ride.bin')));
  assert.ok(fs.existsSync(path.join(dir, 'fresh-foot.bin')));
  assert.strictEqual(fs.statSync(path.join(dir, 'fresh-ride.bin')).size, built.ride * 8);

  const logs = [];
  const second = create({ cairn: fakeCairn(acts), dataDir: dir, log: m => logs.push(m) });
  const loaded = second.build();
  assert.deepStrictEqual([loaded.ride, loaded.foot], [built.ride, built.foot]);
  assert.ok(logs.some(m => m.includes('loaded')), 'expected a load from cache');
  const r1 = first.novelty(route('ride', past)), r2 = second.novelty(route('ride', past));
  assert.deepStrictEqual(r1, r2);

  const newPast = northLine(LAT0 + 0.2, LON0, 20);
  acts.push(act('Ride', newPast));
  const logs2 = [];
  const third = create({ cairn: fakeCairn(acts), dataDir: dir, log: m => logs2.push(m) });
  third.build();
  assert.ok(logs2.some(m => m.includes('built')), 'expected a rebuild');
  assert.strictEqual(third.novelty(route('ride', newPast)).share, 0);
});
