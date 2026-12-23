'use strict';
// Your style: when you will be at each point of a planned route, learned from your own recorded activities (through
// cairn.js, read-only). timeline(route, start) gives { t: [epoch seconds at each point], breaks: [{ km, at, minutes }] }.
//
// How the model works. A route or a track is cut into cells of about 50 m, its heights smoothed (Gaussian, 100 m) so
// that a barometer's noise and a terrain model's give much the same gradients. The moving time of a cell is its length
// times the product of:
//   - pace(gradient), a table in steps of 1%, up and down;
//   - bends: slower the more the line turns around there (radians per 100 m), most on the flat (towns) and on
//     descents (braking), hardly on climbs;
//   - tired: climbing gets slower with the hours already ridden (the flat and descents do not, the data say);
//   - ends: the first and last 3 km are slower (getting out of and into a town);
//   - the whole outing: short rides (under 30 km) and hilly ones are a little slower everywhere; on foot, long ones.
// These are fitted together on the timed tracks. Each ride first gets its own factor (a good day, wind, company), so
// a gradient mostly met on slow rides is not taken for a slow gradient; the median of these factors, recent rides
// counting most, sets the level.
// Where there is little data (above about 12%, on foot today) the table leans on a prior: going uphill by bike the
// speed that your own power on climbs of 4 to 9% gives, down to pushing the bike; downhill a curve that is fastest
// around -7% and slower when it is steeper, scaled to your descents.
//
// On foot there are no timed tracks yet, only each activity's distance, climbing and times. So the shape of the
// pace-by-gradient curve is a fixed one for running and one for walking (Tobler's), and three numbers are fitted for
// each: the flat pace, how strongly hills count (taking an activity as a loop, half up and half down) and how much
// slower ones over 12 km are. Trail runs use the runs' curve at a level taken from the trail runs and the hilly runs. That
// is also the prior for foot tracks: as soon as cairn has them, they are used just as the rides' are.
//
// Breaks: short stops (under 3 minutes: lights, photos) come at a rate per hour and are spread evenly. Longer breaks:
// their number and their total grow with the moving hours, after a first stretch without any; the middle one is the
// longest (the café). They are placed evenly in time, moved to the top of a climb when one is near (that is where you
// stop most) and otherwise away from steep ground.
//
// The model is kept in <dataDir>/style.json and made again when cairn's activities or tracks change. A quarter of the
// activities (by a hash of the id) is held out to measure the error; the model in use is then fitted on all.
//
// The model also checks itself. check() keeps a running record in <dataDir>/checks.json: each ride, run and trail run
// predicted by the model fitted on what came before it (walk), against what it took. A new activity is predicted by a
// fit on all that is older; the past is walked through the same way, in chunks of at most 25 activities or 90 days that
// share one fit. That takes about a minute the first time and a few seconds later, in a thread of its own. The record has no names and no places.
// From the record come (all of it worked out from earlier activities only, so its errors are honest ones):
//   - a correction from recent form, for the moving and for the total time apart: the weighted mean of the last log
//     ratios, pulled towards none when they are few or old. It is used only for a sport where it made the mean error
//     smaller, over the whole record and over the last 100 as well;
//   - the range of a predicted time: the middle two thirds of how far off the outings of about that length were.
//   node style.js --report     prints both errors, only totals

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const VERSION = 1;           // raise when the model changes: the kept one is then made again
const STEP = 50;             // m, a cell
const SIGMA = 100;           // m, smoothing of the heights
const MAXG = 30;             // %, the table goes from -MAXG to MAXG
const BINS = 2 * MAXG + 1;
const PRIOR_M = 5000;        // the prior weighs as much as this many metres of track, in each bin of the table
const ENDS_M = 3000;
const TIRED_MAX_H = 8;
const LONG_KM = 12;          // on foot the pace falls beyond this
const SHORT_KM = 30;         // rides shorter than this are slower
const HALF_LIFE = 3 * 365 * 86400;  // s: how fast an old activity stops counting for the level (form changes)
const LONG_BREAK = 180;      // s; shorter stops are spread evenly
const UP = 0.03;             // the gradient from which a cell counts as climbing
const TOP_GAIN = 80;         // m up before and
const TOP_DROP = 60;         // m down after make a top
const ZONES = [-0.08, -0.045, -0.02, 0, 0.02, 0.045];  // gradients between which the effect of bends is interpolated

const CHECKS_VERSION = 1;    // raise when what is recorded changes: the record is then made again
const CHECKED = { ride: ['ride'], foot: ['run', 'trail'] };  // what is planned here, by what is fitted together
const CHECK_FROM = 40;       // activities before the first prediction
const CHUNK = 25, CHUNK_S = 90 * 86400;  // activities, and seconds, predicted with one fit
const FORM = { half: 10, halfLife: 90 * 86400, shrink: 5, clip: 0.25, max: 0.15, last: 60 };  // half: activities; clip, max: of a log ratio
const LATELY = 100, GAIN = 0.98;  // the correction is used when it made the mean error at least 2% smaller, over all and over so many last activities
const LENGTHS = [1.5, 4];    // predicted moving hours between the length classes of the ranges
const RANGE = [1 / 6, 5 / 6], RANGE_LAST = 150, RANGE_MIN = 20, RANGE_NEAR = 40;
const HILLY_RUN = 25;        // m/km; such runs say something about trail runs

const SPORTS = { ride: ['Ride'], run: ['Run'], trail: ['TrailRun'], hike: ['Hike'] };
// how a sport's standstill is told from slow movement (m/s): below `still`, or below `gap` over a gap of a minute
const STOP = { ride: { still: 0.7, gap: 1.5, go: 4 }, foot: { still: 0.3, gap: 0.6, go: 1.2 } };

// pace relative to the flat, by gradient in %
const RUN_SHAPE = [[-30, 1.6], [-20, 1.15], [-10, 0.92], [-5, 0.94], [0, 1], [5, 1.22], [10, 1.55], [15, 2], [20, 2.55], [30, 3.8]];
const DESCENT = [[-30, 12], [-20, 20], [-15, 28], [-12, 34], [-9, 39], [-7, 40], [-5, 38], [-3, 34], [-1, 29.5], [0, 27]];  // km/h by bike
const tobler = g => Math.exp(3.5 * (Math.abs(g / 100 + 0.05) - 0.05));

const NO_EFFECTS = { bends: ZONES.map(() => 0), tired: 0, ends: 0, long: 0, short: 0, hilly: 0, usualTurn: ZONES.map(() => 0) };
const BREAKS = {  // before anything is learned
  ride: { short: 2.5, total: { from: 1.5, perHour: 10 }, count: { from: 1, perHour: 0.6 }, longest: 0.5 },
  foot: { short: 0, total: { from: 1, perHour: 8 }, count: { from: 0.75, perHour: 0.6 }, longest: 0.5 }
};
const FLAT = { run: 330, trail: 400, hike: 780 };  // s/km

// --- small maths ---

const total = v => { let s = 0; for (const x of v) s += x; return s; };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const sum = v => v.reduce((a, b) => a + b, 0);
const sorted = v => v.filter(Number.isFinite).sort((a, b) => a - b);
function quantile(v, p) {
  const s = sorted(v);
  return s.length ? s[Math.floor(p * (s.length - 1))] : null;
}
function weightedMedian(v, w) {
  const order = v.map((x, i) => [x, w[i]]).sort((a, b) => a[0] - b[0]), half = sum(w) / 2;
  let s = 0;
  for (const [x, wx] of order) { s += wx; if (s >= half) return x; }
  return null;
}
function interpolate(table, x) {  // [[x, y], ...], held at its ends
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    const [a, ya] = table[i - 1], [b, yb] = table[i];
    if (x <= b) return ya + (yb - ya) * (x - a) / (b - a);
  }
  return table[table.length - 1][1];
}
const metres = (a, b) => Math.hypot((a[0] - b[0]) * 111320, (a[1] - b[1]) * 111320 * Math.cos(a[0] * Math.PI / 180));

