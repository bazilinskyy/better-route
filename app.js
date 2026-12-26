'use strict';
// better-route: a route planner for cycling, running and trail running. Express, on this computer only unless config
// "host" says otherwise, with the pages and the API all under /routes/; the page uses relative addresses only. From
// elsewhere it asks for a password of the untracked file secret (auth.js). create() builds the app from its modules
// (the tests give fakes); run as a program, this file reads the config (default.config, overridden by an untracked
// config), makes the modules and listens: auth.js (the login), cairn.js (cairn's data, read-only), route.js (routing,
// saved routes), style.js (your speed and breaks), wx.js (weather), fresh.js (new roads), popular.js (signed routes),
// suggest.js, brief.js (the evening-before briefing of a trip), gpx.js and fit.js.
//
// A route is named in a request by its key (the hash every answer with a route carries), so a phone need not send its
// thousands of points again; the server keeps the last ones in memory and answers 409 when it no longer has it, and
// the page then sends the route itself: { key } or { route: { sport, pts } } or { id } of a saved one.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PROFILES, distances, climbing } = require('./route');
const auths = require('./auth');
const starts = require('./starts');
const gpx = require('./gpx');
const week = require('./week');
const fit = require('./fit');
const { climbsOn } = require('./suggest');

const ROUTES_KEPT = 40;
const MAX_PTS = 50000;
const CLOSURES_MS = 50e3;  // the page waits this long for closed roads; what comes later serves the next time it asks
const BEST_DAYS = 7;
const POIS_WAIT_MS = 50000;
const PLAN_MS = 50000;
const WEEK_FORECAST_MS = 30e3, WEEK_CLOSED_MS = 25e3;  // the Week tab: both at once, and the request stays short
const MAX_POINTS = 40;  // course points in an export
const FOOD_POINTS = 8;  // of them places to eat, at most

const fail = (status, message) => Object.assign(new Error(message), { status });

// What the page may load and run: only our own files and this one Leaflet, so a script smuggled into it does not run.
const LEAFLET = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/';
const CSP = ["default-src 'none'", `script-src 'self' ${LEAFLET}`, `style-src 'self' ${LEAFLET}`, "connect-src 'self'",
  `img-src 'self' data: ${LEAFLET} https://tile.openstreetmap.org https://*.tile.opentopomap.org https://tile.waymarkedtrails.org https://gps.tile.openstreetmap.org`,
  "worker-src 'self'", "manifest-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"].join('; ');
// The worker (public/sw.js) has its own rules: it fetches Leaflet and the two maps' tiles itself, to keep them
const SW_CSP = ["default-src 'none'", `connect-src 'self' ${LEAFLET} https://tile.openstreetmap.org https://*.tile.opentopomap.org`].join('; ');
const ICONS = ['icon.svg', 'icon-180.png', 'icon-512.png'];  // open to all: a phone fetches them without the login

// a name as a file name any system takes, in plain letters
const fileName = name => String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'route';

// cairn's address for the page's links to it, or '' for none; only a web address, as it becomes a link
function webAddress(text) {
  if (text === undefined || text === '') return '';
  let u = null;
  try { u = new URL(text); } catch (_) { /* said below */ }
  if (!u || !['http:', 'https:'].includes(u.protocol)) throw new Error('cairn_url must be an http or https address, or empty');
  return u.href;
}

