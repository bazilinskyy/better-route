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
- Warns of snow likely on the ground and of thunderstorms along the route: from when, where you would be, and the latest start that gets you off the high part an hour before.
- Times the route from a start time, with breaks learned from your own tracks. The start time can be moved, and "Best start" looks through the next days. It prefers a start that is off the high part before the storms.
- Shows which parts of a route are new to you (roads and paths no recorded activity has passed).
- Shows the surface of a planned route (paved, gravel, rough) in a band under the elevation profile, with the shares and the hardest hiking grade (T1 to T6).
- Warns when a part of a route is closed on the day, with its name and dates, and draws it on the map. The closures are the seasonal ones in OpenStreetMap.
- Shows drinking water, springs, food, huts, shelters and toilets along a route, and for rides bicycle repair and shops, as the "Water, food, huts" map layer.
- Makes suggestions as a background job: loops or point-to-point routes from a chosen start, scored on weather, new roads, climbs and popularity, with the reasons. Routes over closed roads are left out and listed with the reason.
- Checks its own predictions: each ride, run and trail run is compared with the time predicted before it, and the Pace tab shows how good the predictions were.
- Plans the days of a trip: the Week tab says which saved route to do on which day, and when to start, by the weather.
- Briefs you the evening before, on a trip: the Tomorrow tab says what to do tomorrow and when to start, from your saved routes near the stay and new ones from there.
- Shows Cairn's famous climbs, signed cycling, mountain bike and hiking routes, and OpenStreetMap GPS traces as map layers.
- Saves routes on the server under a name, and reopens them.
- Exports a route as GPX or as a FIT course, and imports a GPX file.
- Sends a route to Garmin Connect as a private course, if you switch that on.
- Opens without a connection, with the last forecast, closures and places it received.

The page has six tabs: Profile, Saved, Suggest, Pace, Week and Tomorrow.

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
- `route.js`: routing with BRouter. Ride uses the `fastbike` profile, Run `hiking-beta` and Trail
  `hiking-mountain`. A BRouter on this computer is asked first when there is one (see "A BRouter of your own"): it
  answers in a fraction of a second. Without one, or when it lacks the map file of the region or cannot be reached,
  the public server at `brouter.de` is asked, which can take many seconds: requests to it are spaced by 1.1 seconds
  and sent with an identifying User-Agent. When the one here has the map and says there is no way (or finds none in
  90 seconds), that stands: the public server has the same map. A route that takes
  longer than 50 seconds is answered with "took too long"; it is kept when it comes, so asking again is answered at
  once. The running profile can take a quarter of a minute in steep country: when the BRouter here has not answered
  a run within 4 seconds, the route is drawn with the trail profile instead and the page says so; the running one is
  worked out meanwhile and kept, so Retry a little later gives it. Every answer is cached in `data/cache/brouter/`, so the same route is asked for once. Saved routes
  are one JSON file each in `data/routes/`. The page saves the route you are working on by itself, about two seconds
  after its last change, under a made-up name such as "Ride 42 km, 23 Dec 14:05" (marked "auto" in the Saved list).
  Typing a name and pressing Save makes it a named route. A named route is never overwritten by itself: changing
  one makes a new automatic route. The surface of each planned route comes from the OpenStreetMap tags that BRouter
  returns, and is partly guessed where a tag is missing. Imported GPX files and routes planned before this have none.
- `style.js`: your speed and breaks. It learns speed as a function of gradient from your timed rides (and a fixed
  curve for running and walking, which have no timed tracks yet), adds a slowdown for bends, for tiredness on
  climbs, and for the start and end of an outing, and places short and long breaks. `timeline()` gives the time at
  each point of a route. The model is kept in `data/style.json` and made again when Cairn's data changes.
  `node style.js --report` prints its error on held-out activities, and the errors of the checks below by sport
  and kind of route, only as totals. The model checks itself: each ride, run and trail run is predicted from the
  activities before it and compared with what it took. The record is in `data/checks.json`, without names or
  places. It takes about a minute to make the first time, in a separate thread, and a few seconds after a new
  activity. Recent form corrects new predictions, for the moving and the total time apart. The correction is used
  only where it has made past predictions better. A predicted time comes with a likely range. About two in three
  past outings of that length fell inside such a range.
- `wx.js`: the weather along a route. It samples points about every 5 km, reads the Open-Meteo hourly forecast
  at the time you reach each point, and splits the wind into head and cross parts against your direction.
  It uses the free Open-Meteo forecast, with no key. It asks at most one request every 1.1 seconds, in batches of
  100 places, and caches each place's forecast for an hour in `data/cache/wx/`. It also warns of thunderstorms
  along the route, and says where snow is likely on the ground, from the snow depth in the forecast and the heights
  of the route. That is good to a few hundred metres of height.
