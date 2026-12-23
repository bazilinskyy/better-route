'use strict';
// The weather you will actually meet on a route: sample points along it (about every 5 km, at least every 30 minutes,
// and the start and end), and for each the Open-Meteo hourly forecast (free, no key, open-meteo.com) at the moment the
// timeline says you are there, with the wind split into head and cross components against your direction of travel.
// Places are rounded to a 0.05° grid (height to 100 m, given to Open-Meteo so mountain temperatures are those of the
// road, not of the model's smoothed ground), and each place's forecast is kept for an hour in dataDir/cache/wx/, so
// nearby samples, later routes and the scan for the best start time share it.
//
// Open-Meteo's rain, rain chance and gusts are those of the hour BEFORE a time stamp, so at 14:20 they are read from
// the 15:00 value; temperature and wind are interpolated between 14:00 and 15:00. The forecast reaches 16 days (rain
// chance about 14.5); a point past it has null values and `beyond: true`. Open-Meteo counts every place in a request
// as a call (about 600 a minute, 10,000 a day), and a request of 1,000 places is too long a URL, so they go by 100.
//
// Snow lying on the route. Open-Meteo's snow depth is that of the model's own smoothed ground, whatever height is asked
// for: a valley and the pass above it get one number. So the ground is asked for as it is in the model (elevation=nan,
// which also tells its height), at the route's places and at four around its top, and each gives a pair: this deep at
// this height. The highest bare and the lowest snowy ground within POOL_KM of a point bracket the snow line there:
// above both snow is likely, between them possible, below both not; higher than any known bare ground with no snow
// known, nothing is said ("unknown"). That is good to a few hundred metres, so the words round to 100 m. New snow is
// the rain of the last 24 hours that fell at NEW_C or colder at the road's own height. Nothing here sees a snow
// plough: open main roads are cleared, so lying snow costs a rider less than new snow does, and the words say so.
//   lying snow counts from SNOWY cm on the ground, and as deep from DEEP cm. By bike: small roads and tracks are out
//   from the first centimetres. Running: slippery, but it goes. On trails: a few cm are fine for some, DEEP is
//   wading, with hidden paths and avalanche ground, and costs the most of all.
//
// Thunderstorms. Likely: a weather code of 95 or more in that hour. Possible: showers in the forecast, or a CAPE_CHANCE %
// chance of rain, in air with CAPE_FROM J/kg or more (in mountains moderate CAPE is enough, as the slopes lift the air);
// CAPE alone is not told. Open-Meteo has a thunderstorm probability too, but no values for Europe, and a lightning
// index for two days only. What counts is where you are by then: the high part of a route is all above its top less
// HIGH_SHARE of its height range (at least HIGH_LEAST m), and it should be left MARGIN_S before the storms. A start
// that is up there with them is worth HIGH_STORM of its score, so an earlier or drier one wins. hazards() says it in
// words, with the latest half hour to start.

const fs = require('fs');
const path = require('path');

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const HOURLY = ['temperature_2m', 'apparent_temperature', 'precipitation', 'precipitation_probability', 'wind_speed_10m',
  'wind_gusts_10m', 'wind_direction_10m', 'weather_code', 'is_day', 'cape', 'snow_depth', 'freezing_level_height'];
const VERSION = 2;              // of the kept forecasts: raise when HOURLY changes
const DAYS = 16;
const BATCH = 100;              // places per request
const TTL = 3600e3;
const GRID = 0.05, ELE_GRID = 100;
const EVERY_KM = 5, EVERY_S = 30 * 60;
const AHEAD_KM = 1;             // the direction of travel at a sample: over this much road from it
const SPACING_MS = 1100;

// --- how pleasant: each thing is a penalty 0..1 per sample; tune here ---
const LIKE = {
  ride: { coldBelow: 10, coldSpan: 18, cold: 0.9, hotAbove: 28, hotSpan: 14, hot: 0.7, headFrom: 10, headSpan: 30, head: 0.5,
    crossFrom: 20, crossSpan: 30, cross: 0.3, gustFrom: 40, gustSpan: 40, gust: 0.6, dark: 0.3, snow: 0.7, fog: 0.25,
    chill: 6,
    lying: 0.35, deep: 0.6, fresh: 0.7 },  // chill: °C a descent on the bike feels colder than the forecast's apparent temperature
  foot: { coldBelow: 4, coldSpan: 18, cold: 0.6, hotAbove: 20, hotSpan: 14, hot: 0.8, headFrom: 15, headSpan: 35, head: 0.25,
    crossFrom: 30, crossSpan: 40, cross: 0.1, gustFrom: 50, gustSpan: 40, gust: 0.3, dark: 0.2, snow: 0.35, fog: 0.15, chill: 0,
    lying: 0.2, deep: 0.5, fresh: 0.3 },
  trail: { coldBelow: 4, coldSpan: 18, cold: 0.6, hotAbove: 20, hotSpan: 14, hot: 0.8, headFrom: 15, headSpan: 35, head: 0.25,
    crossFrom: 30, crossSpan: 40, cross: 0.1, gustFrom: 50, gustSpan: 40, gust: 0.3, dark: 0.2, snow: 0.35, fog: 0.15, chill: 0,
    lying: 0.25, deep: 0.8, fresh: 0.3 }
};
const WET = 0.1;                // mm/h from which it is raining
const RAIN_BASE = 0.35, RAIN_MORE = 0.55, RAIN_FULL = 4;  // any rain; how much more up to RAIN_FULL mm/h
const RAIN_CHANCE = 0.15;       // penalty of a 100 % chance with no rain in the forecast
const STORM = 0.8, STORM_HIGH = 0.95;
const MAYBE_STORM = 0.3, MAYBE_HIGH = 0.5, SOON = 0.25;  // possible only; and on the high part within MARGIN_S before one
const HIGH_STORM = [1, 0.8, 0.5];  // what is left of the score with a possible or likely storm on the high part
const WORST = 0.25;             // share of the single worst sample in the score (the rest is the time-weighted mean)
const DESCENT = -0.03;          // slope from which a stretch is a descent

