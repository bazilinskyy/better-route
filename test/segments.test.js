'use strict';
// segments.js without the network: a fake fetch that serves made-up map files; a temporary folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const segments = require('../segments');

// sizes: the files the fake server has; a number (bytes), 'broken' (HTTP 500) or 'cut' (the download stops half way).
// dates: their Last-Modified; to If-Modified-Since with that date it says 304
function setup(t, { sizes = {}, dates = {}, maxGb = 20 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-segments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], logs = [];
  let clock = Date.UTC(2026, 6, 1);
  const fetch = async (url, options) => {
    const since = options.headers['If-Modified-Since'];
    calls.push({ url, agent: options.headers['User-Agent'], since, at: clock });
    const name = /([EW]\d+_[NS]\d+)\.rd5$/.exec(url)[1], size = sizes[name];
    if (size === undefined) return new Response('not found', { status: 404 });
    if (size === 'broken') return new Response('oops', { status: 500 });
    if (size === 'cut') return new Response(Buffer.alloc(3, 9), { status: 200, headers: { 'content-length': '50' } });
    if (since && since === dates[name]) return new Response(null, { status: 304 });
    const headers = { 'content-length': String(size), ...(dates[name] && { 'last-modified': dates[name] }) };
    return new Response(Buffer.alloc(size, 1), { status: 200, headers });
  };
  const s = segments.create({ dir, userAgent: 'test-agent', maxGb, fetch, now: () => clock, log: m => logs.push(m), sleep: async ms => { clock += ms; } });
  return { dir, calls, logs, s, later: ms => { clock += ms; } };
}

test('a region is named by its south-west corner', () => {
  assert.strictEqual(segments.tileOf(45.05, 6.03), 'E5_N45');
  assert.strictEqual(segments.tileOf(44.99, 4.99), 'E0_N40');
  assert.strictEqual(segments.tileOf(51.5, -0.1), 'W5_N50');
  assert.strictEqual(segments.tileOf(-33.9, 18.4), 'E15_S35');
  assert.strictEqual(segments.tileOf(-0.2, -78.5), 'W80_S5');
});

test('the regions of a route: its own, and the neighbour when it is near an edge', () => {
  assert.deepStrictEqual(segments.needed([[47, 7], [47.5, 8]]), ['E5_N45']);
  assert.deepStrictEqual(segments.needed([[45.05, 6.03], [45.09, 6.07]]).sort(), ['E5_N40', 'E5_N45']);  // 5 km from 45 N
  assert.deepStrictEqual(segments.needed([[49.9, 9.9], [50.1, 10.1]]).sort(), ['E10_N45', 'E10_N50', 'E5_N45', 'E5_N50']);
  assert.deepStrictEqual(segments.needed([[40, -30], [60, 30]]), []);  // across a continent: not for this computer
});

test('a missing region is fetched once, and then it is ready', async t => {
  const { dir, calls, s } = setup(t, { sizes: { E5_N45: 1000 } });
  assert.strictEqual(s.ready(['E5_N45']), false);
  const done = s.want(['E5_N45']);
  s.want(['E5_N45']);
  assert.deepStrictEqual(s.fetching(), ['E5_N45']);
  await done;
  await s.want(['E5_N45']);
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/brouter\.de\/brouter\/segments4\/E5_N45\.rd5$/);
  assert.strictEqual(calls[0].agent, 'test-agent');
  assert.strictEqual(fs.statSync(path.join(dir, 'E5_N45.rd5')).size, 1000);
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.part')), []);
  assert.strictEqual(s.ready(['E5_N45']), true);
  assert.strictEqual(s.ready([]), false);
});

test('a region with no file (open sea) counts as here, for a month', async t => {
  const { calls, s, later } = setup(t, { sizes: { E5_N45: 10 } });
  await s.want(['E5_N45', 'E0_N45']);
  assert.strictEqual(s.ready(['E5_N45', 'E0_N45']), true);
  await s.want(['E0_N45']);
  assert.strictEqual(calls.length, 2);
  later(31 * 864e5);
  assert.strictEqual(s.ready(['E5_N45', 'E0_N45']), false);
  await s.want(['E0_N45']);
  assert.strictEqual(calls.length, 3);
});

test('a failure is not tried again at once, and a strange name never', async t => {
  const { calls, logs, s, later } = setup(t, { sizes: { E5_N45: 'broken' } });
  await s.want(['E5_N45', '../../etc/passwd', 'E5_N45.rd5']);
  await s.want(['E5_N45']);
  assert.strictEqual(calls.length, 1);
  assert.match(logs[0], /E5_N45: HTTP 500/);
  assert.strictEqual(s.ready(['E5_N45']), false);
  later(11 * 60e3);
  await s.want(['E5_N45']);
  assert.strictEqual(calls.length, 2);
});

test('the folder stays under its size: the file used longest ago goes', async t => {
  const mb = 2 ** 20, { dir, s, later } = setup(t, { sizes: { E5_N45: 400 * mb, E10_N45: 400 * mb, E15_N45: 400 * mb }, maxGb: 1 });
  await s.want(['E5_N45']);
  later(1000);
  await s.want(['E10_N45']);
  later(1000);
  assert.strictEqual(s.ready(['E5_N45']), true);  // used now: E10_N45 is the older one
  later(1000);
  await s.want(['E15_N45']);
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.rd5')).sort(), ['E15_N45.rd5', 'E5_N45.rd5']);
});

