'use strict';
// The map files of a BRouter that runs on this computer (config "brouter_segments": its segments4 folder; route.js
// asks that BRouter first). BRouter's maps come as one file per region of 5 by 5 degrees, named by its south-west
// corner (E5_N45.rd5). needed() says which regions a route through some points may use: those of the box around the
// points, widened by MARGIN, as a route near an edge may cross it, and BRouter does not complain about a missing
// neighbour but routes as if there were no roads there. ready() says whether they are all here; want() fetches the
// missing ones from brouter.de in the background, one at a time, for the next route there. A region brouter.de has no
// file for (open sea) is remembered as such, and asked about again after ABSENT_DAYS.
//
// The folder is kept under "brouter_segments_gb": before a file is fetched, the files used longest ago are deleted
// until it fits. When each was last used, and what is absent, is in better-route.json in the same folder. A file is
// never refreshed: delete it to have the newer map fetched.

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const SOURCE = 'https://brouter.de/brouter/segments4';
const MARGIN = 0.25;            // degrees around the points, about 28 km north to south
const MOST = 12;                // regions for one route: more than this is not a route to wait for
const ABSENT_DAYS = 30;
const AGAIN_MS = 10 * 60e3;     // after a failure
const WRITE_MS = 10 * 60e3;     // "last used" is written this often at most
const FETCH_MS = 20 * 60e3;
const NAME = /^[EW]\d{1,3}_[NS]\d{1,2}$/;

// the region of a point
function tileOf(lat, lon) {
  const x = Math.floor(lon / 5) * 5, y = Math.floor(lat / 5) * 5;
  return `${x < 0 ? `W${-x}` : `E${x}`}_${y < 0 ? `S${-y}` : `N${y}`}`;
}

// the regions a route through these [lat, lon] points may use; [] when it would be more than MOST
function needed(waypoints, margin = MARGIN) {
  const lats = waypoints.map(p => p[0]), lons = waypoints.map(p => p[1]);
  const south = Math.max(-90, Math.min(...lats) - margin), north = Math.min(89.999, Math.max(...lats) + margin);
  const wide = margin / Math.max(0.2, Math.cos(Math.max(Math.abs(south), Math.abs(north)) * Math.PI / 180));
  const west = Math.max(-180, Math.min(...lons) - wide), east = Math.min(179.999, Math.max(...lons) + wide);
  const names = [];
  for (let y = Math.floor(south / 5) * 5; y <= north; y += 5) {
    for (let x = Math.floor(west / 5) * 5; x <= east; x += 5) names.push(tileOf(y, x));
  }
  return names.length > MOST ? [] : names;
}

function create({ dir, userAgent, maxGb = 20, fetch = globalThis.fetch, now = () => Date.now(), log = console.log }) {
  const fileOf = name => path.join(dir, `${name}.rd5`), notes = path.join(dir, 'better-route.json');
  let state = { used: {}, absent: {} }, written = 0, queue = Promise.resolve();
  try { state = { ...state, ...JSON.parse(fs.readFileSync(notes, 'utf8')) }; } catch (_) { /* none yet */ }
  const waiting = new Set(), failed = new Map();

  function write(force) {
    if (!force && now() - written < WRITE_MS) return;
    written = now();
    try {
      fs.writeFileSync(`${notes}.tmp`, JSON.stringify(state));
      fs.renameSync(`${notes}.tmp`, notes);
    } catch (e) { log(`[segments] ${e.message}`); }
  }

  const here = name => fs.existsSync(fileOf(name));
  const absent = name => now() - (state.absent[name] || 0) < ABSENT_DAYS * 864e5;

  // are these regions all here (or known not to exist)? An empty list is not: nothing is known about such a route
  function ready(names) {
    if (!names.length || !names.every(n => NAME.test(n) && (here(n) || absent(n)))) return false;
    for (const n of names) state.used[n] = now();
    write(false);
    return true;
  }

  // make room for `bytes` more: the files used longest ago go, never one of `keep`
  function room(bytes, keep) {
    const cap = maxGb * 2 ** 30;
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.rd5')).map(f => ({ name: f.slice(0, -4), size: fs.statSync(path.join(dir, f)).size }));
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files.filter(f => !keep.has(f.name)).sort((a, b) => (state.used[a.name] || 0) - (state.used[b.name] || 0))) {
      if (total + bytes <= cap) break;
      fs.unlinkSync(fileOf(f.name));
      delete state.used[f.name];
      total -= f.size;
      log(`[segments] ${f.name} deleted to make room`);
    }
    return total + bytes <= cap;
  }

  async function get(name, keep) {
    if (here(name) || absent(name)) return;
    const res = await fetch(`${SOURCE}/${name}.rd5`, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(FETCH_MS) });
    if (res.status === 404) {
      if (res.body) await res.body.cancel().catch(() => {});
      state.absent[name] = now();
      write(true);
      return;
    }
    if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status}`);
    const size = Number(res.headers.get('content-length')) || 0;
    if (!room(size, keep)) {
      await res.body.cancel().catch(() => {});
      throw new Error(`${name}: no room for it under ${maxGb} GB`);
    }
    const part = `${fileOf(name)}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
      const got = fs.statSync(part).size;
      if (!got || (size && got !== size)) throw new Error(`${name}: cut off after ${got} of ${size} bytes`);
      fs.renameSync(part, fileOf(name));
    } catch (e) {
      fs.rmSync(part, { force: true });
      throw e;
    }
    state.used[name] = now();
    write(true);
    log(`[segments] ${name} fetched (${Math.round(size / 2 ** 20)} MB)`);
  }

  // fetch the regions that are missing, in the background; asked again and again, each is fetched once
  function want(names) {
    const keep = new Set(names);
    for (const name of names) {
      if (!NAME.test(name) || waiting.has(name) || here(name) || absent(name) || now() - (failed.get(name) || -Infinity) < AGAIN_MS) continue;
      waiting.add(name);
      queue = queue.then(() => get(name, keep)).catch(e => { failed.set(name, now()); log(`[segments] ${e.message}`); }).then(() => { waiting.delete(name); });
    }
    return queue;
  }

  return { needed, ready, want, fetching: () => [...waiting] };
}

module.exports = { create, tileOf, needed, MARGIN, MOST };
