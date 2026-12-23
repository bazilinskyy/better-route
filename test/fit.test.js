'use strict';
// FIT courses: the CRCs, what comes back out of the file, times that rise, and thinning. Synthetic routes.

const test = require('node:test');
const assert = require('node:assert');
const fit = require('../fit');
const { distances, metres } = require('../gpx');

// a winding climb of n points, step degrees apart
function make(n, sport = 'ride', step = 0.0002) {
  const pts = [];
  for (let i = 0; i < n; i++) pts.push([46 + i * step, 7 + 0.001 * Math.sin(i / 15), 800 + 600 * Math.sin(Math.PI * i / (n - 1))]);
  return { sport, pts, km: distances(pts) };
}
const of = (d, num) => d.messages.filter(m => m.num === num).map(m => m.fields);
const deg = s => s * 180 / 2 ** 31;

test('header, CRCs, course, lap, events, records and course points', () => {
  const route = make(300, 'trail');
  const points = [{ i: 299, name: 'End', type: 'generic' }, { i: 150, name: 'Summit with a very long name', type: 'summit' }];
  const buf = fit.course(route, { name: 'Zürich & Ütliberg loop', points });
  assert.strictEqual(buf[0], 14);
  assert.strictEqual(buf.toString('ascii', 8, 12), '.FIT');
  assert.strictEqual(buf.readUInt32LE(4), buf.length - 16);
  const d = fit.decode(buf);
  assert.deepStrictEqual(d.messages.filter(m => m.num !== 20).map(m => m.num), [0, 31, 19, 21, 32, 32, 21]);
  assert.strictEqual(of(d, 0)[0][0], 6);
  const [c] = of(d, 31);
  assert.deepStrictEqual([c[4], c[7], c[5]], [1, 3, 'Zürich & Ütli']);
  assert.ok(Buffer.byteLength(c[5]) <= 15);
  const rec = of(d, 20);
  assert.strictEqual(rec.length, 300);
  rec.forEach((r, i) => {
    assert.ok(Math.abs(deg(r[0]) - route.pts[i][0]) < 1e-6 && Math.abs(deg(r[1]) - route.pts[i][1]) < 1e-6);
    assert.ok(Math.abs(r[2] / 5 - 500 - route.pts[i][2]) <= 0.1001);
    assert.ok(Math.abs(r[5] / 100 - route.km[i] * 1000) <= 0.0051);
    if (i) assert.ok(r[253] > rec[i - 1][253]);
  });
  const [lap] = of(d, 19);
  assert.strictEqual(lap[9], rec[299][5]);
  assert.strictEqual(lap[8], (rec[299][253] - rec[0][253]) * 1000);
  assert.ok(Math.abs(lap[21] - 600) <= 4 && Math.abs(lap[22] - 600) <= 4);
  assert.deepStrictEqual([lap[3], lap[5]], [rec[0][0], rec[299][0]]);
  assert.deepStrictEqual(of(d, 21).map(e => [e[0], e[1]]), [[0, 0], [0, 4]]);
  const cp = of(d, 32);
  assert.deepStrictEqual(cp.map(p => [p[5], p[6], p[4], p[1]]), [
    [1, 'Summit with a v', rec[150][5], rec[150][253]], [0, 'End', rec[299][5], rec[299][253]]]);
});

test('times follow the timeline, breaks leave the timer, and always rise', () => {
  const route = make(50, 'run');
  const t = route.pts.map((p, i) => 1800000000 + Math.floor(i / 3) + (i >= 25 ? 600 : 0));   // several in one second
  const d = fit.decode(fit.course(route, { timeline: { t, breaks: [{ minutes: 10 }] } }));
  const rec = of(d, 20);
  assert.strictEqual(rec[0][253], 1800000000 - 631065600);
  assert.strictEqual(rec[30][253], rec[29][253] + 1);
  assert.strictEqual(rec[25][253] - rec[0][253], 608);
  rec.slice(1).forEach((r, i) => assert.ok(r[253] > rec[i][253]));
  const [lap] = of(d, 19);
  assert.strictEqual(lap[7] - lap[8], 600000);
  assert.deepStrictEqual([of(d, 31)[0][4], of(d, 31)[0][7]], [1, 0]);
});

test('no heights: no altitude and no ascent', () => {
  const pts = [[46, 7, null], [46.01, 7, null]];
  const d = fit.decode(fit.course({ sport: 'ride', pts, km: distances(pts) }));
  assert.strictEqual(of(d, 20)[0][2], null);
  assert.strictEqual(of(d, 19)[0][21], null);
  assert.strictEqual(of(d, 31)[0][4], 2);
});

test('a dense route is thinned without moving the line', () => {
  const route = make(30000, 'ride', 0.00003);
  const d = fit.decode(fit.course(route, { points: [{ i: 12345, name: 'S', type: 'summit' }] }));
  const rec = of(d, 20);
  assert.ok(rec.length <= 8000 && rec.length > 100, `${rec.length}`);
  assert.strictEqual(rec[rec.length - 1][5], Math.round(route.km[29999] * 100000));
  assert.strictEqual(rec.filter(r => r[5] === of(d, 32)[0][4]).length, 1);
  // every original point is close to the thinned line
  const kept = rec.map(r => [deg(r[0]), deg(r[1])]);
  const k = Math.cos(46 * Math.PI / 180);
  let j = 0, worst = 0;
  route.pts.forEach((p, i) => {
    while (j < rec.length - 2 && rec[j + 1][5] < route.km[i] * 100000) j++;
    const [a, b] = [kept[j], kept[j + 1]];
    const x = (b[1] - a[1]) * k, y = b[0] - a[0], u = (p[1] - a[1]) * k, v = p[0] - a[0];
    const f = Math.max(0, Math.min(1, (u * x + v * y) / (x * x + y * y)));
    worst = Math.max(worst, metres([a[0] + f * y, a[1] + f * x / k], p));
  });
  assert.ok(worst < 5, `${worst} m`);
});

test('a damaged file and bad input are refused', () => {
  const buf = fit.course(make(10));
  buf[40] ^= 1;
  assert.throws(() => fit.decode(buf), /CRC/);
  assert.throws(() => fit.decode(Buffer.from('not a fit file at all')), /not a FIT/);
  assert.throws(() => fit.course({ sport: 'ride', pts: [[1, 2, 3]] }), /two points/);
  assert.throws(() => fit.course(make(10), { points: [{ i: 99 }] }), /no route point/);
});

test('water, food and shelter course points have their FIT types', () => {
  const pts = [[45, 6, 500], [45.01, 6, 510], [45.02, 6, 520]];
  const file = fit.course({ sport: 'trail', pts }, { points: ['water', 'food', 'shelter'].map((type, i) => ({ i, name: type, type })) });
  assert.deepStrictEqual(fit.decode(file).messages.filter(m => m.num === 32).map(m => m.fields[5]), [3, 4, 36]);
});