// the weight of each of these start times (epoch seconds), the newest 1
function recency(starts) {
  const known = starts.filter(Number.isFinite), newest = known.length ? Math.max(...known) : 0;
  return starts.map(s => 0.5 ** ((newest - (Number.isFinite(s) ? s : newest)) / HALF_LIFE));
}

// --- geometry: a line cut into cells ---

// heights at equal steps, smoothed with a Gaussian of `sigma` metres (cut off at the ends)
function smooth(ele, step, sigma = SIGMA) {
  const w = Math.ceil(3 * sigma / step), k = [];
  for (let j = 0; j <= w; j++) k.push(Math.exp(-0.5 * (j * step / sigma) ** 2));
  return ele.map((_, i) => {
    let a = 0, b = 0;
    for (let j = Math.max(0, i - w); j <= Math.min(ele.length - 1, i + w); j++) {
      const f = k[Math.abs(j - i)];
      a += f * ele[j]; b += f;
    }
    return a / b;
  });
}

// pts [[lat, lon]], heights (null where unknown) and optionally the distance (m) at each point -> { n, step, length,
// dist (m at each point), ele (n + 1 smoothed heights), grade, turn (n cells), gain, at(values): values at the n + 1 cell edges }
function cells(pts, ele, dist) {
  if (!dist) {
    dist = [0];
    for (let i = 1; i < pts.length; i++) dist.push(dist[i - 1] + metres(pts[i - 1], pts[i]));
  }
  const last = pts.length - 1, length = dist[last] || 0, n = Math.max(1, Math.round(length / STEP)), step = length / n;
  const seg = [], frac = [];
  for (let j = 0, k = 0; j <= n; j++) {
    const x = j === n ? length : j * step;
    while (k < last - 1 && dist[k + 1] < x) k++;
    seg.push(k);
    const d = last > 0 ? dist[k + 1] - dist[k] : 0;
    frac.push(d > 0 ? clamp((x - dist[k]) / d, 0, 1) : 0);
  }
  const at = v => seg.map((k, j) => (last > 0 ? v[k] + frac[j] * (v[k + 1] - v[k]) : v[0]));
  let known = (ele || []).find(Number.isFinite) ?? 0;
  const filled = pts.map((_, i) => { if (ele && Number.isFinite(ele[i])) known = ele[i]; return known; });
  const s = step > 0 ? smooth(at(filled), step) : at(filled);
  const lat = at(pts.map(p => p[0])), lon = at(pts.map(p => p[1])), k = Math.cos(lat[0] * Math.PI / 180);
  // how much the line turns at an edge (radians), measured over two cells before and after it
  const corner = new Float64Array(n + 1);
  for (let j = 2; j + 2 <= n; j++) {
    const a = Math.atan2((lon[j] - lon[j - 2]) * k, lat[j] - lat[j - 2]), b = Math.atan2((lon[j + 2] - lon[j]) * k, lat[j + 2] - lat[j]);
    corner[j] = Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a)));
  }
  const grade = new Float64Array(n), turn = new Float64Array(n);
  let gain = 0;
  for (let i = 0; i < n; i++) {
    grade[i] = step > 0 ? (s[i + 1] - s[i]) / step : 0;
    gain += Math.max(0, s[i + 1] - s[i]);
    let a = 0, c = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(n, i + 4); j++) { a += corner[j]; c++; }
    turn[i] = a / c;
  }
  return { n, step, length, dist, ele: s, grade, turn, gain, at };
}

// the tops of climbs: [{ i (cell edge), gain }]
function tops(ele) {
  const out = [];
  let low = ele[0], high = 0, up = false;
  for (let i = 1; i < ele.length; i++) {
    if (!up) {
      if (ele[i] < low) low = ele[i];
      else if (ele[i] - low >= TOP_GAIN) { up = true; high = i; }
    } else if (ele[i] > ele[high]) high = i;
    else if (ele[high] - ele[i] >= TOP_DROP) {
      out.push({ i: high, gain: ele[high] - low });
      up = false; low = ele[i];
    }
  }
  return out;
}

const biggestClimb = ele => Math.max(0, ...tops([...ele, ele[ele.length - 1] - TOP_DROP]).map(t => t.gain));

// --- speed ---

function fromBins(pace, grade) {
  const x = clamp(grade * 100, -MAXG, MAXG) + MAXG, i = Math.min(BINS - 2, Math.floor(x));
  return pace[i] + (x - i) * (pace[i + 1] - pace[i]);
}
const tableOf = f => Array.from({ length: BINS }, (_, i) => f(i - MAXG));

// where a gradient lies between the ZONES: 2.25 is a quarter of the way from zone 2 to 3
function zoneAt(grade) {
  if (grade <= ZONES[0]) return 0;
  for (let z = 1; z < ZONES.length; z++) if (grade <= ZONES[z]) return z - 1 + (grade - ZONES[z - 1]) / (ZONES[z] - ZONES[z - 1]);
  return ZONES.length - 1;
}
function between(v, x) {
  const i = Math.min(v.length - 2, Math.floor(x));
  return v[i] + (x - i) * (v[i + 1] - v[i]);
}
const nearEnd = (x, length) => Math.max(0, 1 - x / ENDS_M) + Math.max(0, 1 - (length - x) / ENDS_M);
const longRun = km => Math.log(Math.max(km, LONG_KM) / LONG_KM);
const shortRide = km => Math.log(SHORT_KM / clamp(km, 3, SHORT_KM));
const hilliness = c => Math.min(20, c.length ? c.gain / c.length * 1000 : 0) / 10;
// the factor of a whole outing: long (on foot), short and hilly (by bike)
const whole = (model, c) => Math.exp(model.long * longRun(c.length / 1000) + model.short * shortRide(c.length / 1000) + model.hilly * hilliness(c));

// moving seconds of each cell
function cellTimes(model, c) {
  const out = new Float64Array(c.n), far = whole(model, c);
  let t = 0;
  for (let i = 0; i < c.n; i++) {
    const g = c.grade[i];
    let f = far * (1 + between(model.bends, zoneAt(g)) * c.turn[i]) * (1 + model.ends * nearEnd((i + 0.5) * c.step, c.length));
    if (g > UP) f *= 1 + model.tired * Math.min(TIRED_MAX_H, t / 3600);
    out[i] = c.step * fromBins(model.pace, g) * f;
    t += out[i];
  }
  return out;
}

// the speed (m/s) by bike that `wkg` watts per kg of rider and bike give on a gradient; pushing the bike at the least
function climbSpeed(wkg, grade) {
  const th = Math.atan(grade);
  let lo = 0, hi = 30;
  for (let i = 0; i < 40; i++) {
    const v = (lo + hi) / 2;
    if ((9.81 * (Math.sin(th) + 0.005 * Math.cos(th)) * v + 0.5 * 1.1 * 0.38 / 85 * v ** 3) / 0.975 > wkg) hi = v; else lo = v;
  }
  return Math.max(lo, 1);
}

