'use strict';
// The evening-before briefing: on each evening of a trip, tomorrow's best route and when to start it, kept for the
// Tomorrow tab and told in a few words to notify(). A trip is when cairn knows a stay: the one you wake up in on the day
// (of several the one that started last), else the one you arrive at that day. Days and times are those where the stay
// is. tick() is called every few minutes: at the time of the settings or later it makes the briefing for tomorrow, once.
//
// A briefing looks at your saved routes that start near the stay (the named ones first), each with its best start, the
// window of starts that are about as good, its closed stretches and its snow and storm warnings, and at new routes from
// the stay (suggest.js, one search per sport that is on). The headline is the saved route that fits (nothing closed,
// score at least week.js's LOW) with the highest score, else the new route with the highest total whose weather is good
// enough, else none, and it says why. What cannot be read is said to be not known, never guessed. Each pick says whether
// it fits the day (fits), so that the page does not call the start of a poor one good.
//
// A new route that is opened is saved by the page as an automatic route. As long as it is as it was suggested it is
// not one of "your saved routes" for a later briefing: the search may suggest it again as what it is, a new route. Which
// ones were opened is kept in opened.json; change the route, or give it a name, and it is yours.
//
// Making one takes minutes, one at a time; suggest.js runs one search at a time too, so a search of your own is waited
// for, and one started meanwhile stops the briefing's. The settings and the briefings of the last week are JSON files in
// <dataDir>/briefing/.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const starts = require('./starts');
const week = require('./week');
const { metres } = require('./route');
const { HOURS } = require('./suggest');

const SPORTS = ['ride', 'run', 'trail'];  // the order of the searches
const DEFAULTS = { on: true, at: '19:00', sports: { ride: { on: true, hours: 3 }, run: { on: false, hours: 1 }, trail: { on: true, hours: 2 } } };
const AT = ['12:00', '23:00'];       // the time of the briefing is between these
const FEW = 6;                       // of the stays cairn gives, the first ones are looked at
const OFFSET_MS = 6 * 36e5;          // the offset from UTC at a stay is asked again after this
const NEAR_M = 30e3;                 // a saved route belongs to a stay when it starts this close
const ROUTES = 8;                    // saved routes looked at, at most
const IDEAS = 2;                     // new routes kept of each search
const WINDOW = 0.05;                 // a start whose score is this close to the best one's is about as good
const CLOSED_MS = 25e3;              // closed roads are waited for this long, as in the Week tab
const BUSY_EVERY_MS = 10e3, BUSY_MS = 5 * 60e3;  // a search of yours is waited for: how often asked, and how long
const KEEP_DAYS = 7;
const OPENED = 300;                  // new routes opened from a briefing that are remembered

const fail = (status, message) => Object.assign(new Error(message), { status });
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const sportWord = s => (s === 'trail' ? 'trail run' : s);

// the settings with what `input` changes, checked; unknown keys are dropped
function checkSettings(input, old = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'the settings must be an object');
  const flag = (v, was, name) => {
    if (v === undefined) return was;
    if (typeof v !== 'boolean') throw fail(400, `${name} must be true or false`);
    return v;
  };
  const at = input.at === undefined ? old.at : input.at;
  if (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at) || at < AT[0] || at > AT[1]) throw fail(400, `at must be a time from ${AT[0]} to ${AT[1]}`);
  const sports = {};
  for (const sport of SPORTS) {
    const was = old.sports[sport], v = (input.sports && input.sports[sport]) || {};
    const hours = v.hours === undefined ? was.hours : v.hours;
    if (!Number.isFinite(hours) || hours < HOURS[0] || hours > HOURS[1]) throw fail(400, `${sport}: hours must be between ${HOURS[0]} and ${HOURS[1]}`);
    sports[sport] = { on: flag(v.on, was.on, `${sport}: on`), hours };
  }
  return { on: flag(input.on, old.on, 'on'), at, sports };
}

