'use strict';
// Notifications to a phone or a browser by Web Push, the sending side (public/sw.js shows them, public/notify.js turns
// them on). create({ dataDir, contact, known, fetch, now, log }) returns { key, add, remove, count, send, recent }. contact is
// how a push service can reach whoever runs this: an https or mailto address.
//
// The server says who it is with its own key pair (VAPID, RFC 8292), made on first use and kept in
// <dataDir>/push/vapid.json: a browser's subscription holds only for that key, so losing it means turning notifications
// on again. Each message is encrypted for the one device (RFC 8291, the aes128gcm coding of RFC 8188), so the push
// service cannot read it. The devices are kept in <dataDir>/push/devices.json, at most MAX_DEVICES. The server POSTs to
// whatever is stored there, so only an address of a push service that browsers use is ever stored or asked.
//
// A device gets messages only as long as it is signed in. add() takes the login it was turned on with (auth.js's
// req.login: { by, until }), and the page sends it again on every visit, which moves `until` on as a visit renews the
// login itself. Once `until` has passed, or the password is no longer one (known(by) is false), the device is taken
// off the list the next time the list is used. A device added from this computer has no login and stays.
//
// Every send leaves a trace, so that a message that did not arrive can be followed up: a line in the log with the time,
// the tag and the counts, and the same for the last MAX_SENT sends in <dataDir>/push/sent.json, which recent() gives.
// Never the words of a message, an address or a key.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CURVE = 'prime256v1';  // P-256
const MAX_DEVICES = 10, MAX_ENDPOINT = 2000, MAX_SENT = 20;
const MAX_TITLE = 80, MAX_BODY = 300, MAX_URL = 500, MAX_TAG = 64, TOPIC_LENGTH = 32;
const RECORD_SIZE = 4096;
const MAX_PLAIN = 3993;  // what fits in a message body of 4096 bytes, the header and the check included
const JWT_SECONDS = 12 * 3600, TTL_SECONDS = 43200, TIMEOUT_MS = 10e3;
const HOSTS = ['web.push.apple.com', 'fcm.googleapis.com', 'jmt17.google.com', 'updates.push.services.mozilla.com'];
const UNDER = ['.web.push.apple.com', '.updates.push.services.mozilla.com', '.notify.windows.com'];

const b64 = buf => Buffer.from(buf).toString('base64url');
const unb64 = text => (typeof text === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(text) ? Buffer.from(text, 'base64url') : Buffer.alloc(0));
const bad = message => Object.assign(new Error(message), { status: 400 });
const hkdf = (secret, salt, info, length) => Buffer.from(crypto.hkdfSync('sha256', secret, salt, info, length));

