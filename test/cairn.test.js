'use strict';
// cairn.js against a small made-up cairn folder in a temporary place.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const cairnLib = require('../cairn');

// stand-ins for cairn's helpers; decode reads "lat,lon;lat,lon" here
const HELPERS = {
  'ground.js': "module.exports = { decode: s => s ? s.split(';').map(p => p.split(',').map(Number)) : [] };",
  'ascents.js': 'module.exports = { STEP_M: 50 };',
  'efforts.js': 'module.exports = { metres: () => 0 };'
};

function fake(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-cairn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.isBuffer(content) || typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const TRACK = { start: 1000, t: [0, 5], path: '1,2;1.5,2.5', alt: [10, 12], pw: [null, 200], hr: [90, 95] };

test('every accessor', t => {
  const dir = fake(t, {
    ...HELPERS,
    'data/garmin.json': { activities: [{ id: 1, sport: 'Ride' }], profile: {} },
    'data/tracks/1.json.gz': zlib.gzipSync(JSON.stringify(TRACK)),
    'data/tracks/notes.txt': 'x',
    'climbs.json': [{ id: 'Q1', name: 'One' }],
    'climbs_extra.json': [{ id: 'Q1', name: 'Again' }, { id: 'Q2', name: 'Two' }],
    'data/climb_ascents.json': { Q1: { top: null, ascents: [] } }
  });
  const cairn = cairnLib.create({ dir, log: () => {} });
  assert.deepStrictEqual(cairn.activities(), [{ id: 1, sport: 'Ride' }]);
  assert.strictEqual(cairn.activities(), cairn.activities());  // memoised
  assert.deepStrictEqual(cairn.trackIds(), [1]);
  const track = cairn.track(1);
  assert.deepStrictEqual(track.pts, [[1, 2], [1.5, 2.5]]);
  assert.deepStrictEqual([track.start, track.t, track.alt, track.pw], [1000, [0, 5], [10, 12], [null, 200]]);
  assert.strictEqual(cairn.track('1'), track);
  assert.strictEqual(cairn.track(2), null);
  assert.strictEqual(cairn.track('../x'), null);
  assert.deepStrictEqual(cairn.climbs().map(c => c.name), ['One', 'Two']);
  assert.deepStrictEqual(Object.keys(cairn.ascents()), ['Q1']);
  assert.strictEqual(typeof cairn.ground.decode, 'function');
  assert.strictEqual(cairn.ascentsLib.STEP_M, 50);
  assert.strictEqual(typeof cairn.efforts.metres, 'function');

  // a changed file is read again; a half-written one keeps what was read before
  const file = path.join(dir, 'data', 'garmin.json');
  fs.writeFileSync(file, JSON.stringify({ activities: [{ id: 1 }, { id: 2 }] }));
  assert.strictEqual(cairn.activities().length, 2);
  fs.writeFileSync(file, '{"activities": [');
  assert.strictEqual(cairn.activities().length, 2);
});

test('missing files give empty results', t => {
  const cairn = cairnLib.create({ dir: fake(t, {}), log: () => {} });
  assert.deepStrictEqual(cairn.activities(), []);
  assert.deepStrictEqual(cairn.trackIds(), []);
  assert.strictEqual(cairn.track(1), null);
  assert.deepStrictEqual(cairn.climbs(), []);
  assert.deepStrictEqual(cairn.ascents(), {});
  assert.strictEqual(cairn.ground, null);
  assert.strictEqual(cairn.efforts, null);
});
test('places: the stays of now and later, without rental cars and unplaced ones', t => {
  const dir = fake(t, { 'data/stays.json': [
    { what: 'stay', hotel: 'Later', place: 'B', start: '2026-08-01', end: '2026-08-02', lat: 1, lon: 2 },
    { what: 'stay', place: 'Now', start: '2026-07-10', end: '2026-07-15', lat: 3, lon: 4, code: 'secret', price: 1 },
    { what: 'stay', place: 'Over', start: '2026-07-01', end: '2026-07-05', lat: 3, lon: 4 },
    { what: 'car', place: 'Car', start: '2026-07-20', end: '2026-07-25', lat: 3, lon: 4 },
    { what: 'stay', place: 'Nowhere', start: '2026-07-20' }
  ] });
  const c = cairnLib.create({ dir, log: () => {} });
  assert.deepStrictEqual(c.places('2026-07-14'), [
    { name: 'Now', place: 'Now', start: '2026-07-10', end: '2026-07-15', lat: 3, lon: 4 },
    { name: 'Later', place: 'B', start: '2026-08-01', end: '2026-08-02', lat: 1, lon: 2 }
  ]);
  assert.deepStrictEqual(cairnLib.create({ dir: fake(t, {}), log: () => {} }).places(), []);
});
