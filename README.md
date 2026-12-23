# better-route

better-route is a route planner for cycling, running and trail running. You put waypoints on a map, it routes
between them, and it shows the weather you will actually meet along the way, timed from your own riding style.
It can also suggest routes for a bad-weather day, over roads you have not ridden yet or past famous climbs, and
export a route to a Garmin watch.

It reads the recorded activities of the sister app Cairn, read-only, to learn your speed and breaks and to know
which roads you have already used. It runs on your own computer, and asks for a password
from anywhere else.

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
- `auth.js`: the login for requests from other machines: a password, a signed cookie and limits on guessing. It
  stores nothing on disk.
- `cairn.js`: the one module that knows Cairn's files. It reads Cairn's activities, timed tracks, climbs and
  stays, and loads Cairn's helper modules (`ground.js`, `ascents.js`, `efforts.js`) from the Cairn checkout.
  It never writes into Cairn's folder. Files are read again only when their time or size changes.
- `route.js`: routing with the public BRouter server at `brouter.de`. Ride uses the `fastbike` profile, Run
  `hiking-beta` and Trail `hiking-mountain`. Requests are spaced by 1.1 seconds, sent with an identifying
  User-Agent, and every answer is cached in `data/cache/brouter/`, so the same route is asked for once. Saved routes
  are one JSON file each in `data/routes/`. The page saves the route you are working on by itself, about two seconds
  after its last change, under a made-up name such as "Ride 42 km, 23 Dec 14:05" (marked "auto" in the Saved list).
  Typing a name and pressing Save makes it a named route. A named route is never overwritten by itself: changing
  one makes a new automatic route.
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
| `host` | `127.0.0.1` | The address to listen on. With any address other machines can reach, such as `0.0.0.0`, it starts only if there is a password. |
| `port` | `2275` | The port to listen on. |
| `cairn_dir` | `~/repos/contrail` | The folder of the Cairn checkout (read only). |
| `data_dir` | `data` | Where routes, caches and the style model are kept, relative to this folder unless absolute. |
| `user_agent` | a short description with the repository's address | The identifying User-Agent sent to BRouter, Open-Meteo and Overpass. Change it to your own name or address if you like. |
| `hosts` | `[]` | Extra host names the server accepts, besides `localhost`, `127.0.0.1` and `[::1]`. |
| `login_days` | `30` | How many days a login lasts after the last visit (at most 400). |
| `cairn_url` | empty | The web address of your Cairn (http or https). When set, the page links to it. |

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

## From anywhere: a password and a tunnel

By default better-route answers only on its own computer. To open it from elsewhere:

1. Put a password in a file named `secret` beside `default.config`, and run `chmod 600 secret`. The file is not
   committed. A password must be in quotes; one that is empty or not in quotes is ignored.

   ```json
   { "password": "a long password of your own" }
   ```

   For several passwords, for example one for each person, give a list. Any of them signs in.

   ```json
   { "passwords": ["a long password of your own", "another long one"] }
   ```

2. In `config`, listen on the network and name the host you will use:

   ```json
   { "host": "0.0.0.0", "hosts": ["routes.example.com"] }
   ```

3. Restart it. As a service: `launchctl kickstart -k gui/$(id -u)/nl.tue.better-route`.
4. Point any HTTPS tunnel or reverse proxy at `http://<the Mac's network address>:2275`. Do not point it at
   `127.0.0.1`: some proxies then look the same as the computer itself, which needs no password.
5. Open `https://routes.example.com/routes/` from another machine and check that it asks for the password.

If `host` can be reached by other machines and there is no usable password, better-route prints an error and does not start.

Use HTTPS from outside. Plain `http` on your own network works too (add the Mac's network address to `hosts`), but
then the password crosses that network unencrypted.

**Who needs the password.** Everyone, except a browser or program on the Mac itself that opens `127.0.0.1` or
`localhost` directly. A request that carries a proxy's headers (`Cf-Connecting-Ip`, `X-Forwarded-For`, `Forwarded` and
similar) needs it, even when the tunnel program runs on the same Mac.

**How long a login lasts.** 30 days after the last visit (`login_days`). "Sign out" is at the bottom of the Saved
panel; it also clears the route kept in that browser. Changing or removing a password
and restarting ends the logins made with it, and leaves those made with the others.

**Limits on guessing.** 5 wrong passwords from one address, or 30 in all, within 15 minutes block further tries for 15
minutes. 20 wrong passwords in all within a day lock new logins from elsewhere until those are a day old. The
counts are shared by all passwords. Browsers that are signed in keep working. This means a stranger can lock you out of signing in, so choose a long password and
unlock when needed. The addresses are told apart by `Cf-Connecting-Ip`; behind a tunnel or proxy that does not send
it, all visitors count as one address.

To unlock at once, run this on the Mac, or restart better-route:

```
curl -X POST http://127.0.0.1:2275/routes/login/unlock
```

Sign-ins, wrong passwords and blocks are written to the log.

## API

All routes are under `/routes/api/`. Answers are JSON, except the exports.

| Method and path | What it does |
|---|---|
| GET `/health` | Checks that the server runs, and counts Cairn's activities, tracks and climbs. |
| GET `/config` | What the page needs of the settings: Cairn's address, and whether you signed in. |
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

Without a login, a request from another machine gets status 401 with the header `X-Better-Route-Login: 1`.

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
`default.config`, and your own values go in `config` and `secret`.

## Limits

- New-road detection works on map cells of about 27 m. Two roads closer than a cell count as one.
- The running and trail models are weaker than the riding model. There are no timed tracks of runs or trail runs
  yet, so running uses fixed curves, and trail running uses the curve of runs and hilly hikes.
- There is no road-closure, snow or avalanche data. The weather is a forecast and says nothing about the road itself.
- Suggestions use BRouter's public server and Overpass, and take a minute or two. They can be slow or fail when those servers are busy.
- Routing is by BRouter's profiles only. better-route has no routing engine of its own.
- There is no direct upload to Garmin Connect. Routes go to the watch through GPX or FIT files, as above.
- There are no accounts: everyone who signs in sees and changes the same routes, whichever password they used.