// auth: from auth.js; without one, only this computer is answered
function create({ cairn, route, style, wx, fresh, suggest, pois = { near: async () => ({ places: [], partial: false }) }, auth = auths.create(), cairnUrl = '', hosts = [], closed = null, brief = null, log = console.error, now = () => Date.now(), garmin = null, push = null, planMs = PLAN_MS }) {
  const home = webAddress(cairnUrl);
  const when = starts.create({ wx, style, now });
  const app = express();
  app.disable('x-powered-by');

  // Only requests for this computer's own names (config "hosts" adds more): a site whose name was pointed at 127.0.0.1
  // must not read the routes (DNS rebinding)
  const HOSTS = new Set([...auths.LOCAL_HOSTS, ...hosts].map(h => String(h).toLowerCase()));
  app.use((req, res, next) => {
    if (!HOSTS.has(auths.hostOf(req))) return res.status(403).send('Unknown host name (add it to "hosts" in config)');
    res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
    next();
  });

  // another site may not change anything here in your name
  app.use((req, res, next) => {
    const reads = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (!reads && req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'not from another site' });
    next();
  });

  for (const icon of ICONS) app.get(`/routes/${icon}`, (_req, res) => res.sendFile(path.join(__dirname, 'public', icon)));

  app.use(auth.middleware);  // before everything below: nothing but the icons above is served without a login

  // --- routes by their key ---

  const kept = new Map();  // key -> route, the least recently used first
  function remember(r) {
    const key = crypto.createHash('sha1').update(r.sport).update(JSON.stringify(r.pts)).digest('hex').slice(0, 20);
    kept.delete(key);
    kept.set(key, { sport: r.sport, pts: r.pts, km: r.km, gain: r.gain, loss: r.loss });
    if (kept.size > ROUTES_KEPT) kept.delete(kept.keys().next().value);
    return key;
  }
  const keyed = r => ({ ...r, key: remember(r) });

  function made(sport, points) {
    if (!Object.hasOwn(PROFILES, sport)) throw fail(400, `sport must be one of ${Object.keys(PROFILES).join(', ')}`);
    const ok = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;
    if (!Array.isArray(points) || points.length < 2 || !points.every(ok)) throw fail(400, 'pts must be at least 2 points');
    if (points.length > MAX_PTS) throw fail(400, `a route may have at most ${MAX_PTS} points`);
    const pts = points.map(p => [p[0], p[1], Number.isFinite(p[2]) ? p[2] : null]);
    return { sport, pts, km: distances(pts), ...climbing(pts) };
  }

  function routeOf(body) {
    const { key, id, route: given } = body || {};
    if (given) { const r = made(given.sport, given.pts); return { ...r, key: remember(r) }; }
    if (id !== undefined) {
      const r = route.get(id);
      if (!r) throw fail(404, 'no such route');
      return keyed(r);
    }
    if (typeof key !== 'string') throw fail(400, 'which route? (key, id or route)');
    const r = kept.get(key);
    if (!r) throw fail(409, 'send the route');
    kept.delete(key);
    kept.set(key, r);
    return { ...r, key };
  }

  async function startOf(r, text) {
    const offset = await when.offsetOf(r), start = starts.epoch(text, offset);
    if (start === null) throw fail(400, 'local must be a time as 2026-07-14T08:30');
    return { offset, start };
  }

  // --- the API ---

  const router = express.Router();
  router.use(express.json({ limit: '10mb' }));  // only application/json is read: another site's form cannot post here

  const api = express.Router();
  const wrap = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
  const notFound = res => res.status(404).json({ error: 'no such route' });

  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.get('/health', (_req, res) => res.json({
    ok: true, cairn: { activities: cairn.activities().length, tracks: cairn.trackIds().length, climbs: cairn.climbs().length }
  }));
  // what the page shows beside the map: the link to cairn, and "Sign out" for who signed in (this computer did not)
  api.get('/config', (req, res) => res.json({ cairn_url: home, signed_in: req.signedIn === true, garmin: Boolean(garmin && garmin.enabled) }));
  // A phone gives up on a request after about a minute and a tunnel after 100 s, and the public routing server can
  // take longer: then say so in time. The route is still kept when it comes, so asking again is answered at once.
  api.post('/plan', wrap(async (req, res) => {
    const { waypoints, sport, alternative } = req.body || {};
    const planned = route.plan(waypoints, sport, { alternative });
    planned.catch(() => {});  // one that fails after the answer here
    let timer;
    try {
      const r = await Promise.race([planned, new Promise(done => { timer = setTimeout(done, planMs, null); })]);
      if (!r) throw fail(504, 'The routing server took too long. Try again in a moment.');
      res.json(keyed(r));
    } finally { clearTimeout(timer); }
  }));
  api.get('/routes', (_req, res) => res.json(route.list()));
  api.post('/routes', wrap((req, res) => res.status(201).json(route.save({ ...req.body, id: undefined }))));
  api.get('/routes/:id', (req, res) => { const r = route.get(req.params.id); if (r) res.json(keyed(r)); else notFound(res); });
  api.put('/routes/:id', wrap((req, res) => res.json(route.save({ ...req.body, id: req.params.id }))));
  api.delete('/routes/:id', (req, res) => { if (route.remove(req.params.id)) res.json({ ok: true }); else notFound(res); });
  api.get('/climbs', (_req, res) => res.json(cairn.climbs().map(({ id, name, country, lat, lon, ele, links }) => ({ id, name, country, lat, lon, ele, links }))));
  api.get('/places', (_req, res) => res.json(cairn.places()));
  api.get('/style/:sport', wrap((req, res) => res.json(style.describe(req.params.sport))));
  api.get('/checks', wrap((_req, res) => res.json(style.checks())));  // the predictions of your past activities against what they took

  // the weather on a route from a start time (local: where the route starts), your times and breaks on it
  api.post('/weather', wrap(async (req, res) => {
    const r = routeOf(req.body), { offset, start } = await startOf(r, req.body.local), timeline = style.timeline(r, start);
    const samples = await wx.along(r, timeline), end = timeline.t[timeline.t.length - 1];
    const hazards = wx.hazards ? await wx.hazards(r, style.timelineFor(r), start) : null;  // snow and thunderstorms
    res.json({
      key: r.key, offset, start, end, local: starts.local(start, offset), arrival: starts.local(end, offset), duration: style.duration(r),
      timeline: { breaks: timeline.breaks }, wx: samples, summary: wx.summary(samples), hazards
    });
  }));

  // the stretches of the route that are closed on the day of the start (closed.js); asked for by itself, as it can be slow
  api.post('/closures', wrap(async (req, res) => {
    const r = routeOf(req.body), day = String(req.body.local ?? '').slice(0, 10);
    if (!starts.isDay(day)) throw fail(400, 'local must be a time as 2026-07-14T08:30');
    res.json({ key: r.key, day, ...(closed ? (await closed.along(r, { within: CLOSURES_MS }))(day) : { known: false, stretches: [] }) });
  }));

  // the best start of each of the coming days
  api.post('/best', wrap(async (req, res) => {
    const r = routeOf(req.body), offset = await when.offsetOf(r), n = req.body.days ?? 3;
    if (!Number.isInteger(n) || n < 1 || n > BEST_DAYS) throw fail(400, `days must be 1 to ${BEST_DAYS}`);
    const from = req.body.from ?? starts.dayOf(now() / 1000, offset);
    if (!starts.isDay(from)) throw fail(400, 'from must be a day (YYYY-MM-DD)');
    const until = new Date(Date.parse(`${from}T00:00:00Z`) + (n - 1) * 864e5).toISOString().slice(0, 10);
    res.json({ key: r.key, offset, days: await when.perDay(r, starts.days(from, until), offset) });
  }));

  // the Week tab: a route's best start and its closed stretches on each day asked for; what cannot be read in time is
  // said to be not known, and is there the next time (week.js)
  api.post('/week/route', wrap(async (req, res) => {
    const r = routeOf(req.body), { from, days: n } = req.body;
    if (!starts.isDay(from)) throw fail(400, 'from must be a day (YYYY-MM-DD)');
    if (!Number.isInteger(n) || n < 1 || n > week.MAX_DAYS) throw fail(400, `days must be 1 to ${week.MAX_DAYS}`);
    const list = starts.days(from, new Date(Date.parse(`${from}T00:00:00Z`) + (n - 1) * 864e5).toISOString().slice(0, 10));
    let timer;
    const forecast = Promise.race([
      (async () => when.perDay(r, list, await when.offsetOf(r)))().catch(e => { log(`[week] ${e.message}`); return null; }),
      new Promise(done => { timer = setTimeout(done, WEEK_FORECAST_MS, null); })]);
    const shut = closed ? Promise.resolve().then(() => closed.along(r, { within: WEEK_CLOSED_MS })).catch(e => { log(`[week] ${e.message}`); return null; }) : null;
    const [best, on] = await Promise.all([forecast, shut]);
    clearTimeout(timer);
    const known = new Map(on ? list.map(day => [day, on(day)]) : []);
    const closures = known.size ? [...known.values()][0].known : false;
    res.json({ key: r.key, forecast: best !== null, closures, days: week.cells(list, best, day => (known.has(day) ? known.get(day).stretches : [])) });
  }));
  // and which of those routes on which day
  api.post('/week', wrap((req, res) => res.json(week.plan(req.body))));

  api.post('/novelty', wrap((req, res) => {
    const r = routeOf(req.body), { share, newKm, totalKm, stretches } = fresh.novelty(r);
    res.json({ key: r.key, share, newKm, totalKm, stretches });
  }));

  // water, huts and places to eat near the route (pois.js)
  api.post('/pois', wrap(async (req, res) => {
    const r = routeOf(req.body);
    // Overpass can take minutes when it is busy, and a tunnel cuts a request off at about 100 s: answer after 50 s
    // with "partial"; the lookup goes on and fills the cache, and the page asks again
    let timer;
    const looking = Promise.resolve(pois.near(r)).catch(e => { log(`[pois] ${e.message}`); return null; });
    const got = await Promise.race([looking, new Promise(done => { timer = setTimeout(done, POIS_WAIT_MS, null); })]);
    clearTimeout(timer);
    res.json({ key: r.key, ...(got || { places: [], partial: true }) });
  }));

  // water, huts and food as course points, as many as there is room for: huts, then water, then a few places to eat,
  // each kind spread along the route
  async function addPlaces(r, points) {
    const { places } = await pois.near(r, { patience: 0 });  // only what the map layer has looked up already
    for (const [kind, type, most] of [['hut', 'shelter', MAX_POINTS], ['water', 'water', MAX_POINTS], ['food', 'food', FOOD_POINTS]]) {
      const free = [];
      for (const p of places.filter(p => p.kind === kind)) {
        const i = r.km.findIndex(k => k >= p.km);
        if (i >= 0 && !points.some(q => q.i === i) && !free.some(q => q.i === i)) free.push({ i, name: p.name, type });
      }
      const n = Math.max(0, Math.min(most, MAX_POINTS - points.length, free.length));
      for (let j = 0; j < n; j++) points.push(free[Math.floor((j + 0.5) * free.length / n)]);
    }
  }

  // a GPX file or FIT course: the famous summits it passes are its course points, and with a start time the breaks too
  // (course() makes the file, for the download here and for anything else that needs one)
  async function course(body, format) {
    const { name: asked, local } = body || {}, r = routeOf(body);
    if (!['gpx', 'fit'].includes(format)) throw fail(400, 'format must be gpx or fit');
    const saved = body.id !== undefined ? route.get(body.id) : null;
    const name = (typeof asked === 'string' && asked.replace(/\s+/g, ' ').trim().slice(0, 120)) || (saved && saved.name) || 'Route';
    const timeline = local === undefined ? undefined : style.timeline(r, (await startOf(r, local)).start);
    const points = climbsOn(r, cairn.climbs()).sort((a, b) => (b.climb.links || 0) - (a.climb.links || 0)).slice(0, MAX_POINTS)
      .map(({ i, climb }) => ({ i, name: climb.name, type: 'summit' }));
    for (const b of (timeline ? timeline.breaks : []).filter(b => b.minutes >= 5)) {
      const i = r.km.findIndex(k => k >= b.km);
      if (i > 0 && !points.some(p => p.i === i)) points.push({ i, name: `Break ${b.minutes} min`, type: 'food' });
    }
    if (body.pois === true) await addPlaces(r, points);
    points.sort((a, b) => a.i - b.i);
    return { name, data: format === 'gpx' ? Buffer.from(gpx.write(r, { name, timeline, points })) : fit.course(r, { name, timeline, points }) };
  }
  api.post('/export', wrap(async (req, res) => {
    const format = (req.body || {}).format, { name, data } = await course(req.body, format);
    res.set({ 'Content-Type': format === 'gpx' ? 'application/gpx+xml' : 'application/vnd.ant.fit', 'Content-Disposition': `attachment; filename="${fileName(name)}.${format}"` });
    res.send(data);
  }));

  // the course into your Garmin Connect account (garmin.js), as GPX: the file its course import takes
  api.post('/garmin', wrap(async (req, res) => {
    if (!garmin || !garmin.enabled) return res.status(404).json({ error: 'not found' });
    const { name, data } = await course(req.body, 'gpx'), sent = await garmin.upload(data, name);
    if (!sent.ok) return res.status(sent.status || 502).json({ error: sent.error });
    res.json({ ok: true, name, id: sent.id, url: sent.url });
  }));

  api.post('/import', wrap((req, res) => {
    const { text, sport } = req.body || {};
    if (typeof text !== 'string' || !text) throw fail(400, 'text must be the contents of a GPX file');
    let read;
    try { read = gpx.read(text); } catch (e) { throw fail(400, e.message); }
    const r = made(sport === undefined ? read.sport : sport, read.pts);
    res.json({ ...keyed(r), name: read.name.slice(0, 120), waypoints: [] });
  }));

  api.post('/suggestions', wrap((req, res) => res.status(202).json(suggest.start(req.body))));
  api.get('/suggestions/:id', (req, res) => { const j = suggest.view(req.params.id); if (j) res.json(j); else res.status(404).json({ error: 'this search is over' }); });
  api.get('/suggestions/:id/:n', (req, res) => { const r = suggest.result(req.params.id, Number(req.params.n)); if (r) res.json(keyed(r)); else notFound(res); });
  api.delete('/suggestions/:id', (req, res) => { if (suggest.stop(req.params.id)) res.json({ ok: true }); else res.status(404).json({ error: 'this search is over' }); });

  // notifications to this phone or browser (push.js; public/notify.js turns them on): the server's key and how many
  // devices get them and what was last sent, a device added or taken away, and a message to try it
  api.use('/push', (_req, res, next) => { if (push) next(); else res.status(404).json({ error: 'not found' }); });
  api.get('/push', (_req, res) => res.json({ key: push.key(), devices: push.count(), last: push.recent().slice(-1)[0] || null }));
  api.post('/push', wrap((req, res) => { push.add((req.body || {}).subscription, req.login); res.json({ ok: true, devices: push.count() }); }));
  api.delete('/push', wrap((req, res) => { push.remove((req.body || {}).endpoint); res.json({ ok: true }); }));
  api.post('/push/test', wrap(async (_req, res) => res.json(await push.send({
    title: 'better-route', body: 'Notifications work: the briefing of each evening of a trip comes like this.', url: './#tomorrow', tag: 'test'
  }))));

  // the Tomorrow tab (brief.js): what was made for tomorrow or today, its settings, and making one now
  api.use('/briefing', (_req, res, next) => { if (brief) next(); else res.status(404).json({ error: 'not found' }); });
  api.get('/briefing', wrap(async (_req, res) => res.json(await brief.status())));
  api.put('/briefing/settings', wrap((req, res) => res.json(brief.update(req.body))));
  api.post('/briefing', wrap(async (req, res) => res.status(202).json(await brief.start((req.body || {}).day))));
  api.get('/briefing/:day/:n', (req, res) => { const r = brief.idea(req.params.day, Number(req.params.n)); if (r) res.json(keyed(r)); else notFound(res); });

  api.use((_req, res) => res.status(404).json({ error: 'not found' }));
  api.use((e, _req, res, _next) => {
    const outside = !e.status && /^Open-Meteo|fetch failed|timeout/i.test(e.message), status = e.status || (outside ? 502 : 500);
    if (status >= 500) log(`[api] ${e.message}`);
    res.status(status).json({ error: outside ? 'the forecast could not be read, try again in a minute' : status === 500 ? 'something went wrong' : e.message });
  });

  router.use('/api', api);
  // asked about anew every time, so that a new version of the worker is picked up
  router.get('/sw.js', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'sw.js'), { cacheControl: false, headers: { 'Cache-Control': 'no-cache', 'Content-Security-Policy': SW_CSP } }));
  router.use(express.static(path.join(__dirname, 'public')));

  app.get('/', (_req, res) => res.redirect('/routes/'));
  app.use((req, res, next) => (req.path === '/routes' ? res.redirect('/routes/') : next()));  // relative addresses need the slash
  app.use('/routes', router);
  app.use((e, _req, res, _next) => res.status(e.status || 500).json({ error: e.status === 413 ? 'too large' : 'bad request' }));
  return app;
}

