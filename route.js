'use strict';
// Routes. plan() routes through waypoints with BRouter (GeoJSON with heights), one profile per sport, and every answer
// is kept in <dataDir>/cache/brouter/ (named by a hash of the request), so the same route is asked for only once.
// Who is asked: a BRouter on this computer when there is one (config "brouter_local") and it has the map files of the
// region (segments.js, which fetches the missing ones for the next time): it answers in a fraction of a second. Else,
// and when that one cannot be reached, the public server (https://brouter.de/brouter), which can take many seconds: at most about
// one request a second with an identifying User-Agent, one at a time. What the one here says with the map at hand
// stands (no way between the points, or none found within ANSWER_MS): the public server has the same map and is not
// asked. atOnce() says how many routes may be asked for at once (suggest.js routes its candidates so), and reach()
// asks the one here only whether a way exists between two points, waiting a few seconds at most.
// The running profile can take a quarter of a minute in steep country, where the trail profile takes a fraction of a
// second. So when the BRouter here has not answered a run within SLOW_MS, the route is drawn with the trail profile
// instead and says so (stand_in: 'trail'); it is not kept. The running one is worked out to the end meanwhile and
// kept, so asking again a little later gives it.
// Saved routes are one JSON file each in <dataDir>/routes/. A route is { sport, pts: [[lat, lon, ele], ...],
// km: [distance at each point], gain, loss }.
//
// From BRouter's way tags a route also gets ways: [{ from, to, kind, surface, sac }], stretches in km along it, alike
// neighbours merged, and surfaces, their summary. A route from a file, or cached before this, has neither.
//   kind: main (motorway, trunk, primary: busy), road (secondary, tertiary and anything else), quiet (residential,
//     unclassified, service, living street, pedestrian), cycleway (also a path or footway signed for bicycles), track,
//     path (path, footway, bridleway), steps, ferry.
//   surface: paved, gravel (compacted, fine gravel, good tracks), rough (ground, dirt, rock, poor tracks), unknown.
//     Without a surface tag it is guessed, as cyclists' routers do: from tracktype (grade1 paved, 2 and 3 gravel, 4 and
//     5 rough); else roads, cycleways and steps paved, a track gravel, a path or bridleway rough; else unknown. A very
//     bad smoothness is rough whatever the surface.
//   sac: 1 to 6, sac_scale's hiking (T1) to difficult_alpine_hiking (T6), only where tagged.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const BROUTER = 'https://brouter.de/brouter';
const PROFILES = { ride: 'fastbike', run: 'hiking-beta', trail: 'hiking-mountain' };
const STAND_IN = { run: 'trail' };  // the sport whose profile is used when this one's takes too long here
const SLOW_MS = 4000;
const AT_ONCE = { ride: 3, run: 2, trail: 3 };  // requests going at once to the BRouter here (it is started with four
                                                // threads; a run may ask twice, for its stand-in)
const SPACING_MS = 1100;
const ANSWER_MS = 90000;
const MAX_WAYPOINTS = 60;
const NOISE_M = 5;  // a change of height smaller than this is not counted as climbing or descending

// an error the caller caused (400) or one of the routing server (502)
const fail = (status, message) => Object.assign(new Error(message), { status });

// metres between two [lat, lon]
function metres(a, b) {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

// the distance (km) at each point
function distances(pts) {
  const km = [0];
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    m += metres(pts[i - 1], pts[i]);
    km.push(round(m / 1000, 3));
  }
  return km;
}

// total metres up and down, small wiggles of the height left out
function climbing(pts) {
  let gain = 0, loss = 0, ref = null;
  for (const [, , e] of pts) {
    if (e == null) continue;
    if (ref === null) ref = e;
    else if (e - ref >= NOISE_M) { gain += e - ref; ref = e; }
    else if (ref - e >= NOISE_M) { loss += ref - e; ref = e; }
  }
  return { gain: Math.round(gain), loss: Math.round(loss) };
}

const isPoint = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;

const KINDS = ['main', 'road', 'quiet', 'cycleway', 'track', 'path', 'steps', 'ferry'];
const SURFACES = ['paved', 'gravel', 'rough', 'unknown'];
const SAC = ['hiking', 'mountain_hiking', 'demanding_mountain_hiking', 'alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking'];
const PAVED = /^(asphalt|concrete(:.*)?|paved|paving_stones(:.*)?|sett|cobblestone|chipseal|metal|wood|bricks?)$/;
const GRAVEL = /^(compacted|fine_gravel|gravel|pebblestone|unpaved)$/;
const ROUGH = /^(ground|dirt|earth|soil|grass|grass_paver|sand|mud|rock|stone|unhewn_cobblestone|snow|ice|woodchips|scree)$/;

