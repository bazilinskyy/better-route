'use strict';
// How popular the roads and paths of an area are, as data: the signed cycling routes (or hiking routes, on foot) that
// OpenStreetMap knows, from the public Overpass server. One request for an area, kept for a month in
// dataDir/cache/popular/. network() gives the area's cells the signed routes pass (about 60 m) and some points on
// them, which suggest.js also uses to put the corners of its loops on real ways; share() is how much of a route
// follows them. When Overpass does not answer there is no network and no share: never an error.

const fs = require('fs');
const path = require('path');

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const KINDS = { ride: 'bicycle|mtb', run: 'hiking|foot|running', trail: 'hiking|foot|running' };
const KEEP_MS = 30 * 86400e3;
const CELL = 0.0005;        // degrees
const SPOT = 0.01;          // one point kept per this many degrees
const BOX = 0.1;            // the area is rounded outwards to this
const MAX_HALF_KM = 28;     // the area reaches at most this far from the middle
const STEP_KM = 0.04;
const COVERED = 0.6;        // a share is told when at least this much of the route is inside the area

const cellOf = (lat, lon) => Math.round((lat + 90) / CELL) * 1e6 + Math.round((lon + 180) / CELL);
const kmBetween = (a, b) => Math.hypot((b[0] - a[0]) * 111.2, (b[1] - a[1]) * 111.2 * Math.cos(a[0] * Math.PI / 180));

function areaAround([lat, lon], halfKm) {
  const h = Math.min(MAX_HALF_KM, halfKm), dLat = h / 111.2, dLon = dLat / Math.max(0.2, Math.cos(lat * Math.PI / 180));
  const down = v => +(Math.floor(v / BOX) * BOX).toFixed(1), up = v => +(Math.ceil(v / BOX) * BOX).toFixed(1);
  return [down(lat - dLat), down(lon - dLon), up(lat + dLat), up(lon + dLon)];
}

// each short step of a line of [lat, lon]: f(point, km of the step)
function walk(line, f) {
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], d = kmBetween(a, b), n = Math.max(1, Math.ceil(d / STEP_KM));
    for (let s = 0; s < n; s++) { const x = (s + 0.5) / n; f([a[0] + (b[0] - a[0]) * x, a[1] + (b[1] - a[1]) * x], d / n); }
  }
}

function create({ getJSON, dataDir, userAgent, log = console.log, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'cache', 'popular');

  async function ask(query) {
    let last;
    for (const url of OVERPASS) {
      try {
        if (getJSON) return await getJSON(url, query);
        const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': userAgent }, body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(45000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) { last = e; }
    }
    throw last;
  }

  // { area, cells: Set, spots: [[lat, lon]] } around a point, or null
  async function network(center, halfKm, sport) {
    const area = areaAround(center, halfKm), foot = sport !== 'ride';
    const file = path.join(dir, `${foot ? 'foot' : 'ride'}_${area.join('_')}.json`);
    let kept = null;
    try { kept = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* none yet */ }
    if (!kept || now() - kept.at > KEEP_MS) {
      try {
        const d = await ask(`[out:json][timeout:30][maxsize:134217728];relation["type"="route"]["route"~"^(${KINDS[sport]})$"](${area.join(',')});way(r)(${area.join(',')});out ids geom qt;`);
        if (!Array.isArray(d.elements) || (d.remark && !d.elements.length)) throw new Error(d.remark || 'no answer');
        const cells = new Set(), spots = new Map();
        for (const w of d.elements) {
          const line = (w.geometry || []).filter(Boolean).map(p => [p.lat, p.lon]);
          walk(line, p => cells.add(cellOf(p[0], p[1])));
          const p = line[Math.floor(line.length / 2)];
          if (p) { const k = `${Math.round(p[0] / SPOT)}_${Math.round(p[1] / SPOT)}`; if (!spots.has(k)) spots.set(k, p); }
        }
        kept = { at: now(), area, cells: [...cells], spots: [...spots.values()] };
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(kept));
        fs.renameSync(`${file}.${process.pid}.tmp`, file);
      } catch (e) {
        log(`[popular] ${e.message}`);
        if (!kept) return null;  // an old copy is better than none
      }
    }
    return { area: kept.area, cells: new Set(kept.cells), spots: kept.spots };
  }

  // the share of a route on signed routes, 0..1; null when it is not known
  function share(route, net) {
    if (!net || !net.cells.size) return null;
    const [s, w, n, e] = net.area;
    let on = 0, inside = 0, all = 0;
    walk(route.pts, (p, km) => {
      all += km;
      if (p[0] < s || p[0] > n || p[1] < w || p[1] > e) return;
      inside += km;
      const c = cellOf(p[0], p[1]);
      for (const dy of [0, -1e6, 1e6]) for (const dx of [0, -1, 1]) if (net.cells.has(c + dy + dx)) { on += km; return; }
    });
    return all && inside / all >= COVERED ? on / inside : null;
  }

  return { network, share };
}

module.exports = { create, areaAround };
