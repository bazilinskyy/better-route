'use strict';
// Tells which parts of a planned route are on roads or paths the user has never been on before ("fresh").
// Every small map cell (slippy-map tile at zoom 20, about 27 m wide at 46 degrees north) that a past activity
// passed through is marked, separately for the 'ride' sports and the 'foot' sports. A route point is fresh when its
// cell and its 8 neighbour cells are all unmarked. Past paths are marked by walking along each pair of consecutive
// points in steps of at most 10 m; a pair more than 5 km apart (a GPS jump or a pause) marks only its two ends: cairn keeps simplified paths, so a straight road can be a single pair of points a few km apart.
// The marked cells are kept as a sorted Float64Array per group and searched by binary search. They are cached in
// dataDir (fresh-<group>.bin plus fresh.json with a stamp of the input), so a restart loads them instead of
// rebuilding. novelty() walks a planned route in steps of at most 15 m and reports which segments are new, the share
// of its length that is new, and the stretches of new road. Only Node built-ins are used.

const fs = require('fs');
const path = require('path');

const GROUPS = {
  ride: ['Ride', 'MountainBikeRide', 'GravelRide', 'EBikeRide'],  // VirtualRide is left out: its positions are fake
  foot: ['Run', 'TrailRun', 'Hike', 'Walk']
};
const ROUTE_GROUP = { ride: 'ride', run: 'foot', trail: 'foot' };
const GROUP_NAMES = Object.keys(GROUPS);

const N = 2 ** 20;             // tiles per side of the world at zoom 20
const MARK_STEP_M = 10;        // step length when marking a past path
const ROUTE_STEP_M = 15;       // step length when checking a planned route
const JUMP_M = 5000;           // consecutive points further apart than this are not joined (straight roads are long pairs)
const STRETCH_MIN_KM = 0.2;    // shorter runs of new road are not reported
const EARTH_R_M = 6371000;

const clampTile = v => Math.min(N - 1, Math.max(0, v));

function cell(lat, lon) {
  const x = clampTile(Math.floor((lon + 180) / 360 * N));
  const rad = lat * Math.PI / 180;
  const y = clampTile(Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * N));
  return { x, y };
}

function key(x, y) {
  return x * N + y;
}

// Distance in metres between two [lat, lon] points.
function distance(a, b) {
  const r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

function groupOf(sport) {
  for (const g of GROUP_NAMES) if (GROUPS[g].includes(sport)) return g;
  return null;
}

// Marks every cell a path passes through into the Set of keys.
function markPath(pts, set) {
  const mark = p => { const c = cell(p[0], p[1]); set.add(key(c.x, c.y)); };
  if (pts.length === 1) mark(pts[0]);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    const d = distance(a, b);
    if (!(d <= JUMP_M)) { mark(a); mark(b); continue; }
    const steps = Math.max(1, Math.ceil(d / MARK_STEP_M));
    for (let s = 0; s <= steps; s++) mark(lerp(a, b, s / steps));
  }
}

// Position of a key in a sorted array, or -1.
function search(arr, k) {
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, v = arr[mid];
    if (v === k) return mid;
    if (v < k) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

function marked(arr, lat, lon) {
  if (!arr || arr.length === 0) return false;
  const c = cell(lat, lon);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const x = c.x + dx, y = c.y + dy;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      if (search(arr, key(x, y)) >= 0) return true;
    }
  }
  return false;
}

