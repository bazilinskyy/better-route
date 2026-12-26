'use strict';
// popular.js waiting, sharing and failing, without the network or anyone's data: a fake Overpass and a made-up area.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create } = require('../popular');

const HERE = [45.15, 6.2], DAY = 86400e3, MIN = 60e3;
const ROUTE = { pts: [[45.15, 6.2], [45.15, 6.25]] };
const answer = () => ({ elements: [{ type: 'way', id: 1, geometry: Array.from({ length: 21 }, (_, i) => ({ lat: 45.15, lon: 6.15 + i * 0.01 })) }] });

// plan(n) answers the n-th request; clock.at is the time
function setup(t, plan) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-popular-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const clock = { at: Date.parse('2026-07-14T00:00:00Z') }, logs = [];
  let asked = 0;
  const makeWith = more => create({ dataDir, log: m => logs.push(m), now: () => clock.at, getJSON: async () => plan(++asked), ...more });
  const make = () => makeWith({});
  const files = () => { try { return fs.readdirSync(path.join(dataDir, 'cache', 'popular')); } catch (_) { return []; } };
  return { popular: make(), make, makeWith, clock, logs, files, asked: () => asked };
}

// an answer that comes when go() is called
function held() {
  let go, fail;
  const promise = new Promise((done, no) => { go = () => done(answer()); fail = () => no(new Error('busy')); });
  return { promise, go: () => go(), fail: () => fail() };
}
const settled = () => new Promise(setImmediate);

test('a fresh file answers with no request, and share() works on it', async t => {
  const s = setup(t, answer);
  await s.popular.network(HERE, 5, 'ride');
  const net = await s.make().network(HERE, 5, 'ride', { within: 0 });
  assert.strictEqual(s.asked(), 1);
  assert.ok(s.popular.share(ROUTE, net) > 0.98);
});

test('a slow fetch: null at once, the file when it ends, used by the next call', async t => {
  const slow = held(), s = setup(t, () => slow.promise);
  assert.strictEqual(await s.popular.network(HERE, 5, 'ride', { within: 5 }), null);
  assert.deepStrictEqual(s.files(), []);
  slow.go();
  await settled();
  assert.strictEqual(s.files().length, 1);
  assert.ok((await s.popular.network(HERE, 5, 'ride', { within: 5 })).cells.size > 0);
  assert.strictEqual(s.asked(), 1);
});

test('two calls at once make one request', async t => {
  const slow = held(), s = setup(t, () => slow.promise);
  const both = Promise.all([s.popular.network(HERE, 5, 'ride'), s.popular.network(HERE, 5, 'ride', { within: 60000 })]);
  slow.go();
  const [a, b] = await both;
  assert.strictEqual(s.asked(), 1);
  assert.deepStrictEqual([...a.cells], [...b.cells]);
});

test('a failure is not asked again within 15 minutes, and is after', async t => {
  const s = setup(t, n => { if (n === 1) throw new Error('busy'); return answer(); });
  const failing = setup(t, () => { throw new Error('busy'); });
  assert.strictEqual(await failing.popular.network(HERE, 5, 'ride'), null);
  const first = failing.asked();  // both servers
  failing.clock.at += 14 * MIN;
  assert.strictEqual(await failing.popular.network(HERE, 5, 'ride'), null);
  assert.strictEqual(failing.asked(), first);
  failing.clock.at += 2 * MIN;
  await failing.popular.network(HERE, 5, 'ride');
  assert.strictEqual(failing.asked(), 2 * first);
  assert.match(failing.logs[0], /overpass-api\.de busy; overpass\.private\.coffee busy/);
  // the second server can still save the first try
  assert.ok(await s.popular.network(HERE, 5, 'ride'));
});

test('a stale copy is given when the fetch is slow or fails', async t => {
  const slow = held(), s = setup(t, n => (n === 1 ? answer() : n === 2 ? slow.promise : Promise.reject(new Error('busy'))));
  await s.popular.network(HERE, 5, 'ride');
  s.clock.at += 31 * DAY;
  const late = await s.popular.network(HERE, 5, 'ride', { within: 5 });
  assert.ok(s.popular.share(ROUTE, late) > 0.98);
  slow.fail();
  await settled();
  const after = await s.popular.network(HERE, 5, 'ride');
  assert.ok(s.popular.share(ROUTE, after) > 0.98);
  const asked = s.asked();
  assert.ok(await s.popular.network(HERE, 5, 'ride', { within: 5 }));
  assert.strictEqual(s.asked(), asked);  // left alone for a while
});

test('an answer that is not JSON is told with the server, the status and its words', async t => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async url => (url.includes('overpass-api.de')
    ? new Response('# 502 Gateway Timeout\n\nThis server is at capacity.', { status: 502 })
    : new Response('<?xml version="1.0"?><html><head><title>OSM3S Response</title></head><body><p>The data is from OSM.</p><p><strong>Error</strong>: runtime error: no database near 45.1,6.2</p></body></html>'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-popular-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const logs = [];
  assert.strictEqual(await create({ dataDir, userAgent: 'test', log: m => logs.push(m) }).network(HERE, 5, 'ride'), null);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /overpass-api\.de answered 502 with text: # 502 Gateway Timeout/);
  assert.match(logs[0], /overpass\.private\.coffee answered 200 with XML: Error : runtime error: no database near \?,\?/);
});

test('ahead: the widest area around a place, for cycling and on foot, then nothing more to fetch', async t => {
  const s = setup(t, answer), pauses = [];
  const ahead = s.makeWith({ sleep: async ms => { pauses.push(ms); } });
  assert.deepStrictEqual(await ahead.ahead([HERE, HERE]), { had: 0, fetched: 2, failed: 0 });
  assert.strictEqual(s.asked(), 2);
  assert.deepStrictEqual(pauses, [20000]);  // between the two, not before the first
  assert.deepStrictEqual(s.files().map(f => f.split('_')[0]).sort(), ['foot', 'ride']);
  assert.deepStrictEqual(await ahead.ahead([HERE]), { had: 2, fetched: 0, failed: 0 });
  // a search inside that area, of whatever size, is answered from its file
  const net = await s.make().network([45.2, 6.3], 5, 'ride', { within: 0 });
  assert.ok(net && net.cells.size > 0);
  assert.ok(net.area[2] - net.area[0] > 0.4);  // the wide one's
  assert.ok(await s.make().network(HERE, 12, 'trail', { within: 0 }));
  assert.strictEqual(s.asked(), 2);
  // one that reaches outside it is asked for
  await s.make().network([45.5, 6.2], 20, 'ride');
  assert.strictEqual(s.asked(), 3);
  // after a month both are fetched again
  s.clock.at += 31 * DAY;
  assert.deepStrictEqual(await ahead.ahead([HERE]), { had: 0, fetched: 2, failed: 0 });
});

test('ahead: stops at the first failure and leaves the servers alone for a while', async t => {
  const s = setup(t, n => { if (n <= 2) throw new Error('busy'); return answer(); });
  const ahead = s.makeWith({ sleep: async () => {} });
  assert.deepStrictEqual(await ahead.ahead([HERE, [47, 8]]), { had: 0, fetched: 0, failed: 1 });
  assert.strictEqual(s.asked(), 2);  // both servers, for the first area only
  assert.deepStrictEqual(await ahead.ahead([HERE]), { had: 0, fetched: 0, failed: 1 });
  assert.strictEqual(s.asked(), 2);
  s.clock.at += 16 * MIN;
  assert.deepStrictEqual(await ahead.ahead([HERE]), { had: 0, fetched: 2, failed: 0 });
});