// --- snow and storms ---
const SNOWY = 3, BARE = 1, DEEP = 30;   // cm of snow on the model's ground
const POOL_KM = 25;
const KNOWN_M = 200;                    // the ground tells about heights up to this much above it
const NEW_C = 1, NEW_MM = 2;            // °C at which it snows on the road; mm of water in 24 h (about 2 cm) that count
const CAPE_FROM = 500, CAPE_CHANCE = 40;
const HIGH_RANGE = 400, HIGH_SHARE = 0.25, HIGH_LEAST = 200;  // m; a route with less range has no high part
const MARGIN_S = 3600;
const DAY_FROM = 5 * 3600, HALF_HOUR = 1800;

// --- pure helpers ---

const rad = d => d * Math.PI / 180;
const clamp = x => Math.max(0, Math.min(1, x));
const r1 = x => Math.round(x * 10) / 10;
const num = x => typeof x === 'number' && Number.isFinite(x);

// compass bearing from a [lat, lon] to b, degrees 0..360
function bearing(a, b) {
  const p1 = rad(a[0]), p2 = rad(b[0]), dl = rad(b[1] - a[1]);
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// head: positive against you, negative behind; cross: absolute
function headwind(windSpeed, windFromDeg, travelBearingDeg) {
  const a = rad(windFromDeg - travelBearingDeg);
  return { head: windSpeed * Math.cos(a), cross: Math.abs(windSpeed * Math.sin(a)) };
}

function skyOf(code) {
  if (code == null) return null;
  if (code <= 0) return 'clear';
  if (code <= 3) return 'cloud';
  if (code <= 48) return 'fog';
  if (code <= 57) return 'drizzle';
  if (code <= 67) return 'rain';
  if (code <= 77) return 'snow';
  if (code <= 82) return 'rain';
  if (code <= 86) return 'snow';
  return 'storm';
}

// Open-Meteo's hourly arrays (time in unix seconds) at time t; null outside the forecast
function interpolate(hourly, t) {
  const time = hourly?.time;
  if (!time?.length || t < time[0] || t > time[time.length - 1]) return null;
  let lo = 0, hi = time.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (time[m] <= t) lo = m; else hi = m; }
  if (time[lo] === t) hi = lo;
  else if (time[hi] === t) lo = hi;
  const f = hi === lo ? 0 : (t - time[lo]) / (time[hi] - time[lo]);
  const at = (k, i) => { const v = hourly[k]?.[i]; return num(v) ? v : null; };
  const lin = k => { const a = at(k, lo), b = at(k, hi); return a == null || b == null ? null : a + (b - a) * f; };
  const near = f < 0.5 ? lo : hi;
  const temp = lin('temperature_2m');
  if (temp == null) return null;
  let dir = at('wind_direction_10m', near);
  const d0 = at('wind_direction_10m', lo), d1 = at('wind_direction_10m', hi);
  if (d0 != null && d1 != null) dir = (d0 + (((d1 - d0) % 360 + 540) % 360 - 180) * f + 360) % 360;  // the short way round
  return { temp, feels: lin('apparent_temperature'), rain: at('precipitation', hi), prob: at('precipitation_probability', hi),
    cape: at('cape', near), freeze: lin('freezing_level_height'),
    wind: lin('wind_speed_10m'), gust: at('wind_gusts_10m', hi), dir, code: at('weather_code', near),
    day: at('is_day', near) == null ? null : !!at('is_day', near) };
}

// the high part of a route: { from (m), top (its highest point), first, last (points) }, or null when it has none
const parts = new WeakMap();
function highPart(route) {
  if (parts.has(route)) return parts.get(route);
  let top = -1, low = Infinity;
  route.pts.forEach((p, i) => { if (num(p[2])) { if (top < 0 || p[2] > route.pts[top][2]) top = i; low = Math.min(low, p[2]); } });
  let part = null;
  if (top >= 0 && route.pts[top][2] - low >= HIGH_RANGE) {
    const from = route.pts[top][2] - Math.max(HIGH_LEAST, HIGH_SHARE * (route.pts[top][2] - low)), up = p => num(p[2]) && p[2] >= from;
    let last = route.pts.length - 1;
    while (!up(route.pts[last])) last--;
    part = { from, top, first: route.pts.findIndex(up), last };
  }
  parts.set(route, part);
  return part;
}