// the tags of one way, "highway=path surface=dirt ..." -> { kind, surface, sac? }
function wayOf(text) {
  const t = Object.fromEntries(String(text).split(' ').map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]));
  const h = (t.highway || '').replace(/_link$/, '');
  const kind = t.route === 'ferry' ? 'ferry'
    : /^(motorway|trunk|primary)$/.test(h) ? 'main'
      : /^(residential|unclassified|service|living_street|pedestrian|road)$/.test(h) ? 'quiet'
        : h === 'cycleway' || (/^(path|footway)$/.test(h) && t.bicycle === 'designated') ? 'cycleway'
          : h === 'track' ? 'track' : h === 'steps' ? 'steps' : /^(path|footway|bridleway)$/.test(h) ? 'path' : 'road';
  const tag = (t.surface || '').split(';')[0], walked = /^(path|bridleway)$/.test(h);
  let surface;
  if (/^(very_bad|horrible|very_horrible|impassable)$/.test(t.smoothness)) surface = 'rough';
  else if (PAVED.test(tag)) surface = 'paved';
  else if (tag === 'unpaved' && walked) surface = 'rough';
  else if (GRAVEL.test(tag)) surface = 'gravel';
  else if (ROUGH.test(tag)) surface = 'rough';
  else if (kind === 'ferry') surface = 'unknown';
  else if (/^grade[1-5]$/.test(t.tracktype)) surface = ['paved', 'gravel', 'gravel', 'rough', 'rough'][t.tracktype[5] - 1];
  else if (h === 'track') surface = 'gravel';
  else if (walked) surface = 'rough';
  else surface = h === 'footway' || !h ? 'unknown' : 'paved';
  const sac = SAC.indexOf(t.sac_scale) + 1;
  return { kind, surface, ...(sac ? { sac } : {}) };
}

// add a stretch to ways, joined to the one before when they are alike
function join(ways, w) {
  const last = ways[ways.length - 1];
  if (last && last.kind === w.kind && last.surface === w.surface && last.sac === w.sac) last.to = w.to;
  else ways.push(w);
}

// BRouter's table properties.messages: each row holds the tags of the way from the row before to its own point, which
// is one of the line's points. km: the distance at each point. -> ways, or undefined when there is no usable table
function waysOf(d, km) {
  const f = d.features[0], rows = f.properties && f.properties.messages;
  if (!Array.isArray(rows) || rows.length < 2) return undefined;
  const [lon, lat, tags] = ['Longitude', 'Latitude', 'WayTags'].map(n => rows[0].indexOf(n));
  if (lon < 0 || lat < 0 || tags < 0) return undefined;
  const coords = f.geometry.coordinates, ways = [];
  let at = 0;
  for (const row of rows.slice(1)) {
    let i = at;
    while (i < coords.length && !(Math.round(coords[i][0] * 1e6) === Number(row[lon]) && Math.round(coords[i][1] * 1e6) === Number(row[lat]))) i++;
    if (i === coords.length) continue;  // not found: the next row's tags take this stretch too
    if (km[i] > km[at]) join(ways, { from: km[at], to: km[i], ...wayOf(row[tags]) });
    at = i;
  }
  if (!ways.length) return undefined;
  ways[ways.length - 1].to = km[km.length - 1];
  return ways;
}

// stretches as they may come back from the page: only the known words, and only when they are of a line this long
function checkWays(ways, length) {
  if (!Array.isArray(ways) || !ways.length || ways.length > 20000) return undefined;
  const out = [];
  let end = 0;
  for (const w of ways) {
    if (!w || !(w.from >= end - 0.002 && w.to >= w.from) || !KINDS.includes(w.kind) || !SURFACES.includes(w.surface)) return undefined;
    end = w.to;
    out.push({ from: w.from, to: w.to, kind: w.kind, surface: w.surface, ...(Number.isInteger(w.sac) && w.sac >= 1 && w.sac <= 6 ? { sac: w.sac } : {}) });
  }
  return Math.abs(end - length) <= 0.02 ? out : undefined;
}

