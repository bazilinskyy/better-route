'use strict';
// The password for better-route when it is reached from another machine (an HTTPS tunnel, the local network): the
// "password" and "passwords" (a list) of the untracked file secret; any of them signs in. create({ password, passwords,
// days, now, log }) returns { on, middleware }; the middleware stands before everything else, and lets nothing through
// that it does not know.
//
// This computer itself needs no password. A request counts as from here only when its socket address is loopback, it
// asks for a loopback host name and it carries no header that a proxy adds: a tunnel program on this computer connects
// from 127.0.0.1 too, and must not skip the password. Without a password only this computer is answered at all.
//
// One login is a signed cookie; it lasts `days` after the last visit (renewed at most once an hour) and ends when the
// password it was made with is taken away (its signing key comes from that one; the others' logins go on). 5 wrong passwords from one address, or 30 in all, within 15 minutes
// block for 15 minutes; 20 wrong in all within a day lock every login from elsewhere until they are a day old, the app
// restarts, or this computer asks `curl -X POST http://127.0.0.1:PORT/routes/login/unlock` (a short password would
// otherwise fall to guessing in days). Who is signed in stays signed in. Nothing here is stored on disk. A signed-in
// request carries req.login = { by, until }: a name for its password that tells nothing about it, and when the login
// ends without another visit; knows(by) says whether that password still is one (push.js stops with the login by them).

const crypto = require('crypto');
const express = require('express');

const COOKIE = 'better_route_auth', BASE = '/routes/', LOGIN = '/routes/login', LOGOUT = '/routes/logout';
const WINDOW_MS = 15 * 60e3, PER_IP = 5, IN_ALL = 30;
const DAY_MS = 86400e3, PER_DAY = 20;
const RENEW_S = 3600, MAX_NEXT = 1000;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const PROXY_HEADER = /^(cf-|x-forwarded-|x-real-ip$|forwarded$|via$)/;

const loopback = addr => /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/i.test(String(addr || ''));
const hostOf = req => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
const isLocal = req => loopback(req.socket.remoteAddress) && LOCAL_HOSTS.includes(hostOf(req)) &&
  !Object.keys(req.headers).some(h => PROXY_HEADER.test(h));

const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// only a path inside /routes/ to go back to after the login, never another site's (//evil.example, /\evil.example);
// read as a browser reads it, so /routes/../x does not lead out either
function safeNext(n) {
  if (typeof n !== 'string' || n.length > MAX_NEXT || !n.startsWith(BASE)) return BASE;
  let u;
  try { u = new URL(n, 'http://here.invalid'); } catch (_) { return BASE; }
  if (u.host !== 'here.invalid' || !u.pathname.startsWith(BASE) || /^\/routes\/log(in|out)(\/|$)/i.test(u.pathname)) return BASE;
  return u.pathname + u.search + u.hash;
}

function cookieOf(header) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}

// what can be used of a password and a list of them: text that is not empty, each once
const usable = (password, passwords) => [...new Set([password].concat(passwords).filter(p => typeof p === 'string' && p))];