// the bike's table with nothing or little learned: power uphill, a braking curve downhill, both scaled to `seen`
// ({ T, D }: seconds and metres in each bin)
function bikePrior(seen) {
  const ratio = (from, to, prior) => {
    let t = 0, p = 0;
    for (let b = from; b <= to; b++) if (seen) { t += seen.T[b + MAXG]; p += seen.D[b + MAXG] * prior(b); }
    return { t, p };
  };
  const down = b => 3.6 / interpolate(DESCENT, b);
  const { t, p } = ratio(-9, -4, down), scale = (t + 100) / (p + 100);
  let wkg = 2.2;
  if (seen && sum(tableRange(seen.D, 4, 9)) > 2000) {
    let lo = 0.8, hi = 5;
    for (let i = 0; i < 25; i++) {
      wkg = (lo + hi) / 2;
      const r = ratio(4, 9, b => 1 / climbSpeed(wkg, b / 100));
      if (r.p > r.t) lo = wkg; else hi = wkg;
    }
  }
  return tableOf(b => (b <= 0 ? down(b) * scale : Math.max(1 / climbSpeed(wkg, b / 100), b < 3 ? down(0) * scale : 0)));
}
const tableRange = (v, from, to) => Array.from(v).slice(from + MAXG, to + MAXG + 1);

// --- a track: cells, their moving time, and the stops ---

// null when it is too short to say anything
function readTrack(track, kind) {
  const { pts, t, alt } = track, stop = STOP[kind], n = Math.min(pts.length, t.length);
  if (n < 20) return null;
  const c = cells(pts.slice(0, n), alt);
  if (c.length < 1000) return null;
  const moved = [0], stops = [];
  for (let i = 1; i < n; i++) {
    const dt = Math.max(0, t[i] - t[i - 1]), d = c.dist[i] - c.dist[i - 1], v = dt ? d / dt : stop.go;
    let going = dt;
    if (v < stop.still || (dt > 60 && v < stop.gap)) {
      going = Math.min(dt, d / stop.go);
      const last = stops[stops.length - 1];
      if (last && c.dist[i - 1] - last.at < 300) last.s += dt - going;  // the same stop, pushing the bike about
      else stops.push({ at: c.dist[i - 1], s: dt - going });
    }
    moved.push(moved[i - 1] + going);
  }
  const edge = c.at(moved), time = new Float64Array(c.n);
  for (let i = 0; i < c.n; i++) time[i] = edge[i + 1] - edge[i];
  return { n: c.n, step: c.step, length: c.length, grade: Float32Array.from(c.grade), turn: Float32Array.from(c.turn), time,
    gain: c.gain, climb: biggestClimb(c.ele), moving: moved[n - 1], elapsed: t[n - 1] - t[0], stops: stops.filter(s => s.s > 5) };
}

// --- fitting ---

// The table and the effects from tracks. prior(seen) gives the table to lean on; base: the model to start from (its
// effects stay as they are when there is no data).
function fitSpeed(rides, prior, base, kind) {
  const model = { ...base, bends: [...base.bends], pace: prior(null) };
  if (!rides.length) return model;
  const few = rides.length / (rides.length + 5), nz = ZONES.length, steepest = kind === 'ride' ? 0.22 : MAXG / 100;
  const recent = recency(rides.map(r => r.start)), weight = rides.map((r, k) => recent[k] * Math.min(r.moving, 4 * 3600)), factor = rides.map(() => 1);
  const pre = rides.map(r => {  // per cell: place in the table, among the zones, near an end, hours ridden
    const bin = new Float32Array(r.n), zone = new Float32Array(r.n), end = new Float32Array(r.n), hours = new Float32Array(r.n);
    let t = 0;
    for (let i = 0; i < r.n; i++) {
      bin[i] = clamp(r.grade[i] * 100, -MAXG, MAXG) + MAXG; zone[i] = zoneAt(r.grade[i]);
      end[i] = nearEnd((i + 0.5) * r.step, r.length); hours[i] = Math.min(TIRED_MAX_H, t / 3600);
      t += r.time[i];
    }
    return { bin, zone, end, hours };
  });
  model.usualTurn = ZONES.map((_, z) => {  // how much the line bends as a rule, for describe()
    let a = 0, w = 0;
    rides.forEach((r, k) => { for (let i = 0; i < r.n; i++) { const f = Math.max(0, 1 - Math.abs(pre[k].zone[i] - z)); a += f * r.turn[i]; w += f; } });
    return w ? a / w : 0;
  });
  for (let round = 0; round < 8; round++) {
    const T = new Float64Array(BINS), D = new Float64Array(BINS);
    // for the slope of time against an effect: sums of weight, x, y, xx, xy
    const slopes = Array.from({ length: nz + 2 }, () => new Float64Array(5));
    const note = (s, w, x, y) => { s[0] += w; s[1] += w * x; s[2] += w * y; s[3] += w * x * x; s[4] += w * x * y; };
    rides.forEach((r, k) => {
      const own = factor[k] * whole(model, r), { bin, zone, end, hours } = pre[k];
      for (let i = 0; i < r.n; i++) {
        const up = r.grade[i] > UP, bend = 1 + between(model.bends, zone[i]) * r.turn[i], tired = up ? 1 + model.tired * hours[i] : 1;
        const ends = 1 + model.ends * end[i], all = bend * tired * ends, y = r.time[i] / own;
        const b = Math.min(BINS - 2, Math.floor(bin[i])), f = bin[i] - b;
        if (Math.abs(r.grade[i]) > steepest) continue;  // a jump of the barometer, not a road
        T[b] += (1 - f) * y / all; T[b + 1] += f * y / all;
        D[b] += (1 - f) * r.step; D[b + 1] += f * r.step;
        if (round === 0) continue;
        const e = r.step * between(model.pace, bin[i]), q = Math.min(4, y / (e * all));  // 1 = as expected
        const z = Math.min(nz - 2, Math.floor(zone[i]));
        note(slopes[z], (1 - zone[i] + z) * e, r.turn[i], q * bend);
        note(slopes[z + 1], (zone[i] - z) * e, r.turn[i], q * bend);
        if (up) note(slopes[nz], e, hours[i], q * tired);
        note(slopes[nz + 1], e, end[i], q * ends);
      }
    });
    const lean = prior({ T, D });
    model.pace = lean.map((p, i) => (T[i] + p * PRIOR_M) / (D[i] + PRIOR_M));
    for (let i = MAXG + 1; i < BINS; i++) model.pace[i] = Math.max(model.pace[i], model.pace[i - 1]);  // steeper is never faster
    if (round > 0) {
      const slope = ([w, x, y, xx, xy], most) => {
        const v = w * xx - x * x;
        if (!(v > 1e-9 * w * w)) return 0;
        const b = (w * xy - x * y) / v, a = (y - b * x) / w;
        return few * clamp(a > 0 ? b / a : 0, 0, most);
      };
      for (let z = 0; z < nz; z++) model.bends[z] = slope(slopes[z], 2);
      model.tired = slope(slopes[nz], 0.1);
      model.ends = slope(slopes[nz + 1], 0.5);
    }
    rides.forEach((r, k) => { factor[k] = r.moving / total(cellTimes(model, r)); });
    if (kind === 'ride' && rides.length >= 40) {  // short and hilly rides, with the least absolute (log) error
      const rest = rides.map((r, k) => Math.log(factor[k] * whole(model, r))), x = rides.map(r => shortRide(r.length / 1000)), h = rides.map(hilliness);
      const old = rides.map(r => whole(model, r));
      let best = Infinity;
      for (let short = 0; short <= 0.3; short += 0.02) for (let hilly = 0; hilly <= 0.1; hilly += 0.01) {
        const off = rest.map((v, k) => v - short * x[k] - hilly * h[k]), mid = weightedMedian(off, weight);
        const err = sum(off.map((v, k) => weight[k] * Math.abs(v - mid)));
        if (err < best) { best = err; Object.assign(model, { short, hilly }); }
      }
      rides.forEach((r, k) => { factor[k] *= old[k] / whole(model, r); });
    }
    const level = Math.exp(few * Math.log(weightedMedian(factor, weight)));
    model.pace = model.pace.map(p => p * level);
    factor.forEach((f, k) => { factor[k] = f / level; });
  }
  return model;
}

