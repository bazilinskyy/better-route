'use strict';
// The one place that knows cairn's files. It reads the cairn checkout (config "cairn_dir") and never writes into it:
// the activities (data/garmin.json), the timed tracks (data/tracks/<id>.json.gz), the climbs (climbs.json and
// climbs_extra.json, merged as cairn's climbs.js LIST does), their ways up (data/climb_ascents.json), the stays of the
// current and coming trips (data/stays.json) and cairn's own helper modules (ground.js, ascents.js, efforts.js; loading them only defines functions). Files are read again only
// when their time or size changes. A missing or half-written file gives an empty result, not an error.
// What is returned is shared between calls: do not change it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const TRACKS_KEPT = 200;  // decoded tracks held in memory (the least recently used go first)

function create({ dir, log = console.log }) {
  const root = path.resolve(String(dir).replace(/^~(?=\/|$)/, os.homedir()));
  const files = new Map();   // file -> { stamp, value }
  const tracks = new Map();  // id -> { stamp, value }

  const stampOf = file => {
    try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch (_) { return null; }
  };

  function read(name, parse, empty) {
    const file = path.join(root, name), stamp = stampOf(file), had = files.get(file);
    if (stamp === null) { files.delete(file); return empty; }
    if (had && had.stamp === stamp) return had.value;
    try {
      const value = parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      files.set(file, { stamp, value });
      return value;
    } catch (e) {
      log(`[cairn] ${name}: ${e.message}`);
      return had ? had.value : empty;  // being written: what was read before
    }
  }

  function helper(name) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) return null;
    try { return require(file); } catch (e) { log(`[cairn] ${name}: ${e.message}`); return null; }
  }

  const none = [], noAscents = {};
  const list = v => (Array.isArray(v) ? v : none);

  const activities = () => read('data/garmin.json', d => list(d && d.activities), none);

  function trackIds() {
    try {
      return fs.readdirSync(path.join(root, 'data', 'tracks'))
        .map(f => /^(\d+)\.json\.gz$/.exec(f)).filter(Boolean).map(m => Number(m[1])).sort((a, b) => a - b);
    } catch (_) { return []; }
  }

  function track(id) {
    if (!/^\d+$/.test(String(id))) return null;
    const key = String(id), file = path.join(root, 'data', 'tracks', `${key}.json.gz`), stamp = stampOf(file);
    const had = tracks.get(key);
    tracks.delete(key);
    if (stamp === null) return null;
    let value = had && had.stamp === stamp ? had.value : null;
    if (!value) {
      const ground = helper('ground.js');
      if (!ground) return null;
      try {
        const t = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString());
        value = { start: t.start, t: t.t || [], pts: ground.decode(t.path || ''), alt: t.alt || [], pw: t.pw || [], hr: t.hr || [], path: t.path || '' };
      } catch (e) {
        log(`[cairn] track ${key}: ${e.message}`);
        return null;
      }
    }
    tracks.set(key, { stamp, value });  // put back last: the most recently used
    if (tracks.size > TRACKS_KEPT) tracks.delete(tracks.keys().next().value);
    return value;
  }

  let merged = { a: null, b: null, value: none };
  function climbs() {
    const a = read('climbs.json', list, none), b = read('climbs_extra.json', list, none);
    if (merged.a !== a || merged.b !== b) {
      const ids = new Set(a.map(c => c.id));
      merged = { a, b, value: [...a, ...b.filter(c => !ids.has(c.id))] };
    }
    return merged.value;
  }

  // { <climb id>: { top: [lat, lon, ele] | null, ascents: [{ from, length (km), gain, grade, path }] } }
  const ascents = () => read('data/climb_ascents.json', d => d || noAscents, noAscents);

  // where you sleep now and next, soonest first: [{ name, place, start, end, lat, lon }] (cairn puts rental cars in the
  // same list; a stay without a place on the map is left out)
  const stays = () => read('data/stays.json', list, none);
  function places(today = new Date().toISOString().slice(0, 10), max = 12) {
    return stays().filter(s => s && s.what !== 'car' && s.start && (s.end || s.start) >= today && Number.isFinite(s.lat) && Number.isFinite(s.lon))
      .sort((a, b) => a.start.localeCompare(b.start)).slice(0, max)
      .map(s => ({ name: s.hotel || s.place || 'Stay', place: s.place || '', start: s.start, end: s.end || s.start, lat: s.lat, lon: s.lon }));
  }

  return {
    dir: root, activities, trackIds, track, climbs, ascents, places,
    get ground() { return helper('ground.js'); },
    get ascentsLib() { return helper('ascents.js'); },
    get efforts() { return helper('efforts.js'); }
  };
}

module.exports = { create };
