'use strict';
// When to start: the clock at a route's start, and the best start time of each day. The page speaks of days and times
// as they are where the route is ("2026-07-14T08:30"), since the phone may be set to another time zone; Open-Meteo's
// answer for the start point tells the offset. The best start is looked for by day between EARLIEST and LATEST, so a
// dry night does not win from a day with a shower.

const EARLIEST = 6 * 60, LATEST = 15 * 60;  // minutes after midnight
const STEP = 30;
const SOON_S = 10 * 60;                     // a start today is at least this far ahead
const MAX_DAYS = 14;

const isDay = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const midnight = day => Date.parse(`${day}T00:00:00Z`) / 1000;
const dayOf = (t, offset) => new Date((t + offset) * 1000).toISOString().slice(0, 10);
const clock = (t, offset) => new Date((t + offset) * 1000).toISOString().slice(11, 16);
const local = (t, offset) => new Date((t + offset) * 1000).toISOString().slice(0, 16);

// '2026-07-14T08:30' where the offset holds -> epoch seconds; null when it is not such a time
function epoch(text, offset) {
  const m = typeof text === 'string' && /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return m && isDay(m[1]) ? midnight(m[1]) + m[2] * 3600 + m[3] * 60 - offset : null;
}

// the days from one to another, both included
function days(from, to) {
  if (!isDay(from) || !isDay(to)) return [];
  const out = [];
  for (let t = midnight(from); t <= midnight(to) && out.length < MAX_DAYS; t += 86400) out.push(dayOf(t, 0));
  return out;
}

function create({ wx, style, now = () => Date.now() }) {
  // seconds from UTC at the route's start; without a forecast, by its longitude
  async function offsetOf(route) {
    const p = route.pts[0], t = Math.floor(now() / 1000);
    try {
      const [first] = await wx.along({ sport: route.sport, pts: [p, p], km: [0, 0] }, { t: [t, t + 1], breaks: [] });
      if (Number.isFinite(first.offset)) return first.offset;
    } catch (_) { /* the weather itself will say what is wrong */ }
    return Math.round(p[1] / 15) * 3600;
  }

  // the best start of each day, in the order of the days: [{ day, start, local, score, why }]; a day that is over is left out
  async function perDay(route, list, offset) {
    const at = style.timelineFor(route), soonest = Math.floor(now() / 1000) + SOON_S, out = [];
    for (const day of list) {
      const m = midnight(day) - offset;
      let from = m + EARLIEST * 60;
      const to = m + LATEST * 60, step = STEP * 60;
      if (from < soonest) from = m + Math.ceil((soonest - m) / step) * step;
      if (from > to) continue;
      const [best] = await wx.bestStart(route, at, { from, to, stepMinutes: STEP });
      if (best) out.push({ day, start: best.start, local: local(best.start, offset), score: best.score, why: best.why });
    }
    return out;
  }

  return { offsetOf, perDay };
}

module.exports = { create, epoch, days, dayOf, clock, local, isDay };
