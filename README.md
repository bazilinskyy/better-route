# better-route

better-route is a route planner for cycling, running and trail running. You put waypoints on a map, it routes
between them, and it shows the weather you will actually meet along the way, timed from your own riding style.
It can also suggest routes for a bad-weather day, over roads you have not ridden yet or past famous climbs, and
export a route to a Garmin watch.

It reads the recorded activities of the sister app Cairn, read-only, to learn your speed and breaks and to know
which roads you have already used. It runs on your own computer and has no login of its own.

## What it does

- Plans a route by tapping waypoints on a map (Ride, Run or Trail). Drag, tap to remove, undo and clear.
- Draws the elevation profile, with distance, climb, descent and gradient at the point you point at.
- Shows the weather along the route on a strip under the profile: rain, temperature, wind against or behind you, and the dark hours.
- Times the route from a start time, with breaks learned from your own tracks. The start time can be moved, and "Best start" looks through the next days.
- Shows which parts of a route are new to you (roads and paths no recorded activity has passed).
- Makes suggestions as a background job: loops or point-to-point routes from a chosen start, scored on weather, new roads, climbs and popularity, with the reasons.
- Shows Cairn's famous climbs, signed cycling, mountain bike and hiking routes, and OpenStreetMap GPS traces as map layers.
- Saves routes on the server under a name, and reopens them.
- Exports a route as GPX or as a FIT course, and imports a GPX file.

## How it works

- `app.js`: the Express server and the API. It serves the page and the API under `/routes/` only, and answers
  only requests whose host name is `localhost`, `127.0.0.1`, `[::1]` or a name listed in `hosts` (this stops
  other web sites from reading the routes through the browser). It keeps the last routes in memory, so a phone
  does not send thousands of points again. Only Express is a dependency.
- `cairn.js`: the one module that knows Cairn's files. It reads Cairn's activities, timed tracks, climbs and
  stays, and loads Cairn's helper modules (`ground.js`, `ascents.js`, `efforts.js`) from the Cairn checkout.
  It never writes into Cairn's folder. Files are read again only when their time or size changes.
- `route.js`: routing with the public BRouter server at `brouter.de`. Ride uses the `fastbike` profile, Run
  `hiking-beta` and Trail `hiking-mountain`. Requests are spaced by 1.1 seconds, sent with an identifying
  User-Agent, and every answer is cached in `data/cache/brouter/`, so the same route is asked for once. Saved routes
  are one JSON file each in `data/routes/`.
- `style.js`: your speed and breaks. It learns speed as a function of gradient from your timed rides (and a fixed
  curve for running and walking, which have no timed tracks yet), adds a slowdown for bends, for tiredness on
  climbs, and for the start and end of an outing, and places short and long breaks. `timeline()` gives the time at
  each point of a route. The model is kept in `data/style.json` and made again when Cairn's data changes.
  `node style.js --report` prints its error on held-out activities.
- `wx.js`: the weather along a route. It samples points about every 5 km, reads the Open-Meteo hourly forecast
  at the time you reach each point, and splits the wind into head and cross parts against your direction.
  It uses the free Open-Meteo forecast, with no key. It asks at most one request every 1.1 seconds, in batches of
  100 places, and caches each place's forecast for an hour in `data/cache/wx/`.
- `fresh.js`: new roads. It marks the map cells (about 27 m) that your past activities passed through, and reports
  the share of a route in unmarked cells and the stretches of new road. It uses only Node's built-in modules and
  keeps its cells in `data/`.
- `gpx.js`: GPX 1.1 in and out, with no XML library. Export writes one track, heights and times when known, and
  waypoints for the course points. Import reads GPX from Garmin Connect, Strava, Komoot and RideWithGPS.
- `fit.js`: FIT course files, written without a library, using Garmin's FIT profile. It also has a small reader
  for checking the files. Long routes are thinned to 40 course points or fewer, keeping the summits.
- `suggest.js`: suggestions. It makes candidate loops and routes through famous climbs (from Cairn), through
  triangles towards the compass points, and through BRouter's alternatives, routes each with BRouter, and scores
  them. It takes a minute or two, because BRouter's public server is asked at most every 3 seconds. A search runs
  as a job: the start call answers at once with an id, and the page polls for progress. One job runs at a time.
- `popular.js`: signed routes. It asks the public Overpass servers (`overpass-api.de` and a second mirror) for the
  signed cycling or hiking routes of an area, once a month per area, cached in `data/cache/popular/`. It is used
  to put the corners of suggested loops on real ways. If Overpass does not answer, the popularity part is simply left out.
- `starts.js`: the clock. It turns times into the local day and time of the route's start, using Open-Meteo's
  offset for the start point, and finds the best start of each day.
- `public/`: the page, plain scripts and CSS with no build step. Leaflet 1.9.4 comes from a CDN. The map uses
  OpenStreetMap tiles, OpenTopoMap, Waymarked Trails tiles (cycling, mountain bike and hiking networks, from the
  browser) and OpenStreetMap GPS trace tiles, each only when its layer is switched on.

## It needs Cairn

