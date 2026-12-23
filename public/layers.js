'use strict';
// More on the map: cairn's climbs as small markers with a link to their pages in cairn (when config "cairn_url" is
// set), the signed cycling, mountain bike and hiking routes (Waymarked Trails) and OpenStreetMap's public GPS traces as
// layers to switch on, and the line of the route coloured by the weather on it or by where you have not been. Also water,
// food and huts near the route (pois.js): a layer, off at first, with a short list of them along the route.

(() => {
  const { map } = BR, KEY = 'better-route-layers';
  const osm = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const signed = kind => L.tileLayer(`https://tile.waymarkedtrails.org/${kind}/{z}/{x}/{y}.png`, { maxZoom: 18, opacity: 0.8,
    attribution: `<a href="https://${kind}.waymarkedtrails.org">Waymarked Trails</a> (<a href="https://creativecommons.org/licenses/by-sa/3.0/de/deed.en">CC BY-SA</a>), ${osm}` });
  const climbs = L.layerGroup(), renderer = L.canvas({ padding: 0.3 });
  const places = L.layerGroup();
  const overlays = {
    'Water, food, huts': places,
    'Famous climbs': climbs, 'Cycling routes': signed('cycling'), 'Mountain bike routes': signed('mtb'), 'Hiking routes': signed('hiking'),
    'GPS traces': L.tileLayer('https://gps.tile.openstreetmap.org/lines/{z}/{x}/{y}.png', { maxZoom: 20, opacity: 0.7, attribution: `GPS traces ${osm}` })
  };

  let list = null, asking = false;
  // only what is in view, and from a zoom at which they are not a carpet
  async function showClimbs() {
    if (!map.hasLayer(climbs)) return;
    if (!list) {
      if (asking) return;
      asking = true;
      try { list = await BR.api('climbs'); } catch (_) { /* at the next move of the map */ }
      asking = false;
      if (!list) return;
    }
    climbs.clearLayers();
    const view = map.getBounds().pad(0.2), zoom = map.getZoom(), least = zoom < 6 ? 25 : zoom < 8 ? 10 : 0;
    for (const c of list) {
      if ((c.links || 0) < least || !view.contains([c.lat, c.lon])) continue;
      const label = c.ele ? `${c.name}, ${Math.round(c.ele)} m` : c.name;
      const go = BR.el('button', { type: 'button', textContent: 'Go here' });
      go.addEventListener('click', () => { map.closePopup(); BR.addWaypoint([c.lat, c.lon]); });
      L.circleMarker([c.lat, c.lon], { renderer, radius: 7, color: '#fff', weight: 2, fillColor: '#e8590c', fillOpacity: 1, bubblingMouseEvents: false })
        .bindPopup(() => BR.el('div', { className: 'climb' }, BR.el('strong', { textContent: label }),
          BR.cairn ? BR.el('a', { href: new URL(`#climb=${encodeURIComponent(c.id)}`, BR.cairn).href, textContent: 'Its page in cairn' }) : null, go), { autoPanPaddingTopLeft: [10, 115] })
        .addTo(climbs);
    }
  }
  climbs.on('add', showClimbs);
  map.on('moveend', showClimbs);

  let on = ['Famous climbs'];
  try { on = JSON.parse(localStorage.getItem(KEY)) || on; } catch (_) { /* none kept */ }
  for (const [name, layer] of Object.entries(overlays)) {
    BR.layers.addOverlay(layer, name);
    if (on.includes(name)) layer.addTo(map);
  }
  map.on('overlayadd overlayremove', () => {
    try { localStorage.setItem(KEY, JSON.stringify(Object.keys(overlays).filter(n => map.hasLayer(overlays[n])))); } catch (_) { /* storage is off */ }
  });

  // --- the line's colours ---

  const COLOURS = { rain: '#1c7ed6', head: '#e8590c', tail: '#2f9e44', calm: '#f2c037', none: '#868e96', fresh: '#9c36b5', known: '#868e96' };
  const LEGEND = {
    weather: [['rain', 'rain'], ['head', 'headwind'], ['tail', 'tailwind'], ['calm', 'dry, calm']], fresh: [['fresh', 'new to you'], ['known', 'been there']]
  };
  const painted = L.layerGroup().addTo(map), tools = document.getElementById('route-tools');
  const choice = BR.el('select', { id: 'line-colour', ariaLabel: 'Colour of the line' }, ...[['plain', 'Line: plain'], ['weather', 'Line: weather'], ['fresh', 'Line: new roads']]
    .map(([value, textContent]) => BR.el('option', { value, textContent })));
  const legend = BR.el('span', { className: 'legend' });
  tools.append(BR.el('div', { className: 'row' }, choice, legend));
  const news = new WeakMap();  // route -> what is new on it

  function key(entries) {
    legend.replaceChildren(...entries.map(([k, text]) => {
      const e = BR.el('span', { className: 'key', textContent: text });
      e.style.setProperty('--key', COLOURS[k]);
      return e;
    }));
  }
  const paint = (from, to, k) => {
    if (to > from) L.polyline(BR.route.pts.slice(from, to + 1).map(p => [p[0], p[1]]), { color: COLOURS[k], weight: 5, interactive: false }).addTo(painted);
  };

  async function colour() {
    painted.clearLayers();
    key([]);
    const r = BR.route, how = choice.value;
    if (!r || BR.stale || how === 'plain') return;
    if (how === 'weather') {
      if (!BR.weather) return;
      const { wx } = BR.weather, kind = s => (s.beyond ? 'none' : s.rain >= 0.1 ? 'rain' : s.head > 12 ? 'head' : s.head < -12 ? 'tail' : 'calm');
      wx.slice(1).forEach((s, j) => {
        const a = wx[j], middle = Math.round((a.i + s.i) / 2);
        paint(a.i, middle, kind(a));
        paint(middle, s.i, kind(s));
      });
    } else {
      if (!news.has(r)) {
        try { news.set(r, await BR.routeCall('novelty')); } catch (e) { legend.textContent = e.message; return; }
        if (BR.route !== r || choice.value !== how) return;
      }
      const n = news.get(r);
      if (n.kept) news.delete(r);  // asked for again next time
      paint(0, r.pts.length - 1, 'known');
      n.stretches.forEach(s => paint(s.from, s.to, 'fresh'));
      key([['fresh', `new to you, ${Math.round(n.share * 100)}%`], ['known', 'been there']]);
      if (n.kept) legend.append(BR.asOf('new roads', n.at));
      return;
    }
    key(LEGEND[how]);
  }
  choice.addEventListener('change', colour);
  document.addEventListener('routechange', colour);
  document.addEventListener('weatherchange', () => { if (choice.value === 'weather') colour(); });

  // --- water, food, huts ---

  const PLACE = { water: ['water', '#1c7ed6'], spring: ['spring, not checked', '#74c0fc'], food: ['food', '#2f9e44'], hut: ['hut', '#a61e4d'],
    shelter: ['shelter', '#795548'], toilets: ['toilets', '#868e96'], repair: ['bicycle repair', '#f08c00'], bikeshop: ['bicycle shop', '#f08c00'] };
  const along = BR.el('div', { className: 'places' }), had = new WeakMap();  // route -> its places
  tools.before(along);
  let wait = null;

  // the short list: all water and huts, and a place to eat at most every 5 km
  function listed(all) {
    let eaten = -Infinity;
    return all.filter(p => {
      if (p.kind === 'food') { if (p.km - eaten < 5) return false; eaten = p.km; return true; }
      return p.kind === 'water' || p.kind === 'spring' || p.kind === 'hut';
    }).map(p => {
      const [word] = PLACE[p.kind], generic = p.kind === 'water' || p.kind === 'spring';
      return `km ${p.km.toFixed(1)} ${generic ? word : `${p.name} (${word})`}`;
    }).join(' · ');
  }

  function show(found) {
    places.clearLayers();
    for (const p of found.places) {
      const [word, fillColor] = PLACE[p.kind];
      L.circleMarker([p.lat, p.lon], { renderer, radius: 6, color: '#fff', weight: 2, fillColor, fillOpacity: 1, bubblingMouseEvents: false })
        .bindPopup(() => BR.el('div', { className: 'climb' }, BR.el('strong', { textContent: p.name }),
          BR.el('span', { textContent: `${word} · km ${p.km.toFixed(1)} · ${p.off} m off the route` }),
          p.hours ? BR.el('span', { textContent: `Open: ${p.hours}` }) : null), { autoPanPaddingTopLeft: [10, 115] })
        .addTo(places);
    }
    along.textContent = [found.kept && `${BR.asOf('places', found.at)}.`, listed(found.places) || 'No water, food or huts found along the route', found.partial && '(incomplete: the map server did not answer for all of it)'].filter(Boolean).join(' ');
  }

  // a moment after the last change, so that a route being drawn is not asked about at every point
  function lookUp() {
    clearTimeout(wait);
    places.clearLayers();
    along.textContent = '';
    const r = BR.route;
    if (!map.hasLayer(places) || !r || BR.stale) return;
    if (had.has(r)) { show(had.get(r)); return; }
    along.textContent = 'Looking for water, food and huts ...';
    wait = setTimeout(async () => {
      try {
        // a busy map server answers in parts: ask again a few times, it goes on from what it has
        for (let turn = 0; turn < 5; turn++) {
          const found = await BR.routeCall('pois');
          if (!found.partial && !found.kept) had.set(r, found);
          if (BR.route !== r || !map.hasLayer(places)) return;
          show(found);
          if (!found.partial || found.kept) return;
          await new Promise(done => setTimeout(done, 20000));
          if (BR.route !== r || !map.hasLayer(places)) return;
        }
      } catch (e) { if (BR.route === r) along.textContent = e.message; }
    }, 1500);
  }
  BR.placesOn = () => map.hasLayer(places);  // an export then carries them as course points
  places.on('add remove', () => setTimeout(lookUp));  // after the map knows
  document.addEventListener('routechange', lookUp);
})();