module.exports = { create, fileName, webAddress };

// --- run as a program ---

const stop = message => { console.error(`[error] ${message}`); process.exit(1); };

function loadJSON(name, required) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(__dirname, name), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' && !required) return {};
    stop(e.code === 'ENOENT' ? `${name} not found` : `${name} cannot be read: ${e.code}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    stop(`${name} is not valid JSON${name === 'secret' ? '' : `: ${e.message}`}`);  // the message quotes the file
  }
}

function main() {
  const config = { ...loadJSON('default.config', true), ...loadJSON('config') };
  const dataDir = path.resolve(__dirname, config.data_dir.replace(/^~(?=\/|$)/, os.homedir())), userAgent = config.user_agent;

  // the login first: with something wrong here, do not listen at all
  const secret = loadJSON('secret');
  let auth, cairnUrl;
  if (!secret || typeof secret !== 'object' || Array.isArray(secret)) stop('secret must be as {"password": "..."} or {"passwords": ["...", "..."]}');
  const { password, passwords } = secret;
  if ([password].concat(passwords).some(p => p !== undefined && (typeof p !== 'string' || !p))) console.error('[init] secret: a password that is empty or not text in quotes is ignored');
  try {
    auth = auths.create({ password, passwords, days: config.login_days, log: console.log });
    cairnUrl = webAddress(config.cairn_url);
  } catch (e) { stop(e.message); }
  if (!auth.on && config.host !== 'localhost' && !auths.loopback(config.host)) {
    stop(`host is ${config.host || 'not set'}, which other machines can reach, but there is no usable password: put {"password": "..."} in the file secret, or set host to 127.0.0.1`);
  }

  const cairn = require('./cairn').create({ dir: config.cairn_dir });
  // a BRouter on this computer, when there is one, and the folder of its map files (route.js, segments.js)
  const home = p => path.resolve(__dirname, String(p).replace(/^~(?=\/|$)/, os.homedir()));
  let local = '';
  try { local = webAddress(config.brouter_local).replace(/\/$/, ''); } catch (_) { stop('brouter_local must be an http or https address, or empty'); }
  const segments = local && config.brouter_segments
    ? require('./segments').create({ dir: home(config.brouter_segments), userAgent, maxGb: Number(config.brouter_segments_gb) || 20 }) : null;
  const route = require('./route').create({ dataDir, userAgent, local, segments });
  // its map files: once a day the old ones are brought up to date, and those around the stays of the next two weeks
  // are fetched before a route there is asked for
  const day = ms => new Date(Date.now() + ms).toISOString().slice(0, 10);
  const soon = () => cairn.places(day(0)).filter(s => s.start <= day(14 * 864e5)).map(s => [s.lat, s.lon]);  // where you sleep in the next two weeks
  if (segments) {
    const maps = () => {
      try { segments.ahead(soon()); } catch (e) { console.error(`[segments] ${e.message}`); }
      segments.refresh().catch(e => console.error(`[segments] ${e.message}`));
    };
    setTimeout(maps, 5 * 60e3).unref();
    setInterval(maps, 864e5).unref();
  }
  const style = require('./style').create({ cairn, dataDir });
  const wx = require('./wx').create({ dataDir, userAgent });
  const fresh = require('./fresh').create({ cairn, dataDir });
  const popular = require('./popular').create({ dataDir, userAgent });
  const closed = require('./closed').create({ dataDir, userAgent });
  const suggest = require('./suggest').create({ route, style, wx, fresh, cairn, popular, closed });
  // The signed routes and the closed roads around those stays are fetched ahead too, so that a search on arrival need
  // not wait for Overpass, which is often busy: looked at every few hours, and each time only what is not here yet.
  // When Overpass stopped answering half-way, it goes on half an hour later
  let fetching = false;
  const around = async () => {
    if (fetching) return;
    fetching = true;
    let rest = false;
    for (const [what, source] of [['signed routes', popular], ['closed roads', closed]]) {
      try {
        const { had, fetched, failed } = await source.ahead(soon());
        if (fetched || failed) console.log(`[ahead] ${what}: ${fetched} fetched, ${had} here already${failed ? ', the rest when Overpass answers' : ''}`);
        rest ||= Boolean(failed);
      } catch (e) { console.error(`[ahead] ${what}: ${e.message}`); }
    }
    fetching = false;
    if (rest) setTimeout(around, 30 * 60e3).unref();
  };
  setTimeout(around, 7 * 60e3).unref();
  setInterval(around, 6 * 3600e3).unref();
  const pois = require('./pois').create({ dataDir, userAgent });

  // your style and the ridden roads are worked out here, not while the page waits: now, and when cairn has new activities
  const warm = () => { for (const work of [style.fit, fresh.build]) try { work(); } catch (e) { console.error(`[init] ${e.message}`); } };
  setInterval(warm, 10 * 60e3).unref();
  // and then the new activities are checked against what was predicted for them (style.js; most of it in another thread)
  const check = () => style.check().catch(e => console.error(`[init] ${e.message}`));
  setInterval(check, 10 * 60e3 + 5e3).unref();
  setTimeout(check, 5e3).unref();

  const garmin = require('./garmin').create({ enabled: config.garmin_upload === true, uv: config.uv, tokenDir: config.garmin_token_dir, log: console.log });

  // notifications by Web Push; "push_contact" is how a push service can reach whoever runs this. A device gets them
  // as long as its login lasts
  let push;
  try { push = require('./push').create({ dataDir, contact: config.push_contact, known: auth.knows, log: console.log }); } catch (e) { stop(`push_contact: ${e.message}`); }

  // the evening-before briefing: looked at every 10 minutes and once soon after the start; told to the phone by push
  const brief = require('./brief').create({
    cairn, route, style, wx, suggest, closed, dataDir,
    notify: message => push.send(message)
  });
  const evening = () => brief.tick().catch(e => console.error(`[brief] ${e.message}`));
  setInterval(evening, 10 * 60e3 + 10e3).unref();
  setTimeout(evening, 60e3).unref();

  create({ cairn, route, style, wx, fresh, suggest, closed, brief, push, pois, auth, cairnUrl, hosts: config.hosts || [], garmin })
    .listen(config.port, config.host, () => {
      console.log(`[init] better-route on http://${config.host}:${config.port}/routes/ (${auth.on ? 'with a password from elsewhere' : 'no password: this computer only'})`);
      setTimeout(warm, 500);
    })
    .on('error', e => stop(e.message));
}

if (require.main === module) main();