// how likely a thunderstorm is at time t: 0, 1 (possible), 2 (likely); null outside the forecast
function stormAt(hourly, t) {
  const v = interpolate(hourly, t);
  if (!v) return null;
  if (v.code >= 95) return 2;
  return v.cape >= CAPE_FROM && (v.prob >= CAPE_CHANCE || v.rain >= 0.5 || (v.code >= 80 && v.code <= 82)) ? 1 : 0;
}

// mm of water that fell as snow in the 24 hours before t (the temperatures are those of the road's height)
function newSnow(hourly, t) {
  let mm = 0;
  const last = Math.floor((t - hourly.time[0]) / 3600);
  for (let i = Math.max(0, last - 23); i <= last; i++) if (num(hourly.temperature_2m[i]) && hourly.temperature_2m[i] <= NEW_C) mm += hourly.precipitation[i] || 0;
  return r1(mm);
}

// from pairs of [height, cm of snow]: { likely, possible, known } in m (above likely there is snow, above possible perhaps, above
// known nothing can be said), Infinity for nowhere; null without any pair
function snowLine(pairs) {
  const known = pairs.filter(p => num(p[0]) && num(p[1]));
  if (!known.length) return null;
  const snowy = known.filter(p => p[1] >= SNOWY).map(p => p[0]), bare = known.filter(p => p[1] < BARE).map(p => p[0]);
  const lowest = Math.min(...snowy), highest = Math.max(...bare);
  if (!snowy.length) return { likely: Infinity, possible: Infinity, known: Math.max(...known.map(p => p[0])) + KNOWN_M };
  if (!bare.length) return { likely: lowest, possible: lowest - KNOWN_M, known: Infinity };
  return { likely: Math.max(lowest, highest), possible: Math.min(lowest, highest), known: Infinity };
}
// 2 likely, 1 possible, 0 no, null not known
function snowOn(line, ele) {
  if (!line || !num(ele)) return null;
  return ele >= line.likely ? 2 : ele >= line.possible ? 1 : ele > line.known ? null : 0;
}

// indices of pts to sample, so that no gap is longer than EVERY_KM or EVERY_S where the points allow it; the high
// part's ends and top too
function sample(route, t) {
  const n = route.pts.length, out = [], high = highPart(route), must = new Set(high ? [high.first, high.top, high.last] : []);
  let last = 0;
  if (n) out.push(0);
  for (let i = 1; i < n - 1; i++) {
    if (must.has(i) || route.km[i + 1] - route.km[last] > EVERY_KM + 1e-9 || t[i + 1] - t[last] > EVERY_S) { out.push(i); last = i; }
  }
  if (n > 1) out.push(n - 1);
  return out;
}

// the head and cross wind over the AHEAD_KM of road from point i (the last AHEAD_KM at the end)
function windOn(route, i, speed, from) {
  const { pts, km } = route, end = km[km.length - 1];
  const start = Math.max(0, Math.min(km[i], end - AHEAD_KM));
  let j = i;
  while (j > 0 && km[j] > start) j--;
  let head = 0, cross = 0, len = 0;
  for (; j < pts.length - 1 && km[j] < start + AHEAD_KM; j++) {
    const d = km[j + 1] - km[j];
    if (!(d > 0)) continue;
    const w = headwind(speed, from, bearing(pts[j], pts[j + 1]));
    head += w.head * d; cross += w.cross * d; len += d;
  }
  return len ? { head: head / len, cross: cross / len } : { head: 0, cross: 0 };
}

function placeOf(pt) {
  const snap = x => +(Math.round(x / GRID) * GRID).toFixed(2);
  const lat = snap(pt[0]), lon = snap(pt[1]), ele = num(pt[2]) ? Math.round(pt[2] / ELE_GRID) * ELE_GRID : null;
  return { lat, lon, ele, key: `${lat}_${lon}_${ele ?? 'x'}` };
}

// --- summary ---

const likeOf = sport => (/ride|bik|cycl|gravel|mtb/i.test(sport || '') ? 'ride' : /trail|hik/i.test(sport || '') ? 'trail' : 'foot');
const number = n => Math.round(n).toLocaleString('en-US');
const falling = w => w.sky === 'snow' || (w.rain >= WET && w.temp <= NEW_C);
const clock = (t, offset) => new Date((t + (offset || 0)) * 1000).toISOString().slice(11, 16);
const mins = s => (s >= 5400 ? `${r1(s / 3600)} h` : `${Math.max(5, Math.round(s / 300) * 5)} min`);