// y = max(0, perHour * (hours - from)), the line with the least absolute error
function hinge(hours, y, fallback) {
  if (hours.length < 5) return fallback;
  let best = null;
  for (let from = 0; from <= 3; from += 0.25) {
    const in_ = hours.map((h, i) => [h - from, y[i]]).filter(p => p[0] > 0.1);
    if (in_.length < 5) continue;
    const perHour = Math.max(0, weightedMedian(in_.map(p => p[1] / p[0]), in_.map(p => p[0])));
    const err = sum(hours.map((h, i) => Math.abs(y[i] - Math.max(0, perHour * (h - from)))));
    if (!best || err < best.err) best = { from, perHour, err };
  }
  return best ? { from: best.from, perHour: best.perHour } : fallback;
}
const hingeAt = (h, hours) => Math.max(0, h.perHour * (hours - h.from));

function fitBreaks(rides, fallback) {
  if (rides.length < 20) return fallback;
  const hours = rides.map(r => r.moving / 3600), long = rides.map(r => r.stops.filter(s => s.s >= LONG_BREAK));
  const several = long.filter(l => l.length > 1);
  return {
    short: quantile(rides.map((r, i) => sum(r.stops.filter(s => s.s < LONG_BREAK).map(s => s.s)) / 60 / hours[i]), 0.5),
    total: hinge(hours, long.map(l => sum(l.map(s => s.s)) / 60), fallback.total),
    count: hinge(hours, long.map(l => l.length), fallback.count),
    longest: several.length >= 5 ? quantile(several.map(l => Math.max(...l.map(s => s.s)) / sum(l.map(s => s.s))), 0.5) : fallback.longest
  };
}

// --- on foot, from the summaries ---

// The pace of a loop with `perKm` metres of climbing per km against the flat: half up, half down
// (in %, on average 2 * perKm / 10), the gradients spread as in real hills: many gentle, a few steep (exponential, by quarters)
const SPREAD = [0.137, 0.477, 0.98, 2.406];
const loop = (shape, perKm) => sum(SPREAD.map(f => shape(f * perKm / 5) + shape(-f * perKm / 5))) / 8;
const hillFactor = (m, perKm) => 1 + m.hills * (loop(m.shape, perKm) - 1);
const summaryMoving = (m, a) => m.flat * a.distance * hillFactor(m, perKmOf(a)) * Math.exp(m.long * longRun(a.distance));
const perKmOf = a => (a.elevation > 0 ? a.elevation / a.distance : 0);
const usable = (a, fastest) => a.distance >= 1 && a.moving_time >= 300 && a.elapsed_time >= a.moving_time * 0.99 &&
  a.distance / a.moving_time * 3600 < fastest && perKmOf(a) < 200;

// flat pace (s/km), weight of the hills and of the length, with the least absolute (log) error
function fitSummaries(list, shape, flat) {
  const m = { flat, hills: 1, long: 0.08, shape };
  if (list.length < 20) return m;
  const y = list.map(a => Math.log(a.moving_time / a.distance)), h = list.map(a => loop(shape, perKmOf(a)) - 1);
  const known = list.map(a => a.elevation > 0), l = list.map(a => longRun(a.distance));
  const recent = recency(list.map(a => a.start)), w = list.map((a, i) => recent[i] * (1 + perKmOf(a) / 10));  // the few hilly ones say most about hills
  let best = Infinity;
  for (let hills = 0; hills <= 2.5; hills += 0.1) for (let long = 0; long <= 0.2; long += 0.02) {
    const rest = y.map((v, i) => v - (known[i] ? Math.log(1 + hills * h[i]) : 0) - long * l[i]);
    const mid = weightedMedian(rest, w), err = sum(rest.map((r, i) => w[i] * Math.abs(r - mid)));
    if (err < best) { best = err; Object.assign(m, { flat: Math.exp(mid), hills, long }); }
  }
  return m;
}

const runShape = g => interpolate(RUN_SHAPE, g);

// { run, trail, hike }: summary models
function fitFoot(acts) {
  const of = (sport, fastest) => acts.filter(a => SPORTS[sport].includes(a.sport) && usable(a, fastest));
  const runs = of('run', 22), run = fitSummaries(runs, runShape, FLAT.run);
  const hike = fitSummaries(of('hike', 9), tobler, FLAT.hike);
  // trail: the runs' curve at the level of the trail runs and the hilly runs, leaning on a run 10% slower when few
  const own = of('trail', 22), trails = [...own, ...runs.filter(a => perKmOf(a) >= HILLY_RUN)];
  const off = trails.length ? weightedMedian(trails.map(a => a.moving_time / summaryMoving(run, a)), recency(trails.map(a => a.start))) : 1.1;
  const w = trails.length / (trails.length + 3);
  const trail = { ...run, flat: run.flat * (w * off + (1 - w) * 1.1) };
  const rest = (list, m) => ({ ...m, breaks: { ...BREAKS.foot, total: hinge(list.map(a => a.moving_time / 3600), list.map(a => (a.elapsed_time - a.moving_time) / 60), BREAKS.foot.total) }, n: list.length });
  return { run: rest(runs, run), trail: { ...rest(own.length >= 5 ? own : trails, trail), n: trails.length }, hike: rest(of('hike', 9), hike) };
}
const footTable = m => tableOf(g => m.flat / 1000 * Math.max(0.5, 1 + m.hills * (m.shape(g) - 1)));

// --- the whole model ---

function build(acts, tracks, sports = Object.keys(SPORTS)) {
  const foot = sports.some(s => s !== 'ride') ? fitFoot(acts) : null, models = {};
  if (sports.includes('ride')) models.ride = { ...fitSpeed(tracks.ride, bikePrior, NO_EFFECTS, 'ride'), breaks: fitBreaks(tracks.ride, BREAKS.ride), activities: tracks.ride.length, tracks: tracks.ride.length };
  for (const sport of ['run', 'trail', 'hike'].filter(s => sports.includes(s))) {
    const m = foot[sport], table = footTable(m);
    models[sport] = { ...fitSpeed(tracks[sport], () => table, { ...NO_EFFECTS, long: m.long }, 'foot'), breaks: fitBreaks(tracks[sport], m.breaks),
      activities: m.n, tracks: tracks[sport].length };
  }
  return { models, foot };
}

const breakMinutes = (b, movingS) => {  // { long, short } in all
  const h = movingS / 3600, long = hingeAt(b.total, h);
  return long * 60 < LONG_BREAK ? { long: 0, short: b.short * h + long } : { long, short: b.short * h };
};

const withBreaks = (b, moving) => { const { long, short } = breakMinutes(b, moving); return moving + 60 * (long + short); };

