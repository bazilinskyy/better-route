'use strict';
// The map files of a BRouter that runs on this computer (config "brouter_segments": its segments4 folder; route.js
// asks that BRouter first). BRouter's maps come as one file per region of 5 by 5 degrees, named by its south-west
// corner (E5_N45.rd5). needed() says which regions a route through some points may use: those of the box around the
// points, widened by MARGIN, as a route near an edge may cross it, and BRouter does not complain about a missing
// neighbour but routes as if there were no roads there. ready() says whether they are all here; want() fetches the
// missing ones from brouter.de in the background, one at a time, for the next route there. A region brouter.de has no
// file for (open sea) is remembered as such, and asked about again after ABSENT_DAYS. ahead() does the same for the
// places you will be at soon, before a route there is asked for.
//
// The folder is kept under "brouter_segments_gb": before a file is fetched, the files used longest ago are deleted
// until it fits. When each was last used, and what is absent, is in better-route.json in the same folder.
//
// refresh(), to be called once a day, brings old files up to date: a file used in the last USED_DAYS whose last check
// is more than REFRESH_DAYS ago is asked for again, "only if changed since the copy here", at most MOST_A_RUN downloads
// a time. It takes one file at a time into the queue of want(), so a route waits for one refresh download at most.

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
const AHEAD = 0.5;              // degrees around a place you will be at soon
const USED_DAYS = 90;           // a file not used for this long is not refreshed
const REFRESH_DAYS = 30;
const MOST_A_RUN = 6;           // downloads by one refresh()
const BETWEEN_MS = 2000;        // between the requests of a refresh
const DAY_MS = 864e5;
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

function create({ dir, userAgent, maxGb = 20, fetch = globalThis.fetch, now = () => Date.now(), log = console.log,
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const fileOf = name => path.join(dir, `${name}.rd5`), notes = path.join(dir, 'better-route.json');
  // checked, modified (the server's Last-Modified of the copy here) and failed are about refreshing
  let state = { used: {}, absent: {}, checked: {}, modified: {}, failed: {} }, written = 0, queue = Promise.resolve();
  let asked = -Infinity, refreshing = null;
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
      for (const of of [state.used, state.checked, state.modified, state.failed]) delete of[f.name];
      total -= f.size;
      log(`[segments] ${f.name} deleted to make room`);
    }
    return total + bytes <= cap;
  }

  // ask for a file and put it in the folder. `since` (an HTTP date): only when the server's is newer. Gives 200 when it
  // was fetched, 304 when the copy here is up to date, 404 when the server has none
  async function download(name, keep, since) {
    asked = now();
    const headers = { 'User-Agent': userAgent, ...(since && { 'If-Modified-Since': since }) };
    const res = await fetch(`${SOURCE}/${name}.rd5`, { headers, signal: AbortSignal.timeout(FETCH_MS) });
    const drop = () => res.body ? res.body.cancel().catch(() => {}) : null;
    const modified = res.headers.get('last-modified');
    // nginx by default says 304 only to its own date exactly, so a 200 that is no newer than `since` is compared here
    const status = res.status === 200 && since && Date.parse(modified) <= Date.parse(since) ? 304 : res.status;
    if (status === 304 || status === 404) {
      await drop();
      return status;
    }
    if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status}`);
    const size = Number(res.headers.get('content-length')) || 0;
    const old = here(name) ? fs.statSync(fileOf(name)).size : 0;  // replaced, so only the difference has to fit
    if (size > old && !room(size - old, keep)) {
      await drop();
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
    if (modified) state.modified[name] = modified; else delete state.modified[name];
    log(`[segments] ${name} fetched (${Math.round(size / 2 ** 20)} MB)`);
    return 200;
  }

  async function get(name, keep) {
    if (here(name) || absent(name)) return;
    if (await download(name, keep) === 404) state.absent[name] = now();
    else {
      state.used[name] = state.checked[name] = now();
      delete state.failed[name];
    }
    write(true);
  }

  // one file of a refresh
  async function update(name, count) {
    if (!here(name)) return;  // deleted to make room in the meantime
    // in use, so not to be deleted for this one: itself, what a route waits for, and what was used in the last day
    const keep = new Set([name, ...waiting, ...Object.keys(state.used).filter(n => now() - state.used[n] < DAY_MS)]);
    count.checked++;
    try {
      const since = state.modified[name] || fs.statSync(fileOf(name)).mtime.toUTCString();
      if (await download(name, keep, since) === 200) count.fetched++;
      state.checked[name] = now();
      delete state.failed[name];
    } catch (e) {
      count.failed++;
      state.failed[name] = now();
      log(`[segments] refresh: ${e.message}`);
    }
    write(true);
  }

  async function run() {
    const count = { checked: 0, fetched: 0, failed: 0 };
    const last = name => Math.max(state.checked[name] || 0, state.failed[name] || 0);
    const due = Object.keys(state.used).filter(n => NAME.test(n) && here(n) &&
      now() - state.used[n] <= USED_DAYS * DAY_MS &&
      now() - (state.checked[n] || 0) > REFRESH_DAYS * DAY_MS &&
      now() - (state.failed[n] || 0) >= DAY_MS).sort((a, b) => last(a) - last(b));
    for (const name of due) {
      if (count.fetched + count.failed >= MOST_A_RUN) break;
      // the pause is outside the queue, and what want() added meanwhile goes first
      const pause = asked + BETWEEN_MS - now();
      if (pause > 0) await sleep(pause);
      queue = queue.then(() => update(name, count)).catch(e => log(`[segments] ${e.message}`));
      await queue;
    }
    return count;
  }

  // bring old files up to date; a call while one is running gets the same result
  function refresh() {
    if (!refreshing) refreshing = run().finally(() => { refreshing = null; });
    return refreshing;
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

  // the regions around places ([lat, lon]) you will be at soon: fetch those that are missing, and give their names.
  // Each place on its own, so that two far apart are not one huge box
  function ahead(points, margin = AHEAD) {
    const names = [...new Set(points.flatMap(p => needed([p], margin)))];
    const missing = names.filter(n => !here(n) && !absent(n));
    want(names);  // all of them: those that are here are not to be deleted for the others
    return missing;
  }

  return { needed, ready, want, ahead, refresh, fetching: () => [...waiting] };
}

module.exports = { create, tileOf, needed, MARGIN, MOST, AHEAD, MOST_A_RUN };
