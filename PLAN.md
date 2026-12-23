# better-route: plan and handoff

Written 2026-12-22 on the laptop, continued 2026-12-23 in a Claude session on mini.
Status: **built 2026-12-23**, all eight parts, 63 tests passing, first commit pushed 2026-12-23. The service
`nl.tue.better-route` runs on mini at http://127.0.0.1:2275/routes/ (`./install.sh`). See "State" at the end
for what waits for Pavlo.

## What it is

A route planner for cycling, running and trail running that beats Garmin's and Strava's:

1. **Rolling weather.** Show the weather you will actually meet at each point of the route, timed
   from your own riding style: your speed by gradient, and when you tend to take breaks.
2. **Suggestions.** When the weather is bad, suggest the best route (and start time): over roads
   not yet ridden, famous or good climbs. Same logic for trail runs.
3. **Popularity.** Use free global heatmap data where possible.
4. **Garmin.** Easy export of routes to Garmin, and import of routes.
5. Runs on mini, reached through the tunnel.

## Decided by Pavlo

- A **separate app** in this repo (`better-route`), not a tab inside cairn.
- It uses cairn (repo `bazilinskyy/cairn`, checked out on mini as `~/repos/contrail`) for the
  Garmin data, climbs and helpers.
- The project moves to mini and is developed there.

## What was found (2026-12-22)

Cairn on mini (`~/repos/contrail`, main at 99f1368; the laptop checkout was 62 commits behind):

- Node 18+, Express 4 as the only npm dependency, CommonJS, no build step. Flat `.js` modules that
  export `create({...deps})`, wired in `app.js`. Frontend: plain scripts, Leaflet 1.9.4 from a CDN.
  Data: JSON files in the gitignored `data/`. Tests: `npm test` (`node --test`), no network.
- Runs as launchd service `nl.tue.cairn`; node comes from micromamba env `contrail`. Mini has
  `/usr/bin/java`, no `cloudflared` in PATH.
- Login and tunnel exist: `auth.js`, a `password` in `secret`, README section "From anywhere:
  a password and a tunnel" (Cloudflare Tunnel). Requests from 127.0.0.1 skip the password.
- Activities: `data/garmin.json`, sports Run, Hike, Ride, VirtualRide, TrailRun and Walk (most are
  runs and hikes, very few trail runs). Per activity: sport, date, start, distance, moving and elapsed time,
  elevation, heart rate, `path` (encoded polyline, about 20 m, no timestamps), z14 `tiles`.
- Timed tracks: `data/tracks/<id>.json.gz` = `{start, t[], path, alt[], pw[], hr[]}`, a point
  about every 5 s. **Outdoor cycling only** (`imports/garmin.py`, `write_track`).
  Speed and pauses can be derived. Reader: `efforts.js` (`tracks`).
- Climbs: `climbs.json` (1,082) and `climbs_extra.json`: summit point, name, country, elevation,
  `links` (Wikipedia language count, used as fame). No geometry. Ways up are computed by
  `ascents.js` (`ascentsOf`: OSRM and terrain heights) into `data/climb_ascents.json`, only for
  climbs a ride came near, so unridden climbs have none until asked.
  `efforts.js` `predict(km, gain, ftp, kg)` is a climb-time model.
- Weather: `weather.js` (Open-Meteo archive, per past ride, start point only) and `prep.js`
  (Open-Meteo 16-day forecast by day). Nothing hourly along a route.
- Routing helpers in `ground.js`: public OSRM, FOSSGIS bike, BRouter (rail profile only),
  `getJSON` with per-host throttling, `encode/decode/simplify/km`. No foot routing.
  Elevation: `ascents.js` `heightAt` (Terrarium tiles), `resample`.
- Coverage: z14 tiles only (and z17 squadratinhos worked out in the browser). No road-level
  record of what was ridden. GPX: only `/api/climbs/:id/gpx`. No route drawing or import.
- Garmin: download only, through the unofficial `garminconnect` library (token in
  `~/.garminconnect`). No course upload.

The climbs Pavlo meant (2026-12-23): cairn's ⛰️ Climbs layer on the map, the list above
(`climbs.js` `LIST`, served by `/api/climbs`), each with its own page (`public/climb.js`).
Fame is `links`.

Checked on mini 2026-12-23: cairn listens on port 2274 with `host` 0.0.0.0 and answers to
its tunnel's name (in its `config` `hosts`); no `cloudflared` runs on mini, so the tunnel reaches cairn over the
network address and the password applies. Port 2275 is free for better-route. The live service
runs from the `~/repos/contrail` checkout and serves `public/` from disk: never switch its branch.