// Where the long breaks of a route come: [{ i (cell edge), minutes }]. ends: moving seconds at each cell edge
function placeBreaks(b, c, ends) {
  const moving = ends[c.n], { long } = breakMinutes(b, moving);
  if (!long) return [];
  const n = clamp(Math.round(hingeAt(b.count, moving / 3600)), 1, Math.max(1, Math.floor(long * 60 / LONG_BREAK)));
  const share = moving / (n + 1), reach = 0.4 * share, high = new Map(tops(c.ele).map(t => [t.i, t.gain]));
  const middle = Math.floor(n / 2), longest = n === 1 ? 1 : Math.max(1 / n, Math.min(b.longest, 1 - (n - 1) * LONG_BREAK / 60 / long));
  const out = [];
  let i = 1;
  for (let k = 0; k < n; k++) {
    const target = (k + 1) * share;
    let best = null, bestScore = Infinity;
    for (; i < c.n && ends[i] <= target + reach; i++) {
      const off = Math.abs(ends[i] - target) / reach;
      if (off > 1) continue;
      const steep = Math.abs(c.grade[i]) > UP || Math.abs(c.grade[i - 1]) > UP;
      const score = high.has(i) ? off - 2 - Math.min(1, high.get(i) / 500) : off + (steep ? 1 : 0);
      if (score < bestScore) { bestScore = score; best = i; }
    }
    if (best !== null) out.push({ i: best, minutes: long * (k === middle ? longest : (1 - longest) / (n - 1)) });
  }
  const lost = long / (sum(out.map(o => o.minutes)) || 1);  // a very short route may have no cell for one
  return out.map(o => ({ i: o.i, minutes: o.minutes * lost }));
}

// seconds after the start at each point of a route; breaks: true, false or a scale (0.5: half as long);
// form: the factors of the moving and of the total time (the breaks take up the difference)
function offsets(model, route, breaks = true, form = { moving: 1, elapsed: 1 }) {
  const scale = breaks === true ? 1 : Math.max(0, Number(breaks) || 0);
  const pts = route.pts;
  if (!pts.length) return { t: [], breaks: [], moving: 0, elapsed: 0 };
  const c = cells(pts, pts.map(p => p[2]), route.km && route.km.length === pts.length ? route.km.map(k => k * 1000) : undefined);
  const time = cellTimes(model, c), ends = [0];
  for (let i = 0; i < c.n; i++) ends.push(ends[i] + time[i]);
  const usual = breakMinutes(model.breaks, ends[c.n]), stops = scale ? placeBreaks(model.breaks, c, ends) : [];
  const moving = ends[c.n] * form.moving, rest = Math.max(0, withBreaks(model.breaks, ends[c.n]) * form.elapsed - moving) / 60;
  const long = Math.min(usual.long, rest);
  for (const s of stops) s.minutes *= long / usual.long;
  for (let i = 0; i < c.n; i++) { time[i] *= form.moving; ends[i + 1] *= form.moving; }
  const slower = 1 + (moving ? scale * (rest - long) * 60 / moving : 0);
  const t = [];
  let rested = 0, k = 0;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const x = c.step ? Math.min(c.n, c.dist[i] / c.step) : 0, j = Math.min(c.n - 1, Math.floor(x));
    while (k < stops.length && stops[k].i < x) {  // the break is over at the points after it
      const { i: e, minutes } = stops[k++];
      out.push({ km: Math.round(e * c.step) / 1000, after: ends[e] * slower + rested, minutes: Math.round(minutes * scale) });
      rested += minutes * scale * 60;
    }
    const s = Math.round(((ends[j] + (x - j) * time[j]) * slower + rested) * 1000) / 1000;
    t.push(i ? Math.max(s, t[i - 1] + 0.001) : 0);  // two points at one place: still later
  }
  return { t, breaks: out, moving, elapsed: t[t.length - 1] };
}

// --- how good it is ---

const heldOut = id => crypto.createHash('md5').update(String(id)).digest()[0] % 4 === 0;
const isMountain = r => r.gain / r.length >= 0.01 || r.climb >= 300;

function errors(list) {  // [[predicted, real], ...]
  const e = list.map(([p, r]) => p / r - 1), r3 = v => (v === null ? null : Math.round(v * 1000) / 1000);
  return { n: e.length, median: r3(quantile(e.map(Math.abs), 0.5)), p90: r3(quantile(e.map(Math.abs), 0.9)), bias: r3(quantile(e, 0.5)) };
}

function validate(acts, tracks, isTest = heldOut) {
  const newest = Math.max(0, ...acts.map(a => a.start).filter(Number.isFinite)), lately = r => r.start > newest - 2 * 365 * 86400;
  const out = {}, part = test => Object.fromEntries(Object.entries(tracks).map(([s, l]) => [s, l.filter(r => isTest(r.id) === test)]));
  const { models, foot } = build(acts.filter(a => !isTest(a.id)), part(false)), test = part(true);
  const table = (rows, groups) => Object.fromEntries(Object.entries(groups).map(([name, f]) => {
    const l = rows.filter(r => f(r.of, r.moving));
    return [name, { moving: errors(l.map(r => [r.moving, r.of.moving])), elapsed: errors(l.map(r => [r.elapsed, r.of.elapsed])) }];
  }));
  for (const sport of Object.keys(SPORTS)) {
    const m = models[sport];
    const rows = test[sport].map(r => { const moving = total(cellTimes(m, r)); return { of: r, moving, elapsed: withBreaks(m.breaks, moving) }; });
    if (sport === 'ride' || rows.length >= 20) {
      out[sport] = { from: 'tracks', groups: table(rows, {
        all: () => true, 'under 20 km': r => r.length < 20000, '20 km and more': r => r.length >= 20000,
        mountain: r => r.length >= 20000 && isMountain(r), flat: r => r.length >= 20000 && !isMountain(r),
        'last two years': r => r.length >= 20000 && lately(r), 'mountain, last two years': r => r.length >= 20000 && isMountain(r) && lately(r),
        'over 5 h': (r, moving) => moving > 5 * 3600, 'mountain, over 5 h': (r, moving) => moving > 5 * 3600 && isMountain(r) }) };
      continue;
    }
    const list = acts.filter(a => isTest(a.id) && SPORTS[sport].includes(a.sport) && usable(a, sport === 'hike' ? 9 : 22));
    const f = foot[sport];
    const sums = list.map(a => { const moving = summaryMoving(f, a); return { of: { start: a.start, moving: a.moving_time, elapsed: a.elapsed_time, perKm: perKmOf(a), known: a.elevation > 0 }, moving, elapsed: withBreaks(f.breaks, moving) }; });
    out[sport] = { from: 'summaries', groups: table(sums, {
      all: () => true, 'climbing unknown': r => !r.known, 'flat (under 15 m/km)': r => r.known && r.perKm < 15, 'hilly (15 m/km and more)': r => r.perKm >= 15,
      'steep (40 m/km and more)': r => r.perKm >= 40, 'last two years': lately, 'over 2 h': (r, moving) => moving > 2 * 3600 }) };
  }
  return out;
}

// --- the record: each activity predicted from what came before it ---

const rounded = Math.round;

// what can be checked, in time order: [{ id, sport, start, date, track } or { ..., act }] (a timed track where there is one)
function checkable(acts, tracks, sports) {
  const tracked = new Map(sports.flatMap(s => tracks[s].map(r => [String(r.id), r]))), out = [];
  for (const a of acts) {
    const sport = sports.find(s => SPORTS[s].includes(a.sport)), track = tracked.get(String(a.id));
    if (!sport || !Number.isFinite(a.start) || !(track || (sport !== 'ride' && usable(a, 22)))) continue;
    const date = /^\d{4}-\d\d-\d\d/.test(a.date) ? a.date.slice(0, 10) : new Date(a.start * 1000).toISOString().slice(0, 10);
    out.push({ id: a.id, sport, start: a.start, date, ...(track ? { track } : { act: a }),
      actual: track ? { moving: rounded(track.moving), elapsed: rounded(track.elapsed) } : { moving: rounded(a.moving_time), elapsed: rounded(a.elapsed_time) } });
  }
  return out.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
}

