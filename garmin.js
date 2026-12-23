'use strict';
// Sends a course to your Garmin Connect account, through garmin_upload.py (the unofficial python-garminconnect library,
// run by uv, signed in with the saved token in tokenDir only). upload(buffer, name) takes a GPX file, keeps it in a
// private temporary folder for the run, and answers { ok: true, id, url } or { ok: false, error, status }; it does not
// throw. The page can be reached from outside behind a password, so: one upload at a time, one every 10 seconds at the
// most, and 20 a day (counted in memory). run(file, args, options) is execFile as a promise; the tests give a fake.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const SCRIPT = path.join(__dirname, 'garmin_upload.py');
const TIMEOUT = 90e3;
const GAP = 10e3;
const PER_DAY = 20;
const DAY = 864e5;

const home = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const no = (error, status = 502) => ({ ok: false, error, status });

// the script's one line of JSON, or null
function answer(stdout) {
  try {
    const a = JSON.parse(String(stdout || '').trim().split('\n').pop());
    return a && typeof a.ok === 'boolean' ? a : null;
  } catch (_) { return null; }
}

function create({ enabled = false, uv = '~/.local/bin/uv', tokenDir = '~/.garminconnect', run = promisify(execFile), now = () => Date.now(), log = console.error } = {}) {
  let busy = false;
  let done = [];  // when the uploads of the last day started

  async function send(buffer) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'br-garmin-'));  // mode 700
    try {
      const file = path.join(dir, 'course.gpx');
      fs.writeFileSync(file, buffer, { mode: 0o600 });
      const args = ['run', '--no-project', '--python', '3.12', '--with', 'garminconnect>=0.3.22,<0.4', 'python', SCRIPT, file, home(tokenDir)];
      let out;
      try {
        out = await run(home(uv), args, { cwd: dir, timeout: TIMEOUT, maxBuffer: 1e6 });
      } catch (e) {
        // a failed upload also ends with an error, its line still on stdout
        if (answer(e.stdout)) out = e;
        else if (e.code === 'ENOENT') return no('uv was not found (config "uv")');
        else if (e.killed) return no('Garmin Connect did not answer in time: look there before you try again', 504);
        else {
          log(`[garmin] ${String(e.stderr || e.message).trim().split('\n').pop().slice(0, 300)}`);
          return no('the upload script did not run (see the log)');
        }
      }
      const a = answer(out.stdout);
      if (!a) return no('the upload script gave no answer');
      if (!a.ok) return no(String(a.error || 'the upload failed').slice(0, 300));
      const id = Number.isSafeInteger(a.id) && a.id > 0 ? a.id : null;
      return { ok: true, id, url: id ? `https://connect.garmin.com/modern/course/${id}` : null };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function upload(buffer, name) {
    if (!enabled) return no('sending to Garmin Connect is switched off', 404);
    if (busy) return no('another course is being sent, wait for it', 429);
    const t = now();
    done = done.filter(x => t - x < DAY);
    if (done.length && t - done[done.length - 1] < GAP) return no('wait a few seconds before the next upload', 429);
    if (done.length >= PER_DAY) return no(`at most ${PER_DAY} uploads a day, try again tomorrow`, 429);
    busy = true;
    done.push(t);
    try {
      const result = await send(buffer);
      log(`[garmin] ${result.ok ? `sent course ${result.id || ''}: ${name}` : `not sent: ${result.error}`}`);
      return result;
    } catch (e) {
      log(`[garmin] ${e.message}`);
      return no('the upload failed', 500);
    } finally {
      busy = false;
    }
  }

  return { enabled: enabled === true, upload };
}

module.exports = { create };
