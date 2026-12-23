'use strict';
// garmin.js with a fake run, its endpoint with a fake garmin, and garmin_upload.py with a fake garminconnect library.
// Nothing here reaches Garmin.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { create } = require('../garmin');
const apps = require('../app');
const gpx = require('../gpx');

const said = a => ({ stdout: `${JSON.stringify(a)}\n`, stderr: '' });
const OK = { ok: true, id: 123, url: 'https://connect.garmin.com/modern/course/123' };
const make = (run, more = {}) => create({ enabled: true, uv: '/bin/uv', tokenDir: '~/tokens', run, log: () => {}, ...more });

test('upload: a private temporary file, arguments as an array, removed afterwards', async () => {
  let seen;
  const g = make(async (file, args, options) => {
    const course = args[args.length - 2];
    seen = { file, args, options, course, text: fs.readFileSync(course, 'utf8'), mode: fs.statSync(path.dirname(course)).mode & 0o777 };
    return said(OK);
  });
  assert.deepStrictEqual(await g.upload(Buffer.from('<gpx/>'), 'A; rm -rf'), OK);
  assert.strictEqual(seen.file, '/bin/uv');
  assert.strictEqual(seen.args[0], 'run');
  assert.strictEqual(seen.args[seen.args.length - 1], path.join(os.homedir(), 'tokens'));
  assert.ok(!seen.args.some(a => a.includes('rm -rf')));
  assert.strictEqual(seen.text, '<gpx/>');
  assert.strictEqual(seen.options.timeout, 90000);
  if (process.platform !== 'win32') assert.strictEqual(seen.mode, 0o700);
  assert.ok(!fs.existsSync(path.dirname(seen.course)));
});

test('upload: what goes wrong is said, and the folder still goes', async () => {
  const fails = more => Object.assign(new Error('Command failed'), more);
  const cases = [
    [fails({ stdout: said({ ok: false, error: 'the token is expired' }).stdout }), 'the token is expired', 502],
    [fails({ code: 'ENOENT' }), 'uv was not found (config "uv")', 502],
    [fails({ killed: true, stdout: '' }), 'Garmin Connect did not answer in time: look there before you try again', 504],
    [fails({ stderr: 'boom' }), 'the upload script did not run (see the log)', 502]
  ];
  for (const [error, message, status] of cases) {
    let dir;
    const g = make(async (_f, args) => { dir = path.dirname(args[args.length - 2]); throw error; });
    assert.deepStrictEqual(await g.upload(Buffer.from('x'), 'n'), { ok: false, error: message, status });
    assert.ok(!fs.existsSync(dir));
  }
  assert.strictEqual((await make(async () => ({ stdout: 'noise' })).upload(Buffer.from('x'), 'n')).error, 'the upload script gave no answer');
});

test('upload: one at a time, one in 10 seconds, 20 a day; off means off', async () => {
  let t = 1e12, finish, runs = 0;
  const g = make(() => { runs++; return new Promise(done => { finish = () => done(said(OK)); }); }, { now: () => t });
  const first = g.upload(Buffer.from('x'), 'n');
  t += 60000;
  assert.match((await g.upload(Buffer.from('x'), 'n')).error, /being sent/);
  finish();
  assert.ok((await first).ok);
  const next = async () => { const p = g.upload(Buffer.from('x'), 'n'); finish(); return p; };
  assert.ok((await next()).ok);
  t += 9000;
  assert.strictEqual((await g.upload(Buffer.from('x'), 'n')).status, 429);
  for (let i = 2; i < 20; i++) { t += 10000; assert.ok((await next()).ok); }
  t += 10000;
  assert.match((await g.upload(Buffer.from('x'), 'n')).error, /20 uploads a day/);
  assert.strictEqual(runs, 20);
  t += 864e5;
  assert.ok((await next()).ok);
  const off = create({ run: () => assert.fail('ran') });
  assert.strictEqual(off.enabled, false);
  assert.strictEqual((await off.upload(Buffer.from('x'), 'n')).status, 404);
});