const DAY = 864e5;
const OLD = 'Mon, 01 Jun 2026 01:00:00 GMT', NEW = 'Sat, 01 Aug 2026 01:00:00 GMT';
const size = (dir, name) => fs.statSync(path.join(dir, `${name}.rd5`)).size;

// a region fetched by want(), then 31 days on
async function aged(t, names = ['E5_N45']) {
  const sizes = Object.fromEntries(names.map(n => [n, 10])), dates = Object.fromEntries(names.map(n => [n, OLD]));
  const x = setup(t, { sizes, dates });
  await x.s.want(names);
  x.later(31 * DAY);
  x.calls.length = 0;
  return { ...x, sizes, dates };
}

test('a file fetched by want() is not checked again within 30 days', async t => {
  const { calls, s, later } = setup(t, { sizes: { E5_N45: 10 }, dates: { E5_N45: OLD } });
  await s.want(['E5_N45']);
  later(29 * DAY);
  assert.deepStrictEqual(await s.refresh(), { checked: 0, fetched: 0, failed: 0 });
  assert.strictEqual(calls.length, 1);
});

test('refresh: 304 leaves the file, and it is not asked about again', async t => {
  const { calls, s } = await aged(t);
  assert.deepStrictEqual(await s.refresh(), { checked: 1, fetched: 0, failed: 0 });
  assert.strictEqual(calls[0].since, OLD);
  await s.refresh();
  assert.strictEqual(calls.length, 1);
});

test('refresh: a newer file replaces the old one, and its date is kept', async t => {
  const { dir, calls, s, later, sizes, dates } = await aged(t);
  sizes.E5_N45 = 20;
  dates.E5_N45 = NEW;
  assert.deepStrictEqual(await s.refresh(), { checked: 1, fetched: 1, failed: 0 });
  assert.strictEqual(size(dir, 'E5_N45'), 20);
  later(31 * DAY);
  await s.refresh();
  assert.strictEqual(calls[1].since, NEW);
});

test('refresh: a file from before this is asked about with its own date; an older 200 counts as unchanged', async t => {
  const { dir, calls, s } = setup(t, { sizes: { E5_N45: 20 }, dates: { E5_N45: OLD } });
  const file = path.join(dir, 'E5_N45.rd5'), mtime = new Date(Date.UTC(2026, 5, 15));
  fs.writeFileSync(file, Buffer.alloc(10));
  fs.utimesSync(file, mtime, mtime);
  assert.strictEqual(s.ready(['E5_N45']), true);
  assert.deepStrictEqual(await s.refresh(), { checked: 1, fetched: 0, failed: 0 });
  assert.strictEqual(calls[0].since, 'Mon, 15 Jun 2026 00:00:00 GMT');
  assert.strictEqual(size(dir, 'E5_N45'), 10);
});

test('refresh: a file not used for over 90 days is not checked, and a 404 leaves the file', async t => {
  const { dir, calls, s, later, sizes } = await aged(t);
  delete sizes.E5_N45;
  assert.deepStrictEqual(await s.refresh(), { checked: 1, fetched: 0, failed: 0 });
  assert.strictEqual(size(dir, 'E5_N45'), 10);
  later(60 * DAY);
  await s.refresh();
  assert.strictEqual(calls.length, 1);
});

test('refresh: a failure is tried again a day later, not sooner; a cut-off download leaves the old file', async t => {
  const { dir, calls, s, later, sizes, dates } = await aged(t);
  sizes.E5_N45 = 'cut';
  dates.E5_N45 = NEW;
  assert.deepStrictEqual(await s.refresh(), { checked: 1, fetched: 0, failed: 1 });
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'E5_N45.rd5')), Buffer.alloc(10, 1));
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.part')), []);
  later(DAY - 60e3);
  await s.refresh();
  assert.strictEqual(calls.length, 1);
  later(2 * 60e3);
  await s.refresh();
  assert.strictEqual(calls.length, 2);
});

test('refresh: at most 6 downloads a call, 2 s apart, and a route waits for one of them only', async t => {
  const names = Array.from({ length: 8 }, (_, i) => `E${i * 5}_N45`);
  const { calls, s, sizes, dates } = await aged(t, names);
  for (const n of names) dates[n] = NEW;
  sizes.W5_N45 = 10;
  const done = s.refresh();
  await null;
  s.want(['W5_N45']);
  assert.deepStrictEqual(await done, { checked: 6, fetched: 6, failed: 0 });
  const order = calls.map(c => /(\w+)\.rd5$/.exec(c.url)[1]);
  assert.strictEqual(order.indexOf('W5_N45'), 1);
  const refreshes = calls.filter(c => c.since);
  assert.ok(refreshes.every((c, i) => !i || c.at - refreshes[i - 1].at >= 2000));
  assert.deepStrictEqual(await s.refresh(), { checked: 2, fetched: 2, failed: 0 });
});

test('ahead: the missing regions around each place, not those that are here', async t => {
  const { calls, s } = setup(t, { sizes: { E5_N45: 10, E5_N40: 10, E15_S35: 10 } });
  await s.want(['E5_N45']);
  assert.deepStrictEqual(s.ahead([[45.3, 7], [-33.9, 18.4]]).sort(), ['E15_S35', 'E5_N40']);
  await s.want([]);
  assert.strictEqual(calls.length, 3);
  assert.deepStrictEqual(s.ahead([[45.3, 7]]), []);
  assert.strictEqual(segments.AHEAD, 0.5);
});
