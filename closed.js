'use strict';
// Which stretches of a route are closed on a day: the seasonal closures that OpenStreetMap knows, from the public
// Overpass server, as popular.js asks it: by tiles of TILE degrees, each kept for a month in dataDir/cache/closed/, one
// request at a time. When Overpass does not answer, the answer says so (known: false or 'part'), never "open".
// A tile that is here is given at once, whatever else is being fetched. ahead() fetches the tiles around the places
// you will be at soon, before a route there asks for them.
//
// What mappers really write (looked up in December 2026 on fifteen passes of the Alps and Norway, and in taginfo):
//   - most passes: access:conditional=no @ (Nov-May), on every way of the road. Also with days (Oct 20-May 31), without
//     brackets (no @ Oct-May), in small letters, days first (22 Oct - 15 Jun), by weeks (week 48-18) or with years, and
//     several rules in one (Nov-Apr; May 19:30-06:00; ...): the Grossglockner road is shut in winter and at night;
//   - motor_vehicle:conditional and vehicle:conditional on some (Sognefjell, forest and military roads);
//   - access:winter=no, seasonal=yes, snowplowing=no beside them or alone, without dates;
//   - "discouraged @ (Dec-May)" where a sign advises against it. mountain_pass nodes carry a name, never a closure.
// What is made of it:
//   - 'closed': a rule with dates that covers the day and holds for you (access, vehicle and bicycle by bike; access and
//     foot on foot), or access:winter=no from December to March. A road shut to motor vehicles over the winter is
//     closed for a bike too, as nobody clears it, and the reason says so. A plain bicycle=yes does not open it.
//   - 'maybe': the same road on foot when only vehicles are shut out or foot=yes; up to EDGE_DAYS before or after a
//     winter closure (passes open and shut with the snow, the tags hold the usual dates); snowplowing=no and
//     seasonal=yes in winter, when no rule gives dates; discouraged; "no @ snow".
//   - 'hours': closed at some hours or weekdays only. Told as it is tagged, not worked out.
//   - nothing: conditions on weight, length, permits, deliveries, and closures to cars in summer.
// These are the usual dates: this is not the state of the road today, and an untagged road may be shut as well.

const fs = require('fs');
const path = require('path');

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const KEEP_MS = 30 * 86400e3;
const SPACING_MS = 1100, AGAIN_MS = 5000, TURNS = 3;
const REST_MS = 5 * 60e3;       // after a failure Overpass is left alone for this long
const TILE = 0.5;               // degrees
const MAX_TILES = 16;           // of one route; what lies beyond is not known
const AHEAD_KM = 28;            // the tiles this far around a place are fetched ahead
const AHEAD_MS = 20000;         // between them: nobody waits for those, and Overpass refuses who asks faster
const NEAR_M = 15;              // a route this near a way, in its direction, runs on it
const CELL = 0.001;
const STEP_M = 25;
const JOIN_KM = 0.3;            // a gap in a closed stretch up to this is a bridge or tunnel without the tag
const LEAST_KM = 0.15;          // shorter ones are a crossing or a road beside it
const PASS_M = 150;             // a pass this near a closed stretch gives it its name
const EDGE_DAYS = 21;

const KEYS = ['access', 'vehicle', 'motor_vehicle', 'bicycle', 'foot'];
const KEPT = [...KEYS.flatMap(k => [k, `${k}:conditional`, `${k}:winter`]), 'seasonal', 'snowplowing', 'winter_service', 'name', 'ref'];
const NOT_ROADS = /^(construction|proposed|razed|abandoned|platform|motorway|motorway_link)$/;