// the items without a record that still holds; the first CHECK_FROM have nothing to be predicted from
function unchecked(items, records) {
  const had = new Map(records.map(r => [String(r.id), r]));
  const holds = (r, it) => r && r.sport === it.sport && r.actual.moving === it.actual.moving && r.actual.elapsed === it.actual.elapsed;
  return items.filter((it, i) => i >= CHECK_FROM && !holds(had.get(String(it.id)), it));
}

// records of these (in time order), each chunk predicted by a fit on everything older than its first one
function walk(items, missing, sports) {
  const out = [];
  for (let k = 0; k < missing.length;) {
    const first = missing[k], before = items.slice(0, items.findIndex(it => it.id === first.id)), tracks = {};
    for (const s of Object.keys(SPORTS)) tracks[s] = before.filter(it => it.sport === s && it.track).map(it => it.track);
    // on foot every activity's summary counts, tracked or not, as in the model in use
    const { models, foot } = build(before.map(it => it.act || it.summary).filter(Boolean), tracks, sports);
    for (const from = k; k < missing.length && k < from + CHUNK && missing[k].start <= first.start + CHUNK_S; k++) {
      const { id, sport, start, date, actual, track, act } = missing[k];
      const moving = track ? total(cellTimes(models[sport], track)) : summaryMoving(foot[sport], act);
      const elapsed = withBreaks((track ? models : foot)[sport].breaks, moving), gain = track ? track.gain : act.elevation;
      out.push({ id, date, start, sport, km: Math.round(track ? track.length / 100 : act.distance * 10) / 10, gain: gain > 0 ? rounded(gain) : null,
        predicted: { moving: rounded(moving), elapsed: rounded(elapsed) }, actual });
    }
  }
  return out;
}

// walk() in a thread of its own, so that the page is served meanwhile
const walkAside = jobs => new Promise((resolve, reject) => {
  const w = new Worker(__filename, { workerData: { walk: jobs } });
  w.once('message', resolve);
  w.once('error', reject);
  w.once('exit', code => reject(new Error(`the check stopped (${code})`)));  // after a message this changes nothing
});

// --- what the record says ---

const median = v => quantile(v, 0.5);

// how the last activities before number i differ from the prediction, as a log ratio, at the time `now`
function form(list, off, i, now) {
  let s = 0, w = 0;
  for (let j = i - 1; j >= Math.max(0, i - FORM.last); j--) {
    const k = 0.5 ** ((i - 1 - j) / FORM.half + Math.max(0, now - list[j].start) / FORM.halfLife);
    s += k * clamp(off[j], -FORM.clip, FORM.clip); w += k;
  }
  return clamp(s / (w + FORM.shrink), -FORM.max, FORM.max);
}

// One sport's records in time order; what: 'moving' or 'elapsed'. off: log ratios of real to predicted, factor: the
// correction that was in use for each, always: the one that would have been without the condition; next(now): for a new one
function judge(list, what) {
  const off = list.map(r => Math.log(r.actual[what] / r.predicted[what])), factor = [], always = [];
  const plain = [0], better = [0];  // the sizes of the errors, summed up to each (one wild day counts no more than the clip)
  const add = (sums, x) => sums.push(sums[sums.length - 1] + Math.min(FORM.clip, Math.abs(x)));
  const less = (from, to) => better[to] - better[from] < GAIN * (plain[to] - plain[from]);
  const helps = i => i >= CHECK_FROM && less(0, i) && less(Math.max(0, i - LATELY), i);
  list.forEach((r, i) => {
    const c = form(list, off, i, r.start);
    always.push(Math.exp(c));
    factor.push(helps(i) ? Math.exp(c) : 1);
    add(plain, off[i]); add(better, off[i] - c);
  });
  const on = helps(list.length);
  return { off, factor, always, on, next: now => { const lately = form(list, off, list.length, now); return { lately, factor: on ? Math.exp(lately) : 1 }; } };
}

const corrected = (p, m, e) => ({ moving: p.moving * m, elapsed: Math.max(p.moving * m, p.elapsed * e) });
const lengthClass = moving => LENGTHS.filter(h => moving >= h * 3600).length;

// { sport: { list, moving, elapsed (from judge), used: the corrected predictions } }
function studied(records) {
  return Object.fromEntries(Object.values(CHECKED).flat().map(sport => {
    const list = records.filter(r => r.sport === sport), moving = judge(list, 'moving'), elapsed = judge(list, 'elapsed');
    return [sport, { list, moving, elapsed, used: list.map((r, i) => corrected(r.predicted, moving.factor[i], elapsed.factor[i])) }];
  }));
}

// the range of a new prediction ({ moving, elapsed }), or null with too little to go by
function likely(study, sport, p) {
  const of = s => study[s].list.map((r, i) => ({ r, used: study[s].used[i] }));
  let pool = of(sport);
  if (sport === 'trail' && pool.length < RANGE_MIN) pool = [...pool, ...of('run').filter(x => x.r.gain / x.r.km >= HILLY_RUN)].sort((a, b) => a.r.start - b.r.start);
  let near = pool.filter(x => lengthClass(x.used.moving) === lengthClass(p.moving)).slice(-RANGE_LAST);
  if (near.length < RANGE_MIN) {  // few that long: the nearest in length
    const far = x => Math.abs(Math.log(x.used.moving / p.moving));
    near = [...pool].sort((a, b) => far(a) - far(b)).slice(0, RANGE_NEAR);
  }
  if (near.length < RANGE_MIN || !(p.moving > 0)) return null;
  const range = what => {
    const off = near.map(x => x.r.actual[what] / x.used[what]);
    return [Math.min(1, quantile(off, RANGE[0])), Math.max(1, quantile(off, RANGE[1]))].map(f => Math.round(p[what] * f));
  };
  return { moving: range('moving'), elapsed: range('elapsed'), from: near.length };
}

// --- the module ---

