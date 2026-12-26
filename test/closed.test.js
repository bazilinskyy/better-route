'use strict';
// closed.js with rules as mappers write them, and an invented pass: no network.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create, rules, verdict, words } = require('../closed');
const { distances } = require('../route');

const on = (tags, day, group = 'ride', south) => { const v = verdict(typeof tags === 'string' ? { 'access:conditional': tags } : tags, day, group, south); return v && `${v.level} ${v.kind} ${v.when}`.trim(); };
const XMAS = '2026-12-24', MAY = '2027-05-10', JULY = '2027-07-20';

test('the many ways to write a winter closure', () => {
  for (const [text, when] of [['no @ (Nov-May)', 'Nov to May'], ['no @ Oct-May', 'Oct to May'], ['no @ (nov-may)', 'Nov to May'], ['no @ (Oct 20-May 31)', '20 Oct to 31 May'],
    ['no @ (Nov 01-May 31)', 'Nov to May'], ['no @ 22 Oct - 15 Jun', '22 Oct to 15 Jun'], ['no@Nov15 - May30', '15 Nov to 30 May'], ['no @ (Jan-May; Nov-Dec)', 'Nov to May'],
    ['no @ (Jan 01-May 30,Dec 01-31)', '1 Dec to 30 May'], ['no @ (2026 Oct 02-2027 Jun 30)', '2 Oct 2026 to 30 Jun 2027'], ['no @ (Nov-May); no @ (20:00-07:00)', 'Nov to May']]) {
    assert.strictEqual(on(text, XMAS), `closed dates ${when}`, text);
    assert.strictEqual(on(text, MAY), `closed dates ${when}`, text);
    assert.ok(!/closed/.test(on(text, JULY) || ''), text);
  }
  assert.strictEqual(on('no @ week 48-18', XMAS), 'closed dates 27 Nov to 7 May');
  assert.strictEqual(words(rules('no @ (Feb)')[0].spans[0]), 'Feb');
});

test('what is no closure of the day: hours, weights, other seasons', () => {
  const pass = 'no @ (Nov-Apr; May 19:30-06:00; Jun-Aug 20:30-05:30)';
  assert.strictEqual(on(pass, XMAS), 'closed dates Nov to Apr');
  assert.strictEqual(on(pass, JULY), 'hours hours Jun-Aug 20:30-05:30');
  assert.strictEqual(on('no @ (Oct-Mar 18:00-08:00, Apr-Sep 21:00-07:00)', XMAS), 'hours hours Oct-Mar 18:00-08:00, Apr-Sep 21:00-07:00');
  for (const text of ['yes @ (weight<=20 AND Dec 25-Jan 19)', 'no @ (length<10)', 'none @ delivery', 'no @ (Nov-Apr)foo', '(Dec-Mar)', '', 'no @ (Mar 15-Jun 15)']) assert.strictEqual(on(text, XMAS), null, text);
  assert.strictEqual(on({ 'motor_vehicle:conditional': 'no @ (Jul-Aug)' }, JULY), null);  // no cars in summer: good for a bike
});

