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

const fs = require('fs');
const path = require('path');

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const HOURLY = ['temperature_2m', 'apparent_temperature', 'precipitation', 'precipitation_probability', 'wind_speed_10m',
  'wind_gusts_10m', 'wind_direction_10m', 'weather_code', 'is_day'];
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
    chill: 6 },  // chill: °C a descent on the bike feels colder than the forecast's apparent temperature
  foot: { coldBelow: 4, coldSpan: 18, cold: 0.6, hotAbove: 20, hotSpan: 14, hot: 0.8, headFrom: 15, headSpan: 35, head: 0.25,
    crossFrom: 30, crossSpan: 40, cross: 0.1, gustFrom: 50, gustSpan: 40, gust: 0.3, dark: 0.2, snow: 0.35, fog: 0.15, chill: 0 },
};
const WET = 0.1;                // mm/h from which it is raining
const RAIN_BASE = 0.35, RAIN_MORE = 0.55, RAIN_FULL = 4;  // any rain; how much more up to RAIN_FULL mm/h
const RAIN_CHANCE = 0.15;       // penalty of a 100 % chance with no rain in the forecast
const STORM = 0.8;
const WORST = 0.25;             // share of the single worst sample in the score (the rest is the time-weighted mean)
const DESCENT = -0.03;          // slope from which a stretch is a descent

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
    wind: lin('wind_speed_10m'), gust: at('wind_gusts_10m', hi), dir, code: at('weather_code', near),
    day: at('is_day', near) == null ? null : !!at('is_day', near) };
}

// indices of pts to sample, so that no gap is longer than EVERY_KM or EVERY_S where the points allow it
function sample(route, t) {
  const n = route.pts.length, out = [];
  let last = 0;
  if (n) out.push(0);
  for (let i = 1; i < n - 1; i++) {
    if (route.km[i + 1] - route.km[last] > EVERY_KM + 1e-9 || t[i + 1] - t[last] > EVERY_S) { out.push(i); last = i; }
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

const likeOf = sport => (/ride|bik|cycl|gravel|mtb/i.test(sport || '') ? 'ride' : 'foot');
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
  p.storm = w.sky === 'storm' ? STORM : 0;
  p.snow = w.sky === 'snow' ? L.snow : 0;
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
  each('storm', w => w.sky === 'storm', run => `thunderstorm ${times(run)}${down(run)}`);
  each('snow', w => w.sky === 'snow', run => `snow ${times(run)}${down(run)}`);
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
    return { w, ele: s.ele, offset: s.offset, from: (a.t + s.t) / 2, to: (s.t + b.t) / 2, kmTo: (s.km + b.km) / 2,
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
  return { score: Math.round(clamp(1 - ((1 - WORST) * mean + WORST * max)) * 100) / 100, why };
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

  const fresh = e => e && now() - e.at < TTL;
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
      elevation: places.map(p => p.ele ?? 'nan').join(','), hourly: HOURLY.join(','), forecast_days: DAYS,
      timeformat: 'unixtime', timezone: 'auto', wind_speed_unit: 'kmh' };
    const d = await get(`${FORECAST}?${Object.entries(q).map(([k, v]) => `${k}=${v}`).join('&')}`);
    const list = Array.isArray(d) ? d : [d];  // one place comes as an object, several as an array
    if (list.length !== places.length || list.some(x => !x?.hourly?.time)) throw new Error(`Open-Meteo: ${d?.reason || 'no forecast in the answer'}`);
    fs.mkdirSync(dir, { recursive: true });
    places.forEach((p, i) => {
      const e = { at: now(), offset: list[i].utc_offset_seconds || 0, hourly: list[i].hourly };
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

  function read(route, samples, forecasts) {
    return samples.map(({ i, t, place }) => {
      const f = forecasts.get(place.key), v = interpolate(f.hourly, t);
      const out = { i, t, km: route.km[i], ele: route.pts[i][2] ?? null, sport: route.sport, offset: f.offset };
      if (!v) {
        return { ...out, temp: null, feels: null, rain: null, prob: null, wind: null, gust: null, dir: null,
          head: null, cross: null, sky: null, code: null, day: null, beyond: true };
      }
      const w = v.wind != null && v.dir != null ? windOn(route, i, v.wind, v.dir) : null;
      const round = x => (x == null ? null : r1(x));
      return { ...out, temp: round(v.temp), feels: round(v.feels), rain: v.rain, prob: v.prob, wind: round(v.wind), gust: v.gust,
        dir: v.dir == null ? null : Math.round(v.dir) % 360, head: w && r1(w.head), cross: w && r1(w.cross),
        sky: skyOf(v.code), code: v.code, day: v.day };
    });
  }

  async function along(route, timeline) {
    const samples = plan(route, timeline);
    return read(route, samples, await load(samples.map(s => s.place)));
  }

  // [{ start, score, why }], best first; starts that run past the forecast after those wholly inside it, unknown last
  async function bestStart(route, timelineFor, { from, to, stepMinutes = 30 }) {
    const plans = [];
    for (let start = from; start <= to; start += Math.max(1, stepMinutes) * 60) plans.push({ start, samples: plan(route, timelineFor(start)) });
    const forecasts = await load(plans.flatMap(p => p.samples.map(s => s.place)));
    return plans.map(({ start, samples }) => {
      const wx = read(route, samples, forecasts);
      return { start, ...summary(wx), part: wx.some(s => s.beyond) };
    })
      .sort((a, b) => (a.score == null) - (b.score == null) || a.part - b.part || b.score - a.score || a.start - b.start)
      .map(({ part, ...r }) => r);
  }

  return { along, summary, bestStart };
}

module.exports = { create, summary, bearing, headwind, interpolate, skyOf, sample };