function penalties(w, L) {
  const p = {};
  if (w.rain >= WET) p.rain = RAIN_BASE + RAIN_MORE * clamp(w.rain / RAIN_FULL);
  else if (w.prob > 0) p.chance = RAIN_CHANCE * w.prob / 100;
  const feels = w.feels ?? w.temp;
  p.cold = L.cold * clamp((L.coldBelow - (feels - (w.descent ? L.chill : 0))) / L.coldSpan);
  p.hot = L.hot * clamp((feels - L.hotAbove) / L.hotSpan);
  p.head = L.head * clamp((w.head - L.headFrom) / L.headSpan);
  p.cross = L.cross * clamp((w.cross - L.crossFrom) / L.crossSpan);
  p.gust = L.gust * clamp((w.gust - L.gustFrom) / L.gustSpan);
  p.dark = w.day === false ? L.dark : 0;
  p.storm = w.sky === 'storm' ? (w.high ? STORM_HIGH : STORM) : w.storm === 1 ? (w.high ? MAYBE_HIGH : MAYBE_STORM) : w.high && w.soon ? SOON : 0;
  p.snow = falling(w) ? L.snow : 0;
  p.fresh = w.fresh >= NEW_MM ? L.fresh : 0;
  p.lying = w.lying === 2 ? (w.depth >= DEEP ? L.deep : L.lying) : w.lying === 1 ? L.lying / 2 : 0;
  p.fog = w.sky === 'fog' ? L.fog : 0;
  return p;
}

// stretches of consecutive samples that pass `test`
function runs(items, test) {
  const out = [];
  let cur = null;
  for (const it of items) {
    if (it.w && test(it.w, it)) { if (!cur) out.push(cur = []); cur.push(it); } else cur = null;
  }
  return out;
}
const span = run => run.reduce((s, x) => s + x.to - x.from, 0);
const longest = list => list.reduce((a, b) => (span(b) > span(a) ? b : a));

function reasons(items, L, total) {
  const first = items[0], end = items[items.length - 1];
  const known = items.filter(x => x.w);
  const out = [];  // [weight, text]
  const weigh = k => known.reduce((s, x) => s + (x.p[k] || 0) * (x.to - x.from), 0) / total;
  const times = run => `${clock(run[0].from, run[0].offset)}-${clock(run[run.length - 1].to, run[0].offset)}`;
  const down = run => (span(run.filter(x => x.w.descent)) > span(run) / 2 ? ' on the descent' : '');
  const worst = (k, f) => known.reduce((a, b) => (f(b.w) > f(a.w) ? b : a));

  const each = (k, test, text) => {
    const found = runs(items, test);
    if (found.length) out.push([weigh(k), found.slice(0, 2).map(text).join(', ')]);
  };
  each('rain', w => w.rain >= WET, run => `rain ${times(run)}${down(run)}`);
  each('chance', w => !(w.rain >= WET) && w.prob >= 50,
    run => `${Math.round(Math.max(...run.map(x => x.w.prob)))} % chance of rain ${times(run)}`);
  const upthere = run => (run.some(x => x.w.high) ? ' on the high part' : down(run));
  each('storm', w => w.sky === 'storm', run => `thunderstorm ${times(run)}${upthere(run)}`);
  if (!known.some(x => x.w.sky === 'storm')) each('storm', w => w.storm === 1, run => `thunderstorms possible ${times(run)}${upthere(run)}`);
  const kmOf = test => known.filter(x => test(x.w)).reduce((s, x) => s + x.kmTo - x.kmFrom, 0);
  if (weigh('fresh') > 0) out.push([weigh('fresh'), `new snow on ${Math.max(1, Math.round(kmOf(w => w.fresh >= NEW_MM)))} km`]);
  if (known.some(x => x.w.lying === 2)) out.push([weigh('lying'), `snow likely on the ground for ${Math.max(1, Math.round(kmOf(w => w.lying === 2)))} km`]);
  each('snow', falling, run => `snow ${times(run)}${down(run)}`);
  each('fog', w => w.sky === 'fog', run => `fog ${times(run)}${down(run)}`);

  const windy = runs(items, w => w.head > L.headFrom + 5);
  if (windy.length) {
    const run = longest(windy), a = run[0].w.km, b = run[run.length - 1].kmTo;
    const speed = Math.round(run.reduce((s, x) => s + x.w.head * (x.to - x.from), 0) / span(run));
    const where = a === first.w?.km ? `for the first ${Math.round(b - a)} km` : `from km ${Math.round(a)} to ${Math.round(b)}`;
    out.push([weigh('head'), `headwind ${speed} km/h ${where}`]);
  }
  if (weigh('gust') > 0 || weigh('cross') > 0) {
    const x = worst('gust', w => w.gust ?? 0);
    out.push([weigh('gust') + weigh('cross'), `gusts to ${Math.round(x.w.gust)} km/h at km ${Math.round(x.w.km)}`]);
  }
  if (weigh('cold') > 0) {
    const x = worst('cold', w => -((w.feels ?? w.temp) - (w.descent ? L.chill : 0)));
    const top = Math.max(...items.map(i => i.ele ?? -Infinity));
    const where = num(x.ele) && x.ele >= top - 100 && top - Math.min(...items.map(i => i.ele ?? top)) > 300
      ? 'at the top' : `at km ${Math.round(x.w.km)}`;
    const feels = x.w.feels != null && Math.round(x.w.feels) !== Math.round(x.w.temp) ? ` (feels ${Math.round(x.w.feels)})` : '';
    out.push([weigh('cold'), `${Math.round(x.w.temp)} °C${feels} ${where}${x.w.descent && L.chill ? ' on the descent' : ''}`]);
  }
  if (weigh('hot') > 0) {
    const x = worst('hot', w => w.feels ?? w.temp);
    out.push([weigh('hot'), `${Math.round(x.w.temp)} °C around ${clock(x.w.t, x.offset)}`]);
  }
  for (const run of runs(items, w => w.day === false)) {
    const whole = run.length === known.length && known.length === items.length;
    const text = whole ? 'dark all the way'
      : run[run.length - 1] === end ? `dark for the last ${mins(span(run))}`
        : run[0] === first ? `dark for the first ${mins(span(run))}` : `dark ${times(run)}`;
    out.push([weigh('dark'), text]);
  }
  return out.sort((a, b) => b[0] - a[0]).map(x => x[1]);
}

