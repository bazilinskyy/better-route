'use strict';
// The briefing with fakes for everything it asks: made-up places, routes and forecasts, and a clock that is moved.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create, checkSettings, stayFor, windowOf, headline, restOf, words, DEFAULTS } = require('../brief');

const stay = (name, start, end, more = {}) => ({ name, place: `${name} village`, start, end, lat: 46, lon: 7, ...more });

test('the stay: the one you wake up in tomorrow, else the one you arrive at, else none', () => {
  const stays = [stay('Alpha', '2026-07-10', '2026-07-14'), stay('Beta', '2026-07-14', '2026-07-18')];
  assert.strictEqual(stayFor(stays, '2026-07-11').name, 'Alpha');
  assert.strictEqual(stayFor(stays, '2026-07-11').arriving, undefined);
  assert.strictEqual(stayFor(stays, '2026-07-13').name, 'Alpha');  // the morning you leave
  assert.strictEqual(stayFor(stays, '2026-07-14').name, 'Beta');
  const arriving = stayFor(stays, '2026-07-09');
  assert.deepStrictEqual([arriving.name, arriving.arriving], ['Alpha', true]);
  assert.strictEqual(stayFor(stays, '2026-07-18'), null);
  assert.strictEqual(stayFor(stays, '2026-07-01'), null);
  // of two you wake up in, the one that started last
  assert.strictEqual(stayFor([stay('Long', '2026-07-01', '2026-07-30'), stay('Short', '2026-07-12', '2026-07-15')], '2026-07-12').name, 'Short');
  // each stay may have its own day
  assert.strictEqual(stayFor(stays, s => (s.name === 'Alpha' ? '2026-07-18' : '2026-07-14')).name, 'Beta');
});

const at = (time, score) => ({ start: Date.parse(`2026-07-14T${time}:00Z`) / 1000, local: `2026-07-14T${time}`, score, why: ['dry and calm'] });

test('the window: the unbroken run around the best start that is nearly as good', () => {
  const list = [at('08:30', 0.9), at('09:00', 0.86), at('08:00', 0.85), at('10:00', 0.89), at('07:30', 0.84), at('09:30', 0.6), at('07:00', 0.88)];
  const got = windowOf(list);
  assert.strictEqual(got.best.local, '2026-07-14T08:30');
  assert.deepStrictEqual(got.window, { from: '08:00', to: '09:00' });
  assert.deepStrictEqual(windowOf([at('08:00', null), at('08:30', null)]).window, { from: '08:00', to: '08:00' });
  assert.deepStrictEqual(windowOf([at('09:00', 0.5), at('08:00', 0.5)]).window, { from: '09:00', to: '09:00' });  // a gap between them
  assert.strictEqual(windowOf([]), null);
});

const pick = (n, kind, score, more = {}) => ({ n, kind, name: `Route ${n}`, score, weather: kind === 'idea' ? score : undefined, closed: [], sky: ['dry and calm'], ...more });

test('the headline: a saved route that fits beats a new one; closed and poor ones are passed over', () => {
  assert.strictEqual(headline([pick(0, 'saved', 0.6), pick(1, 'saved', 0.7), pick(2, 'idea', 0.95)]), 1);
  assert.strictEqual(headline([pick(0, 'saved', 0.9, { closed: ['Pass: closed'] }), pick(1, 'saved', 0.39), pick(2, 'saved', null), pick(3, 'idea', 0.5, { weather: 0.8 }), pick(4, 'idea', 0.7, { weather: 0.45 })]), 4);
  const bad = [pick(0, 'saved', 0.2, { sky: ['rain most of the day', 'cold', 'windy'] }), pick(1, 'idea', 0.9, { weather: 0.1, sky: ['snow'] })];
  assert.strictEqual(headline(bad), null);
  assert.strictEqual(restOf(bad), 'nothing fits (at best Route 0: rain most of the day, cold)');
  assert.strictEqual(restOf([pick(0, 'saved', 0.9, { closed: ['Pass: closed'] })]), 'closed: Pass: closed');
  assert.strictEqual(restOf([pick(0, 'saved', null, { sky: ['the forecast could not be read'] })]), 'not known: the forecast could not be read');
  assert.match(restOf([]), /no saved route/);
});

