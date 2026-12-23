'use strict';
// Routes as FIT course files (the Forerunner 955 takes them from Garmin Connect's course import, or copied over USB
// into GARMIN/NewFiles), written without a library, and a small reader for checking them.
//
// The numbers: global message and field numbers, types, scales, offsets and enum values are those of Garmin's FIT SDK
// profile 21.223.0 (profile.py of the PyPI package garmin-fit-sdk); base type codes and the CRC table are from fit.py
// and crc_calculator.py of the same package. Altitude is (m + 500) * 5, distance cm, times ms, positions semicircles
// (2^31 = 180 degrees), timestamps seconds since 1989-12-31 00:00 UTC.
//
// A file is: file_id, course, lap, timer start, a record per point, the course points, timer stop. Times come from the
// timeline, else from a steady speed per sport starting at a fixed date; they always rise by at least a second. A
// route of more than MAX_POINTS points is thinned (Douglas-Peucker on place and height, from 1 m), keeping the course
// points and a point at least every few hundred metres. Ascent and descent count steps of HYST m or more.

const { distances } = require('./gpx');

const FIT_EPOCH = 631065600;            // 1989-12-31T00:00:00Z in unix seconds
const START = 1767225600;               // 2026-01-01T00:00:00Z, the start when there is no timeline
const SPEED = { ride: 22 / 3.6, run: 10 / 3.6, trail: 7 / 3.6 };      // m/s
const MAX_POINTS = 8000;
const HYST = 2;
const NAME_BYTES = 16;                  // 15 and the closing zero

const SPORT = { ride: [2, 0], run: [1, 0], trail: [1, 3] };           // [sport, sub_sport]
const POINT_TYPES = ['generic', 'summit', 'valley', 'water', 'food', 'danger', 'left', 'right', 'straight', 'first_aid',
  'fourth_category', 'third_category', 'second_category', 'first_category', 'hors_category', 'sprint', 'left_fork',
  'right_fork', 'middle_fork', 'slight_left', 'sharp_left', 'slight_right', 'sharp_right', 'u_turn', 'segment_start',
  'segment_end', null, 'campsite', 'aid_station', 'rest_area', 'general_distance', 'service', 'energy_gel',
  'sports_drink', 'mile_marker', 'checkpoint', 'shelter', 'meeting_spot', 'overlook', 'toilet'];

// base types: [code, bytes, invalid value, Buffer method]
const ENUM = [0x00, 1, 0xFF, 'UInt8'];
const UINT16 = [0x84, 2, 0xFFFF, 'UInt16'];
const SINT32 = [0x85, 4, 0x7FFFFFFF, 'Int32'];
const UINT32 = [0x86, 4, 0xFFFFFFFF, 'UInt32'];
const UINT32Z = [0x8C, 4, 0, 'UInt32'];
const STRING = [0x07, NAME_BYTES, null, null];
const BASE = {
  0x00: ['UInt8', 1, 0xFF], 0x01: ['Int8', 1, 0x7F], 0x02: ['UInt8', 1, 0xFF], 0x83: ['Int16', 2, 0x7FFF],
  0x84: ['UInt16', 2, 0xFFFF], 0x85: ['Int32', 4, 0x7FFFFFFF], 0x86: ['UInt32', 4, 0xFFFFFFFF],
  0x0A: ['UInt8', 1, 0], 0x8B: ['UInt16', 2, 0], 0x8C: ['UInt32', 4, 0],
};

// local message number -> global number and fields [number, type]
const MESSAGES = {
  file_id: [0, 0, [[0, ENUM], [1, UINT16], [2, UINT16], [4, UINT32]]],
  course: [1, 31, [[4, ENUM], [5, STRING], [6, UINT32Z], [7, ENUM]]],
  lap: [2, 19, [[254, UINT16], [253, UINT32], [0, ENUM], [1, ENUM], [2, UINT32], [3, SINT32], [4, SINT32],
    [5, SINT32], [6, SINT32], [7, UINT32], [8, UINT32], [9, UINT32], [21, UINT16], [22, UINT16]]],
  event: [3, 21, [[253, UINT32], [0, ENUM], [1, ENUM], [4, [0x02, 1, 0xFF, 'UInt8']]]],
  record: [4, 20, [[253, UINT32], [0, SINT32], [1, SINT32], [2, UINT16], [5, UINT32]]],
  course_point: [5, 32, [[254, UINT16], [1, UINT32], [2, SINT32], [3, SINT32], [4, UINT32], [5, ENUM], [6, STRING]]],
};

const CRC = [0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
  0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400];

function crc16(buf, from = 0, to = buf.length) {
  let crc = 0;
  for (let i = from; i < to; i++) {
    for (const nibble of [buf[i] & 0xF, buf[i] >> 4]) crc = ((crc >> 4) & 0x0FFF) ^ CRC[crc & 0xF] ^ CRC[nibble];
  }
  return crc;
}

