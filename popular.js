'use strict';
// How popular the roads and paths of an area are, as data: the signed cycling routes (or hiking routes, on foot) that
// OpenStreetMap knows, from the public Overpass server. One request for an area, kept for a month in
// dataDir/cache/popular/. network() gives the area's cells the signed routes pass (about 60 m) and some points on
// them, which suggest.js also uses to put the corners of its loops on real ways; share() is how much of a route
// follows them. When Overpass does not answer there is no network and no share: never an error.
// An area is fetched once however many ask for it at the same time. A caller can say how long it will wait (within):
// the fetch then goes on by itself and writes the file for the next one. After a failure the area is not asked for
// again for a while, and an old copy, when there is one, is given instead.
// ahead() fetches the widest area around the places you will be at soon, for cycling and on foot, before a search
// there asks for it; a search anywhere inside such an area is answered from its file.

const fs = require('fs');
const path = require('path');

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const KINDS = { ride: 'bicycle|mtb', run: 'hiking|foot|running', trail: 'hiking|foot|running' };
const KEEP_MS = 30 * 86400e3;
const RETRY_MS = 15 * 60e3; // after a failure an area is left alone this long
const CELL = 0.0005;        // degrees
const SPOT = 0.01;          // one point kept per this many degrees
const BOX = 0.1;            // the area is rounded outwards to this
const MAX_HALF_KM = 28;     // the area reaches at most this far from the middle
const STEP_KM = 0.04;
const COVERED = 0.6;        // a share is told when at least this much of the route is inside the area
const AHEAD_MS = 20000;     // between the areas fetched ahead: nobody waits for them, and Overpass refuses who asks faster
const NAME = /^(ride|foot)_(-?[\d.]+)_(-?[\d.]+)_(-?[\d.]+)_(-?[\d.]+)\.json$/;

const cellOf = (lat, lon) => Math.round((lat + 90) / CELL) * 1e6 + Math.round((lon + 180) / CELL);
const kmBetween = (a, b) => Math.hypot((b[0] - a[0]) * 111.2, (b[1] - a[1]) * 111.2 * Math.cos(a[0] * Math.PI / 180));

function areaAround([lat, lon], halfKm) {
  const h = Math.min(MAX_HALF_KM, halfKm), dLat = h / 111.2, dLon = dLat / Math.max(0.2, Math.cos(lat * Math.PI / 180));
  const down = v => +(Math.floor(v / BOX) * BOX).toFixed(1), up = v => +(Math.ceil(v / BOX) * BOX).toFixed(1);
  return [down(lat - dLat), down(lon - dLon), up(lat + dLat), up(lon + dLon)];
}

// the first words of an answer that is not what was asked for: from its error message when it has one, without tags
// and without coordinates
function gist(body) {
  const text = body.replace(/<head[\s\S]*?<\/head>|<[^>]*>/gi, ' ').replace(/-?\d+\.\d+/g, '?').replace(/\s+/g, ' ').trim();
  return text.slice(Math.max(0, text.search(/\b(runtime |parse )?error\b/i))).slice(0, 80);
}

// each short step of a line of [lat, lon]: f(point, km of the step)
function walk(line, f) {
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], d = kmBetween(a, b), n = Math.max(1, Math.ceil(d / STEP_KM));
    for (let s = 0; s < n; s++) { const x = (s + 0.5) / n; f([a[0] + (b[0] - a[0]) * x, a[1] + (b[1] - a[1]) * x], d / n); }
  }
}