// { score: 0..1 (null when nothing is forecast), why: [...] }, worst reason first
function summary(wx) {
  if (!wx?.length) return { score: null, why: ['no route'] };
  const L = LIKE[likeOf(wx[0].sport)];
  const items = wx.map((s, i) => {
    const a = wx[i - 1] || s, b = wx[i + 1] || s;
    const run = (b.km - s.km) * 1000, rise = num(b.ele) && num(s.ele) ? b.ele - s.ele : 0;
    const back = (s.km - a.km) * 1000, fell = num(a.ele) && num(s.ele) ? s.ele - a.ele : 0;
    const descent = run > 0 ? rise / run <= DESCENT : back > 0 && fell / back <= DESCENT;
    const w = s.beyond ? null : { ...s, descent };
    return { w, ele: s.ele, offset: s.offset, from: (a.t + s.t) / 2, to: (s.t + b.t) / 2, kmFrom: (a.km + s.km) / 2, kmTo: (s.km + b.km) / 2,
      p: w ? penalties(w, L) : {} };
  });
  const known = items.filter(x => x.w);
  if (!known.length) return { score: null, why: ['no forecast that far ahead'] };
  const total = known.reduce((s, x) => s + x.to - x.from, 0) || 1;
  let mean = 0, max = 0;
  for (const x of known) {
    const p = 1 - Object.values(x.p).reduce((q, v) => q * (1 - (v || 0)), 1);
    mean += p * (total === 1 ? 1 / known.length : (x.to - x.from) / total);
    max = Math.max(max, p);
  }
  const why = reasons(items, L, total);
  if (!why.length) why.push('dry and calm');
  if (known.length < items.length) why.push(`no forecast from km ${Math.round(wx.find(s => s.beyond).km)}`);
  const risk = Math.max(...known.map(x => (x.w.high ? x.w.storm || 0 : 0)));
  return { score: Math.round(clamp(1 - ((1 - WORST) * mean + WORST * max)) * HIGH_STORM[risk] * 100) / 100, why };
}

// --- fetching ---

