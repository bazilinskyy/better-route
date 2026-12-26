'use strict';
// Suggestions: where to go today. From a start (any point), a sport, a rough size (km or hours), a loop or a
// destination, and a day or some days, it makes candidate routes, has BRouter route each, scores them and keeps the
// best few with their reasons. There is no routing engine here, only the choice of points to go through:
//   - climbs: cairn's famous climbs within reach, there and back, up one side and down another where cairn knows the
//     ways up, or two climbs in one loop; on the way to a destination those that are not too far aside;
//   - directions: triangles towards eight points of the compass, those with the least known ways first, their corners
//     moved onto signed routes (popular.js) so that BRouter finds a way; to a destination, detours left and right;
//   - BRouter's alternatives: of the way to a destination, and of the best loop.
// How much longer the roads are than the straight lines is learned from each answer, so later candidates fit better.
//
// A route's score is { total, weather, novelty, climbs, popularity, why }, each 0..1 or null when unknown (left out of
// the total then). The total is the weighted mean, times how well the size is what was asked, and less for lying snow
// (SNOW), which a dry day does not clear.
//
// Closed roads (closed.js): a climb whose road is closed on all the days asked for is not even routed, and a route with
// a closed stretch on all of them is not a result; both are told apart, in view().left, with the reason. When it is
// closed on some of the days, only the others are looked at. When the closures or the snow cannot be known, a route
// high up in the cold months gets a warning and is worth SNOWED. A search waits CLOSED_MS in all for the closures
// of its area; what comes later is kept by closed.js for the next search.
//
// On foot, a corner of a loop or a summit can lie where no path leads (a rock face, a glacier), and BRouter then
// searches for minutes. With a BRouter on this computer each such point is first asked about by itself (route.reach,
// PROBE_MS): a corner without a way is tried once more nearer the start, a summit without one is left out and told.
// When no point at all can be reached, the start is what is cut off, and the search says so. BRouter begins a route
// at the road or path nearest the start, however far that is: view().note tells when it is far.
//
// It takes a minute or two with BRouter's public server (asked every PAUSE_MS at most) and seconds with a BRouter on
// this computer, which routes a few candidates at once (route.atOnce; one not routed within PATIENCE_MS is given up).
// The signed routes of the area are asked for at the start and the first climbs are routed meanwhile; only what
// needs them (the loops' corners, a route's score) waits, AREA_MS at most. So it is a job: start() answers at once with its id, job() tells the progress and the results so
// far, stop() ends it with what it has. One job runs at a time: a new one stops the one before; busy() says whether one is running (brief.js waits for that).

const crypto = require('crypto');
const starts = require('./starts');
const { distances, climbing } = require('./route');

const WEIGHTS = { weather: 0.4, climbs: 0.3, novelty: 0.22, popularity: 0.08 };
const FAME = 0.7;               // of the climbs' part: how famous; the rest is how much is climbed
const MISFIT = 0.25;            // what is left of the total when the size is quite wrong
const SNOW = { deep: 0.6, likely: 0.85, possible: 0.95 };  // with snow on the ground on SNOW_KM or more
const SNOW_KM = 1;
const LEFT_KEPT = 8;            // left out routes and climbs that are told
const SNOWED = 0.7;             // and when the route goes high in the cold months and closures or snow are not known
const SNOW_M = { ride: 1800, run: 1800, trail: 1800 };  // from this height, away from the tropics (SNOW_LAT)
const SNOW_LAT = 35;
const SNOW_MONTHS = { north: [11, 12, 1, 2, 3, 4, 5], south: [5, 6, 7, 8, 9, 10, 11] };

const MAX_REQUESTS = 12;        // to BRouter, for one job
const ENOUGH = 10;              // routes
const KEEP = 6;                 // of them are told
const PAUSE_MS = 3000;          // cairn gives brouter.de the same
const AREA_MS = 8000;           // the signed routes of the area are waited for this long at most
const CLOSED_MS = 25000;        // all the waiting of one search for the closed roads of its area: Overpass can take a minute when it is busy
// a candidate the BRouter here has not routed by then is given up: a corner it cannot reach takes it minutes, where a
// way on foot that exists is found in a second or two and a long ride in the mountains in twenty
const PATIENCE_MS = { ride: 30000, run: 12000, trail: 8000 };
const PROBE_MS = 3000;          // a way on foot to a point is found by the BRouter here in well under a second, if there is one
const PULL = 0.6;               // a corner without a way is tried again this much of the way out
const LOST = 4;                 // points without a way, and none with one: the start is cut off
const START_FAR_M = 150;        // a start this far from the nearest road or path is told
const CACHED_MS = 60;           // an answer this quick came from the cache: no pause after it (when route.js cannot say who was asked)
const JOBS_KEPT = 5;