// --- the rules ---

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NAMES = MONTHS.map(m => m[0].toUpperCase() + m.slice(1));
const LAST = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH = '(jan|feb|m[aä]r|apr|ma[iy]|jun|jul|aug|sep|o[ck]t|nov|de[cz])[a-z]*\\.?';
const DATE = `(?:(\\d{4})\\s+)?(?:(\\d{1,2})\\.?\\s*)?${MONTH}(?:\\s*(\\d{4})(?!\\d)|\\s*(\\d{1,2})(?![\\d:]))?`;
const RANGE = new RegExp(`(?<![a-z\\d:])${DATE}(?:\\s*[-–]\\s*(?:${DATE}|(\\d{1,2})(?![\\d:])))?`, 'g');
const LIST = new RegExp(`,(?=\\s*(?:\\d{1,2}\\s+)?(?:jan|feb|m[aä]r|apr|ma[iy]|jun|jul|aug|sep|o[ck]t|nov|de[cz]))`, 'i');  // a comma before a date
const monthOf = s => MONTHS.indexOf(s.replace('ä', 'a').replace('mai', 'may').replace('okt', 'oct').replace('dez', 'dec'));

// 'nov-apr', 'oct 20-may 31', ... -> { spans: [{ from: [y|null, m, d], to }], timed, snow, winter } or null when it is about something else
function condition(text) {
  let s = text.toLowerCase().replace(/[()]/g, ' ').replace(/\band\b/g, ' ');
  if (/[<>=!]/.test(s)) return null;
  if (/\bsnow\b/.test(s)) return { spans: [], timed: false, snow: true };
  const winter = /\bwinter\b/.test(s), spans = [];
  s = s.replace(/\bwinter\b/, ' ').replace(/\b0?0:00\s*-\s*24:00\b/g, ' ').replace(/\bmo\s*-\s*su\b/g, ' ');
  s = s.replace(/\bweeks?\s*(\d{1,2})\s*-\s*(\d{1,2})/g, (_, a, b) => {
    const day = n => { const d = new Date(Date.UTC(2023, 0, Math.min(365, n))); return [null, d.getUTCMonth(), d.getUTCDate()]; };
    spans.push({ from: day((a - 1) * 7 + 2), to: day(b * 7 + 1) });
    return ' ';
  });
  s = s.replace(RANGE, (_, y1, a1, m1, z1, b1, y2, a2, m2, z2, b2, only) => {
    const m = monthOf(m1), from = [+(y1 || z1) || null, m, +(a1 || b1) || 1];
    const to = m2 ? [+(y2 || z2) || null, monthOf(m2), +(a2 || b2) || LAST[monthOf(m2)]] : only ? [from[0], m, +only] : [from[0], m, +(a1 || b1) || LAST[m]];
    if (to[0] && !from[0]) from[0] = to[0] - (m > to[1] ? 1 : 0);
    if (from[0] && !to[0]) to[0] = from[0] + (to[1] < m ? 1 : 0);
    spans.push({ from, to });
    return ' ';
  });
  const timed = /\d:\d\d|\b(mo|tu|we|th|fr|sa|su|ph|sh)\b|sunset|sunrise|dawn|dusk/.test(s);
  s = s.replace(/\b(mo|tu|we|th|fr|sa|su|ph|sh|off|day|days|sunset|sunrise|dawn|dusk)\b/g, ' ');
  if (/[a-zäöüß]{2}/.test(s) || !(winter || spans.length || timed)) return null;
  return { spans, timed, winter };
}

// the value of a :conditional key -> [{ value, spans, timed, snow, winter, text }]; what is about something else left out
function rules(value) {
  const out = [];
  let what = null, depth = 0, part = '';
  const parts = [];
  for (const c of String(value)) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ';' && depth <= 0) { parts.push(part); part = ''; } else part += c;
  }
  parts.push(part);
  for (const p of parts) {
    const at = p.indexOf('@');
    if (at >= 0) what = p.slice(0, at).trim().toLowerCase();
    if (!what) continue;
    for (const text of p.slice(at + 1).trim().replace(/^\((.*)\)$/s, '$1').split(';')) {
      // "Oct-Mar 18:00-08:00, Apr-Sep 21:00-07:00": each its own; hours at the end hold for all before them
      const pieces = text.split(LIST).map(condition);
      if (pieces.some(c => !c)) continue;
      const timed = pieces.some(c => c.timed);
      for (const c of pieces) out.push({ value: what, ...c, timed, text: text.trim() });
    }
  }
  return out;
}