test('who it holds for, and how sure it is', () => {
  const cars = { 'motor_vehicle:conditional': 'no @ Dec-Mar' };
  assert.strictEqual(on(cars, XMAS), 'closed cars Dec to Mar');
  assert.strictEqual(on(cars, XMAS, 'foot'), 'maybe cars Dec to Mar');
  assert.strictEqual(on('no @ (Nov-May)', XMAS, 'foot'), 'closed dates Nov to May');
  assert.strictEqual(on({ 'access:conditional': 'no @ (Nov-May)', foot: 'yes' }, XMAS, 'foot'), 'maybe dates Nov to May');
  assert.strictEqual(on({ 'access:conditional': 'no @ (Nov-May)', bicycle: 'yes' }, XMAS), 'closed dates Nov to May');
  assert.strictEqual(on({ 'access:conditional': 'no @ (Nov-May)', 'bicycle:conditional': 'yes @ (Nov-May)' }, XMAS), null);
  assert.strictEqual(on({ access: 'no', 'access:conditional': 'yes @ (Jul 01-Oct 31)' }, XMAS), 'closed open 1 Jul to 31 Oct'.replace('1 Jul to 31 Oct', 'Jul to Oct'));
  assert.strictEqual(on('no @ (Nov-May)', '2027-06-10'), 'maybe edge Nov to May');
  assert.strictEqual(on('discouraged @ (Dec-May)', XMAS), 'maybe discouraged Dec to May');
  assert.strictEqual(on('no @ snow', XMAS), 'maybe snow');
  assert.strictEqual(on({ 'access:winter': 'no' }, XMAS), 'closed winter');
  assert.strictEqual(on({ 'access:winter': 'no' }, MAY), 'maybe winter');
  assert.strictEqual(on({ 'access:winter': 'no' }, JULY, 'ride', true), 'closed winter');  // south of the equator
  assert.strictEqual(on({ seasonal: 'yes' }, XMAS), 'maybe seasonal');
  assert.strictEqual(on({ seasonal: 'yes', 'access:conditional': 'no @ (Jan 15-May)' }, '2026-12-01'), null);  // dates say more
  assert.strictEqual(on({ snowplowing: 'no' }, JULY), null);
});

// a road along 45.1° N, closed between 6.02 and 6.08, with a side road that crosses it
const LINE = Array.from({ length: 21 }, (_, i) => [45.1, 6 + i * 0.005, 1500]);
const ROUTE = { sport: 'ride', pts: LINE, km: distances(LINE) };
const way = (tags, line) => ({ type: 'way', tags: { highway: 'secondary', ...tags }, geometry: line.map(([lat, lon]) => ({ lat, lon })) });
const ANSWER = { elements: [
  way({ name: 'Pass Road', 'access:conditional': 'no @ (Nov-May)' }, [[45.1, 6.02], [45.1, 6.05]]),
  way({ name: 'Pass Road', 'access:conditional': 'no @ (Nov-May)' }, [[45.1, 6.051], [45.1, 6.08]]),
  way({ name: 'Side', 'access:conditional': 'no @ (Nov-May)' }, [[45.09, 6.01], [45.11, 6.01]]),
  way({ name: 'Beside', 'access:conditional': 'no @ (Nov-May)' }, [[45.1005, 6.08], [45.1005, 6.1]]),
  { type: 'node', lat: 45.1001, lon: 6.05, tags: { mountain_pass: 'yes', name: 'Col de Test' } },
  { type: 'node', lat: 45.1, lon: 6.0805, tags: { mountain_pass: 'yes', name: 'Pass at the Junction' } },
  { type: 'count', id: 0, tags: { total: '9' } }] };

function setup(t, getJSON, now) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-closed-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return () => create({ getJSON, dataDir, log: () => {}, spacing: 0, again: 0, now, sleep: async () => {} });
}

test('the closed stretch of a route, with the name of its pass, asked for once', async t => {
  let asked = 0;
  const make = setup(t, async (_url, query) => { asked++; assert.match(query, /bbox:45,6,45.5,6.5/); return ANSWER; });
  const day = await make().along(ROUTE), { known, stretches } = day(XMAS);
  assert.strictEqual(known, true);
  assert.strictEqual(stretches.length, 1);
  const [s] = stretches, at = lon => (lon - 6) * 111.195 * Math.cos(45.1 * Math.PI / 180);
  assert.ok(Math.abs(s.from - at(6.02)) < 0.05 && Math.abs(s.to - at(6.08)) < 0.05, `${s.from} ${s.to}`);
  assert.strictEqual(s.short, 'Col de Test, closed Nov to May');
  assert.ok(ROUTE.km[s.i] <= s.from && ROUTE.km[s.j] >= s.to);
  assert.deepStrictEqual(day(JULY).stretches, []);
  await make().along(ROUTE);  // from the file
  assert.strictEqual(asked, 1);
  assert.strictEqual((await make().at([45.1, 6.05], 'ride'))(XMAS), 'closed Nov to May');
  assert.strictEqual((await make().at([45.1, 6.05], 'ride'))(JULY), null);
  assert.strictEqual((await make().at([45.2, 6.05], 'ride'))(XMAS), null);
});