Not checked today, from memory: Strava's global heatmap is not free data; detailed tiles need a
logged-in session and the terms forbid reuse. Verify before relying on either side of that.

## Design (confirmed by Pavlo 2026-12-23)

**Shape.** A small Node/Express and Leaflet app in the same style as cairn (no build step, no new
dependencies beyond Express, JSON files in a gitignored `data/`, `node --test`). It runs on mini
beside cairn on its own localhost port.

**Link to cairn: read its files.** `config` holds the path of the cairn checkout. better-route
reads `data/garmin.json`, `data/tracks/`, `climbs*.json` and `data/climb_ascents.json` read-only,
and `require`s cairn's helpers (`ground.js`, `ascents.js`, `efforts.js`) from that path. All of
this sits in one file, `cairn.js`, so a change in cairn's formats is fixed in one place.
Considered and not picked: an HTTP API in cairn (clean boundary, more work in both repos, copied
helpers) and a Python backend (better FIT and map-matching libraries, second stack, no reuse).

**Login and tunnel.** Cairn passes `/routes/` through to better-route on localhost, so cairn's
password and tunnel hostname cover it: no second login, no second tunnel. better-route itself
listens on 127.0.0.1 only. (Check how the Cloudflare tunnel reaches cairn first; the README warns
that a tunnel pointed at 127.0.0.1 skips the password.)

**Routing.** The public BRouter server (bike, hiking and trail profiles, elevation, alternatives),
throttled to about one request a second with an identifying User-Agent, results cached in
`data/`. Self-host BRouter on mini (Java is there) only if that is too slow.

**Your style.** From the timed tracks: moving speed as a function of gradient per sport
(and of hours ridden, for fatigue), and breaks as gaps in the track: how often, how long, after
how many hours. Output: `timeline(route, start)` gives the time at each point of a route.
Runs, hikes and trail runs have no timed tracks yet: cairn's importer must keep them too, then a
re-import. With only 10 trail runs, the trail model leans on runs and hikes over hilly ground.

**Rolling weather.** Open-Meteo hourly forecast (free, no key), sampled at points along the
timeline at the hour you reach them: rain, temperature, wind as head/tail/cross component from the
route's bearing, gusts, daylight. Shown as a strip under the elevation profile and as colour on
the map, with a start-time slider. "Best start" scans start times over the next days.

**Unridden roads.** Rasterise all your tracks into fine cells (about 25 m) and call a route point
new when its cell is empty. No matching to OSM roads. Known ceiling: two roads closer than a cell
count as one.

**Suggestions.** Given start, sport, rough distance and day: make candidate loops through
waypoints in unridden areas and over climbs (cairn's climbs with `ascentsOf` for the way up),
route each with BRouter, and score: weather along its timeline, share of new road, climbs (fame,
gain), popularity. Show the top few with the reasons. No custom routing engine.

**Popularity.** Free sources only: OSM public GPS traces tiles, Waymarked Trails (cycling, MTB,
hiking networks), your own tracks. No Strava tile scraping.

**Garmin.** First: download a route as GPX and as a FIT course, and import GPX (drawn elsewhere
or sent from Garmin Connect). After that: direct upload to Garmin Connect through the
`garminconnect` library cairn already uses, if it supports courses (check).

## Shared shapes (fix these first so the parts fit)

```js
route    = { sport, pts: [[lat, lon, ele], ...], km: [...] }      // km: distance at each point
timeline = { t: [...], breaks: [{ km, at, minutes }] }            // t: epoch seconds at each point
wx       = [{ i, t, temp, rain, wind, gust, dir, head, sky }]     // sampled points, i = index in pts
score    = { total, weather, novelty, climbs, popularity, why: [...] }
```

## Parts, one agent each

Part 1 first, on its own. Then 2 to 6 in parallel (each owns its files; none edits another's or
`app.js`). Then 7, which wires 2 to 5 into `app.js` and the page, then 8. Each part leaves one
`test/<name>.test.js` that runs without the network.

Models (Pavlo, 2026-12-23: give each task the cheapest model that does it well): Opus where the
work is modelling, design or touches cairn's login; Sonnet for a clear spec with fiddly details;
Haiku for small, fully specified pieces. The main session only writes briefs, reviews and tests.

| # | Part | Files | Model | Done when |
|---|---|---|---|---|
| 1 | Skeleton: app, config, `cairn.js` (data and helpers from the cairn checkout), map page that works on a phone, draw a route by clicking (BRouter, cached), elevation profile, save and list routes | `app.js`, `cairn.js`, `route.js`, `public/` | Sonnet | a drawn route shows its profile and survives a reload |
| 2 | Your style: speed by gradient, breaks, `timeline()` | `style.js` | Opus | predicted time of past rides is within about 10% on a held-out set, mountain rides reported apart (report the numbers) |
| 3 | Rolling weather: Open-Meteo hourly along a timeline, wind components, best start | `wx.js` | Sonnet | a route and start time give `wx`; fixture test for the head/tailwind maths |
| 4 | Unridden roads: cell raster from all tracks, novelty of a route | `fresh.js` | Haiku | a past ride scores 0 new, a far-away route scores 1 |
| 5 | Garmin in and out: GPX export and import, FIT course export | `gpx.js`, `fit.js` | Sonnet | export, import back, same points; the FIT opens in Garmin Connect (Pavlo checks) |
| 6 | In cairn (a git worktree on its own branch, never the live checkout): timed tracks for runs, hikes and trail runs in `imports/garmin.py`; pass `/routes/` to better-route behind the login | cairn only | Opus | tests pass; re-import and restart on mini need Pavlo's yes |
| 7 | Suggestions: candidates, scoring, popularity layers, UI for weather strip and suggestions; wires parts 2 to 5 | `suggest.js`, `app.js`, `public/` | Opus | a bad-weather day gives ranked routes with reasons |
| 8 | Run on mini: launchd service next to `nl.tue.cairn`, README | `install.sh`, `README.md` | Haiku | reachable through cairn's tunnel address after a restart |

Fixed for all parts: port 2275 on 127.0.0.1; every page and API lives under `/routes/` (so cairn
passes the path on unchanged and the page uses relative addresses); node is
`~/micromamba/envs/contrail/bin/node` (22).

## Rules for whoever builds it

- Cairn's conventions: `'use strict'`, a prose header comment per file, 2-space indent, small
  modules, no new npm dependencies, tests without network.
- Public services (BRouter, Open-Meteo, Overpass, tiles): about one request a second, identifying
  User-Agent, cache in `data/`.
- Never write into cairn's `data/`. Never commit personal data, `config` or `secret` (cairn is a
  public repo; treat this one the same).