const number = ([, m, d]) => m * 31 + d;
const inSpan = (day, { from, to }) => {
  const y = day[0], n = number(day);
  if (from[0]) return y * 400 + n >= from[0] * 400 + number(from) && y * 400 + n <= to[0] * 400 + number(to);
  const a = number(from), b = number(to);
  return a <= b ? n >= a && n <= b : n >= a || n <= b;
};
const parse = day => { const [y, m, d] = day.split('-').map(Number); return [y, m - 1, d]; };
const shift = (day, n) => parse(new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10));

// two spans that meet at the turn of the year are one: Jan-Apr and Nov-Dec
function joined(spans) {
  const end = spans.find(s => !s.from[0] && s.to[1] === 11 && s.to[2] === 31), begin = spans.find(s => !s.from[0] && s.from[1] === 0 && s.from[2] === 1);
  if (!end || !begin || end === begin) return spans;
  return [...spans.filter(s => s !== end && s !== begin), { from: end.from, to: begin.to }];
}
function words({ from, to }) {
  const whole = from[2] === 1 && to[2] >= (to[1] === 1 ? 28 : LAST[to[1]]);
  const say = ([, m, d]) => (whole ? NAMES[m] : `${d} ${NAMES[m]}`), a = say(from), b = say(to);
  return `${a}${from[0] && from[0] !== to[0] ? ` ${from[0]}` : ''}${a === b && from[0] === to[0] ? '' : ` to ${b}`}${to[0] ? ` ${to[0]}` : ''}`;
}

// What a way's tags say for a day: null, or { level: 'closed' | 'maybe' | 'hours', kind, when }. group: ride or foot
function verdict(tags, day, group, south = false) {
  const today = parse(day), month = today[1], midwinter = [2023, south ? 6 : 0, 15];
  const deep = (south ? [5, 6, 7, 8] : [11, 0, 1, 2]).includes(month), cold = deep || (south ? [4, 9, 10] : [10, 3, 4]).includes(month);
  const ride = group === 'ride', shut = v => v === 'no' || v === 'closed';
  const found = [];
  let dated = false;
  const say = (level, kind, when = '') => found.push({ level, kind, when });

  // yours, the most specific first: the first of them with something to say for the day decides
  const softened = !ride && ['yes', 'designated', 'permissive'].includes(tags.foot);
  for (const key of ride ? ['bicycle', 'vehicle', 'access'] : ['foot', 'access']) {
    const list = tags[`${key}:conditional`] ? rules(tags[`${key}:conditional`]) : [], whole = list.filter(r => !r.timed);
    const spansOf = f => joined(whole.filter(f).flatMap(r => r.spans));
    const no = spansOf(r => shut(r.value)), yes = spansOf(r => ['yes', 'designated', 'permissive'].includes(r.value)), advised = spansOf(r => r.value === 'discouraged');
    if (no.length || yes.length || advised.length) dated = true;
    if (yes.some(s => inSpan(today, s))) return null;
    const hit = no.find(s => inSpan(today, s)), warned = advised.find(s => inSpan(today, s));
    const level = softened && key === 'access' ? 'maybe' : 'closed';
    if (hit) { say(level, 'dates', words(hit)); break; }
    if (yes.length && shut(tags[key])) { say(level, 'open', words(yes[0])); break; }
    const near = no.find(s => !s.from[0] && inSpan(midwinter, s) && (inSpan(shift(day, EDGE_DAYS), s) || inSpan(shift(day, -EDGE_DAYS), s)));
    if (near) say('maybe', 'edge', words(near));
    if (warned) say('maybe', 'discouraged', words(warned));
    if (whole.some(r => r.snow && shut(r.value)) && cold) say('maybe', 'snow');
    if (tags[`${key}:winter`] === 'no' || whole.some(r => r.winter && shut(r.value))) {
      if (!no.length && cold) say(deep ? level : 'maybe', 'winter');
    }
    const hours = list.find(r => r.timed && shut(r.value) && (!r.spans.length || r.spans.some(s => inSpan(today, s))));
    if (hours) say('hours', 'hours', hours.text);
  }
  // the others': a road shut to vehicles over the winter is not cleared
  for (const key of ride ? ['motor_vehicle'] : ['motor_vehicle', 'vehicle']) {
    const list = tags[`${key}:conditional`] ? rules(tags[`${key}:conditional`]).filter(r => !r.timed && shut(r.value)) : [];
    const spans = joined(list.flatMap(r => r.spans)).filter(s => inSpan(s.from[0] ? [s.to[0], ...midwinter.slice(1)] : midwinter, s));
    if (spans.length) dated = true;
    const hit = spans.find(s => inSpan(today, s));
    if (hit) say(ride ? 'closed' : 'maybe', 'cars', words(hit));
    else if (spans.some(s => !s.from[0] && (inSpan(shift(day, EDGE_DAYS), s) || inSpan(shift(day, -EDGE_DAYS), s)))) say('maybe', 'edge', words(spans[0]));
    else if (!spans.length && cold && (tags[`${key}:winter`] === 'no' || list.some(r => r.winter))) say(ride && deep ? 'closed' : 'maybe', 'winter');
  }
  if (!dated && deep) {
    if (tags.snowplowing === 'no' || tags.winter_service === 'no') say('maybe', 'uncleared');
    else if (tags.seasonal && !/^(no|winter|wet_season|dry_season)$/.test(tags.seasonal)) say('maybe', 'seasonal');
  }
  for (const level of ['closed', 'maybe', 'hours']) { const f = found.find(x => x.level === level); if (f) return f; }
  return null;
}