test('the words of the notification', () => {
  const p = { n: 0, name: 'Col de Test loop', sport: 'ride', km: 62.4, gain: 1450, hours: 3 + 10 / 60, local: '2026-07-14T08:30', window: { from: '07:30', to: '10:00' }, sky: ['dry', 'light wind'], warnings: [] };
  assert.deepStrictEqual(words({ day: '2026-07-14', headline: 0, picks: [p] }), {
    title: 'Tomorrow: Col de Test loop', body: 'Start 08:30 (07:30 to 10:00 is as good) · ride · 62 km · 1,450 m up · about 3 h 10 · dry, light wind',
    url: './#tomorrow', tag: 'briefing-2026-07-14' });
  const one = words({ day: '2026-07-14', headline: 0, picks: [{ ...p, window: { from: '08:30', to: '08:30' }, warnings: ['Thunderstorms likely'] }] });
  assert.match(one.body, /^Start 08:30 · .* · see the warnings · dry, light wind$/);
  const rest = words({ day: '2026-07-14', headline: null, rest: 'closed: Pass: closed', picks: [] });
  assert.deepStrictEqual([rest.title, rest.body], ['Tomorrow: a rest day', 'Closed: Pass: closed']);
});

test('settings: checked, unknown keys dropped', () => {
  assert.deepStrictEqual(checkSettings({}), DEFAULTS);
  const next = checkSettings({ at: '20:30', extra: 1, sports: { run: { on: true, pace: 5 }, swim: { on: true } } });
  assert.deepStrictEqual(next, { on: true, at: '20:30', sports: { ...DEFAULTS.sports, run: { on: true, hours: 1 } } });
  assert.strictEqual(checkSettings({ on: false }, next).at, '20:30');
  for (const bad of [null, [], { at: '11:59' }, { at: '23:01' }, { at: '7pm' }, { on: 'yes' }, { sports: { ride: { hours: 0.4 } } }, { sports: { ride: { hours: 25 } } }, { sports: { ride: { hours: '3' } } }]) {
    assert.throws(() => checkSettings(bad), e => e.status === 400);
  }
});

// a briefing with a stay around 14 July, one saved route near it and one search that finds one route
function setup(t, more = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-brief-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse('2026-07-13T12:00:00Z') };
  const line = { pts: [[46, 7, 500], [46.05, 7, 900]], km: [0, 5.6], gain: 400, loss: 0, sport: 'ride' };
  const saved = [{ id: 'far', name: 'Far away', ...line, pts: [[50, 7, 0], [50.1, 7, 0]] }, { id: 'a', name: 'Test loop', ...line }];
  const told = [], searches = [];
  const brief = create({
    dataDir: dir, now: () => clock.now, log: () => {},
    cairn: { places: () => [stay('Alpha', '2026-07-10', '2026-07-20')] },
    route: { list: () => saved.map(({ id }) => ({ id })), get: id => saved.find(r => r.id === id) },
    style: { timelineFor: () => () => ({ t: [], breaks: [] }), duration: () => ({ elapsed: 7200 }) },
    wx: {
      along: async () => [{ offset: 7200 }],
      bestStart: async (_r, _t, { from, to }) => [{ start: from + 3600, score: 0.8, why: ['dry and calm'] }, { start: from, score: 0.5, why: [] }, { start: to, score: 0.4, why: [] }]
    },
    suggest: {
      busy: () => false, wait: async () => {},
      start: q => { searches.push(q); return { id: `j${searches.length}` }; },
      view: () => ({ state: 'done', results: [{ n: 0 }] }),
      result: () => ({ n: 0, name: 'New loop', ...line, score: { total: 0.9, why: ['all new to you'] }, route: line })
    },
    notify: async message => { told.push(message); return { sent: 1 }; },
    ...more
  });
  return { brief, clock, told, searches, dir };
}

test('the tick: not before its time, once a day, and told once', async t => {
  const { brief, clock, told, searches, dir } = setup(t);
  clock.now = Date.parse('2026-07-13T16:59:00Z');  // 18:59 at the stay
  await brief.tick();
  assert.deepStrictEqual([told.length, searches.length, fs.existsSync(path.join(dir, 'briefing', '2026-07-14.json'))], [0, 0, false]);
  clock.now = Date.parse('2026-07-13T17:00:00Z');
  await Promise.all([brief.tick(), brief.tick()]);
  await brief.tick();
  assert.deepStrictEqual([told.length, searches.length], [1, 2]);  // ride and trail are on
  assert.strictEqual(told[0].title, 'Tomorrow: Test loop');
  assert.deepStrictEqual(searches[0], { sport: 'ride', start: [46, 7], hours: 3, from: '2026-07-14' });
  const status = await brief.status(), b = status.briefing;
  assert.deepStrictEqual([status.stay.day, status.stay.clock, status.making], ['2026-07-14', '19:00', null]);
  assert.deepStrictEqual([b.day, b.headline, b.rest, b.notified, b.picks.length], ['2026-07-14', 0, null, { sent: 1 }, 3]);
  assert.deepStrictEqual([b.picks[0].local, b.picks[0].window, b.picks[0].hours], ['2026-07-14T07:00', { from: '07:00', to: '07:00' }, 2]);
  assert.ok(b.picks.every(p => !('route' in p)));
  assert.strictEqual(brief.idea('2026-07-14', 1).name, 'New loop');
  assert.strictEqual(brief.idea('2026-07-14', 0), null);
  assert.strictEqual(brief.idea('../settings', 0), null);
});

