'use strict';
// Web Push (push.js) with no network: the worked example of RFC 8291, who the server says it is, which addresses it will
// ever ask, what is stored and what is sent; and the worker's side of it (public/sw.js) with a fake browser.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const pushes = require('../push');

const CONTACT = 'https://planner.example/';
const unb64 = text => Buffer.from(text, 'base64url');

// RFC 8291, section 5 and appendix A (https://www.rfc-editor.org/rfc/rfc8291.txt)
const RFC = {
  plain: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
};

// a receiver as a browser makes one, and what it reads of a body
function receiver() {
  const key = crypto.createECDH('prime256v1'), auth = crypto.randomBytes(16);
  key.generateKeys();
  return { key, auth, keys: { p256dh: key.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
}
function decrypt(body, { key, auth }) {
  const salt = body.subarray(0, 16), idlen = body[20], theirs = body.subarray(21, 21 + idlen), rest = body.subarray(21 + idlen);
  const hkdf = (secret, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', secret, s, info, n));
  const ikm = hkdf(key.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), key.getPublicKey(), theirs]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
  d.setAuthTag(rest.subarray(-16));
  const padded = Buffer.concat([d.update(rest.subarray(0, -16)), d.final()]);
  assert.strictEqual(padded[padded.length - 1], 2);
  return padded.subarray(0, -1);
}

const device = (endpoint = 'https://web.push.apple.com/abc') => ({ endpoint, keys: receiver().keys });

function setup(t, answer = () => 201) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-push-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const asked = [], logs = [], clock = { at: 1_800_000_000_000 };
  const fetch = async (url, options) => {
    asked.push({ url, ...options });
    const status = answer(url);
    if (status instanceof Error) throw status;
    return new Response(null, { status });
  };
  const push = pushes.create({ dataDir, contact: CONTACT, fetch, now: () => clock.at, log: line => logs.push(line) });
  const file = name => path.join(dataDir, 'push', name);
  return { push, dataDir, asked, logs, clock, file };
}

test('encryption: the worked example of RFC 8291', () => {
  const body = pushes.encrypt(unb64(RFC.plain), { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: unb64(RFC.salt), localKey: unb64(RFC.asPrivate) });
  assert.strictEqual(body.toString('base64url'), RFC.body);
  assert.strictEqual(body.subarray(21, 86).toString('base64url'), RFC.asPublic);
  const key = crypto.createECDH('prime256v1');
  key.setPrivateKey(unb64(RFC.uaPrivate));
  assert.deepStrictEqual(decrypt(body, { key, auth: unb64(RFC.auth) }), unb64(RFC.plain));
});

test('encryption: read back by the receiver, new every time, and no longer than a push may be', () => {
  const to = receiver();
  const one = pushes.encrypt('Tomorrow: Zürich', to.keys), two = pushes.encrypt('Tomorrow: Zürich', to.keys);
  assert.strictEqual(decrypt(one, to).toString(), 'Tomorrow: Zürich');
  assert.notStrictEqual(one.subarray(0, 86).toString('hex'), two.subarray(0, 86).toString('hex'));
  assert.strictEqual(pushes.encrypt(Buffer.alloc(3993), to.keys).length, 4096);
  assert.throws(() => pushes.encrypt(Buffer.alloc(3994), to.keys), /too long/);
});

test('the key pair: made once, kept for its owner only; the contact is an address', t => {
  const { push, dataDir, file } = setup(t);
  const key = push.key();
  assert.strictEqual(unb64(key).length, 65);
  assert.strictEqual(unb64(key)[0], 4);
  assert.strictEqual(pushes.create({ dataDir, contact: 'mailto:someone@planner.example' }).key(), key);
  assert.strictEqual(fs.statSync(file('vapid.json')).mode & 0o777, 0o600);
  for (const contact of [undefined, '', 'http://planner.example/', 'someone@planner.example']) assert.throws(() => pushes.create({ dataDir, contact }), /contact/);
  fs.writeFileSync(file('vapid.json'), 'cut off');
  assert.throws(() => pushes.create({ dataDir, contact: CONTACT }).key());  // not silently replaced
});

test('only the push services of browsers are stored', t => {
  const { push, file } = setup(t);
  const refused = ['http://web.push.apple.com/a', 'https://user:pass@web.push.apple.com/a', 'https://user@web.push.apple.com/a', 'https://web.push.apple.com:8443/a',
    'https://example.com/a', 'https://127.0.0.1/a', 'https://web.push.apple.com.evil.example/a', 'https://evilweb.push.apple.com/a', 'https://xfcm.googleapis.com/a',
    'https://a.fcm.googleapis.com/a', 'https://notify.windows.com/a', 'https://evil.example/web.push.apple.com', 'https://evil.example#.notify.windows.com',
    'https://evil.example\\@web.push.apple.com/a', `https://web.push.apple.com/${'x'.repeat(3000)}`, 'not an address', undefined];
  for (const endpoint of refused) assert.throws(() => push.add({ endpoint, keys: receiver().keys }), e => e.status === 400, String(endpoint));
  assert.strictEqual(push.count(), 0);
  assert.ok(!fs.existsSync(file('devices.json')));
  const taken = ['https://web.push.apple.com/a', 'https://api.web.push.apple.com/a', 'https://fcm.googleapis.com/fcm/send/a',
    'https://updates.push.services.mozilla.com/wpush/v2/a', 'https://eu.updates.push.services.mozilla.com/a', 'https://wns2-par02p.notify.windows.com/w/?token=a'];
  for (const endpoint of taken) push.add(device(endpoint));
  assert.strictEqual(push.count(), taken.length);
});

test('the keys of a subscription have their lengths', t => {
  const { push } = setup(t), good = receiver().keys, endpoint = 'https://web.push.apple.com/a';
  const point = unb64(good.p256dh), made = buf => buf.toString('base64url');
  for (const keys of [undefined, {}, { ...good, auth: made(Buffer.alloc(15)) }, { ...good, auth: made(Buffer.alloc(17)) }, { ...good, auth: 'not base64 !' },
    { ...good, p256dh: made(point.subarray(0, 64)) }, { ...good, p256dh: made(Buffer.concat([Buffer.from([2]), point.subarray(1)])) },
    { ...good, p256dh: made(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])) }]) {
    assert.throws(() => push.add({ endpoint, keys }), e => e.status === 400);
  }
  assert.throws(() => push.add(), e => e.status === 400);
});

