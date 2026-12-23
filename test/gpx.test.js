'use strict';
// GPX out and in: a round trip, the dialects other services write, escaping, and what is not GPX. Synthetic routes.

const test = require('node:test');
const assert = require('node:assert');
const gpx = require('../gpx');

const pts = [[46.1234567, 7.7654321, 1500.5], [46.125, 7.767, 1512], [46.127, 7.77, null], [46.13, 7.772, 1590]];
const route = { sport: 'trail', pts, km: gpx.distances(pts) };
const t = [1800000000, 1800000060, 1800000130, 1800000300];
const close = (a, b) => a === null || b === null ? assert.strictEqual(a, b) : assert.ok(Math.abs(a - b) <= 1e-6, `${a} != ${b}`);

test('round trip keeps points, name, sport and waypoints', () => {
  const s = gpx.write(route, { name: 'A & <B> "C" \'D\'', timeline: { t }, points: [{ i: 3, name: 'Col <x> & "y"', type: 'summit' }] });
  assert.match(s, /<name>A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos;<\/name>/);
  assert.match(s, /<time>2027-01-15T08:00:00Z<\/time>/);
  const r = gpx.read(s);
  assert.strictEqual(r.name, 'A & <B> "C" \'D\'');
  assert.strictEqual(r.sport, 'trail');
  assert.strictEqual(r.pts.length, pts.length);
  r.pts.forEach((p, i) => p.forEach((v, j) => close(v, pts[i][j])));
  assert.deepStrictEqual(r.points, [{ i: 3, name: 'Col <x> & "y"', type: 'summit' }]);
  assert.strictEqual(r.km[0], 0);
  assert.ok(Math.abs(r.km[3] - route.km[3]) < 1e-3);
});

test('no timeline, no times; a wrong one is refused', () => {
  assert.ok(!gpx.write(route).includes('<time>'));
  assert.throws(() => gpx.write(route, { timeline: { t: [1] } }), /timeline/);
});

test('several segments and tracks are joined; no heights', () => {
  const r = gpx.read(`<?xml version='1.0'?><!-- c --><gpx><trk><type>1</type><trkseg><trkpt lon='7.0' lat='46.0'/>
    </trkseg><trkseg><trkpt  lat = "46.001"  lon="7.0" ></trkpt></trkseg></trk><trk><trkseg><trkpt lat="46.002" lon="7.0"><ele></ele></trkpt></trkseg></trk></gpx>`);
  assert.deepStrictEqual(r.pts, [[46, 7, null], [46.001, 7, null], [46.002, 7, null]]);
  assert.strictEqual(r.sport, 'ride');
  assert.ok(Math.abs(r.km[2] - 0.2224) < 0.001);
});

test('a route file with CDATA, sym and a far waypoint', () => {
  const r = gpx.read(`\uFEFF<gpx version="1.1"><metadata><name>meta</name></metadata>
    <wpt lat="46.001" lon="7.0001"><name><![CDATA[Top <1>]]></name><sym>Summit</sym></wpt>
    <wpt lat="47" lon="8"><name>elsewhere</name></wpt>
    <rte><name><![CDATA[My & route]]></name><rtept lat="46" lon="7"><ele>10</ele></rtept><rtept lat="46.001" lon="7"><ele>20</ele></rtept></rte></gpx>`);
  assert.strictEqual(r.name, 'My & route');
  assert.deepStrictEqual(r.pts, [[46, 7, 10], [46.001, 7, 20]]);
  assert.deepStrictEqual(r.points, [{ i: 1, name: 'Top <1>', type: 'summit' }]);
});

test('prefixed namespaces and extensions', () => {
  const r = gpx.read(`<g:gpx xmlns:g="http://www.topografix.com/GPX/1/1" xmlns:x="urn:x"><g:metadata><g:name>Only &#233;&#x41;</g:name></g:metadata>
    <g:trk><g:type>running</g:type><g:trkseg><g:trkpt lat="1" lon="2"><g:ele>5</g:ele><g:extensions><x:hr>1</x:hr></g:extensions></g:trkpt></g:trkseg></g:trk></g:gpx>`);
  assert.strictEqual(r.name, 'Only éA');
  assert.strictEqual(r.sport, 'run');
  assert.deepStrictEqual(r.pts, [[1, 2, 5]]);
});

test('what is not GPX is refused with a reason', () => {
  assert.throws(() => gpx.read('<html></html>'), /not a GPX/);
  assert.throws(() => gpx.read('hello'), /not a GPX/);
  assert.throws(() => gpx.read(null), /not a GPX/);
  assert.throws(() => gpx.read('<gpx></gpx>'), /no track or route/);
  assert.throws(() => gpx.read('<gpx><trk><trkseg>'), /not closed/);
  assert.throws(() => gpx.read('<gpx><trk><trkseg><trkpt lat="x" lon="1"/></trkseg></trk></gpx>'), /lat and lon/);
});