better-route reads the data of Cairn (https://github.com/bazilinskyy/cairn) from the folder named by `cairn_dir`
in the config. It reads:

- `data/garmin.json` (activities), `data/tracks/` (timed tracks), `climbs.json` and `climbs_extra.json`
  (climbs), `data/climb_ascents.json` (ways up to climbs) and `data/stays.json` (the stays of trips).

It never writes there. If the folder or a file is missing, or cannot be read, better-route treats it as empty
data and keeps running. The health check shows what it found. Without Cairn's helper modules, timed tracks are
not read, so the style model falls back to its fixed curves.

## Run it

Requirements: Node.js 18 or newer. Express is the only dependency.

```
npm install
npm start
```

Then open http://127.0.0.1:2275/routes/ in a browser. `npm test` runs the tests (`node --test`), which need no network.

The settings are in `default.config`. A file named `config` beside it overrides them. `config` is not committed.

| Key | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | The address to listen on. Keep it on this computer. |
| `port` | `2275` | The port to listen on. |
| `cairn_dir` | `~/repos/contrail` | The folder of the Cairn checkout (read only). |
| `data_dir` | `data` | Where routes, caches and the style model are kept, relative to this folder unless absolute. |
| `user_agent` | a short description with the repository's address | The identifying User-Agent sent to BRouter, Open-Meteo and Overpass. Change it to your own name or address if you like. |
| `hosts` | `[]` | Extra host names the server accepts, besides `localhost`, `127.0.0.1` and `[::1]`. |

## Run it as a service on a Mac

`./install.sh` installs better-route as a per-user launchd service, named `nl.tue.better-route`. It:

1. Finds node: the node of the micromamba environment `contrail` if it exists, else `node` on the PATH. It stops if
   the version is older than 18.
2. Runs `npm install --omit=dev` if Express is not installed yet.
3. Creates `config` from `default.config` if there is none.
4. Writes `~/Library/LaunchAgents/nl.tue.better-route.plist` and loads it. The service starts now, at each login,
   and is restarted if it exits.
5. Waits up to 20 seconds for `/routes/api/health` to answer, and prints the address.

The log is `~/Library/Logs/better-route.log`.

`./install.sh --uninstall` stops the service and removes the plist. It leaves the repository, `config`, `data/`
and the log. Delete those by hand if you no longer want them.

## Behind Cairn's login

better-route listens on 127.0.0.1 only, and everything is served under `/routes/`. It has no login of its own, so
do not open its port to a network or point a tunnel at it directly.

Cairn can pass `/routes/` through to better-route behind its own password. For that, add this to Cairn's config
(a change on Cairn's `better-route` branch):

```json
"routes_url": "http://127.0.0.1:2275"
```

Then `/routes/` on Cairn reaches better-route, and Cairn's login protects it.

## API

All routes are under `/routes/api/`. Answers are JSON, except the exports.

| Method and path | What it does |
|---|---|
| GET `/health` | Checks that the server runs, and counts Cairn's activities, tracks and climbs. |
| POST `/plan` | Routes through waypoints for a sport. Returns the route with its key. |
| GET `/routes` | Lists the saved routes. |
| POST `/routes` | Saves a route under a name. |
| GET `/routes/:id` | Reads a saved route. |
| PUT `/routes/:id` | Changes a saved route. |
| DELETE `/routes/:id` | Deletes a saved route. |
| GET `/climbs` | Lists Cairn's climbs, with their links. |
| GET `/places` | Lists the stays of the current and coming trips. |
| GET `/style/:sport` | Describes the speed model for a sport. |
| POST `/weather` | Weather along a route from a start time, with the timeline and breaks. |
| POST `/best` | The best start time of each of the coming days (up to 7). |
| POST `/novelty` | The share of a route on roads or paths you have not used, and the new stretches. |
| POST `/export` | A GPX or FIT file of a route, with course points and breaks. |
| POST `/import` | Reads the text of a GPX file into a route. |
| POST `/suggestions` | Starts a suggestion search (a job). Answers with its id. |
| GET `/suggestions/:id` | The progress and the results so far of a search. |
| GET `/suggestions/:id/:n` | Result number `n` of a search. |
| DELETE `/suggestions/:id` | Stops a search with the results it has. |

A route in a request can be given by its key, as a route `{ sport, pts }`, or by the id of a saved route.

## Garmin

The Forerunner 955 (and other Garmin devices that take courses) can get a route in three ways:

- Export the route as GPX or as a FIT course from the page. Import the file into Garmin Connect as a course.
- Export a FIT course and copy it over USB to the watch's `GARMIN/NewFiles` folder.
- Export a GPX file and import it in Garmin Connect the same way.

A FIT course carries the summits of the route as course points, and the breaks when a start time is given.

GPX files from other sites (Garmin Connect, Strava, Komoot, RideWithGPS) can be imported on the page, or by the
import call of the API. Only GPX can be imported; FIT files cannot be read back into the page.

## Tests

`npm test` runs the tests in `test/`. They use fake data and need no network.

## Privacy

`data/`, `config` and `secret` are not committed (see `.gitignore`). `data/` holds your activities' derived
data, tracks, saved routes and caches. The repository holds no personal data: its settings are the defaults in
`default.config`, and your own values go in `config`.

## Limits

- New-road detection works on map cells of about 27 m. Two roads closer than a cell count as one.
- The running and trail models are weaker than the riding model. There are no timed tracks of runs or trail runs
  yet, so running uses fixed curves, and trail running uses the curve of runs and hilly hikes.
- There is no road-closure, snow or avalanche data. The weather is a forecast and says nothing about the road itself.
- Suggestions use BRouter's public server and Overpass, and take a minute or two. They can be slow or fail when those servers are busy.
- Routing is by BRouter's profiles only. better-route has no routing engine of its own.
- There is no direct upload to Garmin Connect. Routes go to the watch through GPX or FIT files, as above.
- The page is for one user on one computer. There are no accounts.