test('devices: the same one again replaces it, ten at most, removed by address', t => {
  const { push, dataDir, file } = setup(t);
  const at = i => `https://web.push.apple.com/${i}`;
  const stored = () => JSON.parse(fs.readFileSync(file('devices.json'), 'utf8'));
  for (let i = 0; i < 10; i++) push.add(device(at(i)));
  const again = device(at(0));
  push.add(again);
  assert.strictEqual(push.count(), 10);
  assert.deepStrictEqual(stored()[9], { endpoint: at(0), keys: again.keys });
  push.add(device(at(10)));
  assert.deepStrictEqual(stored().map(d => d.endpoint), [2, 3, 4, 5, 6, 7, 8, 9, 0, 10].map(at));
  assert.strictEqual(push.remove(at(10)), true);
  assert.strictEqual(push.remove(at(10)), false);
  assert.strictEqual(push.remove('nonsense'), false);
  assert.strictEqual(pushes.create({ dataDir, contact: CONTACT }).count(), 9);
  assert.strictEqual(fs.statSync(file('devices.json')).mode & 0o777, 0o600);
  fs.writeFileSync(file('devices.json'), JSON.stringify([{ endpoint: 'https://elsewhere.example/a', keys: receiver().keys }]));
  assert.strictEqual(push.count(), 0);  // checked again when read
});

