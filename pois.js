'use strict';
// Water, food and huts along a route, as data: what OpenStreetMap has near its line, from the public Overpass server.
// near() gives { places: [{ kind, name, lat, lon, km, off, hours? }], partial }, in the order of the route (km along
// it, off in metres from the line). Kinds: water (drinking water), spring (not checked), food, hut, shelter, toilets,
// and for rides repair and bikeshop. Within 150 m of the line for rides, 100 m on foot; huts and shelters 300 m.
// The query follows the line, simplified, in pieces of PIECE_KM, one polite request each, kept for a month in
// dataDir/cache/pois/. When Overpass does not answer the places of that piece are missing and partial is true: never an
// error.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const KEEP_MS = 30 * 86400e3;
const SPACING_MS = 1100;
const AGAIN_MS = 5000;        // and this long before a server that was busy is asked once more
const PIECE_KM = 40;
const MAX_PIECES = 20;
const PATIENCE_MS = 60000;  // after this long no further piece is asked for: the next call goes on where this one stopped
const SIMPLE_M = 40;        // the line asked about stays this close to the route
const HUT_M = 300;
const NAMES = { water: 'Drinking water', spring: 'Spring', food: 'Food', hut: 'Hut', shelter: 'Shelter', toilets: 'Toilets', repair: 'Bicycle repair', bikeshop: 'Bicycle shop' };
const FOOD = { supermarket: 'Supermarket', convenience: 'Shop', bakery: 'Bakery', cafe: 'Cafe', restaurant: 'Restaurant', fast_food: 'Fast food', kiosk: 'Kiosk' };

// metres east and north of a [lat, lon], near enough for short distances
const flat = (p, k) => [p[1] * 111320 * k, p[0] * 111320];

// the distance of point p from the piece a-b, and how far along it (0..1) the nearest point is
function fromSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], len = dx * dx + dy * dy;
  const f = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return [Math.hypot(p[0] - a[0] - f * dx, p[1] - a[1] - f * dy), f];
}

