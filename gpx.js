'use strict';
// Routes as GPX 1.1, out and in, without an XML library. write() makes one track with one segment (heights when known,
// times when there is a timeline) and a waypoint for each point of interest, which Garmin Connect's course import
// accepts. read() takes what Garmin Connect, Strava, Komoot and RideWithGPS write: tracks (all joined) or else routes
// (<rte>), with or without heights, waypoints, any namespace prefixes, CDATA. A missing height is null, km is the
// haversine distance from the start, and a waypoint becomes a point at the nearest route point (those more than
// NEAR_M off the line are left out).

const NEAR_M = 500;
const R = 6371008.8;      // the Earth's mean radius, metres
const TYPES = { ride: 'cycling', run: 'running', trail: 'trail_running' };

function metres(a, b) {
  const rad = Math.PI / 180;
  const dlat = (b[0] - a[0]) * rad, dlon = (b[1] - a[1]) * rad;
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dlon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// the distance from the start at each point, km
function distances(pts) {
  let d = 0;
  return pts.map((p, i) => (d += i ? metres(pts[i - 1], p) / 1000 : 0));
}

const num = x => String(Math.round(x * 1e6) / 1e6);
const known = x => x != null && Number.isFinite(x);
const esc = s => String(s)
  .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')   // characters XML cannot hold
  .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const iso = s => new Date(Math.round(s) * 1000).toISOString().replace('.000Z', 'Z');

function write(route, { name = 'Route', timeline, points = [] } = {}) {
  const { pts, sport } = route;
  const t = timeline && timeline.t;
  if (t && t.length !== pts.length) throw new Error('timeline.t must have a time for each route point');
  const inner = i => (known(pts[i][2]) ? `<ele>${num(pts[i][2])}</ele>` : '') + (t ? `<time>${iso(t[i])}</time>` : '');
  const at = p => `lat="${num(p[0])}" lon="${num(p[1])}"`;
  const out = ['<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="better-route" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${esc(name)}</name></metadata>`];
  for (const w of points) {
    if (!pts[w.i]) throw new Error(`no route point ${w.i} for waypoint "${w.name}"`);
    out.push(`  <wpt ${at(pts[w.i])}>${inner(w.i)}<name>${esc(w.name || '')}</name><type>${esc(w.type || 'generic')}</type></wpt>`);
  }
  out.push('  <trk>', `    <name>${esc(name)}</name>`);
  if (TYPES[sport]) out.push(`    <type>${TYPES[sport]}</type>`);
  out.push('    <trkseg>');
  pts.forEach((p, i) => out.push(`      <trkpt ${at(p)}>${inner(i)}</trkpt>`));
  out.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return out.join('\n');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? all;
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return code <= 0x10FFFF ? String.fromCodePoint(code) : all;
});
const local = s => s.slice(s.indexOf(':') + 1);

// XML -> a tree of { tag, attrs, kids, text }, prefixes dropped
function parse(text) {
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([^\s/<>!?]+)((?:\s+[^\s=/<>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  const top = { tag: '', attrs: {}, kids: [], text: '' };
  const stack = [top];
  let m;
  while ((m = token.exec(text))) {
    const [all, cdata, close, name, attrs, empty, chars] = m;
    const node = stack[stack.length - 1];
    if (cdata !== undefined) node.text += cdata;
    else if (chars !== undefined) node.text += unescape(chars);
    else if (name) {
      if (close) {
        if (stack.length < 2 || node.tag !== local(name)) throw new Error(`broken XML: unexpected </${name}>`);
        stack.pop();
      } else {
        const kid = { tag: local(name), attrs: {}, kids: [], text: '' };
        for (const a of attrs.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) kid.attrs[local(a[1])] = unescape(a[2] ?? a[3]);
        node.kids.push(kid);
        if (!empty) stack.push(kid);
      }
    } else if (all === '<') throw new Error('broken XML: a tag that does not end');
  }
  if (stack.length > 1) throw new Error(`broken XML: <${stack[stack.length - 1].tag}> is not closed`);
  return top;
}

const kids = (node, tag) => (node ? node.kids.filter(k => k.tag === tag) : []);
const child = (node, tag) => kids(node, tag)[0];
const textOf = (node, tag) => (child(node, tag)?.text || '').trim();

function point(node) {
  const lat = Number(node.attrs.lat || NaN), lon = Number(node.attrs.lon || NaN);
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new Error(`a GPX point without a valid lat and lon (<${node.tag}>)`);
  const s = textOf(node, 'ele');
  const ele = s === '' ? NaN : Number(s);
  return [lat, lon, Number.isFinite(ele) ? ele : null];
}

// what a track calls itself -> our sport (Strava also writes numbers: 1 ride, 9 run)
function sportOf(type) {
  const s = type.toLowerCase();
  if (/trail|hik|walk|mountaineer/.test(s)) return 'trail';
  if (/run|^9$/.test(s)) return 'run';
  return 'ride';
}

function read(text) {
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string' || !/<([\w.-]+:)?gpx[\s/>]/.test(text)) throw new Error('not a GPX file');
  const gpx = child(parse(text.replace(/^\uFEFF/, '')), 'gpx');
  if (!gpx) throw new Error('not a GPX file');
  const pts = [];
  const tracks = kids(gpx, 'trk'), routes = kids(gpx, 'rte');
  let used = tracks;
  for (const trk of tracks) for (const seg of kids(trk, 'trkseg')) for (const p of kids(seg, 'trkpt')) pts.push(point(p));
  if (!pts.length) {
    used = routes;
    for (const rte of routes) for (const p of kids(rte, 'rtept')) pts.push(point(p));
  }
  if (!pts.length) throw new Error('the GPX file has no track or route points');
  const first = tag => used.map(n => textOf(n, tag)).find(Boolean) || '';
  const points = [];
  for (const w of kids(gpx, 'wpt')) {
    const at = point(w);
    let best = 0, d = Infinity;
    pts.forEach((p, i) => { const x = metres(at, p); if (x < d) { d = x; best = i; } });
    if (d <= NEAR_M) points.push({ i: best, name: textOf(w, 'name'), type: (textOf(w, 'type') || textOf(w, 'sym') || 'generic').toLowerCase() });
  }
  points.sort((a, b) => a.i - b.i);
  const name = first('name') || textOf(child(gpx, 'metadata'), 'name') || textOf(gpx, 'name');
  return { name, sport: sportOf(first('type')), pts, km: distances(pts), points };
}

module.exports = { write, read, metres, distances };