// the stay of the day after `today`: the one you wake up in then, else the one you arrive at (marked arriving), else
// null. today: a day, or a function that gives each stay's own
function stayFor(stays, today) {
  const on = typeof today === 'function' ? today : () => today;
  const waking = stays.filter(s => s.start <= on(s) && s.end >= addDays(on(s), 1)).sort((a, b) => a.start.localeCompare(b.start));
  if (waking.length) return waking[waking.length - 1];
  const next = stays.find(s => s.start === addDays(on(s), 1));
  return next ? { ...next, arriving: true } : null;
}

// list: starts.js's startsOn(), best first -> { best, window: { from, to } }: the unbroken run of start times around
// the best one that score nearly as well; null without any start
function windowOf(list, near = WINDOW) {
  const best = list[0];
  if (!best) return null;
  const byTime = [...list].sort((a, b) => a.start - b.start), good = s => best.score !== null && s.score !== null && s.score >= best.score - near - 1e-9;
  let i = byTime.indexOf(best), j = i;
  while (i > 0 && byTime[i].start - byTime[i - 1].start === starts.STEP * 60 && good(byTime[i - 1])) i--;
  while (j < byTime.length - 1 && byTime[j + 1].start - byTime[j].start === starts.STEP * 60 && good(byTime[j + 1])) j++;
  return { best, window: { from: byTime[i].local.slice(11), to: byTime[j].local.slice(11) } };
}

const weatherOf = p => (p.kind === 'saved' ? p.score : p.weather);
// does the pick fit the day: nothing closed on it, and weather good enough
const fits = p => !p.closed.length && weatherOf(p) !== null && weatherOf(p) >= week.LOW;
// a route by its line: the same for a new route as it was suggested and for its copy saved from the page
const markOf = r => crypto.createHash('sha1').update(JSON.stringify([r.sport, r.pts.length, r.pts[0], r.pts[r.pts.length >> 1], r.pts[r.pts.length - 1]])).digest('hex');

// the pick to put at the top: its n, or null
function headline(picks) {
  const top = kind => picks.filter(p => p.kind === kind && fits(p)).sort((a, b) => b.score - a.score)[0];
  const best = top('saved') || top('idea');
  return best ? best.n : null;
}

// why there is no headline
function restOf(picks) {
  if (!picks.length) return 'no saved route starts near the stay, and no new one was found';
  const open = picks.filter(p => !p.closed.length);
  if (!open.length) return `closed: ${picks[0].closed[0]}`;
  const scored = open.filter(p => weatherOf(p) !== null);
  if (!scored.length) return `not known: ${open[0].sky[0] || 'no forecast'}`;
  const best = scored.reduce((a, b) => (weatherOf(b) > weatherOf(a) ? b : a));
  return `nothing fits (at best ${best.name}: ${best.sky.slice(0, 2).join(', ')})`;
}

