'use strict';
// The elevation profile (a canvas) and the summary line above it: distance, climb and descent. Pointing at or touching
// the profile shows distance, height and gradient there and moves the dot on the map (BR.hover -> "routehover"). The
// weather strip below it (weather.js) lies on the same axis: BR.axis, and BR.scrub makes a canvas answer to pointing.

(() => {
  const canvas = document.getElementById('profile-canvas'), readout = document.getElementById('profile-readout');
  const summary = document.getElementById('summary');
  const PAD = { left: 40, right: 8, top: 20, bottom: 20 };
  let at = null;  // the point pointed at
  BR.axis = PAD;

  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const total = () => BR.route.km[BR.route.km.length - 1];
  const niceStep = span => {
    const p = 10 ** Math.floor(Math.log10(span));
    return span / p > 5 ? 2 * p : span / p > 2 ? p : p / 2;
  };

  function draw() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const g = canvas.getContext('2d');
    g.scale(scale, scale);
    g.clearRect(0, 0, width, height);
    const r = BR.route;
    if (!r) return;
    const eles = r.pts.map(p => p[2]).filter(e => e != null);
    if (!eles.length) return;
    let lo = Infinity, hi = -Infinity;
    for (const e of eles) { if (e < lo) lo = e; if (e > hi) hi = e; }
    if (hi - lo < 100) { const mid = (hi + lo) / 2; lo = mid - 50; hi = mid + 50; }  // a flat route looks flat
    const w = width - PAD.left - PAD.right, h = height - PAD.top - PAD.bottom, len = total() || 1;
    const x = km => PAD.left + km / len * w, y = e => PAD.top + h - (e - lo) / (hi - lo) * h;

    g.font = '11px system-ui, sans-serif';
    g.fillStyle = css('--muted');
    g.strokeStyle = css('--line');
    g.lineWidth = 1;
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    const ys = niceStep(hi - lo);
    for (let e = Math.ceil(lo / ys) * ys; e <= hi; e += ys) {
      g.beginPath(); g.moveTo(PAD.left, y(e)); g.lineTo(width - PAD.right, y(e)); g.stroke();
      g.fillText(`${Math.round(e)}`, PAD.left - 4, y(e));
    }
    g.textBaseline = 'alphabetic';
    g.textAlign = 'center';
    const xs = niceStep(len);
    for (let k = 0; k <= len + 1e-9; k += xs) g.fillText(`${+k.toFixed(2)}${k ? '' : ' km'}`, Math.min(Math.max(x(k), PAD.left + 8), width - PAD.right - 8), height - 5);

    g.beginPath();
    r.pts.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](x(r.km[i]), y(p[2] ?? lo)));
    g.strokeStyle = css('--route');
    g.lineWidth = 2;
    g.stroke();
    g.lineTo(x(len), PAD.top + h);
    g.lineTo(x(0), PAD.top + h);
    g.fillStyle = css('--fill');
    g.fill();

    if (at !== null && r.pts[at]) {
      g.beginPath(); g.moveTo(x(r.km[at]), PAD.top); g.lineTo(x(r.km[at]), PAD.top + h);
      g.strokeStyle = css('--text'); g.lineWidth = 1; g.stroke();
    }
  }

  // the gradient over about 100 m around a point, %
  function grade(i) {
    const { pts, km } = BR.route;
    let a = i, b = i;
    while (a > 0 && km[i] - km[a] < 0.05) a--;
    while (b < pts.length - 1 && km[b] - km[i] < 0.05) b++;
    const d = (km[b] - km[a]) * 1000;
    return d && pts[a][2] != null && pts[b][2] != null ? (pts[b][2] - pts[a][2]) / d * 100 : null;
  }

  function point(e) {
    if (!BR.route) return;
    const box = e.currentTarget.getBoundingClientRect();
    const km = Math.min(1, Math.max(0, (e.clientX - box.left - PAD.left) / (box.width - PAD.left - PAD.right))) * total();
    let lo = 0, hi = BR.route.km.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (BR.route.km[mid] < km) lo = mid + 1; else hi = mid; }
    BR.hover(lo);
  }
  BR.scrub = c => {
    c.addEventListener('pointerdown', e => { c.setPointerCapture(e.pointerId); point(e); });
    c.addEventListener('pointermove', point);
    c.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') BR.hover(null); });  // a finger's dot stays
  };
  BR.scrub(canvas);

  document.addEventListener('routehover', e => {
    at = BR.route ? e.detail : null;
    if (at === null) readout.textContent = '';
    else {
      const p = BR.route.pts[at], g = grade(at);
      readout.textContent = [`${BR.route.km[at].toFixed(1)} km`, p[2] != null && `${Math.round(p[2])} m`, g !== null && `${g.toFixed(0)}%`].filter(Boolean).join(' · ');
    }
    draw();
  });

  document.addEventListener('routechange', () => {
    at = null;
    readout.textContent = '';
    const r = BR.route;
    summary.textContent = r ? `${total().toFixed(1)} km · ${r.gain} m up · ${r.loss} m down${BR.stale ? ' (old route)' : ''}`
      : BR.waypoints.length === 1 ? 'Tap the map for the next point' : 'Tap the map to start a route';
    draw();
  });

  new ResizeObserver(draw).observe(canvas);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
})();