test('send: the headers, the body, and who the server says it is', async t => {
  const { push, asked, clock } = setup(t);
  const to = receiver(), endpoint = 'https://web.push.apple.com/secret-part';
  push.add({ endpoint, keys: to.keys });
  const message = { title: 'T'.repeat(200), body: '🚲'.repeat(500), url: './#tomorrow', tag: 'briefing 2026-12-24' };
  assert.deepStrictEqual(await push.send(message), { sent: 1, gone: 0, failed: 0 });
  const { url, method, redirect, headers, body, signal } = asked[0];
  assert.deepStrictEqual([url, method, redirect], [endpoint, 'POST', 'manual']);
  assert.ok(signal instanceof AbortSignal);
  const { Authorization, Topic, ...rest } = headers;
  assert.deepStrictEqual(rest, { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '43200', Urgency: 'normal' });
  assert.match(Topic, /^[A-Za-z0-9_-]{32}$/);
  const got = JSON.parse(decrypt(body, to));
  assert.deepStrictEqual([Array.from(got.title).length, Array.from(got.body).length, got.url, got.tag], [80, 300, message.url, message.tag]);
  assert.ok(got.body.endsWith('🚲…'));

  const [, jwt, k] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(Authorization);
  assert.strictEqual(k, push.key());
  const [head, claims, signature] = jwt.split('.');
  assert.deepStrictEqual(JSON.parse(unb64(head)), { typ: 'JWT', alg: 'ES256' });
  assert.deepStrictEqual(JSON.parse(unb64(claims)), { aud: 'https://web.push.apple.com', exp: clock.at / 1000 + 12 * 3600, sub: CONTACT });
  const point = unb64(k);
  const pub = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  assert.strictEqual(unb64(signature).length, 64);
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: pub, dsaEncoding: 'ieee-p1363' }, unb64(signature)));

  await push.send(message);
  await push.send({ ...message, tag: 'another' });
  await push.send({ title: 'no tag' });
  assert.strictEqual(asked[1].headers.Topic, Topic);
  assert.notStrictEqual(asked[2].headers.Topic, Topic);
  assert.ok(!('Topic' in asked[3].headers));
});

test('send: gone devices are removed, other failures counted and logged by host only; it never throws', async t => {
  const statuses = { ok: 201, gone: 410, missing: 404, busy: 500, moved: 307 };
  const fails = Object.assign(new TypeError('fetch failed for https://fcm.googleapis.com/down'), { cause: { code: 'ECONNRESET' } });
  const { push, logs, dataDir } = setup(t, url => (url.endsWith('/down') ? fails : statuses[url.split('/').pop()]));
  assert.deepStrictEqual(await push.send({ title: 'x' }), { sent: 0, gone: 0, failed: 0 });
  for (const name of [...Object.keys(statuses), 'down']) push.add(device(`https://fcm.googleapis.com/${name}`));
  assert.deepStrictEqual(await push.send({ title: 'private words', body: 'b' }), { sent: 1, gone: 2, failed: 3 });
  assert.strictEqual(push.count(), 4);
  assert.strictEqual(logs.filter(l => !/T[\d:.]+Z /.test(l)).length, 3);  // beside the line of each send
  assert.match(logs.join('\n'), /fcm\.googleapis\.com.*500/);
  assert.match(logs.join('\n'), /ECONNRESET/);
  assert.doesNotMatch(logs.join('\n'), /\/(busy|moved|down)|private words/);
  fs.writeFileSync(path.join(dataDir, 'push', 'vapid.json'), 'cut off');
  const fresh = pushes.create({ dataDir, contact: CONTACT, fetch: async () => { throw new Error('not asked'); }, log: () => {} });
  assert.deepStrictEqual(await fresh.send({ title: 'x' }), { sent: 0, gone: 0, failed: 4 });
  assert.deepStrictEqual(await fresh.send(), { sent: 0, gone: 0, failed: 4 });
});