const TEXT = {
  dates: w => `closed ${w} by its tags in OpenStreetMap`,
  open: w => `open only ${w} by its tags in OpenStreetMap`,
  cars: w => `closed to vehicles ${w} by its tags in OpenStreetMap, so not cleared of snow`,
  winter: () => 'closed in winter by its tags in OpenStreetMap, which give no dates',
  edge: w => `usually closed ${w}; the real days depend on the snow, so check that it is open`,
  discouraged: w => `not advised ${w} by its tags in OpenStreetMap`,
  snow: () => 'closed when there is snow, by its tags in OpenStreetMap',
  uncleared: () => 'not cleared of snow in winter, by its tags in OpenStreetMap',
  seasonal: () => 'open only part of the year by its tags in OpenStreetMap, which give no dates',
  hours: w => `closed at certain hours by its tags in OpenStreetMap: ${w}`
};
const SHORT = { dates: w => `closed ${w}`, open: w => `open only ${w}`, cars: w => `closed to vehicles ${w} and not cleared`, winter: () => 'closed in winter' };

// --- the ways ---

const M = 111195;
const metres = (a, b) => Math.hypot((b[0] - a[0]) * M, (b[1] - a[1]) * M * Math.cos(a[0] * Math.PI / 180));

// the distance (m) of p to the segment a-b, and the segment's direction in metres
function toSegment(p, a, b) {
  const k = M * Math.cos(p[0] * Math.PI / 180), ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * M, dx = (b[1] - a[1]) * k, dy = (b[0] - a[0]) * M;
  const l = dx * dx + dy * dy, f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0;
  return { d: Math.hypot(ax + f * dx, ay + f * dy), dx, dy };
}
const cell = (lat, lon) => `${Math.floor(lat / CELL)}_${Math.floor(lon / CELL)}`;

