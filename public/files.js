'use strict';
// Routes in and out: download the working route as a GPX file or a FIT course (on a phone through its share sheet, so
// it can go to Garmin Connect at once), open a GPX file, and BRouter's other ways through the same waypoints.

(() => {
  const tools = document.getElementById('route-tools');
  const button = textContent => BR.el('button', { type: 'button', textContent });
  const say = BR.el('p', { className: 'note' });

  // as BR.api, for an answer that is a file
  async function fetchFile(url, method, body) {
    const res = await fetch(`api/${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await BR.signedIn(res);
    if (!res.ok) {
      const d = await res.json().catch(() => null);
      throw Object.assign(new Error((d && d.error) || `The planner does not answer (${res.status}), try again`), { status: res.status });
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
    return { blob: await res.blob(), name: name ? name[1] : 'route' };
  }

  async function save(format) {
    say.textContent = '';
    try {
      const { blob, name } = await BR.routeCall('export', { format, name: BR.name || 'Route', local: BR.local(), pois: Boolean(BR.placesOn && BR.placesOn()) }, fetchFile);
      const file = new File([blob], name, { type: blob.type });
      if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }  // else: as a download
      }
      const link = BR.el('a', { href: URL.createObjectURL(blob), download: name });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (e) { say.textContent = e.message; }
  }
  const asGpx = button('GPX'), asFit = button('FIT course'), other = button('Another way');
  asGpx.addEventListener('click', () => save('gpx'));
  asFit.addEventListener('click', () => save('fit'));

  // straight into Garmin Connect, when the server says it can (config "garmin_upload")
  const toGarmin = button('Send to Garmin Connect'), sent = BR.el('p', { className: 'note' });
  toGarmin.hidden = true;
  let sending = false;
  BR.api('config').then(c => { toGarmin.hidden = !c.garmin; }).catch(() => { /* no button */ });
  toGarmin.addEventListener('click', async () => {
    sending = true;
    toGarmin.textContent = 'Sending...';
    say.textContent = '';
    sent.replaceChildren();
    buttons();
    try {
      const { name, url } = await BR.routeCall('garmin', { name: BR.name || 'Route', local: BR.local(), pois: Boolean(BR.placesOn && BR.placesOn()) });
      sent.append(`Sent: ${name}. `);
      if (url && url.startsWith('https://connect.garmin.com/')) sent.append(BR.el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in Garmin Connect' }), '. ');
      sent.append('Send it to your watch there, then sync the watch.');
    } catch (e) { sent.textContent = e.message; }
    sending = false;
    toGarmin.textContent = 'Send to Garmin Connect';
    buttons();
  });

  let alternative = 0, of = null;
  other.addEventListener('click', async () => {
    const { waypoints, sport } = BR, id = JSON.stringify([waypoints, sport]);
    if (of !== id) { of = id; alternative = 0; }
    alternative = (alternative + 1) % 4;
    other.disabled = true;
    BR.status('Looking for another way ...');
    try {
      const route = await BR.api('plan', 'POST', { waypoints, sport, alternative });
      if (JSON.stringify([BR.waypoints, BR.sport]) === id) BR.setRoute(route);
      BR.status('');
    } catch (e) { BR.status(e.message); }
    buttons();
  });

  function buttons() {
    const none = !BR.route || BR.stale;
    asGpx.disabled = asFit.disabled = none;
    toGarmin.disabled = none || sending;
    other.disabled = none || BR.waypoints.length < 2;
    tools.hidden = !BR.route;
  }
  tools.append(BR.el('div', { className: 'row' }, asGpx, asFit, toGarmin, other), say, sent);
  document.addEventListener('routechange', buttons);

  // --- in ---

  const pick = BR.el('input', { type: 'file', accept: '.gpx,application/gpx+xml,application/xml,text/xml', hidden: true });
  const open = button('Open a GPX file'), told = BR.el('p', { className: 'note' });
  open.addEventListener('click', () => pick.click());
  pick.addEventListener('change', async () => {
    const file = pick.files[0];
    pick.value = '';
    if (!file) return;
    if (file.size > 8e6) { told.textContent = 'That file is too big (at most 8 MB).'; return; }
    told.textContent = 'Reading the file ...';
    try {
      const route = await BR.api('import', 'POST', { text: await file.text() });
      told.textContent = '';
      BR.load({ ...route, name: route.name || file.name.replace(/\.gpx$/i, '') });
      BR.openPanel('profile');
    } catch (e) { told.textContent = e.message; }
  });
  document.getElementById('import').append(open, pick, told);
})();
