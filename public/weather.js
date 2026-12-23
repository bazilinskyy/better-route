'use strict';
// The weather you will meet, under the profile on the same distance axis: rain, temperature, the wind against or behind
// you, the dark hours and your breaks; the start day and time that redraw it; how long it takes and when you are back;
// and the best start of the next days. The answer is kept in BR.weather for the coloured line (layers.js), which hears
// "weatherchange". All times are those of the place.
// Under the strip, in words: snow, thunderstorms with the latest sensible start, and closed stretches of the route,
// which are asked for by themselves (they can take a while the first time in an area) and drawn on the map.
// Without a connection the kept forecast is shown, and says since when it is.

(() => {
  const box = document.getElementById('weather-strip');
  const WAIT = 700;  // ms after the last change before the server is asked
  const TICKS = [1, 2, 5, 10, 20, 50, 100, 200];
  let asked = 0, timer = null, at = null;
  BR.weather = null;

  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const clock = t => new Date((t + BR.weather.offset) * 1000).toISOString().slice(11, 16);

  const canvas = BR.el('canvas', { id: 'weather-canvas' }), readout = BR.el('div', { id: 'weather-readout' });
  const note = BR.el('p', { className: 'note' }), hazards = BR.el('ul', { className: 'hazards', role: 'status' });
  const day = BR.el('input', { type: 'date', id: 'start-day', ariaLabel: 'Start day' });
  const time = BR.el('input', { type: 'range', id: 'start-time', min: 0, max: 1410, step: 30, ariaLabel: 'Start time' });
  const said = BR.el('output', { id: 'start-said' });
  const bestButton = BR.el('button', { type: 'button', textContent: 'Best start' }), best = BR.el('div', { className: 'choices' });
  const legend = BR.el('div', { id: 'weather-legend' }, ...[['rain', 'rain'], ['temp', 'temperature'], ['head', 'headwind'], ['tail', 'tailwind']]
    .map(([k, text]) => BR.el('span', { className: `key ${k}`, textContent: text })));
  const strip = BR.el('div', { id: 'weather-chart' }, canvas, readout);
  box.append(strip, legend, note, hazards, BR.el('div', { className: 'row' }, day, time, said), BR.el('div', { className: 'row' }, bestButton), best);
  BR.scrub(canvas);

  function controls() {
    day.min = BR.day();
    day.max = BR.day(15);
    day.value = BR.start.day;
    time.value = BR.start.minutes;
    said.textContent = BR.clock(BR.start.minutes);
  }

  function ask(wait = WAIT) {
    clearTimeout(timer);
    const mine = ++asked;
    if (!BR.route || BR.stale) return;
    timer = setTimeout(async () => {
      note.textContent = 'Reading the forecast ...';
      let answer = null;
      try { answer = await BR.routeCall('weather', { local: BR.local() }); } catch (e) {
        if (mine === asked) note.textContent = e.offline ? 'No connection, and no forecast is kept for this route.' : e.message;
      }
      if (mine !== asked) return;
      set(answer);
      if (answer) say();
      askClosed(mine);
    }, wait);
  }

  // the times in words; an old forecast never without saying so
  function say() {
    const w = BR.weather;
    note.classList.toggle('old', Boolean(w && (w.kept || BRNet.offline)));
    if (!w) return;
    const nextDay = w.arrival.slice(0, 10) > w.local.slice(0, 10) ? ' (next day)' : '';
    const old = w.kept || BRNet.offline ? `${BR.asOf('weather', w.at)}, for a start ${BR.dayName(w.local.slice(0, 10))}. ` : '';
    note.textContent = `${old}${BR.hours(w.duration.elapsed)}${w.duration.likely ? ` (likely ${w.duration.likely.elapsed.map(BR.hours).join(' to ')})` : ''}, ${w.local.slice(11)} to ${w.arrival.slice(11)}${nextDay}. ${w.summary.why.join(', ')}.`;
  }
  const STALE = 30 * 60e3;  // a forecast this old is read again when the page is looked at again
  document.addEventListener('connectionchange', () => {
    if (!BR.weather) return;
    if (!BRNet.offline && BR.weather.kept) ask(0); else say();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && BR.weather && Date.now() - BR.weather.at > STALE) ask(0); });

  // --- what may stop you ---

  const shut = L.layerGroup().addTo(BR.map), COLOUR = { closed: '#c92a2a', maybe: '#e8590c', hours: '#e8590c' };
  const AGAIN = 75e3, TIMES = 4;  // closed roads not (all) known: asked for again
  let closures = null, closedFor = '', later = null;  // the last answer, and the route and day it is about

  async function askClosed(mine, times = TIMES) {
    clearTimeout(later);
    const r = BR.route, { day: on } = BR.start;
    if (closures && closures.known === true && !closures.kept && closures.route === r && closures.day === on) return;
    if (!closures || closures.route !== r || closures.day !== on) {
      closures = null;
      closedFor = 'Looking for closed roads ...';
      warn();
    }
    let answer = null;
    let none = false;
    try { answer = await BR.routeCall('closures', { local: BR.local() }); } catch (e) { none = e.offline; }
    if (mine !== asked && (BR.route !== r || BR.start.day !== on)) return;
    closures = answer && { ...answer, route: r, kept: answer.kept };
    if (times && !(answer && answer.known === true)) later = setTimeout(() => { if (BR.route === r && BR.start.day === on) askClosed(asked, times - 1); }, AGAIN);
    closedFor = !answer || !answer.known ? `Closed roads are not known: ${none ? 'no connection' : 'the map server does not answer'}. Check them yourself.`
      : answer.known === 'part' ? 'Closed roads are known for a part of the route only.' : '';
    if (answer && answer.kept) closedFor = `${BR.asOf('closed roads', answer.at)}, for ${BR.dayName(answer.day)}. ${closedFor}`;
    warn();
  }

  function warn() {
    const list = [], where = s => (s.to - s.from < 0.1 ? `km ${s.from.toFixed(1)}` : `km ${s.from.toFixed(1)} to ${s.to.toFixed(1)}`);
    shut.clearLayers();
    for (const s of (closures && closures.stretches) || []) {
      const text = `${s.text} (${where(s)}).`;
      list.push(BR.el('li', { className: s.level === 'closed' ? 'bad' : '', textContent: text }));
      L.polyline(BR.route.pts.slice(s.i, s.j + 1).map(p => [p[0], p[1]]), { color: COLOUR[s.level], weight: 9, opacity: 0.75, dashArray: '2 12', bubblingMouseEvents: false })
        .bindPopup(() => BR.el('span', { textContent: text })).addTo(shut);
    }
    for (const w of (BR.weather && BR.weather.hazards && BR.weather.hazards.warnings) || []) {
      const go = w.start && BR.el('button', { type: 'button', textContent: `Start at ${w.start.slice(11)}` });
      if (go) go.addEventListener('click', () => BR.setStart(w.start.slice(0, 10), +w.start.slice(11, 13) * 60 + +w.start.slice(14, 16)));
      list.push(BR.el('li', { className: w.level === 'bad' ? 'bad' : '' }, w.text, go));
    }
    if (closedFor) list.push(BR.el('li', { textContent: closedFor }));
    hazards.replaceChildren(...list);
  }

  function set(weather) {
    BR.weather = weather;
    box.classList.toggle('loaded', !!weather);
    draw();
    warn();
    document.dispatchEvent(new CustomEvent('weatherchange'));
  }

  // --- the strip ---

  function draw() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const g = canvas.getContext('2d');
    g.scale(scale, scale);
    if (!BR.weather || !BR.route) return;
    const PAD = BR.axis, len = BR.route.km[BR.route.km.length - 1] || 1, w = width - PAD.left - PAD.right;
    const x = km => PAD.left + km / len * w;
    const wx = BR.weather.wx.map((s, i, all) => ({ ...s, from: x(i ? (all[i - 1].km + s.km) / 2 : 0), to: x(i < all.length - 1 ? (s.km + all[i + 1].km) / 2 : len) }));
    const known = wx.filter(s => !s.beyond);
    const top = 4, tempH = 34, rainY = 72, windY = 92, axisY = height - 5;

    for (const s of wx) if (s.day === false) { g.fillStyle = css('--night'); g.fillRect(s.from, 0, s.to - s.from, windY + 14); }
    g.font = '11px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    g.fillStyle = css('--muted');
    if (known.length) {
      const temps = known.map(s => s.temp);
      let lo = Math.min(...temps), hi = Math.max(...temps);
      if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = mid - 2; hi = mid + 2; }
      const y = t => top + 6 + (hi - t) / (hi - lo) * (tempH - 12);
      g.fillText(`${Math.round(Math.max(...temps))}°`, PAD.left - 4, y(Math.max(...temps)));
      if (y(Math.min(...temps)) - y(Math.max(...temps)) > 10) g.fillText(`${Math.round(Math.min(...temps))}°`, PAD.left - 4, y(Math.min(...temps)));
      // rain: the darker the bar the more, 4 mm an hour is full height
      const most = Math.max(...known.map(s => s.rain || 0));
      for (const s of known) {
        if (s.rain >= 0.1) {
          const h = 6 + Math.min(1, s.rain / 4) * 22;
          g.fillStyle = css('--rain');
          g.fillRect(s.from, rainY - h, Math.max(2, s.to - s.from), h);
        } else if (s.prob >= 30) {  // no rain in the forecast, but a chance
          g.fillStyle = css('--rain');
          g.globalAlpha = 0.35;
          g.fillRect(s.from, rainY - 3, Math.max(2, s.to - s.from), 3);
          g.globalAlpha = 1;
        }
      }
      g.fillStyle = css('--muted');
      g.fillText(most >= 0.1 ? `${most.toFixed(1)}` : 'dry', PAD.left - 4, rainY - 6);
      if (most >= 0.1) g.fillText('mm/h', PAD.left - 4, rainY - 18);
      g.strokeStyle = css('--line');
      g.beginPath(); g.moveTo(PAD.left, rainY + 0.5); g.lineTo(width - PAD.right, rainY + 0.5); g.stroke();
      g.beginPath();
      known.forEach((s, i) => g[i ? 'lineTo' : 'moveTo'](x(s.km), y(s.temp)));
      g.strokeStyle = css('--temp');
      g.lineWidth = 2;
      g.stroke();
      g.lineWidth = 1;
      // the wind along your way: an arrow against you (to the left) or behind you (to the right), km/h below it
      g.fillText('wind', PAD.left - 4, windY);
      let last = -99;
      g.textAlign = 'center';
      for (const s of known) {
        const mid = Math.min(Math.max(x(s.km), PAD.left + 10), width - PAD.right - 10);
        if (s.head === null || mid - last < 26) continue;
        last = mid;
        const strength = Math.min(1, Math.abs(s.head) / 30), color = s.head > 5 ? '--head' : s.head < -5 ? '--tail' : '--muted';
        g.fillStyle = g.strokeStyle = css(color);
        if (Math.abs(s.head) > 5) {
          const l = 6 + strength * 5, to = s.head > 0 ? -1 : 1;
          g.lineWidth = 1.5 + strength * 1.5;
          g.beginPath(); g.moveTo(mid - to * l, windY - 6); g.lineTo(mid + to * l, windY - 6); g.stroke();
          g.beginPath(); g.moveTo(mid + to * (l + 4), windY - 6); g.lineTo(mid + to * (l - 2), windY - 11); g.lineTo(mid + to * (l - 2), windY - 1); g.fill();
        }
        g.lineWidth = 1;
        g.fillText(`${Math.round(Math.abs(s.head))}`, mid, windY + 7);
      }
    }
    // the clock along the way, and the breaks
    const wide = TICKS.find(k => len / k * 50 <= w) || len;
    g.fillStyle = css('--muted');
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    for (let k = 0; k <= len; k += wide) g.fillText(clock(timeAt(k)), Math.min(Math.max(x(k), PAD.left + 14), width - PAD.right - 14), axisY);
    for (const b of BR.weather.timeline.breaks) {
      g.strokeStyle = css('--text');
      g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(x(b.km), 0); g.lineTo(x(b.km), windY + 14); g.stroke();
      g.setLineDash([]);
      g.fillStyle = css('--text');
      g.textAlign = b.km > len * 0.8 ? 'right' : 'left';
      g.fillText(`${b.minutes} min break`, x(b.km) + (b.km > len * 0.8 ? -4 : 4), 48);
    }
    if (at !== null && BR.route.km[at] !== undefined) {
      g.strokeStyle = css('--text');
      g.beginPath(); g.moveTo(x(BR.route.km[at]), 0); g.lineTo(x(BR.route.km[at]), windY + 14); g.stroke();
    }
  }

  // the sample nearest a distance, and the time there (between two samples: in proportion)
  const nearest = km => BR.weather.wx.reduce((a, b) => (Math.abs(b.km - km) < Math.abs(a.km - km) ? b : a));
  function timeAt(km) {
    const { wx } = BR.weather, j = wx.findIndex(s => s.km >= km);
    if (j <= 0) return wx[j < 0 ? wx.length - 1 : 0].t;
    const a = wx[j - 1], b = wx[j];
    return a.t + (b.t - a.t) * (km - a.km) / Math.max(1e-6, b.km - a.km);
  }

  document.addEventListener('routehover', e => {
    at = e.detail;
    if (at === null || !BR.weather || !BR.route) readout.textContent = '';
    else {
      const km = BR.route.km[at], s = nearest(km);
      readout.textContent = [clock(timeAt(km)), ...(s.beyond ? ['no forecast'] : [`${Math.round(s.temp)} °C`, s.rain >= 0.1 ? `${s.rain.toFixed(1)} mm/h` : s.prob >= 30 ? `${s.prob}% rain` : 'dry',
        s.head > 5 ? `${Math.round(s.head)} km/h against` : s.head < -5 ? `${Math.round(-s.head)} km/h behind` : `side wind ${Math.round(s.cross || 0)}`])].join(' · ');
    }
    draw();
  });

  // --- the start ---

  day.addEventListener('change', () => { if (day.value) BR.setStart(day.value, BR.start.minutes); });
  time.addEventListener('input', () => { said.textContent = BR.clock(+time.value); });
  time.addEventListener('change', () => BR.setStart(BR.start.day, +time.value));
  document.addEventListener('startchange', () => { controls(); ask(200); });

  bestButton.addEventListener('click', async () => {
    const r = BR.route;
    if (!r) return;
    bestButton.disabled = true;
    best.replaceChildren('Comparing start times ...');
    try {
      const answer = await BR.routeCall('best', { days: 4 }), { days } = answer;
      if (BR.route !== r) return;
      best.replaceChildren(answer.kept ? BR.asOf('best starts', answer.at) : '', ...days.map(d => {
        const b = BR.el('button', { type: 'button' }, BR.el('strong', { textContent: `${BR.dayName(d.day)} ${d.local.slice(11)}` }),
          BR.el('small', { textContent: `${d.score === null ? '' : `${Math.round(d.score * 100)}/100 · `}${d.why.slice(0, 3).join(', ')}` }));
        b.addEventListener('click', () => BR.setStart(d.day, +d.local.slice(11, 13) * 60 + +d.local.slice(14, 16)));
        return b;
      }));
    } catch (e) { best.replaceChildren(e.message); } finally { bestButton.disabled = false; }
  });

  document.addEventListener('routechange', () => {
    best.replaceChildren();
    box.hidden = !BR.route;
    at = null;
    readout.textContent = '';
    note.textContent = '';
    closures = null;
    closedFor = '';
    set(null);
    ask();
  });
  new ResizeObserver(draw).observe(canvas);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
  controls();
})();