function indexed(kept) {
  const cells = new Map();
  for (const w of kept.ways) {
    const line = w.line.length > 1 ? w.line : [w.line[0], w.line[0]];
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i], n = Math.max(1, Math.ceil(metres(a, b) / 40)), s = { a, b, w }, seen = new Set();
      for (let j = 0; j <= n; j++) {
        const c = cell(a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n);
        if (seen.has(c)) continue;
        seen.add(c);
        if (!cells.has(c)) cells.set(c, []);
        cells.get(c).push(s);
      }
    }
  }
  return { cells, passes: kept.passes };
}
function* around(index, p) {
  const y = Math.floor(p[0] / CELL), x = Math.floor(p[1] / CELL);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) yield* index.cells.get(`${y + dy}_${x + dx}`) || [];
}

const tileOf = p => `${Math.floor(p[0] / TILE)}_${Math.floor(p[1] / TILE)}`;

// getJSON(url, query) -> the parsed answer (the tests give one)
function create({ getJSON, dataDir, userAgent, log = console.log, now = () => Date.now(), spacing = SPACING_MS, again = AGAIN_MS, sleep = null }) {
  const dir = path.join(dataDir, 'cache', 'closed'), memory = new Map(), wait = ms => new Promise(done => setTimeout(done, ms));
  let queue = Promise.resolve(), last = 0, failed = -Infinity;

  async function ask(query) {
    let error;
    for (let turn = 0; turn < TURNS; turn++) {
      if (turn) await wait(again * 3 ** (turn - 1));  // it asks for longer and longer waits when it is busy
      for (const url of OVERPASS) {
        const pause = last + spacing - Date.now();
        if (pause > 0) await wait(pause);
        try {
          let d;
          if (getJSON) d = await getJSON(url, query);
          else {
            const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': userAgent }, body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(60000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            d = await res.json();
          }
          if (!Array.isArray(d.elements) || d.remark) throw new Error(d.remark || 'no answer');  // a remark: it gave up half-way
          // a server with a broken database answers with nothing at all, which would look like open roads for a month
          if (!d.elements.some(e => e.type === 'count' && +e.tags.total > 0)) throw new Error('no roads in the answer');
          return d;
        } catch (e) { error ||= e; } finally { last = Date.now(); }
      }
    }
    throw error;
  }

  function keep(d) {
    const ways = [], passes = [];
    for (const e of d.elements) {
      const t = e.tags || {};
      if (t.mountain_pass === 'yes' && t.name && e.type === 'node') passes.push({ name: t.name, at: [e.lat, e.lon] });
      const line = e.type === 'node' ? [[e.lat, e.lon]] : (e.geometry || []).filter(Boolean).map(p => [p.lat, p.lon]);
      const tags = Object.fromEntries(KEPT.filter(k => t[k] !== undefined).map(k => [k, t[k]]));
      if (line.length && !NOT_ROADS.test(t.highway || '') && Object.keys(tags).some(k => /:|seasonal|snow|winter/.test(k))) ways.push({ tags, line });
    }
    return { at: now(), ways, passes };
  }

  function query(tile) {
    const [y, x] = tile.split('_').map(v => v * TILE);
    const has = [...KEYS.map(k => `["${k}:conditional"]`), '["access:winter"]', '["motor_vehicle:winter"]', '["snowplowing"="no"]', '["winter_service"="no"]', '["seasonal"]["seasonal"!="no"]'];
    return `[out:json][timeout:50][bbox:${y},${x},${y + TILE},${x + TILE}];(${has.map(h => `way["highway"]${h};`).join('')}` +
      'node["barrier"]["access:conditional"];node["mountain_pass"="yes"]["name"];);out tags geom qt;(way["highway"="tertiary"];way["highway"="unclassified"];way["highway"="track"];);out count;';
  }

  const fileOf = tile => path.join(dir, `${tile}.json`);
  const stored = tile => { try { return JSON.parse(fs.readFileSync(fileOf(tile), 'utf8')); } catch (_) { return null; } };
  function use(tile, kept) {
    const index = indexed(kept);
    memory.set(tile, { at: kept.at, index });
    return index;
  }
  // the index of a tile of which a fresh copy is here, or null
  function have(tile) {
    const had = memory.get(tile);
    if (had && now() - had.at < KEEP_MS) return had.index;
    const kept = stored(tile);
    return kept && now() - kept.at <= KEEP_MS ? use(tile, kept) : null;
  }

  // the index of a tile, or null when it is not known. One that is here is given at once; the others are fetched one
  // at a time
  function load(tile) {
    const here = have(tile);
    if (here) return Promise.resolve(here);
    const job = queue.then(async () => {
      const had = memory.get(tile);
      if (had && now() - had.at < KEEP_MS) return had.index;
      const file = fileOf(tile);
      let kept = stored(tile);
      if ((!kept || now() - kept.at > KEEP_MS) && now() - failed > REST_MS) {
        try {
          kept = keep(await ask(query(tile)));
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(kept));
          fs.renameSync(`${file}.${process.pid}.tmp`, file);
        } catch (e) { failed = now(); log(`[closed] ${e.message}`); }  // an old copy is better than none
      }
      return kept ? use(tile, kept) : null;
    });
    queue = job.catch(() => {});
    return job;
  }

  // within: ms after which the answer is given with what there is by then (the rest is still fetched, for the next time)
  async function tiles(points, within) {
    const names = [...new Set(points.map(tileOf))], out = new Map();
    let timer;
    const late = within ? new Promise(done => { timer = setTimeout(done, within); }) : new Promise(() => {});
    await Promise.race([late, Promise.all(names.slice(0, MAX_TILES).map(async t => { out.set(t, await load(t)); }))]);
    clearTimeout(timer);
    const have = [...out.values()].filter(Boolean).length;
    return { of: p => out.get(tileOf(p)) || null, known: have === names.length ? true : have ? 'part' : false };
  }

  // Loads what is needed for a route; -> a function of the day ('2026-12-24'): { known: true | 'part' | false,
  // stretches: [{ from, to (km), i, j (points), name, level, kind, when, short, text }] }
  async function along(route, { within } = {}) {
    const { pts, km } = route, group = route.sport === 'ride' ? 'ride' : 'foot', data = await tiles(pts, within);
    // the ways under each short step of the route, once for all days
    const steps = [], passes = new Set();
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], long = metres(a, b), n = Math.max(1, Math.ceil(long / STEP_M));
      const vx = (b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180), vy = b[0] - a[0], v = Math.hypot(vx, vy);
      for (let s = 0; s < n; s++) {
        const f = (s + 0.5) / n, p = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], index = data.of(p), on = new Set();
        if (index) {
          for (const { a: c, b: d, w } of around(index, p)) {
            if (on.has(w)) continue;
            const t = toSegment(p, c, d), l = Math.hypot(t.dx, t.dy);
            if (t.d <= NEAR_M && (!l || !v || Math.abs(vx * t.dy - vy * t.dx) / (v * l) < 0.5)) on.add(w);
          }
          index.passes.forEach(x => passes.add(x));
        }
        steps.push({ i, km: km[i - 1] + (km[i] - km[i - 1]) * f, half: (km[i] - km[i - 1]) / n / 2, p, on });
      }
    }
    return day => {
      const known = new Map(), out = [];
      const of = w => { if (!known.has(w)) known.set(w, verdict(w.tags, day, group, w.line[0][0] < 0)); return known.get(w); };
      const RANK = { closed: 3, maybe: 2, hours: 1 };
      for (const s of steps) {
        let worst = null, way = null;
        for (const w of s.on) { const v = of(w); if (v && (!worst || RANK[v.level] > RANK[worst.level])) { worst = v; way = w; } }
        if (!worst) continue;
        const cur = [...out].reverse().find(o => o.level === worst.level && o.kind === worst.kind && o.when === worst.when && s.km - s.half - o.to <= JOIN_KM);
        const at = cur || { from: s.km - s.half, i: s.i - 1, ...worst, names: new Map(), steps: [], gate: false };
        if (!cur) out.push(at);
        Object.assign(at, { to: s.km + s.half, j: s.i });
        at.gate ||= way.line.length === 1;
        at.steps.push(s.p);
        const name = way.tags.name || way.tags.ref;
        if (name) at.names.set(name, (at.names.get(name) || 0) + s.half);
      }
      const r2 = v => Math.round(v * 100) / 100;
      return { known: data.known, stretches: out.filter(o => o.to - o.from >= LEAST_KM || o.gate).map(o => {
        // the passes on it, in order; one at its very end is where the closed road begins, not what is closed
        const over = [...passes].map(x => ({ x, n: o.steps.findIndex(p => Math.abs(p[0] - x.at[0]) < 0.002 && metres(p, x.at) < PASS_M) })).filter(v => v.n >= 0).sort((a, b) => a.n - b.n);
        const ends = [o.steps[0], o.steps[o.steps.length - 1]], inside = over.filter(v => ends.every(p => metres(p, v.x.at) > 2 * PASS_M));
        const name = [...new Set((inside.length ? inside : over).map(v => v.x.name))].slice(0, 2).join(' and ') || [...o.names].sort((a, b) => b[1] - a[1]).map(x => x[0])[0] || 'a road without a name';
        return { from: r2(o.from), to: r2(o.to), i: o.i, j: o.j, name, level: o.level, kind: o.kind, when: o.when,
          short: `${name}, ${(SHORT[o.kind] || TEXT[o.kind])(o.when)}`, text: `${name}: ${TEXT[o.kind](o.when)}` };
      }) };
    };
  }

  // is the road at a point (a pass) closed? -> a function of the day: the verdict's words, or null (also when it
  // is not known, or not within `within` ms)
  async function at(point, sport, reach = 60, { within } = {}) {
    const index = (await tiles([point], within)).of(point), near = new Set();
    if (index) for (const { a, b, w } of around(index, point)) if (toSegment(point, a, b).d <= reach) near.add(w);
    return day => {
      for (const w of near) {
        const v = verdict(w.tags, day, sport === 'ride' ? 'ride' : 'foot', point[0] < 0);
        if (v && v.level === 'closed') return (SHORT[v.kind] || TEXT[v.kind])(v.when);
      }
      return null;
    };
  }

  // The tiles within AHEAD_KM of some places ([lat, lon]: where you will be soon), the nearest first, fetched unless a
  // fresh copy is here, AHEAD_MS apart. It stops when one fails or Overpass is being left alone after a failure; the
  // next call goes on from there. -> { had, fetched, failed }: tiles here already, fetched now, and whether one failed
  async function ahead(points) {
    const out = { had: 0, fetched: 0, failed: 0 }, pause = sleep || wait, tiles = new Map();
    for (const p of points) {
      const dLat = AHEAD_KM / 111.2, dLon = dLat / Math.max(0.2, Math.cos(p[0] * Math.PI / 180));
      for (let y = Math.floor((p[0] - dLat) / TILE); y <= Math.floor((p[0] + dLat) / TILE); y++) {
        for (let x = Math.floor((p[1] - dLon) / TILE); x <= Math.floor((p[1] + dLon) / TILE); x++) {
          const far = metres(p, [(y + 0.5) * TILE, (x + 0.5) * TILE]), name = `${y}_${x}`;
          if (!tiles.has(name) || far < tiles.get(name)) tiles.set(name, far);
        }
      }
    }
    for (const [tile] of [...tiles].sort((a, b) => a[1] - b[1])) {
      if (have(tile)) { out.had++; continue; }
      if (now() - failed <= REST_MS) { out.failed = 1; break; }
      if (out.fetched) await pause(AHEAD_MS);
      await load(tile);
      if (!have(tile)) { out.failed = 1; break; }
      out.fetched++;
    }
    return out;
  }

  return { along, at, ahead };
}

module.exports = { create, rules, verdict, words };
