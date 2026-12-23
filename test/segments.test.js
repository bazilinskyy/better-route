'use strict';
// segments.js without the network: a fake fetch that serves made-up map files; a temporary folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const segments = require('../segments');

function setup(t, { sizes = {}, maxGb = 20 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-segments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [], logs = [];
  let clock = Date.UTC(2026, 6, 1);
  const fetch = async (url, options) => {
    calls.push({ url, agent: options.headers['User-Agent'] });
    const name = /([EW]\d+_[NS]\d+)\.rd5$/.exec(url)[1], size = sizes[name];
    if (size === undefined) return new Response('not found', { status: 404 });
    if (size === 'broken') return new Response('oops', { status: 500 });
    return new Response(Buffer.alloc(size, 1), { status: 200, headers: { 'content-length': String(size) } });
  };
  const s = segments.create({ dir, userAgent: 'test-agent', maxGb, fetch, now: () => clock, log: m => logs.push(m) });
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