function definition(kind) {
  const [local, global, fields] = MESSAGES[kind];
  const b = Buffer.alloc(6 + 3 * fields.length);
  b[0] = 0x40 | local;                    // then a reserved byte and architecture 0, little-endian
  b.writeUInt16LE(global, 3);
  b[5] = fields.length;
  fields.forEach(([n, [code, size]], i) => b.set([n, size, code], 6 + 3 * i));
  return b;
}

// values in the order of the message's fields; null or undefined is written as the type's "no value"
function message(kind, values) {
  const [local, , fields] = MESSAGES[kind];
  const b = Buffer.alloc(1 + fields.reduce((s, f) => s + f[1][1], 0));
  b[0] = local;
  let o = 1;
  fields.forEach(([, [, size, invalid, method]], i) => {
    const v = values[i];
    if (!method) b.write(clip(v || ''), o, 'utf8');
    else b['write' + method + (size > 1 ? 'LE' : '')](v ?? invalid, o);
    o += size;
  });
  return b;
}

// at most 15 bytes of a name, never half a character
function clip(s) {
  let out = '', n = 0;
  for (const c of String(s)) {
    n += Buffer.byteLength(c);
    if (n > NAME_BYTES - 1) break;
    out += c;
  }
  return out;
}

const semicircles = deg => {
  const s = Math.round(deg * (2 ** 31 / 180));
  return s >= 2 ** 31 - 1 ? -(2 ** 31) : s;
};
const altitude = m => (m == null || !Number.isFinite(m) ? null : Math.min(65534, Math.max(0, Math.round((m + 500) * 5))));

function climbing(pts) {
  let ref = null, up = 0, down = 0;
  for (const p of pts) {
    const e = p[2];
    if (e == null) continue;
    if (ref == null) ref = e;
    else if (e - ref >= HYST) { up += e - ref; ref = e; } else if (ref - e >= HYST) { down += ref - e; ref = e; }
  }
  return ref == null ? [null, null] : [Math.min(65534, Math.round(up)), Math.min(65534, Math.round(down))];
}

// the indices to keep: all, or for a dense route those Douglas-Peucker keeps at the smallest tolerance that fits
function thin(pts, km, must) {
  const n = pts.length;
  if (n <= MAX_POINTS) return pts.map((p, i) => i);
  const k = Math.cos(pts[0][0] * Math.PI / 180);
  const xyz = pts.map(p => [p[1] * 111320 * k, p[0] * 111320, p[2] ?? 0]);
  const off = (p, a, b) => {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const len = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const f = len ? Math.max(0, Math.min(1, (v[0] * d[0] + v[1] * d[1] + v[2] * d[2]) / len)) : 0;
    return Math.hypot(v[0] - f * d[0], v[1] - f * d[1], v[2] - f * d[2]);
  };
  const gap = Math.max(0.2, km[n - 1] / 3000);
  const forced = new Set([0, n - 1, ...must]);
  for (let i = 1, last = 0; i < n; i++) if (km[i] - km[last] >= gap) { forced.add(i); last = i; }
  const ends = [...forced].sort((a, b) => a - b);
  for (let tol = 1; ; tol *= 1.5) {
    const keep = new Set(ends);
    const stack = [];
    for (let i = 1; i < ends.length; i++) stack.push([ends[i - 1], ends[i]]);
    while (stack.length) {
      const [a, b] = stack.pop();
      let far = -1, d = tol;
      for (let i = a + 1; i < b; i++) {
        const x = off(xyz[i], xyz[a], xyz[b]);
        if (x > d) { d = x; far = i; }
      }
      if (far >= 0) { keep.add(far); stack.push([a, far], [far, b]); }
    }
    if (keep.size <= MAX_POINTS || tol > 1000) return [...keep].sort((a, b) => a - b);
  }
}

