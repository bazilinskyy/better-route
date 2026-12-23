'use strict';
// The login (auth.js) in the real app with fakes behind it: who is asked for the password, the cookie, the limits on
// guessing with a clock of the test's own, and where the login leads back to.

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const auths = require('../auth');
const app = require('../app');

const PASSWORD = 'open <sesame> & "go"', NAME = 'routes.example.com', DAY = 86400e3;
const T0 = Date.parse('2026-07-14T08:00:00Z');

async function setup(t, { password = PASSWORD, passwords, days, push } = {}) {
  const clock = { t: T0 }, logs = [];
  const auth = auths.create({ password, passwords, days, now: () => clock.t, log: m => logs.push(m) });
  const cairn = { activities: () => [], trackIds: () => [], places: () => [], climbs: () => [] };
  const server = app.create({ cairn, route: { list: () => [] }, style: {}, wx: {}, fresh: {}, suggest: {}, auth, push, hosts: [NAME], log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(done => server.on('listening', done));
  t.after(() => server.close());
  const ask = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((done, failed) => {
    const req = http.request({ port: server.address().port, host: '127.0.0.1', path, method, headers, agent: false }, res => {
      let text = '';
      res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, headers: res.headers, text, cookie: (res.headers['set-cookie'] || [''])[0] }));
    });
    req.on('error', failed).end(body);
  });
  // as a tunnel program on this computer passes a visitor on
  const outside = (path, { ip = '192.0.2.1', headers, ...more } = {}) =>
    ask(path, { ...more, headers: { Host: NAME, 'Cf-Connecting-Ip': ip, 'X-Forwarded-Proto': 'https', ...headers } });
  const login = (given, { next = '/routes/', ...more } = {}) => outside('/routes/login', {
    ...more, method: 'POST', body: new URLSearchParams({ password: given, next }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const visit = cookie => outside('/routes/api/routes', { headers: { Cookie: cookie } });
  return { clock, logs, ask, outside, login, visit, auth };
}
const pair = r => r.cookie.split(';')[0];

test('without a login: a page goes to the form, the API answers 401, nothing else is served', async t => {
  const { outside } = await setup(t);
  const page = await outside('/routes/?a=1&b=2', { headers: { Accept: 'text/html' } });
  assert.strictEqual(page.status, 302);
  assert.strictEqual(page.headers.location, `/routes/login?next=${encodeURIComponent('/routes/?a=1&b=2')}`);
  for (const path of ['/routes/api/routes', '/routes/api/health', '/ROUTES/API/routes', '/routes/app/../api/routes', '/routes/%61pi/routes', '/routes/state.js', '/routes/login.css/../index.html', '/routes/login.css/', '/']) {
    const r = await outside(path);
    assert.strictEqual(r.status, 401, path);
    assert.strictEqual(r.headers['x-better-route-login'], '1');
  }
  assert.strictEqual((await outside('/routes/api/routes', { headers: { Accept: 'text/html' } })).status, 401);
  assert.strictEqual((await outside('/routes/api/routes', { method: 'POST' })).status, 401);
});

test('the form: no inline style or script, everything escaped, its style sheet open', async t => {
  const { outside, login } = await setup(t);
  const form = await outside(`/routes/login?next=${encodeURIComponent('/routes/?q="><script>x</script>')}`);
  assert.strictEqual(form.status, 200);
  assert.strictEqual(form.headers['cache-control'], 'no-store');
  assert.match(form.headers['content-security-policy'], /form-action 'self'/);
  assert.match(form.text, /noindex/);
  assert.doesNotMatch(form.text, /<script|<style|style=/);
  const css = await outside('/routes/login.css');
  assert.strictEqual(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  const wrong = await login('no', { next: "/routes/?q='\"<b>" });
  assert.strictEqual(wrong.status, 401);
  assert.strictEqual(wrong.headers['cache-control'], 'no-store');
  assert.doesNotMatch(wrong.text, /<b>/);
  assert.strictEqual((await login('x'.repeat(5000))).status, 413);
});

test('signing in: the cookie, the way back, signing out', async t => {
  const { login, outside, visit, logs } = await setup(t);
  const r = await login(PASSWORD, { next: '/routes/?a=1' });
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.location, '/routes/?a=1');
  assert.strictEqual(r.headers['cache-control'], 'no-store');
  assert.match(r.cookie, /^better_route_auth=\d+\.[\w-]+; Path=\/routes\/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure$/);
  assert.strictEqual((await visit(pair(r))).status, 200);
  const page = await outside('/routes/', { headers: { Cookie: pair(r) } });
  assert.strictEqual(page.status, 200);
  assert.match(page.headers['cache-control'], /private/);
  assert.strictEqual(JSON.parse((await outside('/routes/api/config', { headers: { Cookie: pair(r) } })).text).signed_in, true);
  assert.ok(logs.some(m => /192\.0\.2\.1 signed in/.test(m)));
  assert.ok(!logs.join().includes(PASSWORD));

  const out = await outside('/routes/logout');
  assert.strictEqual(out.headers.location, '/routes/login');
  assert.match(out.cookie, /^better_route_auth=; Path=\/routes\/; Max-Age=0/);
  assert.strictEqual((await outside('/routes/logout', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).cookie, '');
});

test('the cookie: ends after its days, is renewed once an hour, and cannot be made up', async t => {
  const { login, visit, clock } = await setup(t, { days: 2 });
  const first = pair(await login(PASSWORD));
  clock.t = T0 + 30 * 60e3;
  assert.strictEqual((await visit(first)).cookie, '');
  clock.t = T0 + DAY;
  const renewed = pair(await visit(first));
  assert.match(renewed, /^better_route_auth=\d/);
  clock.t = T0 + 2 * DAY + 1000;
  assert.strictEqual((await visit(first)).status, 401);
  assert.strictEqual((await visit(renewed)).status, 200);
  clock.t = T0 + 3 * DAY + 1000;
  assert.strictEqual((await visit(renewed)).status, 401);

  clock.t = T0;
  const [exp, sig] = first.split('=')[1].split('.');
  for (const value of [`${Number(exp) + 1}.${sig}`, `${exp}.${sig.slice(0, -1)}`, `${exp}.${'A'.repeat(sig.length)}`, `${exp}.`, exp, '', 'x.y', `1e99.${sig}`]) {
    assert.strictEqual((await visit(`better_route_auth=${value}`)).status, 401, value);
  }
  const other = await setup(t, { password: 'another', days: 2 });  // the password was changed
  assert.strictEqual((await other.visit(first)).status, 401);
});

test('5 wrong passwords from one address block it for 15 minutes, and not another address', async t => {
  const { login, clock, logs } = await setup(t);
  for (let i = 0; i < 5; i++) assert.strictEqual((await login('no')).status, 401);
  assert.strictEqual((await login(PASSWORD)).status, 429);
  assert.strictEqual((await login(PASSWORD, { ip: '192.0.2.2' })).status, 303);
  assert.ok(logs.some(m => /blocked/.test(m)));
  clock.t += 15 * 60e3 + 1;
  assert.strictEqual((await login(PASSWORD)).status, 303);
});

test('20 wrong passwords in a day lock every new login; a login that is there goes on; this computer unlocks', async t => {
  const { login, visit, outside, ask, clock } = await setup(t);
  const mine = pair(await login(PASSWORD));
  for (let i = 0; i < 20; i++) { assert.strictEqual((await login('no', { ip: `192.0.2.${10 + i}` })).status, 401); clock.t += 60e3; }
  clock.t += 60 * 60e3;
  assert.strictEqual((await login(PASSWORD, { ip: '192.0.2.99' })).status, 429);
  assert.strictEqual((await visit(mine)).status, 200);

  const unlock = { method: 'POST' };
  assert.strictEqual((await outside('/routes/login/unlock', unlock)).status, 401);
  assert.strictEqual((await outside('/routes/login/unlock', { ...unlock, headers: { Cookie: mine } })).status, 404);
  assert.strictEqual((await ask('/routes/login/unlock', { ...unlock, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual((await login(PASSWORD, { ip: '192.0.2.99' })).status, 429);
  assert.strictEqual((await ask('/routes/login/unlock', unlock)).status, 200);
  assert.strictEqual((await login(PASSWORD, { ip: '192.0.2.99' })).status, 303);
});

test('the lock of a day ends by itself', async t => {
  const { login, clock } = await setup(t);
  for (let i = 0; i < 20; i++) await login('no', { ip: `192.0.2.${10 + i}` });
  clock.t += DAY - 1000;
  assert.strictEqual((await login(PASSWORD)).status, 429);
  clock.t += 2000;
  assert.strictEqual((await login(PASSWORD)).status, 303);
});

test('only a direct request from this computer needs no password', async t => {
  const { ask } = await setup(t), status = async headers => (await ask('/routes/api/routes', { headers })).status;
  assert.strictEqual(await status({}), 200);
  assert.strictEqual(await status({ Host: 'localhost:2275' }), 200);
  for (const [name, value] of [['Cf-Connecting-Ip', '127.0.0.1'], ['X-Forwarded-For', '127.0.0.1'], ['Forwarded', 'for=127.0.0.1'], ['X-Forwarded-Proto', 'http'], ['X-Real-Ip', '::1'], ['Via', '1.1 x'], ['X-Forwarded-For', '']]) {
    assert.strictEqual(await status({ [name]: value }), 401, name);
  }
  assert.strictEqual(await status({ Host: NAME }), 401);  // a tunnel that adds no header still asks for its own name
  assert.strictEqual((await ask('/routes/login')).headers.location, '/routes/');
  for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.ok(auths.loopback(a), a);
  for (const a of ['', undefined, '0.0.0.0', '::', '192.0.2.1', '::ffff:192.0.2.1', '127.example.com']) assert.ok(!auths.loopback(a), a);
});

test('two passwords: both sign in, and taking one away ends only its logins, renewed ones too', async t => {
  const one = 'first example', two = 'second example', both = await setup(t, { password: one, passwords: [two, '', 7, one] });
  const a = pair(await both.login(one)), b = pair(await both.login(two));
  assert.ok(a && b && a !== b);
  both.clock.t += DAY;
  const a2 = pair(await both.visit(a)), b2 = pair(await both.visit(b));
  assert.ok(a2 && b2 && a2 !== a && b2 !== b);
  const left = await setup(t, { password: null, passwords: [two] });
  for (const c of [a, a2]) assert.strictEqual((await left.visit(c)).status, 401);
  for (const c of [b, b2]) assert.strictEqual((await left.visit(c)).status, 200);
  // the limits are shared: wrong tries count once, whichever was meant
  for (let i = 0; i < 5; i++) await both.login('no');
  for (const p of [one, two]) assert.strictEqual((await both.login(p)).status, 429);
});

test('without a usable password only this computer is answered', async t => {
  const { ask, outside, login } = await setup(t, { password: '', passwords: ['', 1234, null, {}] });
  assert.strictEqual((await ask('/routes/api/routes')).status, 200);
  for (const path of ['/routes/', '/routes/login', '/routes/api/routes']) assert.strictEqual((await outside(path)).status, 403);
  for (const given of ['', '1234', 'null', 'undefined']) assert.strictEqual((await login(given)).status, 403);
  assert.deepStrictEqual(auths.usable('a', ['b', 'a', '', 1]), ['a', 'b']);
  assert.deepStrictEqual(auths.usable(undefined, undefined), []);
  for (const days of [0, -1, NaN, '30', Infinity]) assert.throws(() => auths.create({ days }), /login_days/);
  assert.strictEqual(auths.create().on, false);
});

test('after the login only to a path inside /routes/', () => {
  for (const good of ['/routes/', '/routes/?a=1&b=2', '/routes/index.html#x']) assert.strictEqual(auths.safeNext(good), good);
  for (const bad of [undefined, ['/routes/'], '', '/', '/other', '/routesx/', '//evil.example', '//evil.example/routes/', '/\\evil.example', 'https://evil.example/routes/',
    'javascript:alert(1)', '/routes/../other', '/routes/%2e%2e/other', '/routes/..//evil.example', '/routes/\\..\\..\\evil', '/routes/login', '/routes/logout', '/routes/login/unlock', `/routes/${'x'.repeat(2000)}`]) {
    assert.strictEqual(auths.safeNext(bad), '/routes/', String(bad));
  }
  assert.doesNotMatch(auths.safeNext('/routes/\r\nSet-Cookie: x'), /[\r\n]/);
});

test('a signed-in request says which password it has and until when; this computer has no login', async t => {
  const added = [], push = { key: () => 'KEY', count: () => added.length, add: (s, login) => added.push(login), remove: () => true, send: async () => ({}) };
  const { login, outside, ask, auth, clock } = await setup(t, { passwords: ['second one'], days: 30, push });
  const turnOn = (how, cookie) => how('/routes/api/push', { method: 'POST', body: '{"subscription":{}}', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) } });
  const first = pair(await login(PASSWORD)), second = pair(await login('second one'));
  assert.strictEqual((await turnOn(outside)).status, 401);
  assert.strictEqual((await turnOn(outside, first)).status, 200);
  clock.t += DAY;
  assert.strictEqual((await turnOn(outside, second)).status, 200);
  assert.strictEqual((await turnOn(ask)).status, 200);
  const [a, b, here] = added;
  assert.match(a.by, /^[\w-]{16}$/);
  assert.notStrictEqual(a.by, b.by);
  assert.deepStrictEqual([a.until, b.until], [T0 + 30 * DAY, T0 + 31 * DAY]);
  assert.strictEqual(here, undefined);
  assert.ok(!JSON.stringify(added).includes('sesame'));
  assert.ok(auth.knows(a.by) && auth.knows(b.by) && !auth.knows('nobody'));
  // the same password gives the same name after a restart; one taken away is not known
  const later = auths.create({ password: 'second one' });
  assert.deepStrictEqual([later.knows(a.by), later.knows(b.by)], [false, true]);
});