function create({ password, passwords, days = 30, now = () => Date.now(), log = () => {} } = {}) {
  if (typeof days !== 'number' || !(days > 0 && days <= 400)) throw new Error('login_days must be a number of days, at most 400');
  // id: a name for the password that tells nothing about it, for what is kept on disk about a login (push.js)
  const known = usable(password, passwords).map(p => {
    const key = crypto.scryptSync(p, 'better-route login', 32);
    return { key, want: digest(p), id: crypto.createHmac('sha256', key).update('better-route device').digest('base64url').slice(0, 16) };
  });
  const on = known.length > 0;  // without a usable one the middleware answers only this computer
  // the password that passes the test, or null; all are tried, so the time taken does not tell which one it was
  const which = test => known.reduce((found, p) => (test(p) ? p : found), null);
  const sign = (exp, key) => crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');
  const form = express.urlencoded({ extended: false, limit: '4kb', parameterLimit: 10 });
  const tries = new Map();  // address -> times of wrong passwords in the window
  let all = [], day = [];   // wrong passwords in the 15-minute window, and in the last day

  // a cookie's login: { exp: when it ends (epoch seconds), key: of the password it was made with }, or null
  const valid = value => {
    const m = /^(\d{1,12})\.([\w-]+)$/.exec(value || '');
    if (!m || Number(m[1]) * 1000 <= now()) return null;
    const got = digest(m[2]), by = which(p => crypto.timingSafeEqual(digest(sign(m[1], p.key)), got));
    return by && { exp: Number(m[1]), key: by.key, id: by.id };
  };
  const cookie = (req, res, value, max) => {
    const secure = req.secure || /^https\b/i.test(req.headers['x-forwarded-proto'] || '') ? '; Secure' : '';
    res.append('Set-Cookie', `${COOKIE}=${value}; Path=${BASE}; Max-Age=${max}; HttpOnly; SameSite=Lax${secure}`);
  };
  const signIn = (req, res, key) => {
    const max = Math.round(days * 86400), exp = Math.floor(now() / 1000) + max;
    cookie(req, res, `${exp}.${sign(exp, key)}`, max);
  };

  // the visitor's address: a Cloudflare tunnel says whom it passes on; a forged one only splits the count per address,
  // the counts in all still hold
  const who = req => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?').slice(0, 45);
  const lockedForDay = () => (day = day.filter(x => x > now() - DAY_MS)).length >= PER_DAY;
  const blocked = ip => {
    const t = now() - WINDOW_MS;
    all = all.filter(x => x > t);
    for (const [a, times] of tries) {
      const left = times.filter(x => x > t);
      if (left.length) tries.set(a, left); else tries.delete(a);
    }
    return (tries.get(ip) || []).length >= PER_IP || all.length >= IN_ALL;
  };

  // no script and no inline style: the page's rules (Content-Security-Policy in app.js) allow neither
  const page = (res, status, next, error = '') => res.status(status).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>better-route</title><link rel="stylesheet" href="${LOGIN}.css"></head>
<body><form method="post" action="${LOGIN}"><h1>better-route</h1>${error ? `<p role="alert">${esc(error)}</p>` : ''}
<input type="hidden" name="next" value="${esc(next)}">
<input type="password" name="password" placeholder="Password" aria-label="Password" autocomplete="current-password" autofocus required>
<button>Sign in</button></form></body></html>`);

  function check(req, res) {
    const ip = who(req), body = req.body || {}, back = safeNext(body.next);
    if (lockedForDay()) {
      log(`[login] ${ip} refused: ${PER_DAY} wrong passwords within a day, logins locked`);
      return page(res, 429, back, 'Too many wrong passwords today: logins are locked. Try again tomorrow.');
    }
    if (blocked(ip)) {
      log(`[login] ${ip} blocked: too many wrong passwords`);
      return page(res, 429, back, 'Too many wrong passwords. Try again in 15 minutes.');
    }
    const given = digest(typeof body.password === 'string' ? body.password : ''), by = which(p => crypto.timingSafeEqual(given, p.want));
    if (!by) {
      const t = now();
      tries.set(ip, [...(tries.get(ip) || []), t]);
      all.push(t);
      day.push(t);
      log(`[login] ${ip} wrong password (${day.length} of ${PER_DAY} today)`);
      if (day.length >= PER_DAY) log(`[login] ${PER_DAY} wrong passwords within a day: logins from elsewhere locked`);
      return page(res, 401, back, 'Wrong password.');
    }
    log(`[login] ${ip} signed in`);
    signIn(req, res, by.key);
    return res.redirect(303, back);
  }

  function middleware(req, res, next) {
    const get = req.method === 'GET', post = req.method === 'POST';
    if (isLocal(req)) {
      if (post && req.path === `${LOGIN}/unlock`) {
        day = []; all = []; tries.clear();
        log('[login] unlocked from this computer');
        return res.type('text').send('Logins from elsewhere unlocked\n');
      }
      if (get && (req.path === LOGIN || req.path === LOGOUT)) return res.redirect(303, BASE);  // nothing to sign in to here
      return next();
    }
    if (!on) return res.status(403).set('Cache-Control', 'no-store').type('text').send('better-route has no password yet, so it answers only on its own computer\n');
    if (get && req.path === `${LOGIN}.css`) return next();  // the form's looks: the one file open to all

    res.set('Cache-Control', 'no-store');
    if (req.path === LOGIN && get) return page(res, 200, safeNext(req.query.next));
    if (req.path === LOGIN && post) return form(req, res, e => (e ? next(e) : check(req, res)));
    if (req.path === LOGOUT && (get || post)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') return res.redirect(303, BASE);  // another site's link does not sign you out
      cookie(req, res, '', 0);
      res.set('Clear-Site-Data', '"storage"');  // and the route this browser keeps
      return res.redirect(303, LOGIN);
    }

    const login = valid(cookieOf(req.headers.cookie));
    if (login) {
      if (login.exp - now() / 1000 < days * 86400 - RENEW_S) signIn(req, res, login.key);  // a visit renews it, at most once an hour
      res.set('Cache-Control', 'private, no-cache');  // no copy in the tunnel's cache
      req.signedIn = true;
      req.login = { by: login.id, until: now() + days * 86400e3 };  // which password, and until when without another visit
      return next();
    }
    // a page opened: to the login, and back here after it; what a page asks for: 401, and state.js goes to the login
    const asksPage = get && !/^\/routes\/api(\/|$)/i.test(req.path) && (req.headers['sec-fetch-mode'] === 'navigate' || /text\/html/.test(req.headers.accept || ''));
    if (asksPage) return res.redirect(302, `${LOGIN}?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
    return res.status(401).set('X-Better-Route-Login', '1').json({ error: 'sign in first' });
  }

  // is the password with this id still one of them?
  const knows = id => known.some(p => p.id === id);

  return { on, middleware, knows };
}

module.exports = { create, usable, loopback, safeNext, hostOf, LOCAL_HOSTS };