function create({ cairn, dataDir, log = () => {} }) {
  const metaFile = path.join(dataDir, 'fresh.json');
  const binFile = g => path.join(dataDir, `fresh-${g}.bin`);
  let state = null;  // { stamp, arrays: { ride, foot } }

  // Identifies the input: number of activities plus the total length of their paths.
  function stampOf(acts) {
    let len = 0;
    for (const a of acts) if (a && typeof a.path === 'string') len += a.path.length;
    return `${acts.length}:${len}`;
  }

  function readCache(stamp) {
    let meta;
    try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (_) { return null; }
    if (!meta || meta.stamp !== stamp || !meta.counts) return null;
    const arrays = {};
    for (const g of GROUP_NAMES) {
      let buf;
      try { buf = fs.readFileSync(binFile(g)); } catch (_) { return null; }
      if (buf.length % 8 !== 0 || buf.length / 8 !== meta.counts[g]) return null;
      const arr = new Float64Array(buf.length / 8);
      Buffer.from(arr.buffer).set(buf);  // copy the raw bytes in
      arrays[g] = arr;
    }
    return { stamp, arrays };
  }

  function writeCache(stamp, arrays) {
    fs.mkdirSync(dataDir, { recursive: true });
    const counts = {};
    for (const g of GROUP_NAMES) {
      const arr = arrays[g];
      counts[g] = arr.length;
      fs.writeFileSync(binFile(g), Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
    }
    fs.writeFileSync(metaFile, JSON.stringify({ stamp, counts }));
  }

  function buildFromActivities(acts, stamp) {
    const sets = {};
    for (const g of GROUP_NAMES) sets[g] = new Set();
    for (const a of acts) {
      const g = a && groupOf(a.sport);
      if (!g || typeof a.path !== 'string' || !a.path) continue;
      let pts;
      try { pts = cairn.ground.decode(a.path); } catch (e) { log(`fresh: skipped a path (${e.message})`); continue; }
      if (!Array.isArray(pts)) continue;
      pts = pts.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      markPath(pts, sets[g]);
    }
    const arrays = {};
    for (const g of GROUP_NAMES) arrays[g] = Float64Array.from(sets[g]).sort();
    writeCache(stamp, arrays);
    return { stamp, arrays };
  }

  // Builds or loads the marked cells. Returns counts and the time this call took.
  function build() {
    const t0 = performance.now();
    const acts = cairn.activities() || [];
    const stamp = stampOf(acts);
    if (state && state.stamp === stamp) {
      return { ride: state.arrays.ride.length, foot: state.arrays.foot.length, ms: Math.round(performance.now() - t0) };
    }
    const cached = readCache(stamp);
    if (cached) {
      log('fresh: loaded marked cells from cache');
      state = cached;
    } else {
      state = buildFromActivities(acts, stamp);
      log('fresh: built marked cells');
    }
    return { ride: state.arrays.ride.length, foot: state.arrays.foot.length, ms: Math.round(performance.now() - t0) };
  }

  function ensure() {
    if (!state) build();
    return state;
  }

  function has(group, lat, lon) {
    if (!GROUPS[group]) throw new Error(`fresh: unknown group ${group}`);
    return marked(ensure().arrays[group], lat, lon);
  }

  function novelty(route, { any = false } = {}) {
    ensure();
    const pts = route.pts || [];
    const km = route.km || [];
    let groups;
    if (any) groups = GROUP_NAMES;
    else {
      const g = ROUTE_GROUP[route.sport];
      if (!g) throw new Error(`fresh: unknown route sport ${route.sport}`);
      groups = [g];
    }
    const freshAt = (lat, lon) => !groups.some(g => marked(state.arrays[g], lat, lon));

    const fresh = pts.map(p => freshAt(p[0], p[1]));

    let newKm = 0, totalKm = 0;
    const segNew = [], segKm = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const hav = distance(a, b);
      const len = Number.isFinite(km[i]) && Number.isFinite(km[i + 1])
        ? Math.max(0, km[i + 1] - km[i]) : hav / 1000;
      const steps = Math.max(1, Math.ceil(hav / ROUTE_STEP_M));
      let freshSteps = 0;
      for (let s = 0; s < steps; s++) {
        const p = lerp(a, b, (s + 0.5) / steps);
        if (freshAt(p[0], p[1])) freshSteps++;
      }
      const isNew = freshSteps / steps > 0.5;
      segNew.push(isNew);
      segKm.push(len);
      totalKm += len;
      if (isNew) newKm += len;
    }

    const stretches = [];
    let i = 0;
    while (i < segNew.length) {
      if (!segNew[i]) { i++; continue; }
      let j = i, sum = 0;
      while (j < segNew.length && segNew[j]) { sum += segKm[j]; j++; }
      if (sum >= STRETCH_MIN_KM) stretches.push({ from: i, to: j, km: sum });
      i = j;
    }

    return {
      share: totalKm > 0 ? newKm / totalKm : 0,
      newKm,
      totalKm,
      fresh,
      stretches
    };
  }

  return { build, has, novelty };
}

module.exports = { create, cell, key, GROUPS };