- `closed.js`: seasonal road closures from OpenStreetMap. It asks the public Overpass server by area and keeps the
  answer for a month in `data/cache/closed/`. A road closed to cars in winter counts as closed for a bike too,
  because nobody clears it. Within three weeks of a winter closure it says "check", as passes open and shut with
  the snow. When Overpass does not answer, the page says that closed roads are not known. The areas around the stays
  of the next two weeks are fetched ahead, one every 20 seconds, and again half an hour after Overpass refuses, until all are here, so they are known on
  arrival even on a day Overpass is busy.
- `pois.js`: water, food and huts along the line of a route, from the public Overpass server. The places are cached
  for 30 days in `data/cache/pois/`. When Overpass is busy the list can be incomplete.
- `fresh.js`: new roads. It marks the map cells (about 27 m) that your past activities passed through, and reports
  the share of a route in unmarked cells and the stretches of new road. It uses only Node's built-in modules and
  keeps its cells in `data/`.
- `gpx.js`: GPX 1.1 in and out, with no XML library. Export writes one track, heights and times when known, and
  waypoints for the course points. Import reads GPX from Garmin Connect, Strava, Komoot and RideWithGPS.
- `fit.js`: FIT course files, written without a library, using Garmin's FIT profile. It also has a small reader
  for checking the files. Long routes are thinned to 40 course points or fewer, keeping the summits.
- `segments.js`: the map files of a BRouter on this computer, one per region of 5 by 5 degrees. A route in a region
  whose file is missing goes to the public server once, and the file is fetched from `brouter.de` in the background
  for the next time. The files around the stays of the next two weeks (from Cairn) are fetched ahead, and once a day
  the files used in the last 90 days are checked: one not checked for 30 days is fetched again when `brouter.de` has
  a newer one, at most 6 a day. The folder is kept under a size; the files used longest ago go first.
- `garmin.js` and `garmin_upload.py`: sending a route to Garmin Connect as a private course. See Garmin below.
- `suggest.js`: suggestions. It makes candidate loops and routes through famous climbs (from Cairn), through
  triangles towards the compass points, and through BRouter's alternatives, routes each with BRouter, and scores
  them. It takes a minute or two with BRouter's public server, which is asked at most every 3 seconds, and well
  under a minute with a BRouter on this computer, which routes three candidates at once (two for a run) and gives up
  one that takes over 30 seconds, or about 10 on foot. On foot it first asks that BRouter whether a way leads to each
  corner of a loop and to each summit at all (3 seconds at most each; one that exists is found in a fraction of a
  second, one that does not keeps BRouter searching for minutes): a corner without a way is tried once more nearer
  the start, a summit without one is left out and listed, and when nothing can be reached the search says that the
  start is cut off. A start far from any road or path is told, as the routes begin at the nearest one. The first
  climbs are routed while the signed routes of the area are still being asked for. It waits 25 seconds
  in all for the closed roads of a new area; after that they count as not known, and are there for the next search. A search runs
  as a job: the start call answers at once with an id, and the page polls for progress. One job runs at a time.
  Routes over closed roads are left out and listed with the reason.
- `popular.js`: signed routes. It asks the public Overpass servers (`overpass-api.de` and a second mirror) for the
  signed cycling or hiking routes of an area, once a month per area, cached in `data/cache/popular/`. It is used
  to put the corners of suggested loops on real ways. A search waits for it 8 seconds at most; the answer, when it
  comes later, is kept for the next search, and after a failure the area is not asked for again for 15 minutes. If
  Overpass does not answer, the popularity part is simply left out. The widest area (about 28 km each way) around
  each stay of the next two weeks is fetched ahead, for cycling and on foot, and a search anywhere inside it is
  answered from that file.
- `starts.js`: the clock. It turns times into the local day and time of the route's start, using Open-Meteo's
  offset for the start point, and finds the best start of each day.
- `week.js`: the plan of a trip. It takes each route's best start per day (from `starts.js`) and its closed
  stretches (from `closed.js`), and gives each day at most one route and each route at most one day, so that the
  total weather score is highest. A route is never planned on a day when part of it is closed, and a day with
  nothing good enough stays a rest day. If the forecast or the closed roads cannot be read, the page says what is not known.
- `brief.js`: the evening-before briefing. A trip is when Cairn knows a stay. At the set time (19:00 where the stay
  is) it looks at the saved routes that start within 30 km of the stay (at most 8, named ones first) and runs a
  suggestion search from the stay for each sport that is on. The headline is the best saved route that fits, else the
  best new route, else a rest day with the reason. A new route that you only opened (the page then saves it as an
  automatic route) does not count as one of your saved routes until you change it or give it a name. It takes a minute or two (several with the public routing
  server). The settings and the briefings of the last week are in `data/briefing/`. When it is made in the evening,
  its few words go to the phones that asked for notifications.