function create({ cairn, dataDir, log = console.log, now = () => Date.now() }) {
  const file = path.join(dataDir, 'style.json'), checksFile = path.join(dataDir, 'checks.json');
  let kept = null, seen = null, tracksRead = null;  // the tracks a fit has read, until check() has used them
  let record = null, study = null, checking = null, failed = null;

  function write(to, value) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${to}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value));
      fs.renameSync(tmp, to);
    } catch (e) { log(`[style] ${e.message}`); }
  }

  function signature() {
    const acts = cairn.activities(), ids = cairn.trackIds();
    // reading the list again gives a new array only when the file changed
    if (seen && seen.acts === acts && seen.ids === ids.length && seen.last === ids[ids.length - 1]) return seen.key;
    const h = crypto.createHash('md5').update(`v${VERSION};${ids.join()};`);
    for (const a of acts) h.update(`${a.id},${a.sport},${a.distance},${a.moving_time},${a.elapsed_time},${a.elevation};`);
    seen = { acts, ids: ids.length, last: ids[ids.length - 1], key: h.digest('hex') };
    return seen.key;
  }

  function readTracks() {
    const sportOf = new Map(), out = { ride: [], run: [], trail: [], hike: [] };
    for (const a of cairn.activities()) {
      const s = Object.keys(SPORTS).find(k => SPORTS[k].includes(a.sport));
      if (s) sportOf.set(String(a.id), s);
    }
    for (const id of cairn.trackIds()) {
      const sport = sportOf.get(String(id)), track = sport && cairn.track(id);
      const r = track && readTrack(track, sport === 'ride' ? 'ride' : 'foot');
      // left out: under 3 km by bike, and what is no such activity (a lift or a wrong height, a drive, a standstill)
      if (!r || (sport === 'ride' && r.length < 3000) || r.gain / r.length > (sport === 'ride' ? 0.06 : 0.3)) continue;
      const kmh = r.length / r.moving * 3.6;
      if (sport === 'ride' ? kmh < 8 || kmh > 45 : kmh < 1 || kmh > 22) continue;
      out[sport].push({ id, start: track.start, ...r });
    }
    return out;
  }

  function fit() {
    const key = signature();
    if (kept && kept.key === key) return kept;
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (d.key === key) return (kept = d);
    } catch (_) { /* none yet */ }
    const began = Date.now(), acts = cairn.activities(), tracks = readTracks();
    const { models } = build(acts, tracks);
    kept = { key, made: new Date().toISOString(), models, validation: validate(acts, tracks) };
    kept.seconds = (Date.now() - began) / 1000;
    tracksRead = { key, tracks };
    log(`[style] fitted on ${tracks.ride.length} rides, ${sum(['run', 'trail', 'hike'].map(s => tracks[s].length))} tracks on foot in ${kept.seconds.toFixed(1)} s`);
    write(file, kept);
    return kept;
  }

  // the record as it is now: { key, records in time order } (empty before the first check)
  function records() {
    if (!record) {
      record = { version: CHECKS_VERSION, key: null, records: [] };
      try {
        const d = JSON.parse(fs.readFileSync(checksFile, 'utf8'));
        if (d.version === CHECKS_VERSION && Array.isArray(d.records)) record = d;
      } catch (_) { /* none yet */ }
    }
    return record;
  }

  // brings the record up to date with cairn; the promise is of the number of records made
  function check() {
    if (!checking) checking = update().finally(() => { checking = null; });
    return checking;
  }
  async function update() {
    const key = signature(), had = records();
    if (had.key === key || failed === key) { tracksRead = null; return 0; }
    const began = Date.now(), acts = cairn.activities(), tracks = tracksRead && tracksRead.key === key ? tracksRead.tracks : readTracks();
    tracksRead = null;
    const jobs = [], valid = new Set(), byId = new Map(acts.map(a => [String(a.id), a]));
    for (const sports of Object.values(CHECKED)) {
      const items = checkable(acts, tracks, sports), missing = unchecked(items, had.records), again = new Set(missing.map(it => it.id));
      for (const it of items) if (!again.has(it.id)) valid.add(String(it.id));
      if (sports !== CHECKED.ride) for (const it of items) if (it.track && usable(byId.get(String(it.id)), 22)) it.summary = byId.get(String(it.id));
      if (missing.length) jobs.push({ items, missing, sports });
    }
    let made = [];
    try { if (jobs.length) made = await walkAside(jobs); } catch (e) {
      failed = key;  // not again until the activities change
      log(`[style] ${e.message}`);
      return 0;
    }
    const all = [...had.records.filter(r => valid.has(String(r.id))), ...made].sort((a, b) => a.start - b.start);
    record = { version: CHECKS_VERSION, key, records: all };
    study = null;
    write(checksFile, record);
    if (made.length) log(`[style] ${made.length} activities checked against their prediction in ${((Date.now() - began) / 1000).toFixed(1)} s`);
    return made.length;
  }

  const studies = () => study || (study = studied(records().records));
  // the correction in use for a new prediction, with how the last ones differ (log ratios) whether it is used or not
  function formOf(sport) {
    const s = studies()[sport];
    if (!s) return { moving: 1, elapsed: 1, lately: { moving: 0, elapsed: 0 } };
    const m = s.moving.next(now() / 1000), e = s.elapsed.next(now() / 1000);
    return { moving: m.factor, elapsed: e.factor, lately: { moving: m.lately, elapsed: e.lately } };
  }

  // how good the predictions of a sport have been
  function checked(sport) {
    const s = studies()[sport], r3 = x => Math.round(x * 1000) / 1000;
    if (!s) return null;
    const n = Math.min(20, s.list.length), last = s.list.slice(-n), used = s.used.slice(-n), f = formOf(sport);
    const error = what => (n ? r3(median(last.map((r, i) => Math.abs(used[i][what] / r.actual[what] - 1)))) : null);
    const out = { n: s.list.length, last: n, moving: error('moving'), elapsed: error('elapsed'),
      lately: { moving: r3(Math.exp(f.lately.moving)), elapsed: r3(Math.exp(f.lately.elapsed)) }, correction: { moving: r3(f.moving), elapsed: r3(f.elapsed) } };
    return { ...out, text: sentence(sport, out) };
  }

  // for the page: no ids
  function checks() {
    const all = Object.values(studies()).flatMap(s => s.list.map((r, i) => ({ r, used: s.used[i] }))).sort((a, b) => b.r.start - a.r.start);
    const round = p => ({ moving: Math.round(p.moving), elapsed: Math.round(p.elapsed) });
    return {
      ready: records().key !== null, working: !!checking,
      sports: Object.fromEntries(Object.values(CHECKED).flat().map(s => [s, checked(s)])),
      recent: all.slice(0, 30).map(({ r, used }) => ({ date: r.date, sport: r.sport, km: r.km, gain: r.gain, predicted: round(used), actual: r.actual }))
    };
  }

  const modelOf = sport => {
    const m = Object.hasOwn(SPORTS, sport) && fit().models[sport];
    if (!m) throw Object.assign(new Error(`unknown sport ${sport}`), { status: 400 });
    return m;
  };

  // (start in epoch seconds) => timeline; the work is done once, here
  function timelineFor(route, { breaks = true } = {}) {
    const o = offsets(modelOf(route.sport), route, breaks, formOf(route.sport));
    return start => ({ t: o.t.map(s => start + s), breaks: o.breaks.map(b => ({ km: b.km, at: Math.round(start + b.after), minutes: b.minutes })) });
  }
  const timeline = (route, start, opts) => timelineFor(route, opts)(start);

  // seconds; likely: { moving: [from, to], elapsed: [from, to], from: the number of outings it rests on }, or null
  function duration(route) {
    const o = offsets(modelOf(route.sport), route, true, formOf(route.sport));
    return { moving: Math.round(o.moving), elapsed: Math.round(o.elapsed), likely: studies()[route.sport] ? likely(studies(), route.sport, o) : null };
  }

  function describe(sport) {
    const m = modelOf(sport);
    const kmh = g => { const z = zoneAt(g / 100); return 3.6 / (fromBins(m.pace, g / 100) * (1 + between(m.bends, z) * between(m.usualTurn, z)) * Math.exp(m.hilly)); };
    const v = fit().validation[sport], r1 = x => Math.round(x * 10) / 10;
    const day = h => { const b = breakMinutes(m.breaks, h * 3600); return { hours: h, count: b.long ? Math.max(1, Math.round(hingeAt(m.breaks.count, h))) : 0, minutes: Math.round(b.long), short: Math.round(b.short) }; };
    return {
      sport, activities: m.activities, tracks: m.tracks, from: m.tracks >= 20 ? 'tracks' : m.activities ? 'summaries' : 'default',
      // fresh, on a road that bends as usual, on a day with 10 m of climbing per km
      speeds: (sport === 'ride' ? [-10, -6, -3, 0, 3, 6, 9, 12] : [-20, -10, -5, 0, 5, 10, 20]).map(g => ({ grade: g, kmh: r1(kmh(g)) })),
      tiredPerHour: Math.round(m.tired * 1000) / 1000,
      breaks: [2, 4, 6].map(day),  // of a day with so many moving hours: long breaks, their minutes, minutes of short stops
      error: v.groups,
      checks: checked(sport)  // the predictions of your past activities against what they took, and the correction in use
    };
  }

  return { fit, check, checks, records: () => records().records, timeline, timelineFor, duration, describe };
}