test('switched off, or no stay: nothing is made; one made by hand early does not stop the evening one', async t => {
  const off = setup(t);
  off.brief.update({ on: false });
  off.clock.now = Date.parse('2026-07-13T18:00:00Z');
  await off.brief.tick();
  assert.strictEqual(off.searches.length, 0);

  const none = setup(t, { cairn: { places: () => [] } });
  none.clock.now = Date.parse('2026-07-13T18:00:00Z');
  await none.brief.tick();
  assert.deepStrictEqual([none.searches.length, (await none.brief.status()).stay], [0, null]);
  await assert.rejects(none.brief.start(), e => e.status === 400);

  const early = setup(t);
  const done = async () => { while ((await early.brief.status()).making) await new Promise(r => setImmediate(r)); };
  assert.strictEqual((await early.brief.start()).making.day, '2026-07-14');
  await assert.rejects(early.brief.start(), e => e.status === 409);
  await done();
  assert.strictEqual(early.told.length, 0);
  await assert.rejects(early.brief.start('2026-07-16'), e => e.status === 400);
  early.clock.now = Date.parse('2026-07-13T17:05:00Z');
  await early.brief.tick();
  assert.strictEqual(early.told.length, 1);
});

test('a search of your own is waited for; after five minutes the sport is skipped, and old files go', async t => {
  let waited = 0;
  const { brief, clock, searches, dir } = setup(t, { sleep: async ms => { waited += ms; }, suggest: { busy: () => true } });
  fs.mkdirSync(path.join(dir, 'briefing'));
  for (const day of ['2026-07-01', '2026-07-10']) fs.writeFileSync(path.join(dir, 'briefing', `${day}.json`), '{}');
  clock.now = Date.parse('2026-07-13T17:00:00Z');
  await brief.tick();
  assert.deepStrictEqual([searches.length, waited], [0, 2 * 5 * 60e3]);
  assert.strictEqual((await brief.status()).briefing.notes.length, 2);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'briefing')).sort(), ['2026-07-10.json', '2026-07-14.json']);
});

test('a new route that was only opened is not one of your saved routes; changed or named, it is', async t => {
  const line = { pts: [[46, 7, 500], [46.05, 7, 900]], km: [0, 5.6], gain: 400, loss: 0, sport: 'ride' };
  const saved = [{ id: 'a', name: 'Test loop', ...line, pts: [[46, 7, 500], [46.02, 7, 600]] }];
  const { brief, clock, dir } = setup(t, { route: { list: () => saved.map(({ id, auto }) => ({ id, auto })), get: id => saved.find(r => r.id === id) } });
  const make = async at => { clock.now = Date.parse(at); await brief.tick(); return (await brief.status()).briefing.picks; };
  const names = picks => picks.filter(p => p.kind === 'saved').map(p => p.name);
  let picks = await make('2026-07-13T17:00:00Z');
  assert.deepStrictEqual(names(picks), ['Test loop']);
  assert.ok(picks.every(p => p.fits === true));

  // opened from the briefing, and saved by the page as it is
  const n = picks.find(p => p.kind === 'idea').n, idea = brief.idea('2026-07-14', n);
  brief.idea('2026-07-14', n);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'briefing', 'opened.json'), 'utf8')).length, 1);
  saved.push({ id: 'b', name: 'Ride 5.6 km', auto: true, ...JSON.parse(JSON.stringify(idea)) });
  saved.push({ id: 'c', name: 'Drawn by you', auto: true, ...line, pts: [[46, 7, 500], [46.01, 7.01, 520], [46.05, 7, 900]] });
  assert.deepStrictEqual(names(await make('2026-07-14T17:00:00Z')), ['Test loop', 'Drawn by you']);

  // given a name, it is yours
  delete saved[1].auto;
  saved[1].name = 'Kept';
  assert.deepStrictEqual(names(await make('2026-07-15T17:00:00Z')).sort(), ['Drawn by you', 'Kept', 'Test loop']);
});

test('a pick that does not fit the day says so', () => {
  const { fits } = require('../brief');
  assert.strictEqual(fits(pick(0, 'saved', 0.6)), true);
  assert.strictEqual(fits(pick(0, 'saved', 0.39)), false);
  assert.strictEqual(fits(pick(0, 'saved', 0.9, { closed: ['Pass: closed'] })), false);
  assert.strictEqual(fits(pick(0, 'saved', null)), false);
  assert.strictEqual(fits(pick(0, 'idea', 0.9, { weather: 0.1 })), false);
});