- `push.js`: notifications by Web Push. The server has its own key pair (`data/push/vapid.json`), each message is
  encrypted for the one device, and only addresses of the push services that browsers use are ever stored or asked
  (`data/push/devices.json`, at most 10 devices). `public/notify.js` turns them on, in the Tomorrow tab;
  `public/sw.js` shows them. On an iPhone or iPad this works only for the page added to the Home Screen and opened
  from there. A device gets them as long as its login lasts: signing out stops them, and so does a login that has
  run out (30 days without a visit, by `login_days`) or whose password was taken out of `secret`.
- `public/`: the page, plain scripts and CSS with no build step. Leaflet 1.9.4 comes from a CDN. The map uses
  OpenStreetMap tiles, OpenTopoMap, Waymarked Trails tiles (cycling, mountain bike and hiking networks, from the
  browser) and OpenStreetMap GPS trace tiles, each only when its layer is switched on.
- `public/sw.js` and `public/offline.js`: the page without a connection. See the section below.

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
| `garmin_upload` | `false` | Turns on "Send to Garmin Connect" (see Garmin). |
| `garmin_token_dir` | `~/.garminconnect` | The folder of the saved Garmin Connect login token. |
| `uv` | `~/.local/bin/uv` | The uv program that runs `garmin_upload.py`. |
| `brouter_local` | empty | The address of a BRouter on this computer, such as `http://127.0.0.1:17777/brouter`. When set, it is asked before the public server. |
| `brouter_segments` | empty | The folder of that BRouter's map files (`segments4`). When set, missing regions are fetched into it from `brouter.de`. Leave it empty if you look after the files yourself. |
| `brouter_segments_gb` | `20` | The most that folder may hold, in GB. |
| `push_contact` | the repository's address | An https or mailto address a push service can use to reach whoever runs this server. It is sent with every notification. |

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

## A BRouter of your own

The public BRouter server is shared and can take 5 to 20 seconds for a route, sometimes more. BRouter on the same
computer answers the same routes in a fraction of a second, and suggestions and the briefing no longer pause between
requests and route three candidates at once (start BRouter with four threads, as below, so that one is left for the
page). It needs Java and, per region, a map file of 20 to 250 MB.

1. Install Java 11 or newer. With micromamba: `micromamba create -n brouter -c conda-forge openjdk=21`.
2. Download the latest `brouter-<version>.zip` from https://github.com/abrensch/brouter/releases and unpack it,
   for example into `~/brouter`. Make the folders `~/brouter/segments4` and `~/brouter/customprofiles`, and copy the
   release's `profiles2` folder to `~/brouter/profiles2`.
3. The release has no `hiking-beta` profile, which Run uses. Fetch it from
   `https://brouter.de/brouter/profiles2/hiking-beta.brf` into `~/brouter/profiles2`.
4. Start it, for this computer only:
   `java -Xmx2g -DmemoryClass=384 -DmaxRunningTime=120 -cp ~/brouter/brouter-<version>/brouter-<version>-all.jar btools.server.RouteServer ~/brouter/segments4 ~/brouter/profiles2 ~/brouter/customprofiles 17777 4 127.0.0.1`.
   Keep it running as a service of its own (on a Mac, a LaunchAgent with `KeepAlive`).
5. In `config`, set `brouter_local` to `http://127.0.0.1:17777/brouter` and `brouter_segments` to
   `~/brouter/segments4`, and restart better-route.

The first route in a region still goes to the public server, while that region's map file is fetched; the log says
`[segments] E5_N45 fetched`; the regions of your next stays are fetched ahead. A route near the edge of a region needs
the neighbour's file too. A file in use is fetched again about once a month when there is a newer one. When the BRouter here fails or is not running, the public
server is asked, so nothing breaks without it.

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
and restarting ends the logins made with it, and leaves those made with the others. Signing out also removes what the browser kept for use without a connection.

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

## Without a connection

Without a connection the page still opens, with the map tiles you have looked at and the route you were on. It
shows the last forecast, closures and places it received, and says from when they are. Drawing, forecasts, saving,
export and Garmin need a connection. No map is downloaded ahead, as OpenStreetMap's tile policy does not allow it.

