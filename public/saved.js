'use strict';
// The saved routes (kept on the server): save the working route under a name, open one, delete one. Saving an opened
// route under its own name changes it; under another name it makes a new one.

(() => {
  const form = document.getElementById('save-form'), name = document.getElementById('save-name');
  const button = document.getElementById('save'), list = document.getElementById('saved-list');
  let openedName = BR.name;

  const note = text => {
    const p = document.createElement('p');
    p.textContent = text;
    list.replaceChildren(p);
  };
  const element = (tag, props) => Object.assign(document.createElement(tag), props);

  async function refresh() {
    let routes;
    try { routes = await BR.api('routes'); } catch (e) { note(`The saved routes cannot be read: ${e.message}`); return; }
    if (!routes.length) { note('No saved routes yet.'); return; }
    list.replaceChildren(...routes.map(r => {
      const li = element('li', { className: r.id === BR.savedId ? 'current' : '' });
      const open = element('button', { type: 'button', className: 'open', textContent: r.name });
      open.append(element('small', { textContent: `${r.sport} · ${r.length.toFixed(1)} km · ${r.gain} m up · ${r.created.slice(0, 10)}` }));
      open.addEventListener('click', async () => {
        try {
          const saved = await BR.api(`routes/${r.id}`);
          openedName = saved.name;
          BR.load(saved);
          BR.openPanel('profile');
        } catch (e) { alert(e.message); }
      });
      const del = element('button', { type: 'button', textContent: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm(`Delete "${r.name}"?`)) return;
        try {
          await BR.api(`routes/${r.id}`, 'DELETE');
          if (BR.savedId === r.id) { BR.savedId = null; BR.persist(); }
          refresh();
        } catch (e) { alert(e.message); }
      });
      li.append(open, del);
      return li;
    }));
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const title = name.value.trim();
    if (!title) { name.focus(); return; }
    if (!BR.route || BR.stale) return;
    const update = BR.savedId && title === openedName;
    button.disabled = true;
    try {
      const saved = await BR.api(update ? `routes/${BR.savedId}` : 'routes', update ? 'PUT' : 'POST',
        { name: title, sport: BR.route.sport, waypoints: BR.waypoints, pts: BR.route.pts });
      Object.assign(BR, { savedId: saved.id, name: saved.name });
      openedName = saved.name;
      BR.persist();
      await refresh();
    } catch (err) { alert(`Not saved: ${err.message}`); }
    button.disabled = !BR.route || BR.stale;
  });

  document.addEventListener('routechange', () => {
    button.disabled = !BR.route || BR.stale;
    if (document.activeElement !== name) name.value = BR.name;
    list.querySelectorAll('li.current').forEach(li => { if (!BR.savedId) li.className = ''; });
  });

  refresh();
})();