// The body of one push message: payload (text or bytes) for the device that has p256dh and auth (base64url). salt and
// localKey (the sender's private key) are random for every message; only a test gives them
function encrypt(payload, { p256dh, auth }, { salt = crypto.randomBytes(16), localKey } = {}) {
  const plain = Buffer.from(payload);
  if (plain.length > MAX_PLAIN) throw new Error('the message is too long to push');
  const theirs = unb64(p256dh), sender = crypto.createECDH(CURVE);
  if (localKey) sender.setPrivateKey(Buffer.from(localKey)); else sender.generateKeys();
  const ours = sender.getPublicKey();
  const shared = hkdf(sender.computeSecret(theirs), unb64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(shared, salt, 'Content-Encoding: aes128gcm\0', 16),
    hkdf(shared, salt, 'Content-Encoding: nonce\0', 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  // one record: the text, then 2 to say it is the last
  return Buffer.concat([salt, size, Buffer.from([ours.length]), ours,
    cipher.update(Buffer.concat([plain, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}

// a subscription as it is stored, or an error with status 400
function subscriptionOf(given) {
  const { endpoint, keys } = given || {};
  let u = null;
  try { if (typeof endpoint === 'string' && endpoint.length <= MAX_ENDPOINT) u = new URL(endpoint); } catch (_) { /* said below */ }
  if (!u || u.protocol !== 'https:' || u.username || u.password || u.port || !(HOSTS.includes(u.hostname) || UNDER.some(end => u.hostname.endsWith(end)))) {
    throw bad('not an address of a push service');
  }
  const point = unb64(keys && keys.p256dh), auth = unb64(keys && keys.auth);
  if (point.length !== 65 || point[0] !== 4 || auth.length !== 16) throw bad('the keys of the subscription are not right');
  try { crypto.ECDH.convertKey(point, CURVE); } catch (_) { throw bad('the keys of the subscription are not right'); }
  return { endpoint: u.href, keys: { p256dh: b64(point), auth: b64(auth) } };
}

// the login of a device as it is stored: { by, until }, or {} for none (or one that cannot be read)
function loginOf(given) {
  const { by, until } = given || {};
  return typeof by === 'string' && /^[\w-]{1,40}$/.test(by) && Number.isFinite(until) ? { by, until } : {};
}

// text cut to a number of characters, never through one
const cut = (text, most) => {
  const chars = Array.from(String(text ?? ''));
  return chars.length > most ? `${chars.slice(0, most - 1).join('')}…` : chars.join('');
};

function create({ dataDir, contact, known = () => true, fetch = globalThis.fetch, now = () => Date.now(), log = console.log } = {}) {
  if (!/^(https:\/\/|mailto:)[^\s]+$/.test(String(contact))) throw new Error('contact must be an https or mailto address');
  const dir = path.join(dataDir, 'push'), vapidFile = path.join(dir, 'vapid.json'), devicesFile = path.join(dir, 'devices.json');
  const sentFile = path.join(dir, 'sent.json');
  let pair = null;  // { publicKey (base64url), privateKey (a KeyObject) }

  const readJSON = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  };
  function writeJSON(file, data) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.rmSync(tmp, { force: true });  // one left behind would keep its own mode
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  // a file that is there but cannot be read is an error: a new key would silently end every subscription
  function vapid() {
    if (pair) return pair;
    let kept = readJSON(vapidFile);
    if (!kept) {
      const jwk = crypto.generateKeyPairSync('ec', { namedCurve: CURVE }).privateKey.export({ format: 'jwk' });
      kept = { publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])), privateKey: jwk };
      writeJSON(vapidFile, kept);
    }
    pair = { publicKey: kept.publicKey, privateKey: crypto.createPrivateKey({ key: kept.privateKey, format: 'jwk' }) };
    return pair;
  }

  // the stored devices, the oldest first; checked again, as they are what gets asked. One whose login has ended is
  // taken off the list here
  function devices() {
    let list;
    try { list = readJSON(devicesFile) || []; } catch (e) { log(`[push] the devices cannot be read: ${e.code || e.name}`); return []; }
    const all = (Array.isArray(list) ? list : []).flatMap(d => { try { return [{ ...subscriptionOf(d), ...loginOf(d) }]; } catch (_) { return []; } });
    const signedIn = all.filter(d => d.by === undefined || (d.until > now() && known(d.by)));
    if (signedIn.length < all.length) {
      log(`[push] ${all.length - signedIn.length} device(s) taken off: the login ended`);
      try { writeJSON(devicesFile, signedIn); } catch (e) { log(`[push] the devices cannot be written: ${e.code || e.name}`); }
    }
    return signedIn;
  }

  // login: req.login of the request that turns it on, nothing from this computer
  function add(subscription, login) {
    const device = { ...subscriptionOf(subscription), ...loginOf(login) };
    writeJSON(devicesFile, [...devices().filter(d => d.endpoint !== device.endpoint), device].slice(-MAX_DEVICES));
  }

  function remove(endpoint) {
    let wanted;
    try { wanted = new URL(endpoint).href; } catch (_) { return false; }
    const list = devices(), left = list.filter(d => d.endpoint !== wanted);
    if (left.length === list.length) return false;
    writeJSON(devicesFile, left);
    return true;
  }

  function authorization(endpoint) {
    const { publicKey, privateKey } = vapid();
    const part = o => b64(JSON.stringify(o));
    const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + JWT_SECONDS, sub: contact })}`;
    const signature = crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${text}.${b64(signature)}, k=${publicKey}`;
  }

  async function one(device, payload, topic) {
    const host = new URL(device.endpoint).hostname;
    try {
      const res = await fetch(device.endpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: authorization(device.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
          TTL: String(TTL_SECONDS), Urgency: 'normal', ...(topic ? { Topic: topic } : {})
        },
        body: encrypt(payload, device.keys)
      });
      if (res.body) res.body.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) return 'sent';
      if (res.status === 404 || res.status === 410) return 'gone';
      log(`[push] ${host} refused a message: ${res.status}`);
    } catch (e) {
      log(`[push] ${host} could not be sent to: ${(e.cause && e.cause.code) || e.name}`);  // the message may quote the address
    }
    return 'failed';
  }

  // the last sends, the oldest first; none when there is no record or it cannot be read
  function recent() {
    try {
      const list = readJSON(sentFile);
      return Array.isArray(list) ? list.filter(s => s && Number.isFinite(s.at)) : [];
    } catch (_) { return []; }
  }

  // one send into the log and the record; the message goes out whether or not this works
  function trace(tag, { sent, gone, failed }) {
    try {
      const at = now();
      const counts = sent + gone + failed ? `sent ${sent}, gone ${gone}, failed ${failed}` : 'no device to send to';
      log(`[push] ${new Date(at).toISOString()} ${tag || 'message'}: ${counts}`);
      writeJSON(sentFile, [...recent(), { at, tag, sent, gone, failed }].slice(-MAX_SENT));
    } catch (e) { log(`[push] the record of sends cannot be written: ${e.code || e.name}`); }
  }

  async function send(message) {
    const result = { sent: 0, gone: 0, failed: 0 };
    try {
      const { title, body, url, tag } = message || {};
      const payload = JSON.stringify({
        title: cut(title, MAX_TITLE), body: cut(body, MAX_BODY),
        url: typeof url === 'string' && url.length <= MAX_URL ? url : '', tag: cut(tag, MAX_TAG)
      });
      // the same tag, the same topic: the push service replaces a message not yet delivered
      const topic = tag ? b64(crypto.createHash('sha256').update(String(tag)).digest()).slice(0, TOPIC_LENGTH) : '';
      const list = devices(), outcomes = await Promise.all(list.map(d => one(d, payload, topic)));
      outcomes.forEach((outcome, i) => {
        result[outcome]++;
        if (outcome === 'gone') remove(list[i].endpoint);
      });
    } catch (e) { log(`[push] sending failed: ${e.code || e.name}`); }
    trace(cut((message || {}).tag, MAX_TAG), result);
    return result;
  }

  return { key: () => vapid().publicKey, add, remove, count: () => devices().length, send, recent };
}

module.exports = { create, encrypt, subscriptionOf, MAX_DEVICES };