function course(route, { name = 'Course', timeline, points = [] } = {}) {
  const { pts, sport = 'ride' } = route;
  if (!pts || pts.length < 2) throw new Error('a course needs at least two points');
  if (!SPORT[sport]) throw new Error(`unknown sport "${sport}"`);
  const km = route.km && route.km.length === pts.length ? route.km : distances(pts);
  const t = timeline && timeline.t;
  if (t && (t.length !== pts.length || !t.every(Number.isFinite))) throw new Error('timeline.t must have a time for each route point');
  for (const w of points) if (!pts[w.i]) throw new Error(`no route point ${w.i} for course point "${w.name}"`);

  const keep = thin(pts, km, points.map(w => w.i));
  const time = new Map();
  let prev = -Infinity;
  for (const i of keep) {
    const s = Math.round(t ? t[i] : START + km[i] * 1000 / SPEED[sport]) - FIT_EPOCH;
    prev = Math.max(s, prev + 1);
    time.set(i, prev);
  }
  const first = keep[0], last = keep[keep.length - 1];
  const t0 = time.get(first), t1 = time.get(last);
  const dist = i => Math.round(km[i] * 100000);
  const lat = i => semicircles(pts[i][0]), lon = i => semicircles(pts[i][1]);
  const paused = ((timeline && timeline.breaks) || []).reduce((s, b) => s + (b.minutes || 0) * 60, 0);
  const elapsed = (t1 - t0) * 1000, timer = Math.max(0, Math.round(elapsed - paused * 1000));
  const [up, down] = climbing(pts);
  const [fitSport, subSport] = SPORT[sport];

  const body = [
    definition('file_id'), message('file_id', [6, 255, 0, t0]),       // type course, manufacturer "development"
    definition('course'), message('course', [fitSport, name || 'Course', 2 | 4 | 8 | 16, subSport]),   // valid, time, distance, position
    definition('lap'), message('lap', [0, t1, 9, 1, t0, lat(first), lon(first), lat(last), lon(last),
      elapsed, timer, dist(last), up, down]),
    definition('event'), message('event', [t0, 0, 0, 0]),             // timer, start
    definition('record'),
  ];
  for (const i of keep) body.push(message('record', [time.get(i), lat(i), lon(i), altitude(pts[i][2]), dist(i)]));
  if (points.length) body.push(definition('course_point'));
  [...points].sort((a, b) => a.i - b.i).forEach((w, n) => {
    const type = Math.max(0, POINT_TYPES.indexOf(String(w.type || '').toLowerCase()));
    body.push(message('course_point', [n, time.get(w.i), lat(w.i), lon(w.i), dist(w.i), type, w.name || '']));
  });
  body.push(message('event', [t1, 0, 4, 0]));                         // timer, stop_all

  const data = Buffer.concat(body);
  const head = Buffer.alloc(14);
  head.set([14, 0x10]);                                               // header size, protocol 1.0
  head.writeUInt16LE(21223, 2);                                       // profile version
  head.writeUInt32LE(data.length, 4);
  head.write('.FIT', 8, 'ascii');
  head.writeUInt16LE(crc16(head, 0, 12), 12);
  const file = Buffer.concat([head, data, Buffer.alloc(2)]);
  file.writeUInt16LE(crc16(file, 0, file.length - 2), file.length - 2);
  return file;
}

// -> { header, messages: [{ num, fields: { number: raw value or null } }] }; throws on a damaged file. Values are as
// stored (no scales or offsets); compressed timestamp headers are not read (course() writes none).
function decode(buf) {
  const size = buf[0];
  if (buf.length < 14 || (size !== 12 && size !== 14) || buf.toString('ascii', 8, 12) !== '.FIT') throw new Error('not a FIT file');
  const header = { size, protocol: buf[1], profile: buf.readUInt16LE(2), dataSize: buf.readUInt32LE(4) };
  const end = size + header.dataSize;
  if (buf.length < end + 2) throw new Error('FIT file is cut short');
  if (size === 14 && buf.readUInt16LE(12) && buf.readUInt16LE(12) !== crc16(buf, 0, 12)) throw new Error('FIT header CRC is wrong');
  if (buf.readUInt16LE(end) !== crc16(buf, 0, end)) throw new Error('FIT file CRC is wrong');
  const defs = {}, messages = [];
  let o = size;
  while (o < end) {
    const h = buf[o++];
    if (h & 0x80) throw new Error('compressed timestamp headers are not supported');
    if (h & 0x40) {
      const le = buf[o + 1] === 0;
      const num = le ? buf.readUInt16LE(o + 2) : buf.readUInt16BE(o + 2);
      const count = buf[o + 4];
      o += 5;
      const fields = [];
      for (let i = 0; i < count; i++, o += 3) fields.push({ n: buf[o], size: buf[o + 1], type: buf[o + 2] });
      let dev = 0;
      if (h & 0x20) { const c = buf[o++]; for (let i = 0; i < c; i++, o += 3) dev += buf[o + 1]; }
      defs[h & 0x0F] = { num, le, fields, dev };
    } else {
      const def = defs[h & 0x0F];
      if (!def) throw new Error('FIT data before its definition');
      const fields = {};
      for (const f of def.fields) {
        const base = BASE[f.type];
        let v = null;
        if (f.type === 0x07) v = buf.toString('utf8', o, o + f.size).split('\0')[0];
        else if (base && f.size === base[1]) {
          v = buf['read' + base[0] + (base[1] > 1 ? (def.le ? 'LE' : 'BE') : '')](o);
          if (v === base[2]) v = null;
        }
        fields[f.n] = v;
        o += f.size;
      }
      o += def.dev;
      messages.push({ num: def.num, fields });
    }
  }
  return { header, messages };
}

module.exports = { course, decode };
