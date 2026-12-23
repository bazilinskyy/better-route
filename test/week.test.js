'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { cells, assign, plan, MAX_ROUTES } = require('../week');

const DAYS = ['2026-07-13', '2026-07-14', '2026-07-15'];
// scores per day: a number, null (not known) or 'x' (closed)
const route = (id, scores) => ({ id, name: id.toUpperCase(), days: scores.map((s, i) => ({
  day: DAYS[i], local: `${DAYS[i]}T08:00`, score: s === 'x' ? 0.9 : s, why: [s === null ? 'no forecast that far ahead' : s < 0.4 ? 'rain all day' : 'dry and calm'],
  closed: s === 'x' ? ['Pass: closed'] : [], notes: [] })) });
const picks = (routes, days = DAYS) => assign(routes, days).days.map(d => d.id);

test('the highest total wins, not the best day first', () => {
  assert.deepStrictEqual(picks([route('a', [0.9, 0.8]), route('b', [0.85, 0.4])], DAYS.slice(0, 2)), ['b', 'a']);
});

test('a narrow window gets its day, also between equal totals', () => {
  assert.deepStrictEqual(picks([route('wide', [0.9, 0.9, 0.9]), route('narrow', [0.1, 0.9, 0.1])]), ['wide', 'narrow', null]);
  // both fill the days with the same total: the one with fewer good days gets the higher score
  assert.deepStrictEqual(picks([route('wide', [0.8, 0.6, 0.5]), route('narrow', [0.7, 0.5, 0.1])]), ['narrow', 'wide', null]);
  assert.deepStrictEqual(picks([route('wide', [0.9, 0.9]), route('narrow', [0.9, 0.1])], DAYS.slice(0, 2)), ['narrow', 'wide']);
});

test('ties: the earlier day, then the route named first', () => {
  assert.deepStrictEqual(picks([route('a', [0.7, 0.7, 0.7])]), ['a', null, null]);
  assert.deepStrictEqual(picks([route('a', [0.7]), route('b', [0.7])], DAYS.slice(0, 1)), ['a']);
  assert.deepStrictEqual(picks([route('b', [0.7]), route('a', [0.7])], DAYS.slice(0, 1)), ['b']);
});

test('more routes than days: the best are done, the others are told why', () => {
  const { days, left } = assign([route('a', [0.5, 0.5]), route('b', [0.9, 0.9]), route('c', [0.8, 0.8])], DAYS.slice(0, 2));
  assert.deepStrictEqual(days.map(d => d.id), ['b', 'c']);
  assert.deepStrictEqual(left, [{ id: 'a', why: 'no day left for it' }]);
});

test('more days than routes: rest days say the fitting routes are elsewhere', () => {
  const { days, left } = assign([route('a', [0.5, 0.9, 0.6])], DAYS);
  assert.deepStrictEqual(days.map(d => d.id), [null, 'a', null]);
  assert.strictEqual(days[0].rest, 'the routes that would fit are on other days');
  assert.deepStrictEqual(days[1], { day: DAYS[1], id: 'a', local: `${DAYS[1]}T08:00`, score: 0.9, why: ['dry and calm'], notes: [] });
  assert.deepStrictEqual(left, []);
});

test('a closed day is never used, however good its score', () => {
  const { days, left } = assign([route('a', ['x', 0.5, 'x']), route('b', ['x', 'x', 'x'])], DAYS);
  assert.deepStrictEqual(days.map(d => d.id), [null, 'a', null]);
  assert.strictEqual(days[0].rest, 'closed: Pass: closed');
  assert.deepStrictEqual(left, [{ id: 'b', why: 'closed on every day: Pass: closed' }]);
});

test('all bad: rest days with the reason, and nothing is guessed', () => {
  const bad = assign([route('a', [0.1, 0.39, null])], DAYS);
  assert.deepStrictEqual(bad.days.map(d => d.id), [null, null, null]);
  assert.strictEqual(bad.days[0].rest, 'nothing fits (at best A: rain all day)');
  assert.strictEqual(bad.days[2].rest, 'not known: no forecast that far ahead');
  assert.deepStrictEqual(bad.left, [{ id: 'a', why: 'no day of those that are known is good enough' }]);
  const some = assign([route('a', [0.2]), route('b', [null])], DAYS.slice(0, 1));
  assert.strictEqual(some.days[0].rest, 'nothing fits (at best A: rain all day); not known for B');
});

test('the most routes and days are searched in full', () => {
  const days = Array.from({ length: 7 }, (_, i) => `2026-07-${13 + i}`);
  const many = Array.from({ length: MAX_ROUTES }, (_, r) => ({ id: `r${r}`, name: `r${r}`, days: days.map(day => ({ day, score: 0.5 + r / 100, why: [], closed: [], notes: [] })) }));
  assert.deepStrictEqual(assign(many, days).days.map(d => d.id).sort(), ['r10', 'r11', 'r5', 'r6', 'r7', 'r8', 'r9']);
});

test('cells: best starts and closures of a route, and what is not known', () => {
  const best = [{ day: DAYS[1], local: `${DAYS[1]}T09:00`, score: 0.8, why: ['dry and calm'] }];
  const stretch = (level, text) => ({ level, text });
  const [over, open] = cells(DAYS.slice(0, 2), best, day => (day === DAYS[1] ? [stretch('closed', 'A: closed'), stretch('closed', 'A: closed'), stretch('hours', 'B: at night')] : []));
  assert.deepStrictEqual(over, { day: DAYS[0], score: null, why: ['too late to start'], closed: [], notes: [], over: true });
  assert.deepStrictEqual([open.score, open.local, open.closed, open.notes], [0.8, `${DAYS[1]}T09:00`, ['A: closed'], ['B: at night']]);
  const [unread] = cells(DAYS.slice(0, 1), null);
  assert.deepStrictEqual([unread.score, unread.why], [null, ['the forecast could not be read']]);
});

test('what the page sends is checked', () => {
  const ok = { days: DAYS, routes: [route('a', [0.5, 0.6, 0.7])] };
  assert.deepStrictEqual(plan(ok).days.map(d => d.id), [null, null, 'a']);
  for (const bad of [null, {}, { ...ok, days: [] }, { ...ok, days: [DAYS[0], DAYS[0]] }, { ...ok, routes: [] }, { ...ok, routes: [ok.routes[0], ok.routes[0]] },
    { ...ok, routes: [{ id: 'a', days: [{ day: DAYS[0], score: 7 }] }] }, { ...ok, routes: [null] }]) {
    assert.throws(() => plan(bad), e => e.status === 400);
  }
});