test('the endpoint: GPX of the route to garmin, 404 when off', async t => {
  const PTS = [[45, 6, 500], [45.01, 6, 510]];
  const start = async garmin => {
    const app = apps.create({ garmin, log: () => {}, cairn: { climbs: () => [] }, style: {}, wx: {}, route: {}, fresh: {}, suggest: {} });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(done => server.on('listening', done));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/routes/api/`;
    return {
      config: async () => (await fetch(`${base}config`)).json(),
      send: async body => { const r = await fetch(`${base}garmin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.json()]; }
    };
  };
  const body = { route: { sport: 'trail', pts: PTS }, name: 'Loop' };
  for (const off of [await start(undefined), await start(create({}))]) {
    assert.strictEqual((await off.config()).garmin, false);
    assert.strictEqual((await off.send(body))[0], 404);
  }
  const got = [];
  let result = OK;
  const on = await start({ enabled: true, upload: async (data, name) => { got.push([data.toString(), name]); return result; } });
  assert.strictEqual((await on.config()).garmin, true);
  assert.deepStrictEqual(await on.send(body), [200, { ok: true, name: 'Loop', id: 123, url: OK.url }]);
  assert.match(got[0][0], /<type>trail_running<\/type>/);
  assert.strictEqual(got[0][1], 'Loop');
  result = { ok: false, error: 'wait', status: 429 };
  assert.deepStrictEqual(await on.send(body), [429, { error: 'wait' }]);
  assert.strictEqual((await on.send({ key: 'gone' }))[0], 409);
});

const python = spawnSync('python3', ['--version']).status === 0;

test('garmin_upload.py: token only, parse then save; errors without secrets', { skip: !python }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'garminconnect.py'), `
import json, os
SECRET = "eyJhbGciOiJSUzI1NiJ9.c2VjcmV0c2VjcmV0c2VjcmV0.sig"
class GarminConnectAuthenticationError(Exception): pass
class Garmin:
    def __init__(self, *args): assert not args
    def login(self, tokenstore):
        if os.environ["FAKE"] == "expired": raise GarminConnectAuthenticationError(SECRET)
    def import_course(self, path):
        if os.environ["FAKE"] == "broken": raise RuntimeError("API Error 400 - " + SECRET)
        return {"courseId": None, "geoPoints": [{"latitude": 45}, {"latitude": 46}], "coursePoints": [{"name": "Col"}], "junk": None}
    def create_course(self, body):
        with open(os.environ["SENT"], "w") as f: json.dump(body, f)
        return {"courseId": 77}
`);
  const file = path.join(dir, 'course.gpx'), sent = path.join(dir, 'sent.json'), tokens = path.join(dir, 'tokens');
  fs.writeFileSync(file, gpx.write({ sport: 'run', pts: [[45, 6, 1], [46, 6, 2]] }, { name: 'Été & co' }));
  const run = (fake, folder = tokens) => {
    const r = spawnSync('python3', [path.join(__dirname, '..', 'garmin_upload.py'), file, folder],
      { encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1', FAKE: fake, SENT: sent } });
    assert.doesNotMatch(r.stdout + r.stderr, /eyJ|c2VjcmV0/);
    assert.strictEqual(r.stdout.trim().split('\n').length, 1, r.stderr);
    const a = JSON.parse(r.stdout);
    assert.strictEqual(r.status, a.ok ? 0 : 1);
    return a;
  };
  assert.match(run('ok').error, /no Garmin Connect token/);
  fs.mkdirSync(tokens);
  fs.writeFileSync(path.join(tokens, 'garmin_tokens.json'), '{}');
  assert.match(run('expired').error, /expired: sign in/);
  assert.match(run('broken').error, /upload failed \(RuntimeError: API Error 400/);
  assert.ok(!fs.existsSync(sent));
  assert.deepStrictEqual(run('ok'), { ok: true, id: 77, url: 'https://connect.garmin.com/modern/course/77' });
  const body = JSON.parse(fs.readFileSync(sent, 'utf8'));
  assert.strictEqual(body.courseName, 'Été & co');
  assert.strictEqual(body.activityTypePk, 1);
  assert.strictEqual(body.rulePK, 2);
  assert.deepStrictEqual(body.startPoint, { latitude: 45 });
  assert.deepStrictEqual(body.coursePoints, [{ name: 'Col' }]);
  assert.ok(!('junk' in body));
});