// the indices of a line with fewer points that stays within SIMPLE_M of it (Douglas-Peucker)
function simplify(xy) {
  const keep = new Set([0, xy.length - 1]), stack = [[0, xy.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let far = -1, d = SIMPLE_M;
    for (let i = a + 1; i < b; i++) {
      const x = fromSegment(xy[i], xy[a], xy[b])[0];
      if (x > d) { d = x; far = i; }
    }
    if (far >= 0) { keep.add(far); stack.push([a, far], [far, b]); }
  }
  return [...keep].sort((a, b) => a - b);
}

function queryOf(line, foot) {
  const coords = line.map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
  const close = `(around:${(foot ? 100 : 150) + SIMPLE_M},${coords})`, wide = `(around:${HUT_M + SIMPLE_M},${coords})`;
  const amenity = `drinking_water|cafe|restaurant|fast_food|toilets${foot ? '' : '|bicycle_repair_station'}`;
  const shop = `supermarket|convenience|bakery|kiosk${foot ? '' : '|bicycle'}`;
  return `[out:json][timeout:40][maxsize:134217728];(nwr["amenity"~"^(${amenity})$"]${close};nwr["shop"~"^(${shop})$"]${close};` +
    `nwr["amenity"="fountain"]["drinking_water"="yes"]${close};node["natural"="spring"]${close};` +
    `nwr["tourism"~"^(alpine_hut|wilderness_hut)$"]${wide};nwr["amenity"="shelter"]${wide};);out center qt;`;
}

// what an OpenStreetMap element is to us, or null
function kindOf(t, foot) {
  if (/^(private|no)$/.test(t.access || '')) return null;
  if (t.tourism === 'alpine_hut' || t.tourism === 'wilderness_hut') return 'hut';
  if (t.amenity === 'drinking_water' || (t.amenity === 'fountain' && t.drinking_water === 'yes')) return t.drinking_water === 'no' ? null : 'water';
  if (t.natural === 'spring') return t.drinking_water === 'no' ? null : 'spring';
  if (t.amenity === 'shelter') return t.shelter_type === 'public_transport' ? null : 'shelter';
  if (Object.hasOwn(FOOD, t.shop) || Object.hasOwn(FOOD, t.amenity)) return 'food';
  if (t.amenity === 'toilets') return 'toilets';
  if (!foot && t.amenity === 'bicycle_repair_station') return 'repair';
  if (!foot && t.shop === 'bicycle') return 'bikeshop';
  return null;
}

function create({ getJSON, dataDir, userAgent, log = console.log, now = () => Date.now(), spacing = SPACING_MS }) {
  const dir = path.join(dataDir, 'cache', 'pois');
  let queue = Promise.resolve(), last = 0;

  async function ask(query) {
    let failed;
    for (const [n, url] of [...OVERPASS, OVERPASS[0]].entries()) {  // the first once more: it is often only busy
      const wait = last + (n === 2 ? Math.max(spacing, AGAIN_MS * spacing / SPACING_MS) : spacing) - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      try {
        let d;
        if (getJSON) d = await getJSON(url, query);
        else {
          const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': userAgent }, body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(50000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          d = await res.json();
        }
        // a remark says the server ran out of time or memory: what came with it is not all
        if (!d || !Array.isArray(d.elements) || /error|timed out/i.test(d.remark || '')) throw new Error((d && d.remark) || 'no answer');
        return d.elements;
      } catch (e) { failed = e; } finally { last = Date.now(); }
    }
    throw failed;
  }

  // the elements of one query, from the cache or, until the deadline, asked for (one request at a time)
  function elements(query, deadline) {
    const file = path.join(dir, `${crypto.createHash('sha1').update(query).digest('hex')}.json`);
    const run = async () => {
      let kept = null;
      try { kept = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* none yet */ }
      if (kept && now() - kept.at <= KEEP_MS) return kept.elements;
      if (Date.now() > deadline) return kept ? kept.elements : undefined;
      try {
        const got = await ask(query);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ at: now(), elements: got }));
        fs.renameSync(`${file}.${process.pid}.tmp`, file);
        return got;
      } catch (e) {
        log(`[pois] ${e.message}`);
        return kept ? kept.elements : null;  // an old copy is better than none
      }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  // patience: how long new pieces are asked for (0: only what is kept already)
  async function near(route, { patience = PATIENCE_MS } = {}) {
    const { pts, km, sport } = route, foot = sport !== 'ride';
    const k = Math.cos(pts[0][0] * Math.PI / 180), xy = pts.map(p => flat(p, k));
    const pieces = [];
    for (let a = 0; a < pts.length - 1;) {
      let b = a + 1;
      while (b < pts.length - 1 && km[b] - km[a] < PIECE_KM) b++;
      pieces.push([a, b]);
      a = b;
    }
    let partial = pieces.length > MAX_PIECES, failures = 0;
    const found = new Map(), deadline = Date.now() + patience;
    for (const [a, b] of pieces.slice(0, MAX_PIECES)) {
      const query = queryOf(simplify(xy.slice(a, b + 1)).map(i => pts[a + i]), foot);
      // with the server away, do not make the page wait for every piece: only what is kept
      const got = await elements(query, failures >= 2 ? 0 : deadline);
      if (!got) { partial = true; if (got === null) failures++; continue; }
      failures = 0;
      for (const e of got) found.set(`${e.type}/${e.id}`, e);
    }

    const places = [];
    for (const e of found.values()) {
      const t = e.tags || {}, kind = kindOf(t, foot), at = e.center || e;
      if (!kind || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) continue;
      const limit = kind === 'hut' || kind === 'shelter' ? HUT_M : foot ? 100 : 150, p = flat([at.lat, at.lon], k);
      let off = Infinity, where = 0;
      for (let i = 1; i < xy.length; i++) {
        const [d, f] = fromSegment(p, xy[i - 1], xy[i]);
        if (d < off) { off = d; where = km[i - 1] + (km[i] - km[i - 1]) * f; }
      }
      if (off > limit) continue;
      const name = String(t.name || (kind === 'food' && (FOOD[t.shop] || FOOD[t.amenity])) || NAMES[kind]).slice(0, 80);
      places.push({ kind, name, lat: at.lat, lon: at.lon, km: Math.round(where * 100) / 100, off: Math.round(off), ...(t.opening_hours ? { hours: String(t.opening_hours).slice(0, 200) } : {}) });
    }
    places.sort((a, b) => a.km - b.km || a.off - b.off);
    return { places, partial };
  }

  return { near };
}

module.exports = { create };