test('an answer without any road in it is a broken server, not open roads', async t => {
  const empty = { elements: [{ type: 'count', id: 0, tags: { total: '0' } }] };
  assert.strictEqual((await setup(t, async () => empty)().along(ROUTE))(XMAS).known, false);
});

test('a slow server: an answer in time, and what comes later serves the next time', async t => {
  let answer;
  const c = setup(t, () => new Promise(done => { answer = () => done(ANSWER); }))();
  assert.strictEqual((await c.along(ROUTE, { within: 20 }))(XMAS).known, false);
  answer();
  assert.strictEqual((await c.along(ROUTE))(XMAS).stretches.length, 1);
});

test('no answer is not "open", and Overpass is then left alone for a while', async t => {
  let asked = 0, clock = 1e12;
  const c = setup(t, async () => { asked++; if (asked < 7) throw new Error('busy'); return ANSWER; }, () => clock)();
  assert.deepStrictEqual((await c.along(ROUTE))(XMAS), { known: false, stretches: [] });
  assert.strictEqual(asked, 6);  // two servers, three times
  await c.along(ROUTE);
  assert.strictEqual(asked, 6);
  clock += 6 * 60e3;
  assert.strictEqual((await c.along(ROUTE))(XMAS).known, true);
});

test('ahead: the tiles around a place, the nearest first, each once; a tile that is here does not wait for a fetch', async t => {
  const boxes = [], pauses = [];
  let hold = null;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-closed-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const getJSON = async (_url, query) => { boxes.push(/bbox:([^\]]+)/.exec(query)[1]); if (hold) await hold; return ANSWER; };
  const make = () => create({ getJSON, dataDir, log: () => {}, spacing: 0, again: 0, sleep: async ms => { pauses.push(ms); } });
  const c = make(), got = await c.ahead([[45.1, 6.05]]);
  assert.strictEqual(got.failed, 0);
  assert.strictEqual(got.fetched, boxes.length);
  assert.ok(boxes.length >= 4 && boxes.length <= 9, String(boxes.length));
  assert.strictEqual(boxes[0], '45,6,45.5,6.5');  // the place's own tile first
  assert.strictEqual(new Set(boxes).size, boxes.length);
  assert.strictEqual(pauses.length, boxes.length - 1);
  assert.deepStrictEqual(await make().ahead([[45.1, 6.05]]), { had: boxes.length, fetched: 0, failed: 0 });
  // while a tile elsewhere is being fetched, the route on a tile that is here is answered at once
  let go;
  hold = new Promise(done => { go = done; });
  const other = make(), far = other.at([50.1, 9.1], 'ride');
  assert.strictEqual((await other.along(ROUTE))(XMAS).stretches.length, 1);
  go();
  await far;
});

test('ahead: stops when Overpass does not answer, and goes on later', async t => {
  let asked = 0, clock = 1e12, busy = true;
  const c = setup(t, async () => { asked++; if (busy) throw new Error('busy'); return ANSWER; }, () => clock)();
  assert.deepStrictEqual(await c.ahead([[45.1, 6.05]]), { had: 0, fetched: 0, failed: 1 });
  assert.strictEqual(asked, 6);  // the first tile only: two servers, three times
  busy = false;
  assert.deepStrictEqual(await c.ahead([[45.1, 6.05]]), { had: 0, fetched: 0, failed: 1 });  // left alone for a while
  assert.strictEqual(asked, 6);
  clock += 6 * 60e3;
  const later = await c.ahead([[45.1, 6.05]]);
  assert.ok(later.fetched >= 4 && !later.failed);
});
