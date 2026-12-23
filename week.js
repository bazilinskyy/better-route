'use strict';
// Which route on which day of a trip, and when to start. Pure: the forecast's best start of each day (starts.js) and
// the closed stretches (closed.js) come in as data. cells() puts the two together for one route; assign() gives each
// day at most one route and each route at most one day.
//
// A route can go on a day when no stretch of it is closed then and its score is at least LOW (a score that is not
// known is never guessed). Of all ways to fill the days, the one with the highest total score wins. Between equal
// totals: more routes, then the higher scores for the routes that have fewer good days (so a narrow window is used),
// then the better routes on the earlier days (their forecast is surer), then the routes named first. All of that is
// added up in whole numbers, and found exactly by going through the days with the set of routes already used.

const LOW = 0.4;          // about a day of steady rain: below this a rest day is better
const MAX_DAYS = 7;
const MAX_ROUTES = 12;    // the search doubles with each
const WHY = 3;

const fail = message => Object.assign(new Error(message), { status: 400 });
const words = (list, most) => (Array.isArray(list) ? list.filter(t => typeof t === 'string' && t).slice(0, most).map(t => t.slice(0, 400)) : []);

// one route's days: list the days asked for, best starts.js's perDay() answer or null when the forecast could not be
// read, closedOn a function of the day -> closed.js's stretches
function cells(list, best, closedOn = () => []) {
  return list.map(day => {
    const stretches = closedOn(day), texts = level => [...new Set(stretches.filter(s => level(s.level)).map(s => s.text))];
    const cell = { day, score: null, why: [], closed: texts(l => l === 'closed'), notes: texts(l => l !== 'closed') };
    if (!best) return { ...cell, why: ['the forecast could not be read'] };
    const b = best.find(x => x.day === day);
    if (!b) return { ...cell, over: true, why: ['too late to start'] };
    return { ...cell, local: b.local, score: b.score, why: b.why };
  });
}

const fits = c => !!c && !c.over && !c.closed.length && c.score !== null && c.score >= LOW;

// a better than b, both [total, routes, narrow, early, order]
function better(a, b) {
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] > b[k];
  return false;
}

// routes: [{ id, name, days: [cells] }], days: ['2026-07-14', ...]
// -> { days: [{ day, id, local, score, why, notes } | { day, id: null, rest }], left: [{ id, why }] }
function assign(routes, days) {
  const table = routes.map(r => days.map(day => r.days.find(c => c.day === day) || null));
  const good = table.map(row => row.filter(fits).length);
  // states after each day: set of routes used -> the best { value, picks } that uses exactly those
  let states = new Map([[0, { value: [0, 0, 0, 0, 0], picks: [] }]]);
  days.forEach((_day, d) => {
    const next = new Map();
    const offer = (set, state) => { const had = next.get(set); if (!had || better(state.value, had.value)) next.set(set, state); };
    for (const [set, { value, picks }] of states) {
      offer(set, { value, picks: [...picks, null] });
      for (let r = 0; r < routes.length; r++) {
        if (set & (1 << r) || !fits(table[r][d])) continue;
        const s = Math.round(table[r][d].score * 100);
        const gain = [s, 1, s * (420 / good[r]), s * (days.length - d), -r];  // 420 divides by 1 to 7
        offer(set | (1 << r), { value: value.map((v, k) => v + gain[k]), picks: [...picks, r] });
      }
    }
    states = next;
  });
  const { picks } = [...states.values()].reduce((a, b) => (better(b.value, a.value) ? b : a));

  const out = days.map((day, d) => {
    const r = picks[d];
    if (r === null) return { day, id: null, rest: rest(routes, table.map(row => row[d])) };
    const c = table[r][d];
    return { day, id: routes[r].id, local: c.local, score: c.score, why: c.why.slice(0, WHY), notes: c.notes };
  });
  const left = routes.map((route, r) => (picks.includes(r) ? null : { id: route.id, why: leftOut(table[r], good[r]) })).filter(Boolean);
  return { days: out, left };
}

// why nothing is planned on a day, from each route's cell of that day
function rest(routes, column) {
  const have = column.map((c, r) => ({ c, name: routes[r].name })).filter(x => x.c);
  if (!have.length) return 'nothing is known about this day';
  if (have.some(x => fits(x.c))) return 'the routes that would fit are on other days';
  if (have.every(x => x.c.over)) return 'too late to start';
  const open = have.filter(x => !x.c.over && !x.c.closed.length);
  if (!open.length) return `closed: ${have.find(x => x.c.closed.length).c.closed[0]}`;
  const scored = open.filter(x => x.c.score !== null), unknown = open.filter(x => x.c.score === null);
  if (!scored.length) return `not known: ${unknown[0].c.why[0] || 'no forecast'}`;
  const best = scored.reduce((a, b) => (b.c.score > a.c.score ? b : a));
  const not = unknown.length ? `; not known for ${unknown.map(x => x.name).join(', ')}` : '';
  return `nothing fits (at best ${best.name}: ${best.c.why.slice(0, 2).join(', ')})${not}`;
}

function leftOut(row, good) {
  if (good) return 'no day left for it';
  const have = row.filter(c => c && !c.over);
  if (!have.length) return 'no day to start it';
  const open = have.filter(c => !c.closed.length);
  if (!open.length) return `closed on every day: ${have[0].closed[0]}`;
  if (open.every(c => c.score === null)) return `not known: ${open[0].why[0] || 'no forecast'}`;
  const not = open.some(c => c.score === null) ? ' of those that are known' : '';
  return `no day${not} is good enough${have.length > open.length ? ', and it is closed on others' : ''}`;
}

// what the page sends: { days: ['...'], routes: [{ id, name, days: [cells] }] }, checked and then assigned
function plan(body) {
  const { days, routes } = body || {};
  const isDay = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d);
  if (!Array.isArray(days) || !days.length || days.length > MAX_DAYS || !days.every(isDay) || new Set(days).size < days.length) throw fail(`days must be 1 to ${MAX_DAYS} days`);
  if (!Array.isArray(routes) || !routes.length || routes.length > MAX_ROUTES) throw fail(`choose 1 to ${MAX_ROUTES} routes`);
  const clean = routes.map(r => {
    if (!r || typeof r.id !== 'string' || !Array.isArray(r.days)) throw fail('a route needs an id and days');
    return { id: r.id, name: String(r.name ?? '').slice(0, 120), days: r.days.slice(0, MAX_DAYS).map(c => {
      if (!c || !isDay(c.day) || !(c.score === null || (Number.isFinite(c.score) && c.score >= 0 && c.score <= 1))) throw fail('a day of a route is not as it should be');
      return { day: c.day, local: String(c.local ?? ''), score: c.score, over: c.over === true, why: words(c.why, 8), closed: words(c.closed, 8), notes: words(c.notes, 8) };
    }) };
  });
  if (new Set(clean.map(r => r.id)).size < clean.length) throw fail('each route once');
  return assign(clean, days);
}

module.exports = { cells, assign, plan, fits, LOW, MAX_DAYS, MAX_ROUTES };