function create({ getJSON, dataDir, userAgent, log = console.log, now = () => Date.now(), sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const dir = path.join(dataDir, 'cache', 'popular');
  const fileOf = (kind, area) => path.join(dir, `${kind}_${area.join('_')}.json`);
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
  const fresh = kept => Boolean(kept) && now() - kept.at <= KEEP_MS;

  // a fresh kept area that holds this one whole, the smallest there is; null when there is none
  function wider(kind, [s, w, n, e]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { /* nothing kept yet */ }
    const holds = names.map(f => NAME.exec(f)).filter(m => m && m[1] === kind).map(m => ({ file: m[0], box: m.slice(2).map(Number) }))
      .filter(({ box }) => box[0] <= s && box[1] <= w && box[2] >= n && box[3] >= e && (box[0] < s || box[1] < w || box[2] > n || box[3] > e))
      .sort((a, b) => (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]) - (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]));
    for (const { file } of holds) { const kept = read(path.join(dir, file)); if (fresh(kept)) return kept; }
    return null;
  }

  const going = new Map(), failed = new Map();  // by file: the fetch under way, and when the last one failed

  async function ask(query, seconds) {
    const wrong = [];  // what each server did
    for (const url of OVERPASS) {
      try {
        if (getJSON) return await getJSON(url, query);
        const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': userAgent }, body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout((seconds + 15) * 1000) });
        const body = await res.text();
        let d = null;
        if (res.ok) try { d = JSON.parse(body); } catch (_) { /* told below */ }
        if (d) return d;
        const kind = /^\s*<\?xml|^\s*<!DOCTYPE|^\s*<html/i.test(body) ? (/^\s*<\?xml/.test(body) ? 'XML' : 'HTML') : 'text';
        throw new Error(`answered ${res.status} with ${kind}: ${gist(body)}`);
      } catch (e) { wrong.push(`${new URL(url).host} ${e.message}`); }
    }
    throw new Error(wrong.join('; '));
  }

  // the area from the server, written to its file; null when that failed. seconds: how long the server may work on it
  async function refresh(file, area, sport, seconds = 30) {
    let got = null;
    try {
      const d = await ask(`[out:json][timeout:${seconds}][maxsize:134217728];relation["type"="route"]["route"~"^(${KINDS[sport]})$"](${area.join(',')});way(r)(${area.join(',')});out ids geom qt;`, seconds);
      if (!Array.isArray(d.elements) || (d.remark && !d.elements.length)) throw new Error(d.remark || 'no answer');
      const cells = new Set(), spots = new Map();
      for (const w of d.elements) {
        const line = (w.geometry || []).filter(Boolean).map(p => [p.lat, p.lon]);
        walk(line, p => cells.add(cellOf(p[0], p[1])));
        const p = line[Math.floor(line.length / 2)];
        if (p) { const k = `${Math.round(p[0] / SPOT)}_${Math.round(p[1] / SPOT)}`; if (!spots.has(k)) spots.set(k, p); }
      }
      got = { at: now(), area, cells: [...cells], spots: [...spots.values()] };
      failed.delete(file);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(got));
      fs.renameSync(`${file}.${process.pid}.tmp`, file);
    } catch (e) {
      log(`[popular] ${e.message}`);
      if (!got) failed.set(file, now());
    }
    return got;
  }

  // { area, cells: Set, spots: [[lat, lon]] } around a point, or null. within: wait this many ms at most
  async function network(center, halfKm, sport, { within } = {}) {
    const area = areaAround(center, halfKm), kind = sport === 'ride' ? 'ride' : 'foot', file = fileOf(kind, area);
    const give = k => (k ? { area: k.area, cells: new Set(k.cells), spots: k.spots } : null);
    const kept = read(file);
    if (fresh(kept)) return give(kept);
    const around = wider(kind, area);
    if (around) return give(around);
    if (now() - (failed.get(file) ?? -Infinity) < RETRY_MS) return give(kept);  // an old copy is better than none
    let fetching = going.get(file);
    if (!fetching) {
      fetching = refresh(file, area, sport).finally(() => going.delete(file));
      going.set(file, fetching);
    }
    if (within === undefined) return give(await fetching || kept);
    let timer;
    const late = new Promise(done => { timer = setTimeout(done, within, null); });
    const got = await Promise.race([fetching, late]);
    clearTimeout(timer);
    return give(got || kept);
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

  // The widest area around each of some places ([lat, lon]: where you will be soon), for cycling and on foot, fetched
  // unless a fresh copy is here: one request after another, AHEAD_MS apart, the server given more time than a search
  // has. It stops at the first that fails (Overpass is busy; the next call goes on from there).
  // -> { had, fetched, failed }: how many areas were here already, were fetched now, and whether one failed (0 or 1)
  async function ahead(points) {
    const out = { had: 0, fetched: 0, failed: 0 }, done = new Set();
    for (const p of points) for (const [kind, sport] of [['ride', 'ride'], ['foot', 'trail']]) {
      const area = areaAround(p, MAX_HALF_KM), file = fileOf(kind, area);
      if (done.has(file)) continue;
      done.add(file);
      if (fresh(read(file)) || wider(kind, area)) { out.had++; continue; }
      if (now() - (failed.get(file) ?? -Infinity) < RETRY_MS) { out.failed = 1; return out; }
      if (out.fetched) await sleep(AHEAD_MS);
      let fetching = going.get(file);
      if (!fetching) {
        fetching = refresh(file, area, sport, 90).finally(() => going.delete(file));
        going.set(file, fetching);
      }
      if (!await fetching) { out.failed = 1; return out; }
      out.fetched++;
    }
    return out;
  }

  return { network, share, ahead };
}

module.exports = { create, areaAround };
