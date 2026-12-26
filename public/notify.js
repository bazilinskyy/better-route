'use strict';
// Turning on the briefing as a notification, at the bottom of the Tomorrow panel (#notify): one button for this phone or
// browser, a test once it is on, and in words why not where it cannot be done. The server sends (push.js), the worker
// shows (sw.js). On an iPhone or iPad only a page added to the Home Screen can be notified (iOS 16.4 and later). Also
// here: opening the Tomorrow panel when the worker says a notification was tapped (state.js does it for the address
// #tomorrow), a banner in the page for a push that comes while it is open (iOS may show no notification then), and when
// the server last sent something.

(() => {
  const PANEL = 'tomorrow';
  const READY_MS = 10e3;  // the worker is not there at all when it could not be installed (sw.js)

  const box = document.getElementById('notify');
  if (!box) return;

  const agent = navigator.userAgent;
  const apple = /iPad|iPhone|iPod/.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const it = /iPhone|iPod|Android.*Mobile/.test(agent) ? 'this phone' : 'this browser';
  const homeScreen = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const can = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  const say = BR.el('p', { className: 'note', role: 'status' });
  const toggle = BR.el('button', { type: 'button', hidden: true });
  const test = BR.el('button', { type: 'button', textContent: 'Send a test', hidden: true });
  const sentSaid = BR.el('p', { className: 'note' });
  box.replaceChildren(BR.el('h3', { textContent: 'Notifications' }), BR.el('div', { className: 'row' }, toggle, test), say, sentSaid);

  let registration = null, key = null, subscription = null, busy = false;

  // why it cannot be done, or ''
  function why() {
    if (!window.isSecureContext) return 'Notifications need the page’s https address.';
    if (apple && (!homeScreen || !('PushManager' in window))) {
      return homeScreen ? 'Notifications need iOS 16.4 or later.'
        : 'Add this page to the Home Screen (Share, then Add to Home Screen) and open it from there to get the briefing as a notification.';
    }
    if (!can) return 'This browser cannot show notifications from a web page.';
    if (Notification.permission === 'denied') {
      return apple ? 'Notifications are not allowed. Allow them in the Settings app, under Notifications, better-route.'
        : 'Notifications are not allowed. Allow them for this site in the browser’s settings (the icon beside the address), then reload.';
    }
    return '';
  }

  function draw() {
    const reason = why();
    toggle.hidden = Boolean(reason) || !registration;
    test.hidden = toggle.hidden || !subscription;
    toggle.textContent = subscription ? `Stop notifying ${it}` : `Notify ${it}`;
    toggle.disabled = test.disabled = busy;
    if (reason) say.textContent = reason;
  }

  // the key the server sends with, as the browser takes it
  const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const same = (buffer, text) => {
    if (!buffer) return true;  // a browser that does not say
    const a = new Uint8Array(buffer), b = bytes(text);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  };

  const devices = n => (n === 1 ? '1 device' : `${n} devices`);
  const clockOf = d => BR.clock(d.getHours() * 60 + d.getMinutes());

  // what the server last sent ({ at, sent, gone, failed }), or nothing
  function sayLast(last) {
    if (!last) { sentSaid.textContent = ''; return; }
    const d = new Date(last.at), two = n => String(n).padStart(2, '0');
    const when = `${BR.dayName(`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`)} at ${clockOf(d)}`;
    sentSaid.textContent = last.sent ? `Last sent ${when}, to ${devices(last.sent)}.`
      : `Last time, ${when}, it could not be sent${last.gone || last.failed ? '' : ': no device was set up'}.`;
  }

  async function fetchKey() {
    const got = await BR.api('push');
    key = got.key;
    sayLast(got.last);
  }
  const look = () => fetchKey().catch(() => { /* asked again at the next tap or visit */ });
  const asked = look();
  const tell = sub => BR.api('push', 'POST', { subscription: sub.toJSON() });

  async function start() {
    if (!window.isSecureContext || !can) return;
    let timer;
    registration = await Promise.race([navigator.serviceWorker.ready, new Promise(done => { timer = setTimeout(done, READY_MS, null); })]);
    clearTimeout(timer);
    if (!registration) { if (!why()) say.textContent = 'Notifications cannot be set up just now: reload the page with a connection.'; return; }
    subscription = await registration.pushManager.getSubscription();
    draw();
    // the key is fetched ahead, so that a tap can subscribe at once; a subscription is sent again, as the server may
    // have lost it or the browser renewed it
    try {
      await asked;
      if (!key) await fetchKey();
      if (subscription && !same(subscription.options && subscription.options.applicationServerKey, key)) {
        await subscription.unsubscribe();  // made for a key the server no longer has
        subscription = null;
      }
      if (subscription) await tell(subscription);
    } catch (_) { /* asked again at the next tap or visit */ }
  }

  async function turnOn() {
    // asked first, with nothing awaited before it: it counts only inside the tap
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { say.textContent = permission === 'denied' ? '' : 'Notifications were not allowed.'; return; }
    if (!key) await fetchKey();
    const made = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
    try { await tell(made); } catch (e) { await made.unsubscribe().catch(() => {}); throw e; }
    subscription = made;
    say.textContent = `The briefing now comes to ${it}.`;
  }

  async function turnOff() {
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    subscription = null;
    say.textContent = `${it[0].toUpperCase()}${it.slice(1)} is no longer notified.`;
    // should the server not hear of it, the push service says so at the next message, and it is dropped then
    await BR.api('push', 'DELETE', { endpoint }).catch(() => {});
  }

  async function sendTest() {
    say.textContent = 'Sending ...';
    await tell(subscription);
    const { sent, gone, failed } = await BR.api('push/test', 'POST');
    const words = [];
    if (sent) words.push(`Sent to ${devices(sent)}: it should arrive within a minute.`);
    if (gone) words.push(`${devices(gone)} no longer took messages and ${gone === 1 ? 'was' : 'were'} removed. If nothing arrives here, turn notifications off and on again.`);
    if (failed) words.push(`It could not be sent to ${devices(failed)}; try again later.`);
    say.textContent = words.join(' ') || 'No device is set up to be notified: turn notifications off and on again.';
    await look();
  }

  async function act(what) {
    busy = true;
    say.textContent = '';
    draw();
    try { await what(); } catch (e) { say.textContent = `That did not work: ${e.message}`; }
    busy = false;
    draw();
  }
  toggle.addEventListener('click', () => act(subscription ? turnOff : turnOn));
  test.addEventListener('click', () => act(sendTest));

  let banner = null;
  function unbanner() {
    if (banner) banner.remove();
    banner = null;
  }
  // at the top of the sheet, whatever tab is open and whether the sheet is folded; a newer one takes its place
  function pushed({ title, body, at }) {
    unbanner();
    const open = BR.el('button', { type: 'button', className: 'open' },
      BR.el('strong', { textContent: title }), BR.el('span', { textContent: body }), BR.el('small', { textContent: clockOf(new Date(at)) }));
    const close = BR.el('button', { type: 'button', textContent: 'Close' });
    open.addEventListener('click', show);
    close.addEventListener('click', unbanner);
    banner = BR.el('div', { id: 'push-banner' }, open, close);
    banner.setAttribute('role', 'status');
    document.getElementById('sheet').prepend(banner);
  }

  // as a tap on its tab, so that the panel also loads what it shows
  function show() {
    unbanner();
    const tab = document.querySelector(`#tabs [data-panel="${PANEL}"]`);
    if (tab) { tab.click(); BR.fold(false); } else BR.openPanel(PANEL);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data && e.data.show === PANEL) show();
      else if (e.data && e.data.pushed) pushed(e.data.pushed);
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
  }

  document.querySelector(`#tabs [data-panel="${PANEL}"]`)?.addEventListener('click', look);
  draw();
  start().then(draw).catch(() => { say.textContent = why() || 'Notifications cannot be set up just now: reload the page.'; });
})();