test('send: a line in the log every time, and the last 20 in sent.json', async t => {
  const { push, logs, clock, file } = setup(t);
  assert.deepStrictEqual(push.recent(), []);
  await push.send({ title: 'private words', body: 'more of them', tag: 'briefing' });
  push.add(device('https://web.push.apple.com/secret-part'));
  clock.at += 1000;
  await push.send({ title: 'private words' });
  const iso = at => new Date(at).toISOString();
  assert.deepStrictEqual(logs, [`[push] ${iso(clock.at - 1000)} briefing: no device to send to`, `[push] ${iso(clock.at)} message: sent 1, gone 0, failed 0`]);
  assert.deepStrictEqual(push.recent(), [{ at: clock.at - 1000, tag: 'briefing', sent: 0, gone: 0, failed: 0 }, { at: clock.at, tag: '', sent: 1, gone: 0, failed: 0 }]);
  assert.strictEqual(fs.statSync(file('sent.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(file('sent.json'), 'utf8'), /private|secret/);
  for (let i = 1; i <= 25; i++) { clock.at += 1; await push.send({ title: 'x', tag: `n${i}` }); }
  assert.deepStrictEqual(push.recent().map(s => s.tag), Array.from({ length: 20 }, (_, i) => `n${i + 6}`));
  fs.writeFileSync(file('sent.json'), 'cut off');
  assert.deepStrictEqual(push.recent(), []);
});

test('send: answers even when the record cannot be written', async t => {
  const { push, logs, file } = setup(t);
  push.add(device());
  fs.mkdirSync(file('sent.json'), { recursive: true });  // a folder where the file goes
  assert.deepStrictEqual(await push.send({ title: 'x' }), { sent: 1, gone: 0, failed: 0 });
  assert.deepStrictEqual(push.recent(), []);
  assert.ok(logs.some(l => /record of sends cannot be written/.test(l)));
});

// --- the worker ---

const ROOT = 'https://planner.example/routes/';

function worker({ pages = [], subscription = null } = {}) {
  const on = {}, shown = [], opened = [], done = [];
  const context = {
    URL, Headers, Response, Date, Promise, Number, Set, JSON, setTimeout: (f, ms) => setTimeout(f, ms / 1000),
    caches: { open: async () => ({}), delete: async () => true },
    fetch: async (url, options = {}) => { done.push(`${options.method || 'GET'} ${url.url || url} ${options.body || ''}`.trim()); return new Response('ok'); },
    self: {
      location: { href: `${ROOT}sw.js` }, addEventListener: (type, f) => { on[type] = f; }, skipWaiting: () => {},
      registration: {
        showNotification: async (title, options) => shown.push({ title, ...options }),
        pushManager: { getSubscription: async () => subscription && { endpoint: subscription, unsubscribe: async () => done.push('unsubscribed') } }
      },
      clients: { claim: async () => {}, matchAll: async () => pages, openWindow: async url => opened.push(url) }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8'), context);
  async function fire(type, event) {
    let waiting;
    on[type]({ ...event, waitUntil: p => { waiting = p; }, respondWith: p => { waiting = p; } });
    await waiting;
  }
  return { fire, shown, opened, done };
}

test('worker: every push shows a notification, with or without words', async () => {
  const w = worker(), data = o => ({ json: () => o });
  await w.fire('push', { data: data({ title: 'Tomorrow', body: 'start 08:30', url: './#tomorrow', tag: 'briefing' }) });
  await w.fire('push', { data: null });
  await w.fire('push', { data: { json: () => { throw new SyntaxError('not JSON'); } } });
  await w.fire('push', { data: data({ title: 5 }) });
  const [full, ...plain] = JSON.parse(JSON.stringify(w.shown));
  assert.deepStrictEqual(full, { title: 'Tomorrow', body: 'start 08:30', icon: 'icon-180.png', data: { url: './#tomorrow' }, tag: 'briefing', renotify: true });
  assert.strictEqual(plain.length, 3);
  for (const n of plain) assert.ok(n.title === 'better-route' && n.body && !('tag' in n));
});

test('worker: the open page is told of a push, after the notification; a failure to tell does not stop it', async () => {
  const told = [];
  let w = null;
  const page = url => ({ url, postMessage: m => told.push([url, w.shown.length, JSON.parse(JSON.stringify(m))]) });
  w = worker({ pages: [page(`${ROOT}login`), page('https://planner.example/other/'), page(`${ROOT}#week`)] });
  await w.fire('push', { data: { json: () => ({ title: 'Tomorrow', body: 'start 08:30', url: './#tomorrow', tag: 'briefing' }) } });
  const [[url, shownBefore, { pushed: { at, ...pushed } }]] = told;
  assert.deepStrictEqual([told.length, url, shownBefore], [1, `${ROOT}#week`, 1]);
  assert.deepStrictEqual(pushed, { title: 'Tomorrow', body: 'start 08:30', url: './#tomorrow', tag: 'briefing' });
  assert.ok(Math.abs(Date.now() - at) < 60e3);
  const broken = worker({ pages: [{ url: ROOT, postMessage: () => { throw new Error('gone'); } }] });
  await broken.fire('push', { data: null });
  assert.strictEqual(broken.shown.length, 1);
});

test('worker: a tap brings the open page forward, else opens one inside its own scope', async () => {
  const tap = url => { const n = { data: { url }, closed: false, close() { n.closed = true; } }; return n; };
  const said = [], page = { url: `${ROOT}?a=1`, focus: async () => said.push('focus'), postMessage: m => said.push(m.show) };
  const open = worker({ pages: [{ url: `${ROOT}login` }, page] }), first = tap('./#tomorrow');
  await open.fire('notificationclick', { notification: first });
  assert.ok(first.closed);
  assert.deepStrictEqual([said, open.opened], [['focus', 'tomorrow'], []]);

  const none = worker({ pages: [{ url: 'https://planner.example/other/' }] });
  for (const url of ['./#tomorrow', '', 'https://evil.example/', '//evil.example/routes/', '../cairn/', `${ROOT}#tomorrow`]) {
    await none.fire('notificationclick', { notification: tap(url) });
  }
  assert.deepStrictEqual(none.opened, [`${ROOT}#tomorrow`, ROOT, ROOT, ROOT, ROOT, `${ROOT}#tomorrow`]);
});

test('worker: signing out tells the server and ends the subscription', async () => {
  const endpoint = 'https://web.push.apple.com/a';
  const out = { request: { method: 'GET', mode: 'navigate', url: `${ROOT}logout` } };
  const w = worker({ subscription: endpoint });
  await w.fire('fetch', out);
  assert.deepStrictEqual(w.done, [`DELETE ${ROOT}api/push ${JSON.stringify({ endpoint })}`, 'unsubscribed', `GET ${ROOT}logout`]);
  const off = worker();
  await off.fire('fetch', out);
  assert.deepStrictEqual(off.done, [`GET ${ROOT}logout`]);
});

test('a device gets messages as long as its login lasts; one of this computer always', async t => {
  const { dataDir, asked, logs, clock, file } = setup(t);
  const gone = new Set(), at = name => `https://web.push.apple.com/${name}`, DAY = 86400e3;
  const fetch = async (url, options) => { asked.push({ url, ...options }); return new Response(null, { status: 201 }); };
  const push = pushes.create({ dataDir, contact: CONTACT, known: by => !gone.has(by), fetch, now: () => clock.at, log: line => logs.push(line) });
  const stored = () => JSON.parse(fs.readFileSync(file('devices.json'), 'utf8'));
  push.add(device(at('here')));
  push.add(device(at('phone')), { by: 'one', until: clock.at + 30 * DAY });
  push.add(device(at('tablet')), { by: 'two', until: clock.at + 10 * DAY, more: 'dropped' });
  push.add(device(at('odd')), { by: 'not a name!', until: 'never' });  // a login that cannot be read: none
  assert.deepStrictEqual(Object.keys(stored()[1]), ['endpoint', 'keys', 'by', 'until']);
  assert.deepStrictEqual(Object.keys(stored()[2]), ['endpoint', 'keys', 'by', 'until']);
  assert.deepStrictEqual(await push.send({ title: 'a' }), { sent: 4, gone: 0, failed: 0 });

  // a visit sends the device again: its login lasts longer
  clock.at += 9 * DAY;
  push.add({ endpoint: at('tablet'), keys: stored()[2].keys }, { by: 'two', until: clock.at + 30 * DAY });
  clock.at += 2 * DAY;
  assert.strictEqual(push.count(), 4);

  // the login runs out
  clock.at += 20 * DAY;
  asked.length = 0;
  assert.deepStrictEqual(await push.send({ title: 'b' }), { sent: 3, gone: 0, failed: 0 });
  assert.deepStrictEqual(asked.map(a => a.url).sort(), [at('here'), at('odd'), at('tablet')]);
  assert.deepStrictEqual(stored().map(d => d.endpoint).sort(), [at('here'), at('odd'), at('tablet')]);
  assert.ok(logs.some(l => /1 device\(s\) taken off: the login ended/.test(l)));
  assert.strictEqual(fs.statSync(file('devices.json')).mode & 0o777, 0o600);

  // the password is taken away
  gone.add('two');
  assert.strictEqual(push.count(), 2);
  assert.deepStrictEqual(stored().map(d => d.endpoint).sort(), [at('here'), at('odd')]);
});