const FAMOUS = 15, KNOWN = 6;   // Wikipedia languages of a climb
const ON_CLIMB_KM = 0.4;        // a route goes over a climb when it passes its summit within this
const DETOUR = { ride: 1.45, run: 1.35, trail: 1.45 };  // road over straight line, before anything is learned
const SPUR_KM = 0.3;            // a loop's detour to a corner and back along the same road is cut off from this length
const SAME = 0.8;               // two routes sharing this much are one
const STUB = 0.25;              // a loop this small a part of what was asked is no suggestion: its corners led nowhere
const LIMITS = { ride: { km: [5, 400] }, run: { km: [2, 100] }, trail: { km: [2, 100] } };
const HOURS = [0.5, 24];
const GAIN_PER_KM = { ride: 20, run: 20, trail: 60 };  // m: this much climbing is full marks
const ACTIVITIES = { ride: ['Ride'], run: ['Run'], trail: ['TrailRun', 'Hike'] };
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

const fail = (status, message) => Object.assign(new Error(message), { status });
const clamp = x => Math.max(0, Math.min(1, x));
const rad = Math.PI / 180;
const isPoint = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 85 && Math.abs(p[1]) <= 180;
const number = n => Math.round(n).toLocaleString('en-US');

function km(a, b) {
  const h = Math.sin((b[0] - a[0]) * rad / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin((b[1] - a[1]) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
const along = pts => pts.slice(1).reduce((s, p, i) => s + km(pts[i], p), 0);
// the point `far` km from p towards `bearing` degrees
function towards(p, bearing, far) {
  const lat = p[0] + far / 111.2 * Math.cos(bearing * rad);
  return [lat, p[1] + far / 111.2 * Math.sin(bearing * rad) / Math.max(0.05, Math.cos(p[0] * rad))];
}
const bearingTo = (a, b) => Math.atan2((b[1] - a[1]) * Math.cos(a[0] * rad), b[0] - a[0]) / rad;

const fameOf = c => Math.min(1, Math.sqrt((c.links || 0) / 30));
// how well a size fits: 1 at what was asked, 0 at half of it or 1.7 times it
const fits = ratio => clamp(ratio < 1 ? (ratio - 0.5) / 0.4 : (1.7 - ratio) / 0.55);

// A corner of a loop is any point on the map: when the road to it is a dead end the route goes there and back. Such
// spurs are cut off, the corner moved to where the spur leaves the loop. -> { route, via }
function cutSpurs(route, via) {
  let { pts } = route, from = 1;
  const moved = via.map(v => {
    let at = from, best = Infinity;
    for (let i = from; i < pts.length - 1; i++) { const d = km(pts[i], v); if (d < best) { best = d; at = i; } }
    // outwards from the corner, the two ways at the same distance from it, while they lie on one road
    let a = at, b = at, da = 0, db = 0, cut = null;
    while (a > 0 && b < pts.length - 1) {
      if (da <= db) da += km(pts[a], pts[--a]); else db += km(pts[b], pts[++b]);
      if (Math.abs(da - db) > 0.03) continue;
      if (km(pts[a], pts[b]) > 0.04) break;
      cut = [a, b, da];
    }
    if (cut && cut[2] >= SPUR_KM && cut[0] > 0 && cut[1] < pts.length - 1) {
      pts = [...pts.slice(0, cut[0] + 1), ...pts.slice(cut[1])];
      at = cut[0];
      v = [pts[at][0], pts[at][1]];
    }
    from = Math.min(at + 1, pts.length - 2);
    return v;
  });
  return pts === route.pts ? { route, via } : { route: { ...route, pts, km: distances(pts), ...climbing(pts), ways: undefined, surfaces: undefined }, via: moved }  // the way types no longer fit the shortened line;
}

// the climbs a route goes over: [{ i (the point nearest the summit), climb }], in the order of the route
function climbsOn(route, climbs) {
  const { pts } = route, out = [];
  if (!pts.length) return out;
  let s = 90, w = 180, n = -90, e = -180;
  for (const p of pts) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); }
  for (const c of climbs) {
    if (c.ele == null) continue;  // a river or a resort: cairn's list has some, without a height
    if (!(c.lat > s - 0.01 && c.lat < n + 0.01 && c.lon > w - 0.02 && c.lon < e + 0.02)) continue;
    let at = -1, best = ON_CLIMB_KM;
    pts.forEach((p, i) => { if (Math.abs(p[0] - c.lat) < 0.01) { const d = km(p, [c.lat, c.lon]); if (d < best) { best = d; at = i; } } });
    if (at >= 0) out.push({ i: at, climb: c });
  }
  return out.sort((a, b) => a.i - b.i);
}

// how much of a route's cells (about 100 m) another one has too
function cellsOf(route) {
  const out = new Set();
  for (let i = 1; i < route.pts.length; i++) {
    const a = route.pts[i - 1], b = route.pts[i], n = Math.max(1, Math.ceil((route.km[i] - route.km[i - 1]) / 0.1));
    for (let j = 0; j < n; j++) out.add(`${Math.round((a[0] + (b[0] - a[0]) * j / n) * 1000)}_${Math.round((a[1] + (b[1] - a[1]) * j / n) * 700)}`);
  }
  return out;
}
function overlap(a, b) {
  let n = 0;
  for (const c of a) if (b.has(c)) n++;
  return n / Math.max(1, a.size, b.size);
}

const weekday = day => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');

// what the weather is like, starting at the best time, in words
function weatherWhy(wx, best, offset) {
  const at = starts.clock(best.start, offset), out = [], known = wx.filter(w => !w.beyond);
  if (!known.length) return ['no forecast that far ahead'];
  const wet = known.find(w => w.rain >= 0.1);
  if (!wet && known.some(w => w.prob >= 50)) out.push(`best start ${weekday(best.day)} at ${at}`);  // its chance of rain follows
  else if (!wet && known.length < wx.length) out.push(`dry as far as the forecast goes if you start on ${weekday(best.day)} at ${at}`);
  else if (!wet) out.push(`dry all the way if you start on ${weekday(best.day)} at ${at}`);
  else if (wet.t - best.start > 3600) out.push(`dry until ${starts.clock(wet.t, offset)} if you start on ${weekday(best.day)} at ${at}`);
  else out.push(`best start ${weekday(best.day)} at ${at}`);
  const mean = part => part.reduce((s, w) => s + (w.head || 0), 0) / Math.max(1, part.length);
  const half = wx[wx.length - 1].km / 2, first = mean(known.filter(w => w.km < half)), second = mean(known.filter(w => w.km >= half));
  const kind = v => (v > 8 ? 'headwind' : v < -8 ? 'tailwind' : '');
  const a = kind(first), b = kind(second);
  if (a && a === b) out.push(`${a} most of the way`);
  else if (a && b) out.push(`${a} on the way out, ${b} home`);
  else if (a || b) out.push(`${a || b} ${a ? 'in the first half' : 'in the second half'}`);
  // the wind is told already, and the first dry hours; the rest as wx.js puts it
  for (const text of best.why) if (!/^(headwind|dry and calm)/.test(text)) out.push(text);
  return out.slice(0, 4);
}

function create({ route, style, wx, fresh, cairn, popular = null, closed = null, pause = PAUSE_MS, patience = null, closedMs = CLOSED_MS, probeMs = PROBE_MS, now = () => Date.now(), log = console.log }) {
  const jobs = new Map(), when = starts.create({ wx, style, now });

  // --- what is asked ---

  function check(q) {
    q = q || {};
    if (!Object.hasOwn(DETOUR, q.sport)) throw fail(400, `sport must be one of ${Object.keys(DETOUR).join(', ')}`);
    if (!isPoint(q.start)) throw fail(400, 'start must be [lat, lon]');
    const to = q.to ?? null;
    if (to !== null && !isPoint(to)) throw fail(400, 'to must be [lat, lon]');
    const size = (v, name, [lo, hi]) => {
      if (v == null) return null;
      if (!Number.isFinite(v) || v < lo || v > hi) throw fail(400, `${name} must be between ${lo} and ${hi}`);
      return v;
    };
    const wanted = size(q.km, 'km', LIMITS[q.sport].km), hours = size(q.hours, 'hours', HOURS);
    if (wanted === null && hours === null && !to) throw fail(400, 'a loop needs km or hours');
    const days = starts.days(q.from, q.until ?? q.from);
    if (!days.length) throw fail(400, 'from and until must be days (YYYY-MM-DD), until not before from');
    const point = p => [+(+p[0]).toFixed(5), +(+p[1]).toFixed(5)];
    if (to && km(q.start, to) < 0.3) throw fail(400, 'the destination is the start');
    if (to && km(q.start, to) > LIMITS[q.sport].km[1]) throw fail(400, 'the destination is too far away');
    return { sport: q.sport, start: point(q.start), to: to && point(to), km: hours === null ? wanted : null, hours, days };
  }

  // --- candidates: { name, via: [points between start and end], fame, climbs: [ids], back } ---

  // km an outing of so many hours covers, on roads with this sport's usual climbing
  function kmIn(hours, sport) {
    const step = 0.5, len = sport === 'ride' ? 60 : 16, up = (sport === 'trail' ? 35 : 13) * 4;  // m a km, all in a quarter of it
    const r = { sport, pts: [], km: [] };
    for (let d = 0; d <= len; d += step) {
      const x = d / len, e = x < 0.25 ? x * 4 : x < 0.5 ? 2 - x * 4 : 0;
      r.pts.push([45 + d / 111.2, 6, 500 + e * up * len / 4]);
      r.km.push(d);
    }
    return Math.max(LIMITS[sport].km[0], Math.min(LIMITS[sport].km[1], hours * 3600 / style.duration(r).elapsed * len));
  }

  function climbPool(q, size) {
    const end = q.to || q.start, foot = q.sport !== 'ride', direct = km(q.start, end);
    const near = cairn.climbs().filter(c => c.ele != null && Number.isFinite(c.lat) && Number.isFinite(c.lon) && (foot || !c.peak) &&
      km(q.start, [c.lat, c.lon]) + km([c.lat, c.lon], end) <= Math.max(size, direct * 1.05))
      .sort((a, b) => (b.links || 0) - (a.links || 0)).slice(0, 25);
    const ways = cairn.ascents() || {}, pool = [];
    const add = (climbs, via) => {
      const miss = climbs.reduce((m, c) => m * (1 - 0.9 * fameOf(c)), 1);
      pool.push({ kind: 'climb', name: climbs.map(c => c.name).join(' and '), climbs: climbs.map(c => c.id), fame: 1 - miss, via, line: along([q.start, ...via, end]) });
    };
    const top = c => { const t = ways[c.id] && ways[c.id].top; return Array.isArray(t) && isPoint(t) ? [t[0], t[1]] : [c.lat, c.lon]; };
    near.forEach((c, i) => {
      add([c], [top(c)]);
      const feet = ((ways[c.id] && ways[c.id].ascents) || []).slice(0, 4).map(a => {
        try { return cairn.ground.decode(a.path)[0]; } catch (_) { return null; }
      }).filter(isPoint);
      // up from the foot nearest the start, down to another
      feet.sort((a, b) => km(q.start, a) - km(q.start, b));
      for (const f of feet.slice(1, 3)) if (km(f, feet[0]) > 1) add([c], [feet[0], top(c), f]);
      for (const other of near.slice(i + 1, i + 9)) {
        const [a, b] = km(q.start, [c.lat, c.lon]) <= km(q.start, [other.lat, other.lon]) ? [c, other] : [other, c];
        if (km(top(a), top(b)) > 1) add([a, b], [top(a), top(b)]);
      }
    });
    return pool;
  }

  // the corner of a loop on a signed route near it, when there is one
  function onNetwork(p, reach, net) {
    let best = null, d = reach;
    for (const s of (net && net.spots) || []) { const x = km(p, s); if (x < d) { d = x; best = s; } }
    return best || p;
  }

  // the eight directions, the one with the least known ways first; those without any signed way last
  function directions(q, size, net) {
    const group = q.sport === 'ride' ? 'ride' : 'foot', far = size / DETOUR[q.sport] / 3.1;
    const order = [0, 4, 2, 6, 1, 5, 3, 7];  // opposite ones after each other
    const known = order.map(k => {
      const middle = towards(q.start, k * 45, far * 0.8), spots = ((net && net.spots) || []).filter(s => km(s, middle) < far * 0.6);
      return { k, none: net && net.spots.length ? !spots.length : false, ridden: spots.length ? spots.filter(s => fresh.has(group, s[0], s[1])).length / spots.length : 0 };
    });
    return known.sort((a, b) => a.none - b.none || Math.round((a.ridden - b.ridden) * 5)).map(d => d.k);
  }

  function triangle(q, k, size, factor, net) {
    const side = size / factor / 3.15, turn = 35;
    const via = [towards(q.start, k * 45 - turn, side), towards(q.start, k * 45 + turn, side)].map(p => onNetwork(p, side * 0.35, net));
    return { kind: 'direction', k, name: `Loop to the ${COMPASS[k]}`, via, line: along([q.start, ...via, q.start]) };
  }

  function detour(q, side, size, factor, net) {
    const d = km(q.start, q.to), half = size / factor / 2, off = Math.sqrt(Math.max(0, half * half - d * d / 4));
    if (off < 0.5) return null;
    const middle = [(q.start[0] + q.to[0]) / 2, (q.start[1] + q.to[1]) / 2], b = bearingTo(q.start, q.to) + side * 90;
    const via = [onNetwork(towards(middle, b, off), off * 0.4, net)];
    return { kind: 'direction', name: `By the ${COMPASS[Math.round(((b % 360) + 360) % 360 / 45) % 8]}`, via, line: along([q.start, ...via, q.to]) };
  }

  // --- scoring ---

  // how much climbing your own outings of about this length had: { usual, most } in m, or null
  function habit(sport, length) {
    const gains = cairn.activities().filter(a => ACTIVITIES[sport].includes(a.sport) && a.elevation > 0 && a.distance > length * 600 && a.distance < length * 1600)
      .map(a => a.elevation).sort((a, b) => a - b);
    return gains.length < 8 ? null : { usual: gains[Math.floor(gains.length * 0.9)], most: gains[gains.length - 1] };
  }

  // days: those of q.days on which nothing on the route is closed; shut: what closed.js says of the first
  async function score(r, q, asked, net, offset, days, shut) {
    const why = [], length = r.km[r.km.length - 1], on = climbsOn(r, cairn.climbs().filter(c => q.sport !== 'ride' || !c.peak));
    const duration = style.duration(r);

    const byFame = [...on].sort((a, b) => (b.climb.links || 0) - (a.climb.links || 0));
    const famous = byFame.filter((x, i) => !i || x.climb.links >= KNOWN);
    for (const { climb: c } of famous.slice(0, 3)) {
      why.push([c.name, c.ele && `${number(c.ele)} m`, c.links >= FAMOUS ? 'famous' : c.links >= KNOWN ? 'well known' : ''].filter(Boolean).join(', '));
    }
    let climbs = FAME * (1 - on.reduce((m, x) => m * (1 - 0.9 * fameOf(x.climb)), 1)) + (1 - FAME) * Math.min(1, r.gain / length / GAIN_PER_KM[q.sport]);
    const mine = habit(q.sport, length);
    if (mine && r.gain > mine.usual) {
      climbs *= 1 - 0.6 * clamp((r.gain - mine.usual) / mine.usual);
      why.push(r.gain > mine.most ? `${number(r.gain)} m up, more than you have done over this distance` : `${number(r.gain)} m up, a lot for you over this distance`);
    } else if (r.gain / length > 10) why.push(`${number(r.gain)} m up`);

    // the weather at the best start of the days asked for; not known is not bad
    let best = null, weather = null, snow = null;
    try {
      const list = await when.perDay(r, days, offset);
      best = list.filter(b => b.score !== null).sort((a, b) => b.score - a.score || a.start - b.start)[0] || null;
      if (best) {
        weather = best.score;
        why.push(...weatherWhy(await wx.along(r, style.timeline(r, best.start)), best, offset));
        snow = wx.hazards ? (await wx.hazards(r, style.timelineFor(r), best.start)).snow : null;
      } else why.push(list.length ? 'no forecast that far ahead' : 'too late to start on that day');
    } catch (e) {
      log(`[suggest] weather: ${e.message}`);
      why.push('the forecast could not be read');
    }

    const day = best ? best.day : days[0], high = Math.max(...r.pts.map(p => p[2] || 0)), lat = q.start[0];
    const blind = !snow || (q.sport === 'ride' && !(shut && shut.known === true));
    const snowed = blind && Math.abs(lat) >= SNOW_LAT && high >= SNOW_M[q.sport] && SNOW_MONTHS[lat > 0 ? 'north' : 'south'].includes(+day.slice(5, 7));
    if (snowed) why.push(`up to ${number(high)} m in the cold months: check for snow${q.sport === 'ride' ? ' and closed roads' : ''}`);
    let ground = snowed ? SNOWED : 1;
    if (snow) {
      const lies = snow.deepKm >= SNOW_KM ? 'deep' : snow.likelyKm >= SNOW_KM ? 'likely' : snow.likelyKm + snow.possibleKm >= SNOW_KM ? 'possible' : null;
      if (lies) ground = Math.min(ground, SNOW[lies]);
      if (lies === 'deep' && q.sport === 'ride' && high >= SNOW_M.ride && shut && shut.known === true && !shut.stretches.length) why.push(`up to ${number(high)} m in snow: no closure is tagged there, but check that the road is open`);
      if (lies === 'possible') why.push(`snow possible on the ground for ${Math.round(snow.likelyKm + snow.possibleKm)} km`);
      else if (lies && !why.some(t => /^snow likely/.test(t))) why.push(`snow likely on the ground for ${Math.round(snow.likelyKm)} km`);
    }
    for (const s of ((shut && shut.stretches) || []).filter(x => x.level !== 'closed').slice(0, 2)) why.push(s.text);

    let novelty = null;
    try {
      novelty = fresh.novelty(r).share;
      why.push(novelty > 0.97 ? 'all new to you' : novelty < 0.03 ? 'you know all of it' : `${Math.round(novelty * 100)}% new road`);
    } catch (e) { log(`[suggest] novelty: ${e.message}`); }

    let popularity = null;
    try { popularity = popular && popular.share(r, net); } catch (e) { log(`[suggest] popularity: ${e.message}`); }
    if (popularity >= 0.3) why.push(`${Math.round(popularity * 100)}% on signed ${q.sport === 'ride' ? 'cycling' : 'hiking'} routes`);

    const size = q.hours !== null ? duration.elapsed / 3600 : length, ratio = asked ? size / asked : 1, fit = fits(ratio);
    if (fit < 0.7) {
      const off = Math.abs(size - asked), text = q.hours !== null ? `${off.toFixed(1)} h` : `${Math.round(off)} km`;
      why.push(`${text} ${ratio > 1 ? 'longer' : 'shorter'} than ${q.km === null && q.hours === null ? 'the direct way calls for' : 'you asked'}`);
    }
    const part = Object.entries({ weather, climbs, novelty, popularity }).filter(([, v]) => Number.isFinite(v)).map(([k, v]) => [WEIGHTS[k], v]);
    const mean = part.reduce((s, [w, v]) => s + w * v, 0) / part.reduce((s, [w]) => s + w, 0);
    const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
    return {
      best: best && { start: best.start, local: best.local }, length, duration, ratio, on,
      score: { total: r2(mean * (MISFIT + (1 - MISFIT) * fit) * ground), weather: r2(weather), novelty: r2(novelty), climbs: r2(climbs), popularity: r2(popularity), why }
    };
  }

  // --- the job ---

  async function run(job) {
    const { q } = job, end = q.to || q.start, stopped = () => job.state !== 'running';
    const tell = step => { if (!stopped()) job.step = step; };

    tell('Looking at the area');
    let size = q.km ?? (q.hours !== null ? kmIn(q.hours, q.sport) : null);  // km wanted
    let asked = q.hours ?? q.km;                                             // in what was asked: hours or km
    const straight = km(q.start, end);
    const signed = async () => {
      if (!popular) return null;
      try {
        const middle = [(q.start[0] + end[0]) / 2, (q.start[1] + end[1]) / 2];
        return await popular.network(middle, straight / 2 + Math.max(3, (size || straight) / DETOUR[q.sport] / 2.6), q.sport, { within: AREA_MS });
      } catch (e) { log(`[suggest] popularity: ${e.message}`); return null; }
    };
    // the area is not waited for here: what needs it waits (the loops' corners, a score), the first climbs do not
    const area = signed();
    let net = null;
    const offset = await when.offsetOf({ sport: q.sport, pts: [[...q.start, null]], km: [0] });
    if (stopped()) return;

    // where the start lies on the map
    if (route.reach) {
      const at = await Promise.resolve(route.reach(q.start, q.start, q.sport, probeMs)).catch(() => null);
      const off = at && at.ok ? km(q.start, at.pts[0]) * 1000 : 0;
      if (off >= START_FAR_M) job.note = `The start is ${off < 950 ? `${Math.round(off / 50) * 50} m` : `${(off / 1000).toFixed(1)} km`} from the nearest ${q.sport === 'ride' ? 'road' : 'path'}: the routes begin there.`;
      if (stopped()) return;
    }

    let factor = DETOUR[q.sport], lastAsk = 0, seq = 0;
    const learnt = f => Math.max(1.05, Math.min(3, f));  // road over straight line, as far as it is believed
    const seen = [], failures = [];

    // what is left out for a closed road, once for each reason; its climbs are not tried again
    const barred = new Set();
    function leave(name, reasons, climbs = []) {
      climbs.forEach(id => barred.add(id));
      const key = t => t.split(/,? and |, /).sort().join();  // the same passes the other way round
      const why = reasons.filter((t, i) => reasons.findIndex(o => key(o) === key(t)) === i && !job.left.some(l => l.why.some(o => key(o) === key(t))));
      if (why.length) job.left.push({ name, why });
    }
    // what is known within the time this search has left for it (closed.js fetches on, for the next search)
    let forClosed = closedMs;
    const closures = async (f, what) => {
      if (!closed) return null;
      const began = Date.now();
      try { return await f({ within: Math.max(1, forClosed) }); } catch (e) { log(`[suggest] ${what}: ${e.message}`); return null; } finally { forClosed -= Date.now() - began; }
    };

    // Several candidates are routed at once when the BRouter on this computer answers (route.atOnce); what follows a
    // route (is it new, closed roads, weather, the score) is done for one at a time, as it asks public services and
    // learns from each answer. Once the public server had to be asked, its requests go one at a time too, `pause` apart.
    const lanes = Math.max(1, Math.min(MAX_REQUESTS, (route.atOnce && route.atOnce([q.start, end], q.sport)) || 1));
    const askedBefore = route.asked ? route.asked() : null;
    const inTurn = () => { let last = Promise.resolve(); return f => { const p = last.then(f, f); last = p.catch(() => {}); return p; }; };
    const asking = inTurn(), after = inTurn(), picking = inTurn();
    const going = new Set();  // the names of the candidates being routed
    let weighing = false;     // one is being looked at: its step is told, not the routing of the others
    const free = new Set();   // the requests going that wait for no other

    async function attempt(c, alternative = 0) {
      if (stopped() || job.requests >= MAX_REQUESTS) return null;
      job.requests++;
      going.add(c.name);
      const routing = () => { if (!weighing && going.size) tell(`Routing: ${[...going].join(', ')}`); };
      const waypoints = [q.start, ...c.via, end];
      async function ask(hurried) {
        const wait = lastAsk + pause - now();
        if (wait > 0) await new Promise(done => { job.wake = done; setTimeout(done, wait); });
        if (stopped()) return null;
        routing();
        // the pause is for the public server: not after an answer from the cache or from a BRouter on this computer
        const began = Date.now(), before = route.asked ? route.asked() : null;
        const waited = () => (before === null ? Date.now() - began > CACHED_MS : route.asked() > before);
        let timer;
        try {
          const plan = route.plan(waypoints, q.sport, { alternative });
          // with several at once, one that takes very long is left behind (route.js keeps its answer if one comes)
          const r = !hurried ? await plan : await Promise.race([plan, new Promise((_, late) => { timer = setTimeout(late, patience ?? PATIENCE_MS[q.sport], new Error('it takes too long to route')); })]);
          if (waited()) lastAsk = now();
          return r;
        } catch (e) {
          if (before === null || waited()) lastAsk = now();
          failures.push(e.message);
          log(`[suggest] ${c.kind}: ${e.message}`);
          return null;
        } finally { clearTimeout(timer); }
      }
      const alone = lanes === 1 || (askedBefore !== null && route.asked() > askedBefore);
      let r;
      try {
        if (alone) r = await asking(async () => { await Promise.all(free); return ask(false); });  // after those still going
        else {
          const mine = ask(true).catch(() => null);
          free.add(mine);
          r = await mine;
          free.delete(mine);
        }
      } finally { going.delete(c.name); }
      if (!r || stopped()) return null;
      return after(async () => {
        weighing = true;
        try { return await weigh(c, alternative, r, waypoints); } finally { weighing = false; routing(); }
      });
    }

    async function weigh(c, alternative, r, waypoints) {
      if (stopped()) return null;
      if (c.kind === 'direction') {
        const cut = cutSpurs(r, c.via);
        r = cut.route;
        waypoints = [q.start, ...cut.via, end];
      }
      const length = r.km[r.km.length - 1];
      if (c.line > 0) factor = learnt((factor + length / c.line) / 2);
      if (asked === null) asked = size = length * 1.15;  // to a destination, no size asked: about the direct way's
      const cells = cellsOf(r);
      if (seen.some(s => overlap(s, cells) > SAME)) return { r, length };
      seen.push(cells);
      if (closed) tell(`Closed roads: ${c.name}`);
      const shutOn = await closures(o => closed.along(r, o), 'closed roads'), byDay = q.days.map(day => ({ day, shut: shutOn && shutOn(day) }));
      if (stopped()) return null;
      const open = byDay.filter(d => !d.shut || !d.shut.stretches.some(s => s.level === 'closed'));
      if (!open.length) {
        const bad = byDay[0].shut.stretches.filter(s => s.level === 'closed');
        leave(c.name, bad.map(s => s.short), climbsOn(r, cairn.climbs()).filter(x => bad.some(s => x.i >= s.i && x.i <= s.j)).map(x => x.climb.id));
        return { r, length };
      }
      net = await area;
      if (stopped()) return null;
      tell(`Weather: ${c.name}`);
      let s;
      try { s = await score(r, q, asked, net, offset, open.map(d => d.day), open[0].shut); } catch (e) { failures.push(e.message); log(`[suggest] score: ${e.message}`); return null; }
      const own = s.on.filter(x => (x.climb.links || 0) >= KNOWN).sort((a, b) => b.climb.links - a.climb.links).slice(0, 2).sort((a, b) => a.i - b.i);
      const name = c.kind !== 'climb' && own.length ? `${c.name} over ${own.map(x => x.climb.name).join(' and ')}` : c.name;
      const found = {
        n: seq++, name, sport: q.sport, waypoints, alternative, length: s.length, gain: r.gain, loss: r.loss, duration: s.duration,
        start: s.best && s.best.start, local: s.best && s.best.local, score: s.score, route: r
      };
      job.found.push(found);
      job.found.sort((a, b) => b.score.total - a.score.total);
      return { r, length, found, ratio: s.ratio, c };
    }

    if (q.to) await attempt({ kind: 'direct', name: 'The direct way', via: [], line: straight });
    if (size === null) size = straight * factor * 1.15;  // the direct way could not be routed
    const pool = climbPool(q, size), used = new Map();
    const checked = new Set();
    async function nextClimb() {
      for (;;) {
        const c = pickClimb();
        if (!c || !closed || q.sport !== 'ride') return c;
        // is the road shut at the top itself? Then BRouter need not be asked
        for (const climb of cairn.climbs().filter(x => c.climbs.includes(x.id) && !checked.has(x.id))) {
          if (stopped()) return null;
          checked.add(climb.id);
          tell(`Closed roads: ${climb.name}`);
          const at = await closures(o => closed.at([climb.lat, climb.lon], q.sport, undefined, o), 'closed roads'), why = at ? q.days.map(at) : [null];
          if (why.every(Boolean)) leave(climb.name, [`${climb.name}, ${why[0]}`], [climb.id]);
        }
        if (!c.climbs.some(id => barred.has(id))) return c;
      }
    }
    const pickClimb = () => {
      let best = null;
      for (const c of pool) {
        if (c.climbs.some(id => barred.has(id))) continue;
        const worth = (0.3 + c.fame) * fits(c.line * factor / size) * 0.55 ** c.climbs.reduce((s, id) => s + (used.get(id) || 0), 0);
        if (!c.done && worth > 0.05 && (!best || worth > best.worth)) best = { c, worth };
      }
      if (!best) return null;
      best.c.done = true;
      best.c.climbs.forEach(id => used.set(id, (used.get(id) || 0) + 1));
      return best.c;
    };
    let ways = null;  // the other ways, listed once the area is known (pick() waits for it)
    const listWays = () => (q.to ? [{ alternative: 1 }, { side: 1 }, { side: -1 }, { alternative: 2 }] : directions(q, size, net).map(k => ({ k })));

    // On foot: can the points of a candidate be reached at all? Each is asked about once, one after another (a point
    // without a way keeps a thread of BRouter busy for minutes). -> the candidate, a loop with its lost corners moved
    // nearer, or null when it is left out
    const onFoot = q.sport !== 'ride', tried = new Map();
    let reached = 0, lost = 0;
    function leads(p) {
      const key = `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
      if (!tried.has(key)) tried.set(key, Promise.resolve().then(() => route.reach(q.start, p, q.sport, probeMs)).then(got => {
        if (got) { if (got.ok) reached++; else lost++; }
        return got ? got.ok : null;  // null: not known, which is no reason to leave it out
      }, () => null));
      return tried.get(key);
    }
    async function sound(c) {
      if (!onFoot || !route.reach || !c.via.length) return c;
      tell(`Looking for a way: ${c.name}`);
      const from = q.to ? [(q.start[0] + q.to[0]) / 2, (q.start[1] + q.to[1]) / 2] : q.start, via = [];
      for (const p of c.via) {
        let at = p, ok = await leads(p);
        if (ok === false && c.kind === 'direction') {
          at = [from[0] + (p[0] - from[0]) * PULL, from[1] + (p[1] - from[1]) * PULL];
          ok = await leads(at);
        }
        if (stopped()) return null;
        if (ok === false) {
          if (!reached && lost >= LOST && !job.found.length) throw fail(502, 'no way was found from the start to anywhere around it: it may lie on a path that is cut off from the others. Move the start onto a road or a path.');
          if (c.kind === 'climb' && c.climbs.length === 1) leave(c.name, [`${c.name}: no path was found to it`], c.climbs);
          return null;
        }
        via.push(at);
      }
      return via.every((p, i) => p === c.via[i]) ? c : { ...c, via, line: along([q.start, ...via, end]) };
    }
    // a candidate that passed is routed, unless the others have used up the requests meanwhile
    const room = () => job.requests < MAX_REQUESTS - 1;
    async function tryClimb(c) {
      const ok = await sound(c);
      return ok && room() ? attempt(ok) : null;
    }
    // the next of the other ways, its routing begun: -> a promise of its end, or false when there are no more
    function nextWay() {
      for (let w; (w = ways.shift());) {
        if (w.alternative) return attempt({ kind: 'direct', name: `Alternative ${w.alternative}`, via: [], line: 0 }, w.alternative);
        const make = f => (q.to ? detour(q, w.side, size, f, net) : triangle(q, w.k, size, f, net));
        const c = make(factor);
        if (c) return tryWay(c, make);
      }
      return false;
    }
    async function tryWay(c, make) {
      c = await sound(c);
      const got = c && room() ? await attempt(c) : null;
      if (got && got.found && fits(got.ratio) < 0.3) {  // much too long or short: once more, with what is known now
        // (within what `factor` may be: a stub of a route would send the corners hundreds of km out)
        const made = make(learnt(got.length / c.line)), again = made && await sound(made), better = again && await attempt(again);
        if (better && better.found && fits(better.ratio) > fits(got.ratio)) job.found = job.found.filter(f => f !== got.found);
        for (const g of [got, better]) if (g && g.found && g.ratio < STUB) job.found = job.found.filter(f => f !== g.found);
      }
    }

    // three climbs, then two other ways, and so on; the last request is for an alternative of the best loop.
    // A lane picks its next candidate when no other lane is picking, and has counted its request before the next looks
    let turn = 0;
    async function pick() {  // -> { end: the promise of the attempt begun }, or null when there is nothing more to try
      if (stopped() || job.requests >= MAX_REQUESTS - 1 || job.found.length >= ENOUGH) return null;
      const climb = turn++ % 5 < 3 ? await nextClimb() : null;
      if (climb) return { end: tryClimb(climb) };
      if (!ways) { net = await area; ways = listWays(); }
      const way = stopped() ? false : nextWay();
      if (way) return { end: way };
      const c = await nextClimb();
      return c ? { end: tryClimb(c) } : null;
    }
    const lane = async () => { for (let next; (next = await picking(pick));) await next.end; };
    await Promise.all(Array.from({ length: lanes }, lane));
    const top = job.found[0];
    if (!stopped() && top && !q.to) await attempt({ kind: 'climb', name: `${top.name}, another way`, via: top.waypoints.slice(1, -1), line: 0 }, 1);
    if (!job.found.length && !stopped() && !job.left.length) throw fail(502, failures.length ? `no route found (${failures[failures.length - 1]})` : 'no route found from there');
  }

  function start(input) {
    const q = check(input);
    for (const j of jobs.values()) stop(j.id);
    const job = { id: crypto.randomBytes(8).toString('hex'), q, state: 'running', step: 'Starting', requests: 0, found: [], left: [], error: null, began: now(), wake: null };
    jobs.set(job.id, job);
    while (jobs.size > JOBS_KEPT) jobs.delete(jobs.keys().next().value);
    job.done = run(job).then(() => { if (job.state === 'running') job.state = 'done'; }, e => {
      log(`[suggest] ${e.message}`);
      if (job.state === 'running') Object.assign(job, { state: 'failed', error: e.status ? e.message : 'something went wrong' });
    }).then(() => { job.seconds = Math.round((now() - job.began) / 1000); job.step = ''; });
    return { id: job.id };
  }

  // the progress and the best results so far, without their points
  function view(id) {
    const j = jobs.get(id);
    if (!j) return null;
    return { id: j.id, state: j.state, step: j.step, requests: j.requests, of: MAX_REQUESTS, seconds: j.seconds ?? null, error: j.error, note: j.note || '',
      left: j.left.slice(0, LEFT_KEPT), results: j.found.slice(0, KEEP).map(({ route: _r, ...f }) => f) };
  }

  // one result whole, as the page loads a route
  function result(id, n) {
    const f = jobs.get(id) && jobs.get(id).found.find(x => x.n === n);
    return f ? { ...f, ...f.route } : null;
  }

  function stop(id) {
    const j = jobs.get(id);
    if (!j) return false;
    if (j.state === 'running') { j.state = 'stopped'; if (j.wake) j.wake(); }
    return true;
  }

  const wait = id => (jobs.get(id) ? jobs.get(id).done : Promise.resolve());
  const busy = () => [...jobs.values()].some(j => j.state === 'running');
  return { start, view, result, stop, wait, busy };
}

module.exports = { create, climbsOn, cutSpurs, WEIGHTS, MAX_REQUESTS, HOURS };