// shares (0..1) by surface and kind, km on main roads, the hardest grade and for how many km
function summarise(ways) {
  const surface = {}, kind = {}, sacs = {};
  let all = 0;
  for (const w of ways) {
    const d = w.to - w.from;
    all += d;
    surface[w.surface] = (surface[w.surface] || 0) + d;
    kind[w.kind] = (kind[w.kind] || 0) + d;
    if (w.sac) sacs[w.sac] = (sacs[w.sac] || 0) + d;
  }
  const mainKm = round(kind.main || 0, 2);
  for (const o of [surface, kind]) for (const k of Object.keys(o)) o[k] = all ? round(o[k] / all, 3) : 0;
  const sac = Math.max(0, ...Object.keys(sacs).map(Number)) || null;
  return { surface, kind, mainKm, sac, sacKm: sac ? round(sacs[sac], 2) : 0 };
}

const withWays = (r, ways) => (ways ? { ...r, ways, surfaces: summarise(ways) } : r);

// GeoJSON from BRouter -> [[lat, lon, ele]], a missing height taken from the point before (or the first known one)
function fromGeoJSON(d) {
  const coords = d && d.features && d.features[0] && d.features[0].geometry && d.features[0].geometry.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) throw fail(502, 'BRouter found no route');
  let ele = (coords.find(c => Number.isFinite(c[2])) || [])[2] ?? null;
  return coords.map(c => {
    if (Number.isFinite(c[2])) ele = c[2];
    return [round(c[1], 6), round(c[0], 6), ele === null ? null : round(ele, 1)];
  });
}