- Cairn changes (part 6) go on a branch in cairn and wait for Pavlo before the live service on
  mini is restarted or a re-import is run.

## Pavlo's answers (2026-12-23)

1. Climbs: the top climbs of the world are a layer on cairn's map and each has a page (see
   "What was found"). Suggestions pick from that list, ranked by `links`.
2. The design above is confirmed: read cairn's files, `/routes/` behind cairn's login, no Strava
   heatmap.
3. Device: Forerunner 955. It takes courses from Garmin Connect (GPX or FIT import) and FIT
   course files copied over USB, so part 5 makes both; the FIT carries course points (summits).
4. Use: mostly on trips, somewhere in the mountains. So:
   - suggestions start from any point (where the phone is, a tapped point, or the stay of a trip
     in cairn), as loops and point to point; home is only one such point;
   - the page must work well on a phone;
   - the style model must hold on long, steep climbs and descents, not only on flat rides at home;
   - on a trip nearly every road is new, so there climbs and weather weigh more than novelty.

## State (2026-12-23)

Done and checked: parts 1 to 8. The page was tried in a browser at phone width against the real
BRouter and Open-Meteo (draw a route, profile, weather strip, predicted time).

Waiting for Pavlo's yes (nothing of this is done):

1. Reach it through cairn: add `"routes_url": "http://127.0.0.1:2275"` to `~/repos/contrail/config`,
   then `git -C ~/repos/contrail merge --ff-only better-route` (branch in the worktree
   `~/repos/contrail-better-route`, commits 0f2cb40 and a8d4d6e, not pushed). The merge restarts
   cairn by itself (it watches its `.js` files). Then check from another machine that `/routes/`
   asks for cairn's password.
   Pavlo, 2026-12-23: keep the two projects separated. Not merged; better-route answers on
   127.0.0.1 of the machine it runs on only.
2. Backfill of timed tracks for all runs, hikes and walks (after the merge, in the daytime):
   `cd ~/repos/contrail && ~/.local/bin/uv run --with garminconnect --with fitdecode python imports/garmin.py tracks`
   (1.5 to 2.5 h, resumable, `--limit 500` to spread it). It makes the pace model on foot, above
   all for trail runs, much better.
3. Import one exported FIT course and one GPX into Garmin Connect and send it to the Forerunner 955.
4. (Done 2026-12-23: first commit pushed to GitHub.)

Not verified: real touch and geolocation on a phone, the page through cairn's proxy and the tunnel,
the FIT course on the watch. Known limits: no data on closed passes or snow (a winter warning only),
break length is mostly chance (wide spread of the elapsed time), suggestion jobs are lost on a restart,
direct upload to Garmin Connect is not built (the `garminconnect` library has `import_course`; untested).