// used when no getJSON is given: one request a second, with the User-Agent
function throttled(userAgent) {
  let last = 0;
  return async url => {
    const wait = last + SPACING_MS - Date.now();
    last = Date.now() + Math.max(0, wait);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(30000) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Open-Meteo: HTTP ${res.status}${d.reason ? `, ${d.reason}` : ''}`);
    return d;
  };
}

// getJSON(url) -> the parsed answer, as ground.js's; it does the spacing and the User-Agent. Without one, userAgent is used.
function create({ getJSON, dataDir, userAgent = 'better-route (personal route planner)', now = () => Date.now() }) {
  const get = getJSON || throttled(userAgent);
  const dir = path.join(dataDir, 'cache', 'wx');
  const memory = new Map();  // key -> { at, hourly, offset }
  let queue = Promise.resolve();

  const fresh = e => e && e.v === VERSION && now() - e.at < TTL;
  const fileOf = key => path.join(dir, `${key}.json`);
  function cached(key) {
    let e = memory.get(key);
    if (!e) {
      try { e = JSON.parse(fs.readFileSync(fileOf(key), 'utf8')); memory.set(key, e); } catch (_) { e = null; }
    }
    return e;
  }

  async function fetchPlaces(places) {
    const q = { latitude: places.map(p => p.lat).join(','), longitude: places.map(p => p.lon).join(','),
      elevation: places.map(p => p.ele ?? 'nan').join(','), hourly: HOURLY.join(','), forecast_days: DAYS, past_days: 1,
      timeformat: 'unixtime', timezone: 'auto', wind_speed_unit: 'kmh' };
    const d = await get(`${FORECAST}?${Object.entries(q).map(([k, v]) => `${k}=${v}`).join('&')}`);
    const list = Array.isArray(d) ? d : [d];  // one place comes as an object, several as an array
    if (list.length !== places.length || list.some(x => !x?.hourly?.time)) throw new Error(`Open-Meteo: ${d?.reason || 'no forecast in the answer'}`);
    fs.mkdirSync(dir, { recursive: true });
    places.forEach((p, i) => {
      // ground: how high the model has it, when no height was asked for
      const e = { v: VERSION, at: now(), ground: p.ele === null && num(list[i].elevation) ? list[i].elevation : null, offset: list[i].utc_offset_seconds || 0, hourly: list[i].hourly };
      memory.set(p.key, e);
      fs.writeFileSync(fileOf(p.key), JSON.stringify(e));
    });
  }

  // key -> forecast for these places, fetching those not cached; one load at a time, so none is fetched twice.
  // When Open-Meteo cannot be reached an older copy serves, and without one the error goes up.
  function load(places) {
    const job = queue.then(async () => {
      const all = new Map(places.map(p => [p.key, p]));
      const missing = [...all.values()].filter(p => !fresh(cached(p.key)));
      for (let i = 0; i < missing.length; i += BATCH) {
        const part = missing.slice(i, i + BATCH);
        try { await fetchPlaces(part); } catch (e) { if (part.some(p => !cached(p.key))) throw e; }
      }
      return new Map([...all.keys()].map(k => [k, cached(k)]));
    });
    queue = job.catch(() => {});
    return job;
  }

  function plan(route, timeline) {
    if (timeline.t.length !== route.pts.length) throw new Error('timeline and route differ in length');
    return sample(route, timeline.t).map(i => ({ i, t: timeline.t[i], place: placeOf(route.pts[i]) }));
  }

  // where the model's own ground is asked for: the places of the samples, and around the top
  function groundOf(route, samples) {
    const high = highPart(route), top = high && route.pts[high.top], out = samples.map(s => ({ ...s.place, ele: null }));
    if (top) for (const [dy, dx] of [[GRID, 0], [-GRID, 0], [0, GRID], [0, -GRID]]) out.push({ lat: top[0] + dy, lon: top[1] + dx });
    return [...new Map(out.map(p => placeOf([p.lat, p.lon, null])).map(p => [p.key, p])).values()];
  }

  // the snow on the model's ground around a point at time t: [[height, cm, km away]]
  function pairs(ground, forecasts, pt, t) {
    const out = [];
    for (const p of ground) {
      const f = forecasts.get(p.key), far = Math.hypot(p.lat - pt[0], (p.lon - pt[1]) * Math.cos(rad(pt[0]))) * 111.2;
      if (far > POOL_KM || !num(f?.ground)) continue;
      const depth = f.hourly.snow_depth?.[Math.ceil((t - f.hourly.time[0]) / 3600)];  // hourly, without gaps
      if (num(depth)) out.push([f.ground, Math.round(depth * 100), far]);
    }
    return out;
  }
  // the depth on the snowy ground nearest in height
  const depthAt = (list, ele) => { const s = list.filter(p => p[1] >= SNOWY).sort((a, b) => Math.abs(a[0] - ele) - Math.abs(b[0] - ele))[0]; return s ? s[1] : null; };

  function read(route, samples, forecasts, ground) {
    const high = highPart(route);
    return samples.map(({ i, t, place }) => {
      const f = forecasts.get(place.key), v = interpolate(f.hourly, t);
      const out = { i, t, km: route.km[i], ele: route.pts[i][2] ?? null, sport: route.sport, offset: f.offset };
      if (!v) {
        return { ...out, temp: null, feels: null, rain: null, prob: null, wind: null, gust: null, dir: null,
          head: null, cross: null, sky: null, code: null, day: null, beyond: true };
      }
      const w = v.wind != null && v.dir != null ? windOn(route, i, v.wind, v.dir) : null;
      const round = x => (x == null ? null : r1(x));
      const list = pairs(ground, forecasts, route.pts[i], t), line = snowLine(list), lying = snowOn(line, out.ele);
      return { ...out, temp: round(v.temp), feels: round(v.feels), rain: v.rain, prob: v.prob, wind: round(v.wind), gust: v.gust,
        dir: v.dir == null ? null : Math.round(v.dir) % 360, head: w && r1(w.head), cross: w && r1(w.cross),
        sky: skyOf(v.code), code: v.code, day: v.day, cape: v.cape, freeze: v.freeze == null ? null : Math.round(v.freeze),
        high: !!high && out.ele >= high.from, storm: stormAt(f.hourly, t), soon: Math.max(stormAt(f.hourly, t + MARGIN_S / 2), stormAt(f.hourly, t + MARGIN_S)),
        lying, depth: lying ? depthAt(list, out.ele) : null, fresh: newSnow(f.hourly, t) };
    });
  }

  async function forecastsFor(route, samples) {
    const ground = groundOf(route, samples);
    return { ground, forecasts: await load([...samples.map(s => s.place), ...ground]) };
  }

  async function along(route, timeline) {
    const samples = plan(route, timeline), { ground, forecasts } = await forecastsFor(route, samples);
    return read(route, samples, forecasts, ground);
  }

  // [{ start, score, why }], best first; starts that run past the forecast after those wholly inside it, unknown last
  async function bestStart(route, timelineFor, { from, to, stepMinutes = 30 }) {
    const plans = [];
    for (let start = from; start <= to; start += Math.max(1, stepMinutes) * 60) plans.push({ start, samples: plan(route, timelineFor(start)) });
    const { forecasts, ground } = await forecastsFor(route, plans.flatMap(p => p.samples));
    return plans.map(({ start, samples }) => {
      const wx = read(route, samples, forecasts, ground);
      return { start, ...summary(wx), part: wx.some(s => s.beyond) };
    })
      .sort((a, b) => (a.score == null) - (b.score == null) || a.part - b.part || b.score - a.score || a.start - b.start)
      .map(({ part, ...r }) => r);
  }

  // --- can it be done: snow and thunderstorms in words ---

  // km of the route on which snow is likely and possible, and the lines; from when you are at each point
  function snowReport(route, samples, forecasts, ground) {
    const { pts, km } = route, foot = likeOf(route.sport) !== 'ride';
    const lists = samples.map(s => pairs(ground, forecasts, pts[s.i], s.t)), lines = lists.map(snowLine);
    const known = lines.some(Boolean);
    let k = 0, likely = 0, possible = 0, unknown = 0, from = Infinity, fromMaybe = Infinity, deep = 0, at = null;
    for (let i = 1; i < pts.length; i++) {
      while (k < samples.length - 1 && km[samples[k + 1].i] - km[i] < km[i] - km[samples[k].i]) k++;
      const d = km[i] - km[i - 1], ele = pts[i][2], on = snowOn(lines[k], ele);
      if (on === 2) {
        likely += d; from = Math.min(from, ele);
        const s = lists[k].filter(p => p[1] >= SNOWY).sort((a, b) => Math.abs(a[0] - ele) - Math.abs(b[0] - ele))[0];
        if (s[1] >= DEEP) deep += d;
        if (!at || s[1] > at[1]) at = s;
      } else if (on === 1) { possible += d; fromMaybe = Math.min(fromMaybe, ele); } else if (on === null && num(ele)) unknown += d;
    }
    const total = km[km.length - 1] || 1, warnings = [], hundred = m => number(Math.round(m / 100) * 100), kms = x => (x < 1 ? 'less than 1' : Math.round(x));
    if (likely > 0.2) {
      const where = likely > 0.95 * total ? 'on the whole route' : `above about ${hundred(from)} m: ${kms(likely)} km of this route`;
      const more = possible > 1 ? `, and possible on ${kms(possible)} km more` : '';
      const say = !foot ? 'Open main roads are usually cleared; small roads, tracks and high passes often are not.'
        : deep > 0 ? 'Paths may be buried, and steep slopes can avalanche: read the avalanche bulletin.' : 'Paths can be slippery.';
      warnings.push({ kind: 'snow', level: deep > 0 || !foot ? 'bad' : 'note', text: `Snow likely on the ground ${where}${more}. The forecast has about ${Math.round(at[1] / 5) * 5 || SNOWY} cm at ${number(at[0])} m. ${say}` });
    } else if (possible > 0.2) {
      warnings.push({ kind: 'snow', level: 'note', text: `Snow possible on the ground above about ${hundred(fromMaybe)} m: ${kms(possible)} km of this route. The forecast is too coarse to tell.` });
    }
    const top = samples.reduce((a, b) => ((pts[b.i][2] ?? -Infinity) > (pts[a.i][2] ?? -Infinity) ? b : a)), v = interpolate(forecasts.get(top.place.key).hourly, top.t);
    if (known && unknown > 0.2 && v && v.temp <= 8) {
      warnings.push({ kind: 'snow', level: 'note', text: `Whether snow lies on the highest ${kms(unknown)} km is not known: the forecast's ground is lower than the route there.` });
    }
    const wet = samples.map(s => ({ s, v: interpolate(forecasts.get(s.place.key).hourly, s.t), mm: newSnow(forecasts.get(s.place.key).hourly, s.t) }));
    const fell = wet.filter(x => x.v && x.mm >= NEW_MM);
    if (fell.length) {
      const low = Math.min(...fell.map(x => pts[x.s.i][2] ?? Infinity)), most = Math.max(...fell.map(x => x.mm));
      warnings.push({ kind: 'snow', level: 'bad', text: `New snow${num(low) ? ` from about ${hundred(low)} m up` : ''}: about ${Math.round(most)} cm in the 24 hours before you are there${foot ? '' : ', so the road may be white or icy'}.` });
    }
    // rain or snow at the top with the freezing level below it
    if (v && num(v.freeze) && v.rain >= WET && !fell.length && num(pts[top.i][2]) && v.freeze < pts[top.i][2]) {
      warnings.push({ kind: 'snow', level: 'note', text: `The freezing level is about ${hundred(v.freeze)} m when you are at the top (${number(pts[top.i][2])} m), with ${v.temp <= NEW_C ? 'snow' : 'rain'}: ice is possible.` });
    }
    const r = x => Math.round(x * 10) / 10;
    return { snow: !known ? null : { likelyKm: r(likely), deepKm: r(deep), possibleKm: r(possible), unknownKm: r(unknown), above: likely ? Math.round(from) : null, freshKm: r(fell.length ? total * fell.length / wet.length : 0) }, warnings };
  }

  function stormReport(route, timelineFor, start, samples, forecasts) {
    const high = highPart(route), { pts, km } = route, offset = forecasts.get(samples[0].place.key).offset;
    // where a storm is worst: the high part, or all of a route without one
    const open = samples.filter(s => !high || pts[s.i][2] >= high.from).map(s => ({ ...s, after: s.t - start, hourly: forecasts.get(s.place.key).hourly }));
    const level = (s, t) => stormAt(s.hourly, t) || 0;
    const met = (s, from) => Math.max(level(s, from + s.after), level(s, from + s.after + MARGIN_S / 2), level(s, from + s.after + MARGIN_S));
    const worst = from => Math.max(0, ...open.map(s => met(s, from)));
    const at = t => clock(t, offset), midnight = Math.floor((start + offset) / 86400) * 86400 - offset;
    const risk = worst(start), last = open[open.length - 1], gone = start + last.after;
    const any = (t, l) => open.some(s => level(s, t) >= l);
    const word = l => (l === 2 ? 'Thunderstorms likely' : 'Thunderstorms possible');
    if (!risk) {
      // none while you are up there; those later that day are worth knowing
      for (const l of [2, 1]) for (let t = Math.ceil(gone / 3600) * 3600; t < midnight + 86400; t += 3600) {
        if (!any(t, l)) continue;
        return { storms: { risk: 0, from: t, latest: null }, warnings: [{ kind: 'storm', level: 'note',
          text: `${word(l)} from about ${at(t)}; you would be ${high ? 'off the high part' : 'back'} at ${at(gone)}.` }] };
      }
      return { storms: { risk: 0, from: null, latest: null }, warnings: [] };
    }
    const top = high && open.find(s => s.i === high.top), there = top && met(top, start) === risk ? top : open.find(s => met(s, start) === risk);
    let from = Math.round((start + there.after) / 3600) * 3600;
    while (!any(from, risk) && from < start + there.after + MARGIN_S) from += 3600;
    while (from > midnight && any(from - 3600, risk)) from -= 3600;
    const place = there === top ? `on the top (${number(pts[top.i][2])} m)` : high ? `at ${number(pts[there.i][2])} m, km ${Math.round(km[there.i])},` : `at km ${Math.round(km[there.i])}`;
    const earliest = Math.max(midnight + DAY_FROM, now() / 1000);
    let latest = start - HALF_HOUR;
    while (latest >= earliest && worst(latest)) latest -= HALF_HOUR;
    if (latest < earliest) latest = null;
    const advice = latest === null ? `No earlier start that day gets you ${high ? 'off the high part' : 'back'} in time.`
      : `Start by ${at(latest)} to be ${high ? `below ${number(Math.round(high.from / 50) * 50)} m` : 'back'} by ${at(latest + last.after)}.`;
    return { storms: { risk, from, latest }, warnings: [{ kind: 'storm', level: risk === 2 ? 'bad' : 'note', ...(latest === null ? {} : { start: new Date((latest + offset) * 1000).toISOString().slice(0, 16) }),
      text: `${word(risk)} ${from <= start ? 'already when you start' : `from about ${at(from)}`}; you would be ${place} at ${at(start + there.after)}. ${advice}` }] };
  }

  // { snow: { likelyKm, deepKm, possibleKm, unknownKm, freshKm, above } or null when not known, storms: { risk 0..2, from, latest (start) } or null,
  // warnings: [{ kind: 'snow' | 'storm', level: 'bad' | 'note', text, start? }] } of a route with a start time
  async function hazards(route, timelineFor, start) {
    const timeline = timelineFor(start), samples = plan(route, timeline), { ground, forecasts } = await forecastsFor(route, samples);
    if (samples.some(s => !interpolate(forecasts.get(s.place.key).hourly, s.t))) return { snow: null, storms: null, warnings: [] };  // past the forecast
    const a = stormReport(route, timelineFor, start, samples, forecasts), b = snowReport(route, samples, forecasts, ground);
    return { snow: b.snow, storms: a.storms, warnings: [...a.warnings, ...b.warnings] };
  }

  return { along, summary, bestStart, hazards };
}

module.exports = { create, summary, bearing, headwind, interpolate, skyOf, sample, snowLine, snowOn, stormAt, highPart };
