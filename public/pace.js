'use strict';
// The Pace panel: how well your times have been predicted (style.js checks each activity against what the model said
// before it): a sentence for each sport, the correction now in use, and the last activities, predicted and real, with a
// bar to the right for slower than predicted and to the left for faster. Read when the panel is opened.

(() => {
  const box = document.getElementById('pace');
  const TITLES = { ride: 'Ride', run: 'Run', trail: 'Trail' }, FULL = 0.3;  // a bar of half the column's width
  const say = BR.el('p', { className: 'note', role: 'status' }), body = BR.el('div', { id: 'pace-body' });
  box.append(say, body);

  const signed = x => { const p = Math.round(100 * x); return `${p > 0 ? '+' : p < 0 ? '\u2212' : ''}${Math.abs(p)}%`; };
  const inUse = c => [['moving time', c.moving], ['total time', c.elapsed]].filter(([, f]) => f !== 1).map(([what, f]) => `${what} ${signed(f - 1)}`).join(', ') || 'none';

  function sport([name, c]) {
    return BR.el('section', {}, BR.el('h3', { textContent: TITLES[name] }), BR.el('p', { className: 'note', textContent: c.text }),
      c.n ? BR.el('p', { className: 'note', textContent: `Correction in use: ${inUse(c.correction)}. Checked: ${c.n}.` }) : null);
  }

  function off(predicted, actual) {
    const x = actual / predicted - 1, width = Math.min(1, Math.abs(x) / FULL) * 50;
    const bar = BR.el('div', { className: x > 0 ? 'bar slow' : 'bar' });
    bar.style.width = `${width}%`;
    bar.style.left = `${x > 0 ? 50 : 50 - width}%`;
    return BR.el('td', { className: 'off' }, bar, BR.el('div', { className: 'zero' }), BR.el('span', { textContent: signed(x) }));
  }
  const times = (p, a) => BR.el('td', {}, BR.hours(a), BR.el('small', { textContent: `(${BR.hours(p)})` }));

  function row(r) {
    const what = [`${Math.round(r.km)} km`, r.gain ? `${r.gain} m` : ''].filter(Boolean).join(', ');
    return BR.el('tr', {}, BR.el('td', {}, `${TITLES[r.sport]} ${what}`, BR.el('small', { textContent: BR.dayName(r.date) })),
      times(r.predicted.moving, r.actual.moving), times(r.predicted.elapsed, r.actual.elapsed), off(r.predicted.moving, r.actual.moving));
  }

  async function load() {
    if (!body.childElementCount) say.textContent = 'Reading ...';
    let d;
    try { d = await BR.api('checks'); } catch (e) { say.textContent = e.message; return; }
    say.textContent = d.recent.length ? '' : d.ready ? 'No activities to check yet.' : 'Your past activities are being checked, which takes about a minute the first time. Open this again then.';
    if (d.kept) say.textContent = `${BR.asOf('pace', d.at)}. ${say.textContent}`;
    body.replaceChildren();
    if (!d.recent.length) return;
    const head = BR.el('tr', {}, ...['Activity', 'Moving (predicted)', 'Total (predicted)', 'Moving time, faster or slower'].map(textContent => BR.el('th', { textContent, scope: 'col' })));
    body.append(...Object.entries(d.sports).map(sport), BR.el('h3', { textContent: 'The last ones' }), BR.el('table', {}, BR.el('thead', {}, head), BR.el('tbody', {}, ...d.recent.map(row))));
  }

  document.querySelector('#tabs [data-panel="pace"]').addEventListener('click', load);
})();