const duration = hours => { const m = Math.round(hours * 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };

// the briefing in the few words of a notification
function words(briefing) {
  const p = briefing.picks.find(x => x.n === briefing.headline), tail = { url: './#tomorrow', tag: `briefing-${briefing.day}` };
  if (!p) {
    const why = briefing.rest || 'nothing to suggest';
    return { title: 'Tomorrow: a rest day', body: `${why[0].toUpperCase()}${why.slice(1)}`.slice(0, 180), ...tail };
  }
  const time = p.local.slice(11), { from, to } = p.window;
  const body = [`Start ${time}${from !== to ? ` (${from} to ${to} is as good)` : ''}`, sportWord(p.sport), `${Math.round(p.km)} km`,
    `${Math.round(p.gain).toLocaleString('en-US')} m up`, `about ${duration(p.hours)}`].join(' · ');
  const more = [p.warnings.length ? 'see the warnings' : '', p.sky.slice(0, 2).join(', ')].filter(Boolean).join(' · ');
  return { title: `Tomorrow: ${p.name}`, body: more ? `${body} · ${more}` : body, ...tail };
}

function create({ cairn, route, style, wx, suggest, closed = null, dataDir, notify = async () => ({ sent: 0 }), now = () => Date.now(), log = console.log,
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const dir = path.join(dataDir, 'briefing'), settingsFile = path.join(dir, 'settings.json'), openedFile = path.join(dir, 'opened.json');
  const when = starts.create({ wx, style, now });
  const offsets = new Map();  // 'lat,lon' -> { offset, at }
  let job = null;             // { day, step, search } while a briefing is being made

  // --- files ---

  const readJSON = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
  function writeJSON(file, value) {  // whole or not at all
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  }
  const fileOf = day => path.join(dir, `${day}.json`);
  const read = day => (starts.isDay(day) ? readJSON(fileOf(day)) : null);
  const kept = () => {  // the days that have a briefing
    try { return fs.readdirSync(dir).map(f => /^(\d{4}-\d\d-\d\d)\.json$/.exec(f)).filter(Boolean).map(m => m[1]); } catch (_) { return []; }
  };
  const opened = () => { const list = readJSON(openedFile); return Array.isArray(list) ? list.filter(m => typeof m === 'string') : []; };

  function settings() {
    try { return checkSettings(readJSON(settingsFile) || {}); } catch (e) { log(`[brief] settings: ${e.message}`); return checkSettings({}); }
  }
  function update(input) {
    const next = checkSettings(input, settings());
    writeJSON(settingsFile, next);
    return next;
  }

  // --- where and when ---

  async function offsetAt(stay) {
    const key = `${stay.lat},${stay.lon}`, had = offsets.get(key);
    if (had && now() - had.at < OFFSET_MS) return had.offset;
    const p = [stay.lat, stay.lon, null], offset = await when.offsetOf({ sport: 'ride', pts: [p, p], km: [0, 0] });
    offsets.set(key, { offset, at: now() });
    return offset;
  }

  // the first stays cairn knows that can matter today or tomorrow, each with its own offset and day
  async function around() {
    const t = now() / 1000;
    const list = cairn.places(starts.dayOf(t - 86400, 0)).slice(0, FEW).filter(s => s.start <= starts.dayOf(t + 2 * 86400, 0));
    return Promise.all(list.map(async s => { const offset = await offsetAt(s); return { ...s, offset, today: starts.dayOf(now() / 1000, offset) }; }));
  }

  // the stay of a day that is today or tomorrow there (day left out: tomorrow) -> { stay, day }, or null
  async function find(day) {
    const list = await around();
    const stay = day === undefined ? stayFor(list, s => s.today)
      : stayFor(list.filter(s => day === s.today || day === addDays(s.today, 1)), () => addDays(day, -1));
    return stay && { stay, day: day === undefined ? addDays(stay.today, 1) : day };
  }

  // --- making one ---

  const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

  // the best start of a route on the day and the window around it; why it cannot be had is in sky
  async function timing(r, day, offset) {
    try {
      const found = windowOf(await when.startsOn(r, day, offset));
      if (!found) return { local: null, window: null, score: null, sky: ['too late to start'], over: true };
      return { local: found.best.local, start: found.best.start, window: found.window, score: found.best.score, sky: found.best.why.slice(0, 3) };
    } catch (e) {
      log(`[brief] forecast: ${e.message}`);
      return { local: null, window: null, score: null, sky: ['the forecast could not be read'] };
    }
  }

  async function warningsOf(r, start) {
    if (!wx.hazards || start === undefined) return [];
    try { return (await wx.hazards(r, style.timelineFor(r), start)).warnings.map(w => w.text); } catch (e) {
      log(`[brief] warnings: ${e.message}`);
      return ['Whether there is snow or a thunderstorm is not known.'];
    }
  }

  const facts = r => ({ km: round(r.km[r.km.length - 1], 1), gain: r.gain, hours: round(style.duration(r).elapsed / 3600, 2) });

  function nearby(stay) {
    const list = route.list().sort((a, b) => Boolean(a.auto) - Boolean(b.auto)), out = [], ideas = new Set(opened());
    for (const { id } of list) {
      const r = route.get(id);
      if (r && r.auto && ideas.has(markOf(r))) continue;  // a new route that was only opened: not yet one of yours
      if (r && metres(r.pts[0], [stay.lat, stay.lon]) <= NEAR_M) out.push(r);
      if (out.length === ROUTES) break;
    }
    return out;
  }

  async function saved(r, day, offset) {
    const { score, local, start, window, sky, over } = await timing(r, day, offset);
    let shut = null;
    if (closed) try { shut = (await closed.along(r, { within: CLOSED_MS }))(day); } catch (e) { log(`[brief] closed roads: ${e.message}`); }
    const best = local ? [{ day, local, score, why: sky }] : over ? [] : null;
    const cell = week.cells([day], best, () => (shut ? shut.stretches : []))[0];
    const known = shut ? shut.known : false;
    const notes = [...cell.notes, ...(known === true ? [] : [known === 'part' ? 'Closed roads are known for a part of this route only.' : 'Closed roads are not known: check them yourself.'])];
    return {
      kind: 'saved', id: r.id, name: r.name, sport: r.sport, ...facts(r), local, window, score, why: sky, sky, closed: cell.closed, notes,
      warnings: week.fits(cell) ? await warningsOf(r, start) : []
    };
  }

  // wait for a search that is not ours to end; false when it goes on too long
  async function free() {
    for (let waited = 0; suggest.busy(); waited += BUSY_EVERY_MS) {
      if (waited >= BUSY_MS) return false;
      await sleep(BUSY_EVERY_MS);
    }
    return true;
  }

  // the best new routes of one sport from the stay
  async function ideas(sport, hours, stay, day, notes) {
    const what = `${sportWord(sport)} ideas`;
    job.step = `New ${sportWord(sport)} routes`;
    job.search = null;
    if (!(await free())) { notes.push(`No new ${what}: another search was running.`); return []; }
    const { id } = suggest.start({ sport, start: [stay.lat, stay.lon], hours, from: day });
    job.search = id;
    await suggest.wait(id);
    job.search = null;
    const view = suggest.view(id);
    if (!view) { notes.push(`No new ${what}: the search was lost.`); return []; }
    if (view.state === 'stopped') notes.push(`The search for ${what} was stopped by one of your own: it may have missed some.`);
    if (view.state === 'failed') notes.push(`No new ${what}: ${view.error}`);
    // taken at once: a later search may push this one out
    const found = view.results.slice(0, IDEAS).map(f => suggest.result(id, f.n)).filter(Boolean);
    const out = [];
    for (const { route: _r, ...whole } of found) {
      const { local, start, window, score, sky } = await timing(whole, day, stay.offset);
      out.push({
        kind: 'idea', name: whole.name, sport, ...facts(whole), local, window, score: whole.score.total, weather: score, why: whole.score.why, sky,
        closed: [], notes: [], warnings: await warningsOf(whole, start), route: whole
      });
    }
    return out;
  }

  async function make(day, stay) {
    const { sports } = settings(), notes = [];
    if (stay.arriving) notes.push('You arrive that day: the start window does not know when you get there.');
    const mine = [], near = nearby(stay);
    for (const [i, r] of near.entries()) {
      job.step = `Saved route ${i + 1} of ${near.length}`;
      try { mine.push(await saved(r, day, stay.offset)); } catch (e) { log(`[brief] route: ${e.message}`); notes.push(`${r.name} could not be looked at.`); }
    }
    mine.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const fresh = [];
    for (const sport of SPORTS.filter(s => sports[s].on)) {
      try { fresh.push(...await ideas(sport, sports[sport].hours, stay, day, notes)); } catch (e) {
        log(`[brief] ${sport}: ${e.message}`);
        notes.push(`No new ${sportWord(sport)} ideas: ${e.status ? e.message : 'something went wrong'}.`);
      }
    }
    const picks = [...mine, ...fresh].map((p, n) => ({ n, ...p, fits: fits(p) })), top = headline(picks);
    const briefing = {
      day, made: new Date(now()).toISOString(), stay: { name: stay.name, place: stay.place, lat: stay.lat, lon: stay.lon, arriving: !!stay.arriving },
      offset: stay.offset, headline: top, rest: top === null ? restOf(picks) : null, notes, picks
    };
    writeJSON(fileOf(day), briefing);
    for (const old of kept()) if (old < addDays(day, -KEEP_DAYS)) fs.rmSync(fileOf(old), { force: true });
    return briefing;
  }

  // one at a time: the caller has seen that job is free
  function begin(day, stay) {
    job = { day, step: 'Starting', search: null };
    return make(day, stay).finally(() => { job = null; });
  }

  const making = () => {
    if (!job) return null;
    const search = job.search && suggest.view(job.search);
    return { day: job.day, step: search && search.step ? `${job.step}: ${search.step}` : job.step };
  };

  // make the briefing of today or tomorrow (left out) now, without notify; answers at once
  async function start(day) {
    if (day !== undefined && !starts.isDay(day)) throw fail(400, 'day must be a day (YYYY-MM-DD)');
    const busy = () => { if (job) throw fail(409, 'a briefing is being made'); };
    busy();
    const found = await find(day);
    if (!found) throw fail(400, 'cairn knows no stay for that day (today or tomorrow)');
    busy();
    begin(found.day, found.stay).catch(e => log(`[brief] ${e.message}`));
    return { making: making() };
  }

  async function tick() {
    try {
      const { on, at } = settings();
      if (!on || job) return;
      const found = await find();
      if (!found || job) return;
      const { stay, day } = found, due = starts.epoch(`${stay.today}T${at}`, stay.offset);
      if (now() / 1000 < due) return;
      // one the tick made, or one asked for since the time: enough. One asked for earlier in the day is made anew
      const had = read(day);
      if (had && (had.auto || Date.parse(had.made) / 1000 >= due)) return;
      const briefing = { ...await begin(day, stay), auto: true };
      writeJSON(fileOf(day), briefing);
      const notified = await notify(words(briefing));
      const still = read(day);
      if (still && still.made === briefing.made) writeJSON(fileOf(day), { ...still, notified });
    } catch (e) { log(`[brief] ${e.message}`); }
  }

  // for the page: the newest made of the briefings of today and later, without the routes themselves
  function latest() {
    const list = kept().map(read).filter(b => b && b.made && Array.isArray(b.picks) && b.day >= starts.dayOf(now() / 1000, b.offset || 0)).sort((a, b) => b.made.localeCompare(a.made));
    return list.length ? { ...list[0], picks: list[0].picks.map(({ route: _r, ...p }) => p) } : null;
  }

  async function status() {
    const found = await find();
    const stay = found && {
      name: found.stay.name, place: found.stay.place, arriving: !!found.stay.arriving, day: found.day, clock: starts.clock(now() / 1000, found.stay.offset)
    };
    return { settings: settings(), stay, making: making(), briefing: latest() };
  }

  // an idea's whole route, as the page loads one, or null; remembered as opened (see the top)
  function idea(day, n) {
    const b = read(day), p = b && b.picks.find(x => x.n === n);
    if (!p || !p.route) return null;
    try {
      const mark = markOf(p.route), list = opened();
      if (!list.includes(mark)) writeJSON(openedFile, [...list, mark].slice(-OPENED));
    } catch (e) { log(`[brief] opened: ${e.message}`); }
    return p.route;
  }

  return { tick, start, status, settings, update, idea };
}

module.exports = { create, checkSettings, stayFor, windowOf, headline, restOf, words, fits, DEFAULTS };