This needs HTTPS or the computer itself. Signing out removes what the phone kept. You can add the page to a
phone's home screen; the icons are the only files served without the password, apart from the login page's style.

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
| GET `/checks` | How past predictions compared with reality, per sport, and the last 30 activities. |
| POST `/weather` | Weather along a route from a start time, with the timeline and breaks. |
| POST `/best` | The best start time of each of the coming days (up to 7). |
| POST `/novelty` | The share of a route on roads or paths you have not used, and the new stretches. |
| POST `/closures` | The closed stretches of a route on a day. |
| POST `/pois` | The water, food, huts and other places along a route. |
| POST `/export` | A GPX or FIT file of a route, with course points and breaks. |
| POST `/import` | Reads the text of a GPX file into a route. |
| POST `/garmin` | Saves a route to Garmin Connect as a private course (needs `garmin_upload`). |
| POST `/suggestions` | Starts a suggestion search (a job). Answers with its id. |
| GET `/suggestions/:id` | The progress and the results so far of a search. |
| GET `/suggestions/:id/:n` | Result number `n` of a search. |
| DELETE `/suggestions/:id` | Stops a search with the results it has. |
| POST `/week/route` | One route's best start and closures per day. |
| POST `/week` | The assignment of routes to days. |
| GET `/push` | The server's key for notifications, how many devices get them, and what was last sent. |
| POST `/push` | Adds this device (the browser's push subscription). |
| DELETE `/push` | Takes a device away. |
| POST `/push/test` | Sends a test notification to every device. |
| GET `/briefing` | The newest briefing of today or later, its settings, the stay, and the progress of one being made. |
| PUT `/briefing/settings` | Changes the settings of the briefing. |
| POST `/briefing` | Makes the briefing of today or tomorrow now (a job), without a notification. |
| GET `/briefing/:day/:n` | The new route number `n` of a day's briefing. |

Without a login, a request from another machine gets status 401 with the header `X-Better-Route-Login: 1`.

A route in a request can be given by its key, as a route `{ sport, pts }`, or by the id of a saved route.

## Garmin

The Forerunner 955 (and other Garmin devices that take courses) can get a route in four ways:

- Export the route as GPX or as a FIT course from the page. Import the file into Garmin Connect as a course.
- Export a FIT course and copy it over USB to the watch's `GARMIN/NewFiles` folder.
- Export a GPX file and import it in Garmin Connect the same way.
- Send it to Garmin Connect from the page, and send it to the watch from there. See below.

A FIT course carries the summits of the route as course points, and the breaks when a start time is given. An
export made while the "Water, food, huts" layer is on adds the huts, water and a few food places as course points.

GPX files from other sites (Garmin Connect, Strava, Komoot, RideWithGPS) can be imported on the page, or by the
import call of the API. Only GPX can be imported; FIT files cannot be read back into the page.

**Send to Garmin Connect.** The button saves the route as a private course in your Garmin Connect account. Then
send it to the watch from there and sync. It is off by default: set `"garmin_upload": true` in `config`
(`garmin_token_dir` and `uv` say where the token and uv are). It uses only a saved Garmin Connect login token and
never asks for your password. The token is made once by a Garmin Connect login elsewhere; when it expires, sign in
again. It sends one course at a time, at most one every 10 seconds and 20 a day. It relies on the unofficial
python-garminconnect library, so it can stop working when Garmin changes its service; the GPX and FIT downloads still work.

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
- Closed roads come from OpenStreetMap tags. A road without a closure tag looks open, the dates are the usual
  ones, and there is no avalanche data. Check the road's own site before you go.
- Snow on the ground is an estimate from the forecast's snow depth and your route's heights. It is good to a few hundred metres of height.
- Surfaces come from OpenStreetMap tags and are partly guessed where a tag is missing. Imported GPX files and older routes have none.
- The weather is a forecast and says nothing about the road itself.
- Suggestions use Overpass, and BRouter's public server unless you run a BRouter of your own, and take up to a minute or two. They can be slow or fail when those servers are busy.
- Without a BRouter of your own, a route can take 5 to 20 seconds or more, and longer with every point you add.
- Added to a phone's Home Screen the page runs as an app, without a browser's buttons: each tab opened is a step back for the phone's back gesture (swipe from the left edge on an iPhone), links to other sites open beside it, and Saved has "Reload the page". Close, at the top of the sheet, or a second tap on the open tab folds the sheet away so the map has the screen; any tab opens it again. Drag the summary line up or down to set the sheet's height.
- Notifications need the page on the phone's Home Screen (iPhone and iPad). They stop when the device's login runs out: open the page at least once a month. A push that comes while the page is open is also shown as a banner in the page.
- A run in steep country may first be drawn with the trail profile, which takes harder paths; the page says so, and Retry gives the running route once it is worked out.
- Closed roads and places also use Overpass. When it does not answer, the page says closed roads are not known, and the places list can be incomplete.
- Routing is by BRouter's profiles only. better-route has no routing engine of its own.
- There are no accounts: everyone who signs in sees and changes the same routes, whichever password they used.
