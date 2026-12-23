'use strict';
// wx.js with a made-up forecast: no network, no personal data.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create, summary, bearing, headwind, interpolate, skyOf, sample } = require('../wx');

const T0 = Date.UTC(2026, 5, 1) / 1000;  // the forecast's first hour
const HOURS = 16 * 24;
const near = (a, b, eps = 0.1) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

// a getJSON that answers like Open-Meteo; value(hour) overrides the calm sunny default
function fake(value = () => ({})) {
  const asked = [], urls = [];
  const getJSON = async url => {
    urls.push(url);
    const q = new URL(url).searchParams;
    const lat = q.get('latitude').split(','), lon = q.get('longitude').split(',');
    assert.strictEqual(q.get('elevation').split(',').length, lat.length);
    const list = lat.map((la, n) => {
      asked.push(`${la},${lon[n]},${q.get('elevation').split(',')[n]}`);
      const hourly = { time: [] };
      for (let h = 0; h < HOURS; h++) {
        const v = { temperature_2m: 18, apparent_temperature: 18, precipitation: 0, precipitation_probability: 0, wind_speed_10m: 5,
          wind_gusts_10m: 10, wind_direction_10m: 0, weather_code: 0, is_day: 1, ...value(h) };
        hourly.time.push(T0 + h * 3600);
        for (const [k, x] of Object.entries(v)) (hourly[k] ||= []).push(x);
      }
      return { utc_offset_seconds: 0, hourly };
    });
    return list.length === 1 ? list[0] : list;
  };
  return { getJSON, asked, urls };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wx-'));

// due north from 46° N, a point every step km, flat unless ele(km) says otherwise
function north(km = 40, step = 0.5, ele = () => 500, sport = 'Ride') {
  const route = { sport, pts: [], km: [] };
  for (let i = 0; i <= km / step; i++) {
    route.pts.push([46 + i * step / 111.195, 10, ele(i * step)]);
    route.km.push(i * step);
  }
  return route;
}
const at = (route, start, kmh = 20) => ({ t: route.km.map(k => start + k / kmh * 3600), breaks: [] });

test('bearing and head, cross and tail wind', () => {
  near(bearing([46, 10], [47, 10]), 0);
  near(bearing([46, 10], [46, 11]), 90, 0.5);
  near(headwind(20, 0, 0).head, 20);
  near(headwind(20, 0, 0).cross, 0);
  near(headwind(20, 90, 0).head, 0);
  near(headwind(20, 90, 0).cross, 20);
  near(headwind(20, 270, 0).cross, 20);
  near(headwind(20, 180, 0).head, -20);
});

test('riding north into a north wind is all headwind, with an east wind all cross', async () => {
  for (const [from, head, cross] of [[0, 20, 0], [90, 0, 20], [180, -20, 0]]) {
    const f = fake(() => ({ wind_speed_10m: 20, wind_direction_10m: from }));
    const wx = await create({ getJSON: f.getJSON, dataDir: tmp(), now: () => T0 * 1000 }).along(north(), at(north(), T0 + 36000));
    for (const s of wx) { near(s.head, head); near(s.cross, cross); }
  }
});

test('wind direction is interpolated round the circle; rain is the coming hour stamp', () => {
  const h = { time: [0, 3600], temperature_2m: [10, 20], wind_direction_10m: [350, 10], precipitation: [0, 2], wind_speed_10m: [10, 20] };
  near(interpolate(h, 1800).dir % 360, 0);
  near(interpolate(h, 900).dir, 355);
  near(interpolate({ ...h, wind_direction_10m: [10, 350] }, 900).dir, 5);
  assert.strictEqual(interpolate(h, 900).temp, 12.5);
  assert.strictEqual(interpolate(h, 900).rain, 2);
  assert.strictEqual(interpolate(h, 0).rain, 0);
  assert.strictEqual(interpolate(h, 3601), null);
  assert.strictEqual(interpolate(h, -1), null);
});

test('sky words', () => {
  assert.deepStrictEqual([0, 2, 45, 53, 63, 73, 81, 86, 95].map(skyOf),
    ['clear', 'cloud', 'fog', 'drizzle', 'rain', 'snow', 'rain', 'snow', 'storm']);
  assert.strictEqual(skyOf(null), null);
});

test('samples at most 5 km and 30 minutes apart, with start and end', () => {
  const route = north(42);
  for (const kmh of [30, 6]) {
    const t = at(route, T0, kmh).t, s = sample(route, t);
    assert.strictEqual(s[0], 0);
    assert.strictEqual(s.at(-1), route.pts.length - 1);
    for (let n = 1; n < s.length; n++) {
      assert.ok(route.km[s[n]] - route.km[s[n - 1]] <= 5 + 1e-9);
      assert.ok(t[s[n]] - t[s[n - 1]] <= 1800 + 1e-6);
    }
    assert.ok(s.length <= (kmh === 30 ? 10 : 16));
  }
});

test('points past the forecast are null and flagged', async () => {
  const w = create({ getJSON: fake().getJSON, dataDir: tmp(), now: () => T0 * 1000 });
  const route = north(), wx = await w.along(route, at(route, T0 + (HOURS - 2) * 3600));
  assert.ok(!wx[0].beyond);
  const last = wx.at(-1);
  assert.strictEqual(last.beyond, true);
  assert.strictEqual(last.temp, null);
  assert.strictEqual(last.head, null);
  assert.ok(w.summary(wx).why.some(x => x.startsWith('no forecast from km')));
  const later = await w.along(route, at(route, T0 + 30 * 864e2));
  assert.strictEqual(w.summary(later).score, null);
});

test('best start fetches each place once, and the cache lasts an hour', async () => {
  const f = fake(h => (h % 24 < 12 ? { precipitation: 3, weather_code: 63 } : {}));
  let clockMs = T0 * 1000;
  const dataDir = tmp(), route = north(), w = create({ getJSON: f.getJSON, dataDir, now: () => clockMs });
  const best = await w.bestStart(route, s => at(route, s), { from: T0 + 8 * 3600, to: T0 + 12.5 * 3600 });
  assert.strictEqual(best.length, 10);
  assert.strictEqual(f.urls.length, 1);
  assert.strictEqual(new Set(f.asked).size, f.asked.length);
  assert.ok(best[0].start >= T0 + 11 * 3600);  // wet stamps before 12:00 = rain until 11:00
  assert.ok(best[0].score > best.at(-1).score);
  const places = f.asked.length;
  await w.along(route, at(route, T0 + 36000));
  await create({ getJSON: f.getJSON, dataDir, now: () => clockMs }).along(route, at(route, T0 + 36000));  // from disk
  assert.strictEqual(f.asked.length, places);
  clockMs += 3601e3;
  await w.along(route, at(route, T0 + 36000));
  assert.strictEqual(f.asked.length, 2 * places);
});

test('a dry calm ride beats a wet windy one, with reasons', async () => {
  const route = north();
  const run = async value => {
    const w = create({ getJSON: fake(value).getJSON, dataDir: tmp(), now: () => T0 * 1000 });
    return w.summary(await w.along(route, at(route, T0 + 14 * 3600)));
  };
  const good = await run(), bad = await run(() => ({ precipitation: 2, weather_code: 63, wind_speed_10m: 25, wind_gusts_10m: 55 }));
  assert.deepStrictEqual(good, { score: 1, why: ['dry and calm'] });
  assert.ok(bad.score < 0.4, String(bad.score));
  assert.ok(bad.why.includes('rain 14:00-16:00'), bad.why.join('; '));
  assert.ok(bad.why.includes('headwind 25 km/h for the first 40 km'), bad.why.join('; '));
});

test('cold at the top counts more on a bike, and dark at the end is said', () => {
  const wx = sport => [0, 1, 2, 3, 4].map(n => ({ i: n, t: T0 + n * 1200, km: n * 5, ele: [500, 1200, 2000, 1200, 500][n], sport,
    temp: n === 2 ? 2 : 14, feels: n === 2 ? 2 : 14, rain: 0, prob: 0, wind: 5, gust: 10, head: 0, cross: 0, sky: 'clear', day: n < 4 }));
  const ride = summary(wx('Ride'));
  assert.ok(ride.score < summary(wx('Run')).score);
  assert.ok(ride.why.some(x => x.startsWith('2 °C at the top')), ride.why.join('; '));
  assert.ok(ride.why.includes('dark for the last 10 min'), ride.why.join('; '));
});
