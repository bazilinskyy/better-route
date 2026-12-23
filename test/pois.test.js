'use strict';
// pois.js without the network: a fake Overpass answer around a made-up line; a temporary data folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pois = require('../pois');

// north along the meridian, 0.01 degrees (1.1 km) a step; 0.001 degrees of longitude is about 78 m here
const line = (n, sport = 'ride') => {
  const pts = Array.from({ length: n }, (_, i) => [45 + i * 0.01, 6, 500]);
  return { sport, pts, km: pts.map((_, i) => i * 1.112) };
};
const node = (id, lat, lon, tags) => ({ type: 'node', id, lat, lon, tags });
const ELEMENTS = [
  node(1, 45.05, 6.001, { amenity: 'drinking_water' }),
  node(2, 45.02, 6.0016, { shop: 'bakery', opening_hours: 'Mo-Sa 07:00-19:00', name: 'Le Pain' }),   // 126 m off
  { type: 'way', id: 3, center: { lat: 45.08, lon: 6.0035 }, tags: { tourism: 'alpine_hut', name: 'Refuge X' } },  // 275 m off
  node(4, 45.03, 6, { amenity: 'shelter', shelter_type: 'public_transport' }),
  node(5, 45.04, 6, { natural: 'spring' }),
  node(6, 45.06, 6, { amenity: 'bicycle_repair_station' }),
  node(7, 45.07, 6.01, { amenity: 'drinking_water' }),                  // far off
  node(8, 45.01, 6, { amenity: 'cafe', access: 'private' })
];

function setup(t, answer = async () => ({ elements: ELEMENTS })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-pois-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queries = [];
  const made = pois.create({ dataDir: dir, userAgent: 'test', spacing: 0, log: () => {}, getJSON: async (_url, q) => { queries.push(q); return answer(queries.length); } });
  return { made, queries };
}

test('places near the line, by kind, in the order of the route', async t => {
  const { made, queries } = setup(t);
  const { places, partial } = await made.near(line(11));
  assert.strictEqual(partial, false);
  assert.deepStrictEqual(places.map(p => [p.kind, p.name]), [['food', 'Le Pain'], ['spring', 'Spring'], ['water', 'Drinking water'], ['repair', 'Bicycle repair'], ['hut', 'Refuge X']]);
  assert.strictEqual(places[0].hours, 'Mo-Sa 07:00-19:00');
  assert.ok(Math.abs(places[2].km - 5.56) < 0.02 && Math.abs(places[2].off - 79) < 3);
  assert.deepStrictEqual((await made.near(line(11))).places, places);
  assert.strictEqual(queries.length, 1);  // the second time from the cache
});

test('on foot: closer, and nothing for bicycles', async t => {
  const { made, queries } = setup(t);
  const { places } = await made.near(line(11, 'trail'));
  assert.deepStrictEqual(places.map(p => p.kind), ['spring', 'water', 'hut']);
  assert.ok(!queries[0].includes('bicycle'));
});

test('a long route is asked for in pieces', async t => {
  const { made, queries } = setup(t);
  await made.near(line(141));  // 156 km
  assert.strictEqual(queries.length, 4);
});

test('a server that does not answer gives no error', async t => {
  const { made, queries } = setup(t, async () => { throw new Error('down'); });
  assert.deepStrictEqual(await made.near(line(141)), { places: [], partial: true });
  assert.strictEqual(queries.length, 6);  // two pieces, three tries each, then no more
  const late = setup(t, async () => ({ elements: [], remark: 'runtime error: Query timed out' }));
  assert.strictEqual((await late.made.near(line(11))).partial, true);
});