// A BRouter of your own ends its answer by closing the connection, without saying how long it is. Node's fetch has
// stopped the whole program on such an answer (an assertion deep inside it, when a long answer ends while it is being
// read), so a plain http address is read with the http module
function plainText(url, headers, ms) {
  return new Promise((done, failed) => {
    const req = http.get(url, { headers, agent: false }, res => {
      const parts = [];
      res.on('data', part => parts.push(part)).on('error', failed)
        .on('end', () => done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.setTimeout(ms, () => req.destroy(new Error('no answer in time')));
    req.on('error', failed);
  });
}

async function fetchJSON(url, headers) {
  let ok, status, text;
  if (url.startsWith('http://')) ({ ok, status, text } = await plainText(url, headers, ANSWER_MS));
  else {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(ANSWER_MS) });
    [ok, status, text] = [res.ok, res.status, await res.text()];
  }
  if (ok) {
    try { return JSON.parse(text); } catch (_) { /* BRouter says what is wrong in plain text */ }
  }
  throw fail(502, `BRouter: ${text.trim().split('\n')[0].slice(0, 200) || 'HTTP ' + status}`);
}

// getJSON(url, headers) -> parsed JSON (throws on failure); the default uses fetch
// local: the address of a BRouter on this computer ('' for none); segments: its map files (segments.js), or null when
// it is taken to have them all
function create({ getJSON = fetchJSON, dataDir, userAgent, spacing = SPACING_MS, local = '', segments = null, slow = SLOW_MS, log = console.log }) {
  const cacheDir = path.join(dataDir, 'cache', 'brouter'), routeDir = path.join(dataDir, 'routes');
  let queue = Promise.resolve(), last = 0, asked = 0;
  const late = new Map();  // cache file -> the answer of the BRouter here that is still being waited for

  // the BRouter on this computer: not queued, as it serves nobody else; null when it cannot answer this one
  async function here(waypoints, query, quiet) {
    if (segments) {
      const names = segments.needed(waypoints);
      if (!segments.ready(names)) { segments.want(names); return null; }
    }
    return ask(query, quiet);
  }
  async function ask(query, quiet = false) {
    try { return await getJSON(`${local}?${query}`, {}); } catch (e) {
      const missing = /datafile (\w+)\.rd5 not found/.exec(e.message);
      if (missing && segments) segments.want([missing[1]]);
      else if (!quiet) log(`[route] the BRouter here: ${e.message}`);
      // what it says with the map at hand stands (no way there, or none found in all that time): the public server
      // has the same map and is not asked. It is asked when the one here lacks a file or cannot be reached
      if (missing) return null;
      if (/no answer in time/.test(e.message)) return { failed: 'BRouter: no route found in time' };
      return /^BRouter: /.test(e.message) ? { failed: e.message } : null;
    }
  }

  // the same, waited for no longer than `slow`: then the answer with the profile of `other` instead, marked standIn,
  // while the first is waited for to its end and kept in `file`. null when the BRouter here cannot answer
  async function hereInTime(waypoints, query, other, file) {
    let first = late.get(file);
    if (!first) {
      first = here(waypoints, query);
      late.set(file, first);
      first.then(answer => { if (late.get(file) === first) late.delete(file); return answer; });
    }
    let timer;
    const answer = await Promise.race([first, new Promise(done => { timer = setTimeout(done, slow, undefined); })]);
    clearTimeout(timer);
    if (answer !== undefined) return answer;
    first.then(a => { if (a && !a.failed) try { keep(file, a); } catch (e) { log(`[route] ${e.message}`); } });
    const instead = await ask(query.replace(/profile=[^&]+/, `profile=${PROFILES[other]}`));
    return instead && !instead.failed ? { ...instead, standIn: other } : first;  // no stand-in: the real one is waited for
  }

  // one request at a time, spaced
  function throttled(url) {
    const run = async () => {
      const wait = last + spacing - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      try { return await getJSON(url, { 'User-Agent': userAgent }); } finally { last = Date.now(); }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  const readJSON = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
  function writeJSON(file, value) {  // whole or not at all
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  }

  // BRouter's answer -> { pts, ways }, kept in the cache file
  function keep(file, answer) {
    const pts = fromGeoJSON(answer), ways = waysOf(answer, distances(pts));
    writeJSON(file, ways ? { pts, ways } : pts);
    return { pts, ways };
  }

  async function plan(waypoints, sport, opts = {}) {
    if (!Object.hasOwn(PROFILES, sport)) throw fail(400, `sport must be one of ${Object.keys(PROFILES).join(', ')}`);
    if (!Array.isArray(waypoints) || waypoints.length < 2 || waypoints.length > MAX_WAYPOINTS || !waypoints.every(isPoint)) {
      throw fail(400, `waypoints must be 2 to ${MAX_WAYPOINTS} [lat, lon] pairs`);
    }
    const alternative = opts.alternative ?? 0;
    if (![0, 1, 2, 3].includes(alternative)) throw fail(400, 'alternative must be 0 to 3');
    const lonlats = waypoints.map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join('%7C');
    const query = `lonlats=${lonlats}&profile=${PROFILES[sport]}&alternativeidx=${alternative}&format=geojson`;
    const url = `${BROUTER}?${query}`;  // also what the answer is kept under, whoever gave it
    const file = path.join(cacheDir, crypto.createHash('sha1').update(url).digest('hex') + '.json');
    const kept = readJSON(file);  // the points alone (as they were kept before), or { pts, ways }
    let pts = Array.isArray(kept) ? kept : kept && kept.pts, ways = kept && !Array.isArray(kept) ? kept.ways : undefined;
    let standIn;
    if (!pts) {
      let answer = !local ? null : STAND_IN[sport] ? await hereInTime(waypoints, query, STAND_IN[sport], file) : await here(waypoints, query);
      if (answer && answer.failed) throw fail(502, answer.failed);
      if (!answer) {
        asked++;
        try {
          answer = await throttled(url);
        } catch (e) {
          if (!/watchdog/.test(e.message)) throw e.status ? e : fail(502, `BRouter: ${e.message}`);
          answer = await throttled(url);  // the server was busy and gave up: once more
        }
      }
      if (answer.standIn) {  // not kept: the real one is on its way
        standIn = answer.standIn;
        pts = fromGeoJSON(answer);
        ways = waysOf(answer, distances(pts));
      } else ({ pts, ways } = keep(file, answer));
    }
    return withWays({ sport, pts, km: distances(pts), ...climbing(pts), ...(standIn ? { stand_in: standIn } : {}) }, ways);
  }

  // Is there a way from one point to another for this sport? Asked of the BRouter here alone (nothing kept, no stand-in,
  // never the public server) and waited for `ms`: a way that exists is found in well under a second, while a point no
  // way leads to keeps it searching for minutes. -> { ok: true, pts } (the first point is where it put the start: it
  // begins at the nearest road or path, however far that is; the same point twice asks only that), { ok: false } when
  // it found no way or has not answered by then, or null when the one here cannot say (there is none, it lacks a map
  // file or is down)
  async function reach(from, to, sport, ms) {
    if (!local || !Object.hasOwn(PROFILES, sport) || !isPoint(from) || !isPoint(to)) return null;
    const lonlats = [from, to].map(p => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join('%7C');
    let timer;
    const answer = await Promise.race([here([from, to], `lonlats=${lonlats}&profile=${PROFILES[sport]}&alternativeidx=0&format=geojson`, true),
      new Promise(done => { timer = setTimeout(done, ms, undefined); })]);
    clearTimeout(timer);
    if (answer === null) return null;
    const coords = answer && !answer.failed && answer.features && answer.features[0] && answer.features[0].geometry && answer.features[0].geometry.coordinates;
    if (!Array.isArray(coords) || !coords.length || !coords.every(c => Number.isFinite(c[0]) && Number.isFinite(c[1]))) return { ok: false };
    return { ok: true, pts: coords.map(c => [round(c[1], 6), round(c[0], 6)]) };
  }

  // how many routes through these points may be asked for at once: some with the BRouter on this computer when it has
  // their map files, one otherwise (the public server is asked one at a time)
  const atOnce = (waypoints, sport) => (local && (!segments || segments.ready(segments.needed(waypoints))) ? AT_ONCE[sport] || 1 : 1);

  // --- saved routes ---

  const fileOf = id => (/^[a-z0-9-]{1,40}$/.test(String(id)) ? path.join(routeDir, `${id}.json`) : null);
  const read = id => (fileOf(id) ? readJSON(fileOf(id)) : null);
  const get = id => { const r = read(id); return r && withWays(r, r.ways); };

  function list() {  // newest first, without the points
    let names = [];
    try { names = fs.readdirSync(routeDir).filter(f => f.endsWith('.json')); } catch (_) {}
    return names.map(f => readJSON(path.join(routeDir, f))).filter(Boolean)
      .map(r => ({ id: r.id, name: r.name, sport: r.sport, length: r.km[r.km.length - 1], gain: r.gain, created: r.created, ...(r.auto ? { auto: true } : {}) }))
      .sort((a, b) => b.created.localeCompare(a.created));
  }

  // save({ name, sport, pts, waypoints }) makes a new route; with the id of a saved one, changes what is given.
  // km, gain and loss are worked out from pts (waypoints may be empty: a route from a file). auto: true marks a route
  // saved by itself, false takes the mark off, left out it stays as it was. ways belong to the pts they came with
  function save(input = {}) {
    const old = input.id === undefined ? null : get(input.id);
    if (input.id !== undefined && !old) throw fail(404, 'no such route');
    const r = { ...old, ...Object.fromEntries(['name', 'sport', 'waypoints', 'pts'].filter(k => input[k] !== undefined).map(k => [k, input[k]])) };
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 120) : '';
    if (!name) throw fail(400, 'a route needs a name');
    if (!Object.hasOwn(PROFILES, r.sport)) throw fail(400, 'unknown sport');
    if (!Array.isArray(r.pts) || r.pts.length < 2 || !r.pts.every(isPoint)) throw fail(400, 'pts must be at least 2 points');
    const waypoints = r.waypoints ?? [];
    if (!Array.isArray(waypoints) || !waypoints.every(isPoint)) throw fail(400, 'waypoints must be [lat, lon] pairs');
    const pts = r.pts.map(p => [p[0], p[1], Number.isFinite(p[2]) ? p[2] : null]);
    const km = distances(pts);
    const ways = checkWays(input.ways !== undefined ? input.ways : input.pts === undefined && old ? old.ways : undefined, km[km.length - 1]);
    const saved = {
      id: old ? old.id : `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      name, sport: r.sport, waypoints, pts, km, ...climbing(pts),
      created: old ? old.created : new Date().toISOString()
    };
    if (typeof input.auto === 'boolean' ? input.auto : old && old.auto) saved.auto = true;
    if (ways) saved.ways = ways;
    writeJSON(fileOf(saved.id), saved);
    return withWays(saved, ways);
  }

  function remove(id) {
    if (!get(id)) return false;
    fs.unlinkSync(fileOf(id));
    return true;
  }

  // asked: how often the public server was asked so far (who asks a lot paces itself by it)
  return { plan, atOnce, reach, list, get, save, remove, asked: () => asked };
}

module.exports = { create, fetchJSON, PROFILES, metres, distances, climbing, wayOf, summarise };