const NAMES = { ride: ['ride', 'rides'], run: ['run', 'runs'], trail: ['trail run', 'trail runs'] };
function sentence(sport, c) {
  const [one, many] = NAMES[sport], pc = x => `${Math.round(100 * x)}%`;
  if (!c.last) return `No ${many} checked yet.`;
  const start = c.last === 1 ? `Your last ${one}: ${pc(c.moving)} off on moving time, ${pc(c.elapsed)} on total time`
    : `Your last ${c.last} ${many}: half of them within ${pc(c.moving)} on moving time, ${pc(c.elapsed)} on total time`;
  const m = Math.round(100 * (c.lately.moving - 1)), e = Math.round(100 * (c.lately.elapsed - 1));
  const lately = [m && `moving ${Math.abs(m)}% ${m < 0 ? 'faster' : 'slower'}`, e && `out ${Math.abs(e)}% ${e < 0 ? 'shorter' : 'longer'}`].filter(Boolean);
  const on = [c.correction.moving !== 1 && 'moving', c.correction.elapsed !== 1 && 'total'].filter(Boolean);
  const use = on.length ? `New predictions are corrected for that in the ${on.join(' and the ')} time.`
    : c.n < CHECK_FROM ? 'New predictions are not corrected for that: too few to go by.' : 'New predictions are not corrected for that: it has not made them better.';
  return lately.length ? `${start}; lately ${lately.join(' and ')} than the model says. ${use}` : `${start}; lately as the model says.`;
}

module.exports = { create, smooth, cells, tops, fromBins, cellTimes, climbSpeed, placeBreaks, offsets, readTrack };

// the record in groups: the median error of the model alone, as it was corrected at the time, and corrected always
function printChecks(records) {
  const study = studied(records), newest = records.length ? records[records.length - 1].start : 0;
  const pc = v => (v.length ? `${(100 * median(v.map(Math.abs))).toFixed(1).padStart(5)}%` : '    - ');
  console.log('each activity predicted from those before it: the median absolute error of the model alone, with the correction\nas it was in use at the time, and with the correction always on; then how many fell in the range of two thirds\n');
  for (const [sport, s] of Object.entries(study)) {
    const n = s.list.length, hilly = r => r.gain / r.km >= (sport === 'ride' ? 10 : 15), long = r => lengthClass(r.predicted.moving);
    const groups = { all: () => true, 'last two years': r => r.start > newest - 2 * 365 * 86400, 'last 100': (r, i) => i >= n - LATELY, 'last 20': (r, i) => i >= n - 20,
      'under 1.5 h': r => long(r) === 0, '1.5 to 4 h': r => long(r) === 1, '4 h and more': r => long(r) === 2, hilly, 'not hilly': r => !hilly(r) };
    console.log(`${sport} (${n}); correction in use now: moving ${s.moving.on ? 'yes' : 'no'}, elapsed ${s.elapsed.on ? 'yes' : 'no'}`.padEnd(66) + 'moving time               elapsed time');
    const always = s.list.map((r, i) => corrected(r.predicted, s.moving.always[i], s.elapsed.always[i]));
    for (const [name, f] of Object.entries(groups)) {
      const at = s.list.map((r, i) => i).filter(i => f(s.list[i], i));
      const three = what => [s.list.map(r => r.predicted), s.used, always].map(p => pc(at.map(i => p[i][what] / s.list[i].actual[what] - 1))).join(' ');
      console.log(`  ${name.padEnd(28)} n ${String(at.length).padStart(4)}   ${three('moving')}      ${three('elapsed')}`);
    }
    // the ranges, each from the records before it; of the last 300
    const hit = { moving: 0, elapsed: 0 };
    let tried = 0;
    for (let i = Math.max(0, n - 300); i < n; i++) {
      const before = Object.fromEntries(Object.entries(study).map(([k, o]) => {
        const m = o.list.findIndex(r => r.start >= s.list[i].start), end = m < 0 ? o.list.length : m;
        return [k, { list: o.list.slice(0, end), used: o.used.slice(0, end) }];
      }));
      const l = likely(before, sport, s.used[i]);
      if (!l) continue;
      tried++;
      for (const what of ['moving', 'elapsed']) if (s.list[i].actual[what] >= l[what][0] && s.list[i].actual[what] <= l[what][1]) hit[what]++;
    }
    if (tried) console.log(`  in the range: ${Math.round(100 * hit.moving / tried)}% on moving time, ${Math.round(100 * hit.elapsed / tried)}% on total time (of the last ${tried})`);
    console.log('');
  }
}

if (!isMainThread) {
  if (workerData && workerData.walk) parentPort.postMessage(workerData.walk.flatMap(j => walk(j.items, j.missing, j.sports)));
} else if (require.main === module) {
  if (!process.argv.includes('--report')) {
    console.log('node style.js --report   fit on three quarters of the activities, print the error on the rest; then the record of the predictions');
  } else {
    const read = f => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8')); } catch (_) { return {}; } };
    const config = { ...read('default.config'), ...read('config') };
    const style = create({ cairn: require('./cairn').create({ dir: config.cairn_dir }), dataDir: path.resolve(__dirname, config.data_dir) });
    const { models, validation, seconds } = style.fit();
    const pc = e => (e.n ? `${(e.median * 100).toFixed(1).padStart(5)}% ${(e.p90 * 100).toFixed(1).padStart(5)}% ${(e.bias * 100).toFixed(1).padStart(5)}%` : '    -      -      -  ');
    console.log(`fitted in ${seconds.toFixed(1)} s\nabsolute error on held-out activities: median, 90th percentile, and the bias (median error, + is too slow)\n`);
    for (const [sport, v] of Object.entries(validation)) {
      console.log(`${sport} (from ${v.from}; ${models[sport].activities} activities, ${models[sport].tracks} tracks)`.padEnd(56) + 'moving time               elapsed time');
      for (const [name, e] of Object.entries(v.groups)) console.log(`  ${name.padEnd(28)} n ${String(e.moving.n).padStart(4)}   ${pc(e.moving)}      ${pc(e.elapsed)}`);
      const d = style.describe(sport);
      console.log('  km/h by gradient: ' + d.speeds.map(s => `${s.grade}%: ${s.kmh}`).join('  '));
      console.log('  breaks: ' + d.breaks.map(b => `${b.hours} h: ${b.count} of ${b.minutes} min in all + ${b.short} min short`).join('; ') + '\n');
    }
    const began = Date.now();
    style.check().then(made => {
      console.log(`${made} activities added to the record in ${((Date.now() - began) / 1000).toFixed(1)} s\n`);
      printChecks(style.records());
      for (const sport of Object.values(CHECKED).flat()) console.log(`${sport}: ${style.describe(sport).checks.text}`);
    }).catch(e => { console.error(e.message); process.exitCode = 1; });
  }
}

// for the report of a different split while working on the model
module.exports.internals = { build, validate, heldOut, judge, studied, likely };
