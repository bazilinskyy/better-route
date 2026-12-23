'use strict';
// The map and the drawing of a route: tap to add a waypoint, drag one to move it, tap it to remove it, undo, clear and
// the sport. The server routes through the waypoints; while one request runs, later changes wait and only the newest
// is asked for. Also: the line of the route, the dot that follows the profile, "Locate", and BR.pick (the next tap is
// the answer to a question of another script, not a waypoint). Without a connection a change that needs routing is
// taken back (Retry makes it again); going back to waypoints that were routed before needs none.

(() => {
  const map = L.map('map', { zoomControl: false });
  BR.map = map;
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  const osm = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: osm, maxZoom: 19 });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { attribution: `${osm}, SRTM, &copy; OpenTopoMap`, maxZoom: 17 });
  let base = street;
  try { if (localStorage.getItem('better-route-map') === 'Topographic') base = topo; } catch (_) {}
  base.addTo(map);
  BR.layers = L.control.layers({ Street: street, Topographic: topo }, null, { position: 'topright' }).addTo(map);  // layers.js adds more
  map.on('baselayerchange', e => { try { localStorage.setItem('better-route-map', e.name); } catch (_) {} });

  const casing = L.polyline([], { color: '#fff', weight: 8, opacity: 0.8, interactive: false }).addTo(map);
  const line = L.polyline([], { color: '#d6336c', weight: 4, interactive: false }).addTo(map);
  const dot = L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 3, fillColor: '#000', fillOpacity: 1, interactive: false });
  const markers = L.layerGroup().addTo(map);
  const history = [];  // the waypoints before each change, for undo
  let busy = false, me = null;
  const routed = new WeakMap();  // waypoints -> the route that was made through them
  let good = BR.stale ? null : { waypoints: BR.waypoints, sport: BR.sport };  // the last that has its route
  let again = null;  // what Retry makes again
  if (good && BR.route) routed.set(BR.waypoints, BR.route);

  const $ = id => document.getElementById(id);
  function status(text, retry = false) {
    $('status').hidden = !text;
    $('status-text').textContent = text || '';
    $('retry').hidden = !retry;
  }

  BR.status = status;

  function drawMarkers() {
    markers.clearLayers();
    const n = BR.waypoints.length;
    BR.waypoints.forEach((p, i) => {
      const kind = i === 0 ? 'first' : i === n - 1 ? 'last' : '';
      const m = L.marker(p, { draggable: true, icon: L.divIcon({ className: `waypoint ${kind}`, html: `<span>${i + 1}</span>`, iconSize: [40, 40] }) }).addTo(markers);
      m.on('dragend', () => {
        const next = BR.waypoints.slice(), at = m.getLatLng().wrap();
        next[i] = [at.lat, at.lng];
        change(next);
      });
      const remove = L.DomUtil.create('button');
      remove.type = 'button';
      remove.textContent = 'Remove point';
      remove.addEventListener('click', () => { map.closePopup(); change(BR.waypoints.filter((_, j) => j !== i)); });
      m.bindPopup(remove, { closeButton: false, offset: [0, -8] });
    });
    buttons();
  }

  function buttons() {
    $('undo').disabled = !history.length && !BR.waypoints.length;
    $('clear').disabled = !BR.waypoints.length && !BR.route;
    document.querySelectorAll('#sports button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.sport === BR.sport)));
  }

  // the waypoints become these
  function change(next, remember = true) {
    if (remember) history.push(BR.waypoints);
    BR.waypoints = next;
    drawMarkers();
    replan();
  }

  function replan() {
    BR.stale = BR.waypoints.length >= 2;
    if (!BR.stale) { status(''); BR.setRoute(null); return; }
    BR.persist();
    if (!busy) request();
  }

  async function request() {
    busy = true;
    const waypoints = BR.waypoints, sport = BR.sport;
    const outdated = () => waypoints !== BR.waypoints || sport !== BR.sport;
    status('Routing ...');
    try {
      const route = await BR.api('plan', 'POST', { waypoints, sport });
      // a run drawn with the trail profile, as the running one takes long here: not remembered, Retry asks for the real one
      const standIn = route.stand_in === 'trail';
      if (!standIn) routed.set(waypoints, route);
      if (!outdated()) {
        BR.stale = false;
        good = { waypoints, sport };
        again = null;
        status(standIn ? 'Drawn as a trail run: the running route takes long to work out here. Retry in a moment for it.' : '', standIn);
        BR.setRoute(route);
      }
    } catch (e) {
      if (!outdated()) {
        if (e.offline && good) takeBack(waypoints, sport, e.slow);
        else { status(e.message, true); BR.setRoute(BR.route); }  // the old line stays; nothing to save
      }
    }
    busy = false;
    if (outdated() && BR.stale) request();
  }

  // no connection, or no answer in time (slow): the route these waypoints had before, else back to the last that has one
  function takeBack(waypoints, sport, slow) {
    const had = routed.get(waypoints);
    if (had && had.sport === sport) {
      good = { waypoints, sport };
      BR.stale = false;
      status('');
      BR.setRoute(had);
      return;
    }
    if (history[history.length - 1] === good.waypoints) history.pop();
    Object.assign(BR, { waypoints: good.waypoints, sport: good.sport, stale: false });
    again = () => { BR.sport = sport; change(waypoints); };
    status(slow ? 'The routing server took too long. Try again, or put the points closer together.' : 'No connection: drawing a route needs a connection.', true);
    drawMarkers();
    BR.setRoute(BR.route);
  }

  // a saved, imported or suggested route becomes the working route
  BR.load = saved => {
    history.push(BR.waypoints);
    Object.assign(BR, { waypoints: saved.waypoints || [], sport: saved.sport, savedId: saved.id || null, name: saved.name || '', stale: false });
    status('');
    drawMarkers();
    const { sport, pts, km, gain, loss, key, ways, surfaces } = saved;
    BR.setRoute({ sport, pts, km, gain, loss, key, ways, surfaces });
    good = { waypoints: BR.waypoints, sport };
    routed.set(BR.waypoints, BR.route);
    again = null;
    map.fitBounds(line.getBounds(), { padding: [50, 50] });
  };

  document.addEventListener('routechange', () => {
    const at = BR.route ? BR.route.pts.map(p => [p[0], p[1]]) : [];
    casing.setLatLngs(at);
    line.setLatLngs(at);
    line.setStyle({ dashArray: BR.stale ? '6 8' : null });
    dot.remove();
    buttons();
  });
  document.addEventListener('routehover', e => {
    const p = BR.route && e.detail !== null ? BR.route.pts[e.detail] : null;
    if (p) dot.setLatLng([p[0], p[1]]).addTo(map); else dot.remove();
  });

  let popupOpen = false;
  map.on('popupopen', () => { popupOpen = true; });
  map.on('popupclose', () => setTimeout(() => { popupOpen = false; }, 50));
  map.on('click', e => {
    if (popupOpen) return;  // the tap only closes the popup
    const at = e.latlng.wrap();
    if (BR.pick) {
      const answer = BR.pick;
      BR.pick = null;
      status('');
      answer([at.lat, at.lng]);
      return;
    }
    BR.addWaypoint([at.lat, at.lng]);
  });

  // a route without waypoints (from a file) is replaced by the one being drawn; the saved one stays
  BR.addWaypoint = p => {
    if (!BR.waypoints.length) { BR.savedId = null; BR.name = ''; }
    change([...BR.waypoints, p]);
  };

  $('undo').addEventListener('click', () => {
    if (history.length) change(history.pop(), false);
    else change(BR.waypoints.slice(0, -1), false);
  });
  $('clear').addEventListener('click', () => {
    BR.savedId = null;
    BR.name = '';
    change([]);
  });
  document.querySelectorAll('#sports button').forEach(b => b.addEventListener('click', () => {
    if (BR.sport === b.dataset.sport) return;
    BR.sport = b.dataset.sport;
    BR.persist();
    buttons();
    if (BR.waypoints.length >= 2) replan();
  }));
  $('retry').addEventListener('click', () => { const redo = again; again = null; if (redo) redo(); else replan(); });
  $('locate').addEventListener('click', () => { status('Finding you ...'); map.locate({ setView: true, maxZoom: 14, enableHighAccuracy: true }); });
  map.on('locationfound', e => {
    status('');
    if (me) me.remove();
    me = L.circleMarker(e.latlng, { radius: 8, color: '#fff', weight: 3, fillColor: '#1f6feb', fillOpacity: 1, interactive: false }).addTo(map);
  });
  map.on('locationerror', e => status(e.message));

  new ResizeObserver(() => map.invalidateSize()).observe($('map'));

  // where the map was, else the working route, else Europe
  let view = null;
  try { view = JSON.parse(localStorage.getItem('better-route-view')); } catch (_) {}
  map.setView(view ? view.center : [47, 8], view ? view.zoom : 5);
  map.on('moveend', () => { try { localStorage.setItem('better-route-view', JSON.stringify({ center: map.getCenter(), zoom: map.getZoom() })); } catch (_) {} });

  // the other scripts listen before the kept route is shown
  document.addEventListener('DOMContentLoaded', () => {
    drawMarkers();
    BR.setRoute(BR.route);
    if (!view && BR.route) map.fitBounds(line.getBounds(), { padding: [50, 50] });
    if (BR.stale) replan();
  });
})();
