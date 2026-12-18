/* SeekOut client — vanilla JS + Leaflet + Socket.IO */
'use strict';
(() => {
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (ms) => { ms = Math.max(0, ms); const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
const mins = (ms) => `${Math.max(1, Math.ceil(ms / 60000))} min`;
const miles = (a, b) => { const R = 3958.8, r = Math.PI / 180; const dLa = (b.lat - a.lat) * r, dLn = (b.lng - a.lng) * r; const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const sv = (p) => `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;

let content = null, V = null, sock = null, sess = null, skew = 0, tab = null, sheetMin = false;
let ui = { cat: null, sel: new Set(), drawMode: null, draft: [], lastErr: 0 };
const app = $('#app');

// ------------------------------------------------------------------ utils
function toast(msg, err) { const d = document.createElement('div'); d.textContent = msg; if (err) d.className = 'err'; $('#toast').appendChild(d); setTimeout(() => d.remove(), err ? 5000 : 3000); }
function modal(html, bind) { const m = $('#modal'); m.classList.remove('hidden'); $('.modal-card', m).innerHTML = html; m.onclick = (e) => { if (e.target === m) closeModal(); }; bind && bind($('.modal-card', m)); }
function closeModal() { $('#modal').classList.add('hidden'); }
const T = () => Date.now() + skew;
function emit(ev, data) { return new Promise((res) => { if (!sock) return res({ error: 'Not connected' }); sock.emit(ev, data, (r) => { if (r?.error) toast(r.error, true); res(r || {}); }); }); }
async function api(path, body) { const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Request failed'); return j; }
function saveSess(s) { localStorage.setItem('seekout:' + s.code, JSON.stringify(s)); localStorage.setItem('seekout:last', s.code); }
function loadSess(code) { try { return JSON.parse(localStorage.getItem('seekout:' + code)); } catch { return null; } }
const me = () => V?.me; const R = () => V?.round; const role = () => V?.me?.role; const isHost = () => !!V?.me?.host;
const live = () => V && ['hiding', 'seeking', 'endgame'].includes(V.phase);
const myPlayer = () => V?.players.find((p) => p.id === V.me?.id);

// ---------------------------------------------------------------- routing
async function boot() {
  content = await fetch('/api/content').then((r) => r.json());
  registerSW();
  const m = location.pathname.match(/^\/g\/([A-Za-z0-9]{4,8})/);
  if (m) { const code = m[1].toUpperCase(); const s = loadSess(code); if (s) return connect(s); return landing(code); }
  landing();
}

function landing(joinCode) {
  disconnect();
  const last = localStorage.getItem('seekout:last'); const lastS = last && loadSess(last);
  app.innerHTML = `<div class="landing">
    <div class="logo">Seek<span>Out</span></div>
    <div class="muted">Hide &amp; seek across the Chattanooga metro. Play in person with live GPS, or from home on the map with real transit times.</div>
    ${lastS && !joinCode ? `<div class="card"><div class="row"><div>Rejoin game <b>${esc(last)}</b> as ${esc(lastS.name || 'you')}</div><button class="primary" id="rejoin" style="flex:0">Rejoin</button></div></div>` : ''}
    <div class="card stack"><h3>Join a game</h3>
      <label>Game code</label><input id="jcode" maxlength="8" autocapitalize="characters" placeholder="ABCDE" value="${esc(joinCode || '')}">
      <label>Your name</label><input id="jname" maxlength="24" placeholder="Name" value="${esc(localStorage.getItem('seekout:name') || '')}">
      <button class="primary big" id="join">Join</button></div>
    <div class="card stack"><h3>Start a new game</h3>
      <label>Your name</label><input id="cname" maxlength="24" placeholder="Name" value="${esc(localStorage.getItem('seekout:name') || '')}">
      <label>How are you playing?</label>
      <div class="seg" id="cmode"><button data-v="gps" class="on">📍 In person (GPS)</button><button data-v="home">🏠 At home (map)</button></div>
      <label>Game size</label>
      <div class="seg" id="csize">${Object.entries(content.sizes).map(([k, v]) => `<button data-v="${k}" class="${k === 'medium' ? 'on' : ''}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>
      <div class="small muted" id="csizeinfo"></div>
      <button class="primary big" id="create">Create game</button>
      <div class="small muted">You can change the play area, timers and everything else in the lobby.</div></div>
    <div class="card"><h3>How it works</h3><ol class="small" style="padding-left:18px;margin:0">${content.rules.map((r) => `<li style="margin:4px 0">${esc(r)}</li>`).join('')}</ol>
      <button class="ghost" id="deck" style="margin-top:10px;width:100%">Browse the questions &amp; card deck</button></div>
  </div>`;
  let mode = 'gps', size = 'medium';
  const info = () => { const s = content.sizes[size]; $('#csizeinfo').textContent = `${s.label}: ${s.hideMin} min head start, ${s.zoneMi} mi hiding zone, time bonuses ×${s.bonusMult}.`; };
  info();
  segBind($('#cmode'), (v) => { mode = v; }); segBind($('#csize'), (v) => { size = v; info(); });
  $('#join').onclick = async () => { const code = $('#jcode').value.trim().toUpperCase(); const name = $('#jname').value.trim(); if (!code || !name) return toast('Enter the code and your name', true); localStorage.setItem('seekout:name', name);
    const ex = loadSess(code); if (ex) return go(ex);
    try { const j = await api(`/api/rooms/${code}/join`, { name }); go({ ...j, name }); } catch (e) { toast(e.message, true); } };
  $('#create').onclick = async () => { const name = $('#cname').value.trim(); if (!name) return toast('Enter your name', true); localStorage.setItem('seekout:name', name);
    try { const j = await api('/api/rooms', { name, settings: { mode, size } }); go({ ...j, name }); } catch (e) { toast(e.message, true); } };
  $('#rejoin') && ($('#rejoin').onclick = () => go(lastS));
  $('#deck').onclick = showDeck;
}
function go(s) { saveSess(s); history.replaceState(null, '', `/g/${s.code}`); connect(s); }
function segBind(el, cb) { el.querySelectorAll('button').forEach((b) => (b.onclick = () => { el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); cb(b.dataset.v); })); }

// --------------------------------------------------------------- socket
function connect(s) {
  sess = s; disconnect();
  sock = io({ path: '/socket.io', auth: { code: s.code, token: s.token }, transports: ['websocket', 'polling'] });
  sock.on('state', (v) => { skew = v.now - Date.now(); const prev = V; const first = !V; V = v; if (first) buildGame(); render(); try { detectEvents(prev, v); } catch (e) { console.error(e); } });
  sock.on('connect', reportVis);
  sock.on('fatal', (m) => { toast(m, true); localStorage.removeItem('seekout:' + s.code); V = null; landing(); });
  sock.on('connect_error', () => { if (Date.now() - ui.lastErr > 10000) { ui.lastErr = Date.now(); toast('Reconnecting…', true); } });
}
function disconnect() { if (sock) { sock.disconnect(); sock = null; } V = null; stopGps(); }

// ------------------------------------------------------------ animations
let seenLogT = 0, lastDrawKey = null, seenPending = null, seenAnswered = new Set();
const seenKey = () => `seekout:seen:${V?.code}`;
function loadSeen(v) { try { const o = JSON.parse(localStorage.getItem(`seekout:seen:${v.code}`)) || {}; if (o.n === v.round?.n) return o; } catch { /* none */ } return null; }
function saveSeen(v) { try { localStorage.setItem(`seekout:seen:${v.code}`, JSON.stringify({ n: v.round?.n, t: seenLogT, draw: lastDrawKey, pending: seenPending, ans: [...seenAnswered].slice(-80) })); } catch { /* full */ } }
function detectEvents(prev, v) {
  const r = v.round; let pr = prev?.round;
  const newest = (r?.log || []).reduce((m, e) => Math.max(m, e.t), 0);
  if (!r) return;
  if (!prev || !pr || pr.n !== r.n) {
    // first state on this page load (or a new round): replay anything this device hasn't shown yet
    const seen = loadSeen(v);
    if (!seen) { seenLogT = newest; lastDrawKey = r.drawPending ? r.drawPending.cards.map((c) => c.uid).join() : null; seenPending = r.pending; seenAnswered = new Set(r.questions.filter((q) => q.status !== 'pending').map((q) => q.id)); saveSeen(v); return; }
    seenLogT = seen.t || 0; lastDrawKey = seen.draw || null; seenPending = seen.pending || null; seenAnswered = new Set(seen.ans || []);
    pr = { pending: seenPending, questions: r.questions.map((q) => ({ id: q.id, status: seenAnswered.has(q.id) ? q.status : 'pending' })) };
  }
  const myRole = v.me?.role;
  if (myRole === 'hider') {
    if (r.pending && r.pending !== pr.pending && r.pending !== seenPending) {
      const q = r.questions.find((x) => x.id === r.pending);
      if (q) { FX.question(q, content.categories[q.cat]); tab = 'hider'; render(); }
    }
    seenPending = r.pending;
    const key = r.drawPending ? r.drawPending.cards.map((c) => c.uid).join() : null;
    if (key && key !== lastDrawKey) { FX.draw(r.drawPending.cards, r.drawPending.keep, cardHtml); tab = 'hider'; render(); }
    lastDrawKey = key;
  } else {
    for (const e of [...(r.log || [])].reverse()) {
      if (e.t <= seenLogT || e.kind !== 'curse') continue;
      const m = e.msg.match(/^Curse cast: (.+?)(?: \((.+)\))?(?:\. Note: (.*))?$/);
      const def = m && content.curses.find((c) => c.name === m[1]);
      if (def) FX.curse(def, m[2] || '', m[3] || '', cardHtml);
    }
    for (const q of r.questions) {
      if (q.status === 'pending' || seenAnswered.has(q.id)) continue;
      const was = pr.questions.find((x) => x.id === q.id);
      if (!was || was.status === 'pending') FX.answer(q, content.categories[q.cat]);
    }
  }
  for (const q of r.questions) if (q.status !== 'pending') seenAnswered.add(q.id);
  seenLogT = Math.max(seenLogT, newest);
  saveSeen(v);
}

// ------------------------------------------------------------ notifications
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let swReg = null;
async function registerSW() { if (!('serviceWorker' in navigator) || !window.isSecureContext) return null; try { swReg = await navigator.serviceWorker.register('/sw.js', { scope: '/' }); } catch { swReg = null; } return swReg; }
function pushState() {
  if (!window.isSecureContext) return 'insecure';
  if (isIOS() && !standalone()) return 'ios-home';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission === 'granted' && localStorage.getItem(`seekout:push:${V?.code}`) === '1') return 'on';
  return 'off';
}
function urlB64(b) { const p = '='.repeat((4 - (b.length % 4)) % 4); const raw = atob((b + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...raw].map((c) => c.charCodeAt(0))); }
async function enablePush() {
  const st = pushState();
  if (st === 'insecure') return toast('Notifications need the secure link (https). Open the game from its https:// address.', true);
  if (st === 'ios-home') return modal(`<h3 style="margin-top:0">Add SeekOut to your Home Screen</h3><p>On iPhone, notifications only work for apps on the Home Screen.</p><ol><li>Tap the <b>Share</b> button in Safari</li><li>Tap <b>Add to Home Screen</b></li><li>Open SeekOut from the new icon and tap 🔔 again</li></ol><button class="ghost" style="width:100%" onclick="document.getElementById('modal').classList.add('hidden')">OK</button>`);
  if (st === 'unsupported') return toast('This browser can\u2019t do notifications.', true);
  if (st === 'denied') return toast('Notifications are blocked for this site. Allow them in your browser\u2019s site settings.', true);
  try {
    const perm = await Notification.requestPermission(); if (perm !== 'granted') return toast('Notifications not allowed', true);
    const reg = swReg || await registerSW(); if (!reg) throw new Error('Could not start the notification worker.');
    await navigator.serviceWorker.ready;
    const { key } = await fetch('/api/push-key').then((r) => r.json());
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(key) });
    const r = await emit('pushSub', { sub: sub.toJSON() });
    if (r.ok) { localStorage.setItem(`seekout:push:${V.code}`, '1'); toast('🔔 Notifications on'); render(); }
  } catch (e) { toast(e.message || 'Could not turn on notifications', true); }
}
function pushBanner() {
  const st = pushState(); if (st === 'on') return '';
  const txt = { insecure: 'Notifications need the https:// link to this game.', 'ios-home': 'Add SeekOut to your Home Screen to get notifications.', unsupported: 'This browser can\u2019t show notifications.', denied: 'Notifications are blocked for this site.', off: 'Turn on notifications so you know when questions, curses and answers arrive while your phone is locked.' }[st];
  return `<div class="banner" style="display:flex;gap:10px;align-items:center"><div style="flex:1" class="small">🔔 ${txt}</div>${['off', 'ios-home'].includes(st) ? '<button class="primary" id="pushOn" style="flex:0;white-space:nowrap">Turn on</button>' : ''}</div>`;
}
function reportVis() { if (sock?.connected) sock.emit('vis', { visible: document.visibilityState === 'visible' }); }
document.addEventListener('visibilitychange', reportVis);

function demoFx() {
  const pc = (id) => content.powerups.find((p) => p.id === id);
  const cu = (id) => content.curses.find((c) => c.id === id);
  const cards = [{ uid: 'd1', type: 'time', name: '+8 min', minutes: 8, text: 'Time bonus. Adds 8 minutes to your score if it\u2019s in your hand when you\u2019re found.' },
    { uid: 'd2', type: 'power', id: 'veto', name: pc('veto').name, text: pc('veto').text },
    { uid: 'd3', type: 'curse', id: 'fog', name: cu('fog').name, text: cu('fog').text, cost: cu('fog').cost }];
  const qc = content.categories.radar;
  FX.question({ by: 'Dylan', text: qc.options[4].text, deadline: T() + 5 * 60000 }, qc);
  FX.draw(cards, 1, cardHtml);
  FX.curse(cu('coin'), 'tails, their next question will be canceled', '', cardHtml);
  FX.curse(cu('dice'), 'rolled a 4: no questions for 12 min', '', cardHtml);
  FX.answer({ text: content.categories.thermometer.options[1].text, answer: 'hotter', answerText: 'Hotter.', status: 'answered' }, content.categories.thermometer);
}

// ------------------------------------------------------------------ GPS
let watchId = null, lastSent = null, wake = null;
function startGps() {
  if (watchId != null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition((p) => {
    const pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
    const t = Date.now();
    if (!lastSent || t - lastSent.t > 15000 || (t - lastSent.t > 3000 && miles(lastSent, pos) > 0.008)) { lastSent = { ...pos, t }; emit('gps', pos); }
  }, (e) => toast('Location: ' + e.message, true), { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  if ('wakeLock' in navigator) navigator.wakeLock.request('screen').then((w) => (wake = w)).catch(() => {});
}
function stopGps() { if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; } if (wake) { wake.release().catch(() => {}); wake = null; } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && watchId != null && 'wakeLock' in navigator) navigator.wakeLock.request('screen').then((w) => (wake = w)).catch(() => {}); });

// ------------------------------------------------------------------ map
let map, L_ = {};
function buildGame() {
  app.innerHTML = `<div class="game"><div class="topbar"><div class="phase" id="phase"></div><button class="fab" id="recenter" title="Center on me">◎</button><button class="fab" id="menu" title="Menu">☰</button></div>
    <div id="map"></div>
    <div class="sheet" id="sheet"><div class="grab" id="grab"></div><div class="tabs" id="tabs"></div><div class="sheet-body" id="body"></div></div></div>`;
  map = L.map('map', { zoomControl: false, attributionControl: true, tap: true }).setView([35.05, -85.3], 11);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', { maxZoom: 20, subdomains: 'abcd', attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors © <a href="https://carto.com/attributions">CARTO</a>' }).addTo(map);
  for (const k of ['area', 'shade', 'shapes', 'zone', 'players', 'path', 'draft']) L_[k] = L.layerGroup().addTo(map);
  map.on('click', onMapClick);
  $('#grab').onclick = () => { sheetMin = !sheetMin; $('#sheet').classList.toggle('min', sheetMin); setTimeout(() => map.invalidateSize(), 250); };
  $('#recenter').onclick = () => { const p = myPlayer()?.pos; if (p) map.setView([p.lat, p.lng], Math.max(map.getZoom(), 14)); else fitArea(); };
  $('#menu').onclick = showMenu;
  setTimeout(() => { map.invalidateSize(); fitArea(); }, 50);
  setInterval(tickClock, 1000);
}
function fitArea() { try { const g = L.geoJSON(V.settings.area); map.fitBounds(g.getBounds(), { padding: [20, 20] }); } catch { /* none */ } }

function ringsOf(geom) { if (!geom) return []; const g = geom.geometry || geom; if (g.type === 'Polygon') return [g.coordinates]; if (g.type === 'MultiPolygon') return g.coordinates; return []; }
const ll = (c) => [c[1], c[0]];

function drawMap() {
  const r = R();
  L_.area.clearLayers(); L_.shade.clearLayers(); L_.shapes.clearLayers(); L_.zone.clearLayers(); L_.players.clearLayers(); L_.path.clearLayers();
  L.geoJSON(V.settings.area, { style: { color: '#ffb020', weight: 2, dashArray: '6 6', fill: false }, interactive: false }).addTo(L_.area);
  if (V.settings.mode === 'home' && V.settings.start && (V.phase === 'lobby' || V.phase === 'over')) L.circleMarker([V.settings.start.lat, V.settings.start.lng], { radius: 7, color: '#fff', fillColor: '#4c8dff', fillOpacity: 1 }).bindTooltip('Start').addTo(L_.area);
  if (r && r.remaining && role() !== 'hider') {
    // shade everything outside the remaining area
    const world = [[-89, -179], [-89, 179], [89, 179], [89, -179]];
    const polys = ringsOf(r.remaining);
    const holes = polys.map((p) => p[0].map(ll));
    L.polygon([world, ...holes], { stroke: false, fillColor: '#000', fillOpacity: 0.45, interactive: false }).addTo(L_.shade);
    for (const p of polys) for (const inner of p.slice(1)) L.polygon(inner.map(ll), { stroke: false, fillColor: '#000', fillOpacity: 0.45, interactive: false }).addTo(L_.shade);
    L.geoJSON(r.remaining, { style: { color: '#3ecf8e', weight: 1.5, fill: false }, interactive: false }).addTo(L_.shade);
  }
  if (r) for (const s of r.shapes || []) {
    if (s.type === 'circle') L.circle([s.center.lat, s.center.lng], { radius: s.mi * 1609.34, color: '#4c8dff', weight: 1.5, fill: false, dashArray: '4 4' }).addTo(L_.shapes);
    if (s.type === 'line') { L.polyline([[s.a.lat, s.a.lng], [s.b.lat, s.b.lng]], { color: s.answer === 'hotter' ? '#ff6a3d' : '#4c8dff', weight: 3 }).addTo(L_.shapes); L.circleMarker([s.b.lat, s.b.lng], { radius: 5, color: '#fff' }).addTo(L_.shapes); }
    if (s.type === 'poi') for (const p of s.pois.slice(0, 50)) L.circleMarker([p.lat, p.lng], { radius: 5, color: '#fff', weight: 1, fillColor: '#b36bff', fillOpacity: 0.9 }).bindTooltip(esc(p.name)).addTo(L_.shapes);
  }
  if (r?.zone) L.circle([r.zone.center.lat, r.zone.center.lng], { radius: r.zone.mi * 1609.34, color: '#ff4d6d', weight: 2, fillOpacity: 0.08 }).bindTooltip('Hiding zone').addTo(L_.zone);
  if (r) for (const z of r.oldZones || []) if (z) L.circle([z.center.lat, z.center.lng], { radius: z.mi * 1609.34, color: '#999', weight: 1, dashArray: '3 5', fill: false }).bindTooltip('Old hiding zone').addTo(L_.zone);
  if (r?.hiderPos && (role() === 'hider' || V.phase === 'over' || role() === 'spectator')) L.marker([r.hiderPos.lat, r.hiderPos.lng], { icon: L.divIcon({ className: '', html: `<span class="p-marker hider">🙈 Hider</span>` }) }).addTo(L_.players);
  if (r?.thermoStart) L.circleMarker([r.thermoStart.lat, r.thermoStart.lng], { radius: 6, color: '#ff6a3d', fillOpacity: 0.6 }).bindTooltip('Thermometer start').addTo(L_.players);
  for (const p of V.players) {
    if (!p.pos) continue;
    const mine = p.id === V.me.id;
    if (mine) L.marker([p.pos.lat, p.pos.lng], { icon: L.divIcon({ className: '', html: '<div class="me-marker"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), zIndexOffset: 1000 }).addTo(L_.players);
    else L.marker([p.pos.lat, p.pos.lng], { icon: L.divIcon({ className: '', html: `<span class="p-marker ${p.role}">${esc(p.name)}</span>` }) }).addTo(L_.players);
    if (mine && p.transit?.path) { L.polyline(p.transit.path, { color: '#4c8dff', weight: 4, opacity: 0.7 }).addTo(L_.path); L.circleMarker([p.transit.to.lat, p.transit.to.lng], { radius: 6, color: '#4c8dff' }).addTo(L_.path); }
  }
  drawDraft();
}

function onMapClick(e) {
  const at = { lat: e.latlng.lat, lng: e.latlng.lng };
  if (ui.drawMode === 'poly') { ui.draft.push(at); drawDraft(); return; }
  if (ui.drawMode === 'circle') { ui.draft = [at]; drawDraft(); return; }
  if (ui.drawMode === 'start') { ui.drawMode = null; emit('settings', { start: at }).then((r) => r.ok && toast('Start point set')); return; }
  if (!V || V.settings.mode !== 'home' || !live() || role() === 'spectator') return;
  const p = myPlayer(); const here = p?.pos;
  const html = [`<div class="small muted">${here ? `${miles(here, at).toFixed(2)} mi from you` : ''}</div>`];
  const can = !(role() === 'seeker' && V.phase === 'hiding');
  if (can) {
    html.push(`<div class="row" style="margin-top:6px"><button class="primary" data-m="transit">🚌 Transit</button><button data-m="walk">🚶 Walk</button>${V.settings.allowDrive ? '<button data-m="drive">🚗 Drive</button>' : ''}</div>`);
  }
  if (role() === 'seeker' && (V.phase === 'seeking' || V.phase === 'endgame') && here && miles(here, at) <= 0.1) html.push('<button class="good" data-search style="width:100%;margin-top:6px">🔍 Search this spot</button>');
  html.push(`<a href="${sv(at)}" target="_blank" rel="noopener" class="small" style="display:block;margin-top:8px;color:#9ab">Street View here ↗</a>`);
  const pop = L.popup().setLatLng(e.latlng).setContent(`<div style="min-width:200px">${html.join('')}</div>`).openOn(map);
  const el = pop.getElement();
  el.querySelectorAll('[data-m]').forEach((b) => (b.onclick = async () => { b.disabled = true; b.textContent = 'Routing…'; const r = await emit('travel', { to: at, mode: b.dataset.m }); map.closePopup(); if (r.ok) toast(`${r.summary} · arrives in ${Math.max(1, Math.round(r.minutes))} min${V.settings.speed !== 'real' ? ` (real: ${Math.round(r.realMinutes)} min)` : ''}`); }));
  const s = el.querySelector('[data-search]'); if (s) s.onclick = async () => { map.closePopup(); const r = await emit('search', { at }); if (r.ok) toast(r.found ? '🎉 Found them!' : 'Nobody here…', !r.found); };
}
function drawDraft() {
  L_.draft.clearLayers();
  if (ui.drawMode === 'poly' && ui.draft.length) { L.polyline(ui.draft.map((p) => [p.lat, p.lng]), { color: '#fff', dashArray: '4 4' }).addTo(L_.draft); ui.draft.forEach((p) => L.circleMarker([p.lat, p.lng], { radius: 4, color: '#fff' }).addTo(L_.draft)); }
  if (ui.drawMode === 'circle' && ui.draft[0]) L.circle([ui.draft[0].lat, ui.draft[0].lng], { radius: (+($('#circR')?.value) || 5) * 1609.34, color: '#fff', dashArray: '4 4', fill: false }).addTo(L_.draft);
}

// ------------------------------------------------------------- top bar
function tickClock() {
  if (!V || !$('#phase')) return;
  const r = R(); const t = T(); let big = '', small = '';
  const roleTxt = `<span class="pill ${role()}">${role()}</span>`;
  if (V.phase === 'lobby') { big = 'Lobby'; small = `Code <b>${V.code}</b> · ${V.players.length} player${V.players.length > 1 ? 's' : ''}`; }
  else if (V.phase === 'hiding') { big = fmt(r.hideEndsAt - t); small = `${roleTxt} Hiding period · round ${r.n}`; }
  else if (V.phase === 'seeking' || V.phase === 'endgame') {
    big = fmt(t - (r.seekStartedAt || r.hideEndsAt));
    small = `${roleTxt} ${V.phase === 'endgame' ? '<b style="color:#ff4d6d">ENDGAME</b>' : 'Seeking'} · round ${r.n}`;
    if (r.moveUntil > t) small += ` · hider moving ${fmt(r.moveUntil - t)}`;
  } else if (V.phase === 'over') { big = 'Round over'; small = `Code ${V.code}`; }
  const tr = myPlayer()?.transit; if (tr) small += ` · 🚌 arriving in ${fmt(tr.arriveAt - t)}`;
  $('#phase').innerHTML = `<div class="t">${big}</div><div class="l">${small}</div>`;
  document.querySelectorAll('[data-until]').forEach((el) => { el.textContent = fmt(+el.dataset.until - t); });
  document.querySelectorAll('[data-since]').forEach((el) => { el.textContent = fmt(t - +el.dataset.since); });
}

// --------------------------------------------------------------- render
function tabsFor() {
  if (V.phase === 'lobby' || V.phase === 'over') return [['lobby', V.phase === 'over' ? '🏁 Results' : '👥 Lobby'], ['settings', '⚙️ Game'], ['log', '📜 Log']];
  if (role() === 'hider') return [['hider', '🙈 Hider'], ['cards', `🃏 Hand (${R().handCount})`], ['log', '📜 Log'], ['players', '👥']];
  if (role() === 'seeker') return [['ask', '❓ Ask'], ['qa', '💬 Answers'], ['log', '📜 Log'], ['players', '👥']];
  return [['qa', '💬 Answers'], ['log', '📜 Log'], ['players', '👥']];
}
let lastPhase = null;
function render() {
  if (!$('#map')) buildGame();
  if (V.settings.mode === 'gps' && live() && role() !== 'spectator') startGps(); else stopGps();
  const tabs = tabsFor();
  if (lastPhase !== V.phase || !tabs.some((x) => x[0] === tab)) { tab = tabs[0][0]; if (lastPhase && lastPhase !== V.phase) { if (V.phase === 'seeking') toast('🏃 Seekers, go!'); if (V.phase === 'endgame') toast('🚨 Endgame!'); if (V.phase === 'over') fitArea(); } lastPhase = V.phase; }
  const r = R();
  const dots = { hider: role() === 'hider' && r && (r.pending || r.drawPending || r.overLimit || r.claim || (r.pickCat && !r.pickCat.cat)), ask: role() === 'seeker' && r && !r.pending && !r.blockReason };
  $('#tabs').innerHTML = tabs.map(([k, l]) => `<button data-t="${k}" class="${k === tab ? 'on' : ''}">${l}${dots[k] && k !== tab ? '<span class="dot"></span>' : ''}</button>`).join('');
  $('#tabs').querySelectorAll('button').forEach((b) => (b.onclick = () => { tab = b.dataset.t; render(); }));
  const body = $('#body'); const scroll = body.scrollTop;
  const ae = document.activeElement; const typing = ae && body.contains(ae) && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && ae.type !== 'checkbox';
  if (typing && body.dataset.tab === tab) { drawMap(); tickClock(); return; } // don't wipe what you're typing
  body.dataset.tab = tab;
  const views = { lobby: vLobby, settings: vSettings, log: vLog, players: vPlayers, hider: vHider, cards: vCards, ask: vAsk, qa: vQA };
  body.innerHTML = views[tab]();
  bindView(tab, body);
  body.scrollTop = scroll;
  drawMap(); tickClock();
}

// ------------------------------------------------------------- views
function shareBlock() {
  const url = `${location.origin}/g/${V.code}`;
  return `<div class="card center" style="margin-top:0"><div class="small muted">Game code</div><div class="kbd">${V.code}</div>
    <div class="row" style="margin-top:10px"><button id="copy">📋 Copy invite link</button>${navigator.share ? '<button id="share">📤 Share</button>' : ''}</div></div>`;
}
function vLobby() {
  const last = V.history[V.history.length - 1];
  const h = [];
  if (V.phase === 'over' && last) {
    h.push(`<div class="banner good"><b>${esc(last.hiders.join(' & '))}</b> lasted <b>${last.seekMin} min</b> + ${last.bonusMin} min bonus = <b>${last.totalMin} min</b> (${last.questions} questions).</div>`);
  }
  h.push(pushBanner());
  h.push(shareBlock());
  h.push(`<h3 style="margin:14px 0 4px">Players</h3><div class="players">${V.players.map((p) => `<div class="p"><span class="dotc ${p.connected ? 'on' : ''}"></span><span class="nm">${esc(p.name)}${p.host ? ' 👑' : ''}${p.id === V.me.id ? ' (you)' : ''}</span>
    ${isHost() || p.id === V.me.id ? `<select data-role="${p.id}">${['seeker', 'hider', 'spectator'].map((x) => `<option ${p.role === x ? 'selected' : ''}>${x}</option>`).join('')}</select>` : `<span class="pill ${p.role}">${p.role}</span>`}
    ${isHost() && !p.host ? `<button class="ghost" data-kick="${p.id}" style="padding:6px 9px">✕</button>` : ''}</div>`).join('')}</div>`);
  if (isHost()) h.push(`<button class="primary big" id="start" style="width:100%;margin-top:12px">${V.phase === 'over' ? '▶ Start next round' : '▶ Start round'}</button><div class="small muted center" style="margin-top:6px">Pick who hides first. Swap roles between rounds and compare times.</div>`);
  else h.push('<div class="banner">Waiting for the host to start.</div>');
  if (V.history.length) h.push(leaderboard());
  return h.join('');
}
function leaderboard() {
  const rows = [...V.history].sort((a, b) => b.totalMin - a.totalMin);
  return `<h3 style="margin:16px 0 4px">Leaderboard</h3><table class="lb"><tr><th>#</th><th>Hider</th><th>Hidden</th><th>Bonus</th><th>Total</th></tr>${rows.map((x, i) => `<tr><td>${i + 1}</td><td>${esc(x.hiders.join(' & '))}<div class="small muted">R${x.n} · ${x.mode === 'home' ? 'home' : 'GPS'} · ${x.size}</div></td><td>${x.seekMin}m</td><td>+${x.bonusMin}m</td><td><b>${x.totalMin}m</b></td></tr>`).join('')}</table>`;
}
function vSettings() {
  const s = V.settings; const dis = isHost() ? '' : 'disabled';
  const seg = (id, opts, cur) => `<div class="seg" id="${id}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(cur) === String(v) ? 'on' : ''}" ${dis}>${l}</button>`).join('')}</div>`;
  const sz = V.sizes[s.size];
  return `${isHost() ? '' : '<div class="banner">Only the host can change these.</div>'}
  <label>Mode</label>${seg('smode', [['gps', '📍 In person'], ['home', '🏠 At home']], s.mode)}
  <label>Size</label>${seg('ssize', Object.keys(V.sizes).map((k) => [k, k[0].toUpperCase() + k.slice(1)]), s.size)}
  <div class="small muted">${esc(sz.label)}: ${sz.zoneMi} mi hiding zone, answers due in ${sz.answerMin} min (photos ${sz.photoMin}), time bonuses ×${sz.bonusMult}.</div>
  <label>Head start (minutes)</label><input id="shide" type="number" min="1" max="600" value="${s.hideMin || sz.hideMin}" ${dis}>
  <label>Play area</label><div class="banner" style="margin:0">📍 ${esc(s.area?.properties?.name || 'Chattanooga metro')}: everything inside the dotted line on the map.</div>
  ${s.mode === 'home' ? `<label>Travel speed (at home)</label>${seg('sspeed', [['real', 'Real ETA'], ['2x', '2× faster'], ['4x', '4× faster'], ['instant', 'Instant']], s.speed)}
  <div class="small muted">Real ETA = you wait exactly as long as the real trip would take, including waiting for the next bus. ${V.google ? 'Using Google transit times.' : '<b>No Google key set</b>: using free transit data where available, otherwise walking time.'}</div>
  <label class="row" style="color:var(--text)"><input type="checkbox" id="sdrive" style="width:auto;flex:0" ${s.allowDrive ? 'checked' : ''} ${dis}> Allow driving</label>
  ${isHost() ? `<button id="setStart" style="margin-top:6px;width:100%">📍 ${s.start ? 'Change' : 'Set'} where everyone starts (tap map)</button>` : ''}` : ''}
  <label class="row" style="color:var(--text)"><input type="checkbox" id="sseen" style="width:auto;flex:0" ${s.hiderSeesSeekers ? 'checked' : ''} ${dis}> Hider can see seekers on the map</label>
  <button class="ghost" id="deck" style="margin-top:12px;width:100%">📖 Rules, questions &amp; card deck</button>`;
}
function vPlayers() {
  return `<div class="players">${V.players.map((p) => `<div class="p"><span class="dotc ${p.connected ? 'on' : ''}"></span><span class="nm">${esc(p.name)}${p.host ? ' 👑' : ''}</span><span class="pill ${p.role}">${p.role}</span>${p.transit?.summary ? `<span class="small muted">${esc(p.transit.summary)}</span>` : ''}</div>`).join('')}</div>
  ${isHost() && live() ? `<div class="row wrap" style="margin-top:12px">${V.phase === 'hiding' ? '<button id="skip">⏭ End hiding now</button>' : ''}<button class="danger" id="abort">End round (no score)</button></div>` : ''}
  ${V.history.length ? leaderboard() : ''}`;
}
function vLog() {
  const r = R();
  return `<div class="row" style="margin-bottom:8px"><input id="chat" placeholder="Message everyone…" maxlength="200"><button id="send" style="flex:0">Send</button></div>
  <div class="log">${(r?.log || []).map((e) => `<div class="e ${e.kind}"><span class="tm">${new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>${esc(e.msg)}${e.photo ? `<a href="${esc(e.photo)}" target="_blank"><img src="${esc(e.photo)}" loading="lazy"></a>` : ''}</div>`).join('') || '<div class="muted">Nothing yet.</div>'}</div>`;
}
function qCard(q) {
  const st = { pending: '⏳ Waiting', answered: '', vetoed: '🚫', canceled: '🪙', expired: '⌛' }[q.status] || '';
  return `<div class="q"><div class="small muted">${content.categories[q.cat].icon} ${content.categories[q.cat].label} · ${esc(q.by)} · ${new Date(q.askedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${q.randomized ? ' · randomized' : ''}</div>
    <div>${esc(q.text)}</div>${q.status === 'pending' ? `<div class="a">${st} · due in <span data-until="${q.deadline}"></span></div>` : `<div class="a">${st} ${esc(q.answerText || '')}</div>`}
    ${q.photo ? `<a href="${esc(q.photo)}" target="_blank"><img src="${esc(q.photo)}" loading="lazy"></a>` : ''}</div>`;
}
function vQA() { const r = R(); return (r?.questions || []).map(qCard).join('') || '<div class="muted">No questions yet.</div>'; }

function effectsBlock() {
  const r = R(); if (!r) return '';
  const h = [];
  const names = { block: 'No questions', blockCat: 'Category blocked', fog: 'Map hidden', blind: 'Can\u2019t see teammates', slow: 'Slow travel', freeze: 'Frozen' };
  for (const e of r.effects) h.push(`<div class="banner curse">🔮 <b>${esc(e.from)}</b>: ${names[e.kind] || e.kind}${e.cat ? ` (${content.categories[e.cat].label})` : ''}${e.mult ? ` ×${e.mult}` : ''} · <span data-until="${e.until}"></span></div>`);
  if (role() !== 'hider') {
    for (const t of r.tasks.filter((x) => !x.done)) h.push(`<div class="banner curse">🔮 <b>${esc(t.name)}</b><div class="small">${esc(t.text)}</div>${t.note ? `<div class="small"><b>Hider says:</b> ${esc(t.note)}</div>` : ''}
      <div class="row" style="margin-top:8px"><label class="ghost" style="margin:0"><button class="ghost" data-taskphoto="${t.id}" style="width:100%">📷 Send photo</button></label><button class="good" data-task="${t.id}">Done</button></div></div>`);
    if (r.riddle && !r.riddle.solved) h.push(`<div class="banner curse">🧩 <b>${esc(r.riddle.from)}</b><div>${esc(r.riddle.q)}</div><div class="row" style="margin-top:6px"><input id="riddleA" placeholder="Answer"><button id="riddleGo" style="flex:0">Try</button></div></div>`);
    if (r.pickCat) h.push(`<div class="banner curse">🔮 Tied Hands: ${r.pickCat.cat ? `your next question must be <b>${content.categories[r.pickCat.cat].label}</b>` : 'waiting for the hider to choose your next category'}</div>`);
  }
  if (r.frozenUntil > T()) h.push(`<div class="banner bad">🧊 Seekers frozen · <span data-until="${r.frozenUntil}"></span></div>`);
  return h.join('');
}

function travelBlock() {
  if (V.settings.mode !== 'home') return '';
  const p = myPlayer(); const tr = p?.transit;
  if (tr) return `<div class="banner">🚌 ${esc(tr.summary || 'Traveling')} · arrives in <span data-until="${tr.arriveAt}"></span></div>`;
  return `<div class="small muted" style="margin-bottom:8px">Tap the map to travel${p?.pos ? ` · <a href="${sv(p.pos)}" target="_blank" style="color:#9ab">Street View where you are ↗</a>` : ''}</div>`;
}

function vAsk() {
  const r = R(); const h = [pushBanner(), travelBlock(), effectsBlock()];
  if (V.phase === 'hiding') { h.push(`<div class="banner">The hider has a head start. Seeking begins in <b><span data-until="${r.hideEndsAt}"></span></b>.${V.settings.mode === 'home' ? ' Plan your route!' : ''}</div>`); return h.join(''); }
  if (V.phase === 'endgame') h.push(`<div class="banner bad"><b>Endgame!</b> You\u2019re in the hiding zone and the hider can\u2019t move. ${V.settings.mode === 'home' ? 'Travel around and tap the map to search spots within 500 ft of you.' : 'Spot them in person, then tap below.'}</div>`);
  if (V.settings.mode === 'gps' && (V.phase === 'endgame' || V.phase === 'seeking')) h.push(`<button class="good big" id="claim" style="width:100%;margin-bottom:10px">🎉 We found them!</button>`);
  const pq = r.questions.find((q) => q.id === r.pending);
  if (pq) h.push(`<div class="banner">⏳ Waiting for the answer to: <b>${esc(pq.text)}</b> · due in <span data-until="${pq.deadline}"></span></div>`);
  else if (r.blockReason) h.push(`<div class="banner bad">${esc(r.blockReason)}</div>`);
  h.push(`<div class="cats">${Object.entries(content.categories).map(([k, c]) => {
    const left = c.options.filter((o) => !r.asked.includes(`${k}:${o.id}`)).length;
    return `<div class="cat ${ui.cat === k ? 'on' : ''}" data-cat="${k}"><div class="i">${c.icon}</div><div class="n">${c.label}</div><div class="d">draw ${c.draw}, keep ${c.keep} · ${left} left</div></div>`; }).join('')}</div>`);
  if (ui.cat) {
    const c = content.categories[ui.cat];
    h.push(`<div class="small muted" style="margin-top:10px">${esc(c.blurb)}</div>`);
    if (ui.cat === 'thermometer') {
      const p = myPlayer()?.pos; const st = r.thermoStart;
      h.push(`<div class="banner" style="margin-top:8px">${st ? `Start marked. You\u2019ve moved <b>${p ? miles(st, p).toFixed(2) : '?'} mi</b> from it.` : 'Mark where you are now, travel, then ask.'}<div class="row" style="margin-top:6px"><button id="thermo">📍 ${st ? 'Re-mark' : 'Mark'} start here</button></div></div>`);
    }
    h.push(`<div class="opts">${c.options.map((o) => { const used = r.asked.includes(`${ui.cat}:${o.id}`); return `<button class="opt ${used ? 'used' : ''}" data-ask="${esc(o.id)}" ${used || pq || r.blockReason ? 'disabled' : ''}>${esc(o.text)}</button>`; }).join('')}</div>`);
  }
  return h.join('');
}

function cardHtml(c, opts = {}) {
  const k = { time: 'Time bonus', power: 'Powerup', curse: 'Curse' }[c.type];
  return `<div class="gcard ${c.type} ${opts.sel ? 'sel' : ''}" data-card="${c.uid}">${c.cost ? `<span class="cost">discard ${c.cost}</span>` : ''}<div class="k">${k}</div><div class="nm">${esc(c.name)}</div><div class="tx">${esc(c.text)}</div></div>`;
}

function vHider() {
  const r = R(); const t = T(); const h = [pushBanner()];
  if (r.outOfZone) h.push('<div class="banner bad">⚠️ You\u2019re outside your hiding zone! Get back in. Answers use your last spot inside the zone.</div>');
  if (V.phase === 'hiding') h.push(`<div class="banner">Go hide! The seekers start in <b><span data-until="${r.hideEndsAt}"></span></b>. When it ends, a ${r.zoneMi} mi zone locks around wherever you are.${V.settings.mode === 'home' ? ' Tap the map to travel. Trips take as long as the real ones.' : ''}</div>`);
  h.push(travelBlock());
  if (V.phase === 'endgame') h.push('<div class="banner bad">🚨 A seeker is in your zone. You\u2019re frozen. Stay put!</div>');
  if (r.moveUntil > t) h.push(`<div class="banner">📦 Relocating: pick your new spot. The new zone locks in <span data-until="${r.moveUntil}"></span>.</div>`);
  if (r.claim) h.push(`<div class="banner bad"><b>${esc(r.claim.by)}</b> says they found you.<div class="row" style="margin-top:8px"><button class="good" id="confirm">Yes, found</button><button id="deny">Not me</button></div></div>`);
  if (r.pickCat && !r.pickCat.cat) h.push(`<div class="banner curse">🔮 Tied Hands: choose the seekers\u2019 next category<div class="row wrap" style="margin-top:6px">${Object.entries(content.categories).map(([k, c]) => `<button data-pick="${k}">${c.icon} ${c.label}</button>`).join('')}</div></div>`);
  const pq = r.questions.find((q) => q.id === r.pending);
  if (pq) {
    const c = content.categories[pq.cat];
    const has = (id) => r.hand.find((x) => x.type === 'power' && x.id === id);
    h.push(`<div class="card" style="margin-top:0;border-color:var(--accent)"><div class="small muted">${c.icon} ${c.label} from ${esc(pq.by)} · due in <b><span data-until="${pq.deadline}"></span></b></div><div style="font-weight:700;margin:4px 0 8px">${esc(pq.text)}</div>
      ${c.photo ? `${V.settings.mode === 'home' && r.hiderPos ? `<a href="${sv(r.hiderPos)}" target="_blank" class="small" style="color:#9ab">Open Street View at your spot ↗</a> then screenshot it.` : ''}
        <input type="file" id="photo" accept="image/*" ${V.settings.mode === 'gps' ? 'capture="environment"' : ''} style="margin-top:8px"><button class="primary" id="sendPhoto" style="width:100%;margin-top:8px">📷 Send photo</button>`
        : `<div class="banner good" style="margin:0">Your honest answer: <b>${esc(r.pendingPreview || '…')}</b></div><button class="primary" id="answer" style="width:100%;margin-top:8px">Send answer</button>`}
      <div class="row" style="margin-top:8px">${has('veto') ? `<button data-play="${has('veto').uid}">🚫 Veto</button>` : ''}${has('randomize') ? `<button data-play="${has('randomize').uid}">🎲 Randomize</button>` : ''}</div>
      <div class="small muted" style="margin-top:6px">You\u2019ll draw ${c.draw} and keep ${c.keep}. If time runs out, it\u2019s answered for you${c.photo ? ' (photos: no cards)' : ''}.</div></div>`);
  } else if (live() && V.phase !== 'hiding') h.push('<div class="muted" style="margin-bottom:10px">No question waiting. Play cards from your hand any time.</div>');
  if (r.drawPending) h.push(drawChooser());
  if (r.overLimit) h.push(`<div class="banner bad">Hand limit ${r.handLimit}. Discard ${r.overLimit}: open your Hand tab.</div>`);
  if (V.settings.mode === 'gps' && (V.phase === 'seeking' || V.phase === 'endgame')) h.push('<button class="danger" id="foundMe" style="width:100%;margin-top:10px">I\u2019ve been found</button>');
  h.push(`<h3 style="margin:14px 0 6px">Questions so far</h3>${r.questions.map(qCard).join('') || '<div class="muted">None yet.</div>'}`);
  return h.join('');
}
function drawChooser() {
  const d = R().drawPending;
  return `<div class="card" style="border-color:var(--good)"><b>You drew ${d.cards.length}. Keep ${d.keep}.</b><div class="hand" style="margin-top:8px">${d.cards.map((c) => cardHtml(c, { sel: ui.sel.has(c.uid) })).join('')}</div>
    <button class="good" id="keep" style="width:100%;margin-top:8px" ${ui.sel.size !== d.keep ? 'disabled' : ''}>Keep ${ui.sel.size}/${d.keep}</button></div>`;
}
function vCards() {
  const r = R(); const h = [];
  if (r.drawPending) return drawChooser();
  const bonus = r.hand.filter((c) => c.type === 'time').reduce((s, c) => s + c.minutes, 0);
  h.push(`<div class="small muted" style="margin-bottom:8px">${r.hand.length}/${r.handLimit} cards · time bonuses in hand: <b>+${bonus} min</b> · deck ${r.deckCount}</div>`);
  if (r.overLimit) h.push(`<div class="banner bad">Over the hand limit. Select ${r.overLimit} to discard.<button class="danger" id="discardOver" style="width:100%;margin-top:6px" ${ui.sel.size !== r.overLimit ? 'disabled' : ''}>Discard ${ui.sel.size}/${r.overLimit}</button></div>`);
  h.push(`<div class="hand">${r.hand.map((c) => cardHtml(c, { sel: ui.sel.has(c.uid) })).join('') || '<div class="muted">No cards yet. You draw when seekers ask questions.</div>'}</div>`);
  return h.join('');
}

// ------------------------------------------------------------- bindings
function bindView(t, el) {
  const on = (sel, fn) => el.querySelectorAll(sel).forEach((b) => (b.onclick = fn));
  on('#pushOn', enablePush);
  on('#copy', () => { navigator.clipboard?.writeText(`${location.origin}/g/${V.code}`); toast('Invite link copied'); });
  on('#share', () => navigator.share({ title: 'SeekOut', text: `Join my hide & seek game. Code ${V.code}`, url: `${location.origin}/g/${V.code}` }).catch(() => {}));
  el.querySelectorAll('[data-role]').forEach((s) => (s.onchange = () => emit('role', { playerId: s.dataset.role, role: s.value })));
  on('[data-kick]', (e) => { if (confirm('Remove this player?')) emit('kick', { playerId: e.currentTarget.dataset.kick }); });
  on('#start', () => emit('start'));
  on('#skip', () => emit('skipHiding'));
  on('#abort', () => { if (confirm('End this round with no score?')) emit('abort'); });
  on('#deck', showDeck);
  on('#send', () => { const i = $('#chat'); if (i.value.trim()) { emit('chat', { text: i.value }); i.value = ''; } });
  const chat = $('#chat', el); if (chat) chat.onkeydown = (e) => { if (e.key === 'Enter') $('#send').click(); };
  // settings
  if (t === 'settings' && isHost()) {
    const segs = { smode: 'mode', ssize: 'size', sspeed: 'speed' };
    for (const [id, key] of Object.entries(segs)) { const s = $('#' + id, el); s && segBind(s, (v) => emit('settings', { [key]: v })); }
    $('#shide').onchange = (e) => emit('settings', { hideMin: +e.target.value });
    $('#sseen').onchange = (e) => emit('settings', { hiderSeesSeekers: e.target.checked });
    $('#sdrive') && ($('#sdrive').onchange = (e) => emit('settings', { allowDrive: e.target.checked }));
    $('#setStart') && ($('#setStart').onclick = () => { ui.drawMode = 'start'; toast('Tap the map where everyone starts'); });
  }
  // seeker
  on('[data-cat]', (e) => { ui.cat = ui.cat === e.currentTarget.dataset.cat ? null : e.currentTarget.dataset.cat; render(); });
  on('[data-ask]', async (e) => { const opt = e.currentTarget.dataset.ask; const c = content.categories[ui.cat]; const txt = c.options.find((o) => o.id === opt).text;
    if (!confirm(`Ask: "${txt}"\n\nThe hider draws ${c.draw} and keeps ${c.keep}.`)) return; e.currentTarget.disabled = true; e.currentTarget.textContent = 'Asking… (looking up the map)';
    const r = await emit('ask', { cat: ui.cat, opt }); if (r.ok) { toast('Question sent'); ui.cat = null; render(); } });
  on('#thermo', () => emit('thermoStart').then((r) => r.ok && toast('Start point marked')));
  on('[data-task]', (e) => emit('taskDone', { id: e.currentTarget.dataset.task }));
  on('[data-taskphoto]', () => pickPhoto((f) => uploadPhoto(f, 'task')));
  on('#riddleGo', () => emit('riddle', { answer: $('#riddleA').value }).then((r) => r.ok && toast(r.correct ? 'Correct!' : 'Nope, try again', !r.correct)));
  on('#claim', () => { if (confirm('Tell the hider you found them? They\u2019ll confirm.')) emit('search', {}).then((r) => r.ok && toast('Waiting for the hider to confirm')); });
  // hider
  on('#answer', () => emit('answer'));
  on('#sendPhoto', () => { const f = $('#photo').files[0]; if (!f) return toast('Pick a photo first', true); uploadPhoto(f, 'answer'); });
  on('#confirm', () => emit('confirmFound'));
  on('#deny', () => emit('denyClaim'));
  on('#foundMe', () => { if (confirm('End the round? Your time stops now.')) emit('foundMe'); });
  on('[data-pick]', (e) => emit('pickCat', { cat: e.currentTarget.dataset.pick }));
  on('[data-play]', (e) => playCard(e.currentTarget.dataset.play));
  on('#keep', () => { emit('keep', { uids: [...ui.sel] }).then((r) => { if (r.ok) ui.sel.clear(); }); });
  on('#discardOver', () => { emit('discard', { uids: [...ui.sel] }).then((r) => { if (r.ok) ui.sel.clear(); }); });
  el.querySelectorAll('[data-card]').forEach((c) => (c.onclick = () => {
    const r = R(); const uid = c.dataset.card;
    if (r.drawPending) { const d = r.drawPending; if (ui.sel.has(uid)) ui.sel.delete(uid); else if (ui.sel.size < d.keep) ui.sel.add(uid); return render(); }
    if (r.overLimit) { if (ui.sel.has(uid)) ui.sel.delete(uid); else if (ui.sel.size < r.overLimit) ui.sel.add(uid); return render(); }
    playCard(uid);
  }));
}
function drawUi() {
  const d = $('#drawUi'); if (!d) return;
  if (ui.drawMode === 'poly') d.innerHTML = `<div class="banner">Tap the map to add corners (${ui.draft.length} so far).<div class="row" style="margin-top:6px"><button class="good" id="dDone">Save area</button><button id="dUndo">Undo</button><button id="dCancel">Cancel</button></div></div>`;
  else if (ui.drawMode === 'circle') d.innerHTML = `<div class="banner">Tap the map for the center.<label>Radius (miles)</label><input id="circR" type="number" value="5" min="0.5" max="100" step="0.5"><div class="row" style="margin-top:6px"><button class="good" id="dDone">Save area</button><button id="dCancel">Cancel</button></div></div>`;
  else { d.innerHTML = ''; return; }
  $('#circR') && ($('#circR').oninput = drawDraft);
  $('#dCancel').onclick = () => { ui.drawMode = null; ui.draft = []; drawDraft(); drawUi(); };
  $('#dUndo') && ($('#dUndo').onclick = () => { ui.draft.pop(); drawDraft(); drawUi(); });
  $('#dDone').onclick = async () => {
    let area;
    if (ui.drawMode === 'poly') { if (ui.draft.length < 3) return toast('Add at least 3 corners', true); const ring = ui.draft.map((p) => [p.lng, p.lat]); ring.push(ring[0]); area = { type: 'Feature', properties: { name: 'Drawn area' }, geometry: { type: 'Polygon', coordinates: [ring] } }; }
    else { if (!ui.draft[0]) return toast('Tap the center first', true); const c = ui.draft[0]; const rmi = +$('#circR').value || 5; const ring = []; for (let i = 0; i <= 64; i++) { const a = (i / 64) * 2 * Math.PI; ring.push([c.lng + (rmi / 69.17 / Math.cos(c.lat * Math.PI / 180)) * Math.cos(a), c.lat + (rmi / 69.0) * Math.sin(a)]); } area = { type: 'Feature', properties: { name: `${rmi} mi circle` }, geometry: { type: 'Polygon', coordinates: [ring] } }; }
    const r = await emit('settings', { area }); if (r.ok) { ui.drawMode = null; ui.draft = []; toast('Play area saved'); setTimeout(fitArea, 200); }
  };
}

function pickPhoto(cb) { const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*'; if (V.settings.mode === 'gps') i.capture = 'environment'; i.onchange = () => i.files[0] && cb(i.files[0]); i.click(); }
async function uploadPhoto(file, purpose) {
  try {
    const small = await shrink(file);
    const fd = new FormData(); fd.append('photo', small, 'photo.jpg'); fd.append('purpose', purpose);
    const r = await fetch(`/api/rooms/${V.code}/photo`, { method: 'POST', headers: { 'x-token': sess.token }, body: fd });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Upload failed'); toast('Photo sent');
  } catch (e) { toast(e.message, true); }
}
function shrink(file) { // resize big phone photos to ~1600px JPEG
  return new Promise((res) => { const img = new Image(); const u = URL.createObjectURL(file); img.onload = () => { const s = Math.min(1, 1600 / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = img.width * s; c.height = img.height * s; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); c.toBlob((b) => { URL.revokeObjectURL(u); res(b || file); }, 'image/jpeg', 0.85); }; img.onerror = () => res(file); img.src = u; });
}

function playCard(uid) {
  const r = R(); const c = r.hand.find((x) => x.uid === uid); if (!c) return;
  if (c.type === 'time') return modal(`${cardHtml(c)}<p class="small muted">Time bonuses just sit in your hand and count when you\u2019re found.</p><button class="ghost" style="width:100%" onclick="document.getElementById('modal').classList.add('hidden')">OK</button>`);
  const others = r.hand.filter((x) => x.uid !== uid);
  let need = 0, chooser = '', extra = '';
  if (c.type === 'curse') { need = c.cost; chooser = `Pick ${need} card${need > 1 ? 's' : ''} to discard to cast it:`; if (c.id === 'detour') extra = '<label>Where must they go? (within 1 mi of them)</label><input id="note" maxlength="140">'; if (c.id === 'tied') extra = `<label>Their next category</label><select id="pcat">${Object.entries(content.categories).map(([k, v]) => `<option value="${k}">${v.icon} ${v.label}</option>`).join('')}</select>`; }
  if (c.type === 'power' && c.id === 'discard1') { need = 1; chooser = 'Pick 1 card to discard:'; }
  if (c.type === 'power' && c.id === 'discard2') { need = 2; chooser = 'Pick 2 cards to discard:'; }
  const dup = c.type === 'power' && c.id === 'duplicate';
  const sel = new Set(); let target = null;
  const draw = () => modal(`${cardHtml(c)}
    ${chooser ? `<p class="small">${chooser}</p><div class="hand">${others.map((o) => cardHtml(o, { sel: sel.has(o.uid) })).join('') || '<div class="muted">Not enough cards.</div>'}</div>` : ''}
    ${dup ? `<p class="small">Pick a card to copy:</p><div class="hand">${others.map((o) => cardHtml(o, { sel: target === o.uid })).join('')}</div>` : ''}
    ${extra}
    <div class="row" style="margin-top:12px"><button class="primary" id="go" ${(need && sel.size !== need) || (dup && !target) ? 'disabled' : ''}>${c.type === 'curse' ? '🔮 Cast curse' : 'Play'}</button><button class="ghost" id="cancel">Cancel</button></div>`, (m) => {
    m.querySelectorAll('[data-card]').forEach((el) => (el.onclick = () => { const u = el.dataset.card; if (dup) target = u; else if (sel.has(u)) sel.delete(u); else if (sel.size < need) sel.add(u); const note = $('#note', m)?.value; draw(); if (note && $('#note')) $('#note').value = note; }));
    $('#cancel', m).onclick = closeModal;
    $('#go', m).onclick = async () => { const args = { discard: [...sel], target, note: $('#note', m)?.value, cat: $('#pcat', m)?.value }; const res = await emit('play', { uid, args }); if (res.ok) { closeModal(); toast(c.type === 'curse' ? 'Curse cast!' : 'Played'); } };
  });
  draw();
}

function showMenu() {
  modal(`<h3 style="margin-top:0">Game ${V.code}</h3><div class="stack">
    <button id="mDeck" style="width:100%">📖 Rules, questions &amp; deck</button>
    <button id="mFit" style="width:100%">🗺️ Show whole play area</button>
    <button id="mName" style="width:100%">✏️ Change my name</button>
    <button id="mPush" style="width:100%">${pushState() === 'on' ? '🔔 Send a test notification' : '🔔 Turn on notifications'}</button>
    <button id="mDemo" style="width:100%">✨ Preview animations</button>
    <button id="mMute" style="width:100%">${FX.muted ? '🔈 Turn sounds & vibration on' : '🔇 Mute sounds & vibration'}</button>
    <button class="danger" id="mLeave" style="width:100%">🚪 Leave this game on this device</button></div>`, (m) => {
    $('#mDeck', m).onclick = showDeck; $('#mFit', m).onclick = () => { closeModal(); fitArea(); };
    $('#mDemo', m).onclick = () => { closeModal(); demoFx(); };
    $('#mPush', m).onclick = async () => { closeModal(); if (pushState() === 'on') { const r = await emit('pushTest'); if (r.ok) toast('Test sent. Lock your phone to see it arrive.'); } else enablePush(); };
    $('#mMute', m).onclick = () => { FX.muted = !FX.muted; closeModal(); toast(FX.muted ? 'Muted' : 'Sounds on'); };
    $('#mName', m).onclick = () => { const n = prompt('Your name', V.me.name); if (n) emit('rename', { name: n }); closeModal(); };
    $('#mLeave', m).onclick = () => { if (!confirm('Forget this game on this device? You can rejoin with the code as a new player.')) return; localStorage.removeItem('seekout:' + V.code); localStorage.removeItem('seekout:last'); closeModal(); history.replaceState(null, '', '/'); landing(); };
  });
}

function showDeck() {
  const tb = content.timeBonuses.map(([m, n]) => `${n}× +${m} min`).join(', ');
  modal(`<h3 style="margin-top:0">Rules</h3><ol class="small" style="padding-left:18px">${content.rules.map((r) => `<li>${esc(r)}</li>`).join('')}</ol>
    <h3>Questions</h3>${Object.values(content.categories).map((c) => `<details><summary><b>${c.icon} ${c.label}</b> <span class="small muted">draw ${c.draw}, keep ${c.keep}</span></summary><div class="small muted">${esc(c.blurb)}</div><ul class="small">${c.options.map((o) => `<li>${esc(o.text)}</li>`).join('')}</ul></details>`).join('')}
    <h3>The deck (100 cards)</h3><p class="small"><b>Time bonuses (59):</b> ${tb} at Small. Medium ×2, Large ×3.</p>
    <p class="small"><b>Powerups (21):</b></p><div class="hand">${content.powerups.map((p) => `<div class="gcard power"><div class="k">${p.copies}× powerup</div><div class="nm">${esc(p.name)}</div><div class="tx">${esc(p.text)}</div></div>`).join('')}</div>
    <p class="small"><b>Curses (20):</b></p><div class="hand">${content.curses.map((c) => `<div class="gcard curse"><span class="cost">discard ${c.cost}</span><div class="k">curse</div><div class="nm">${esc(c.name)}</div><div class="tx">${esc(c.text)}</div></div>`).join('')}</div>
    <button class="ghost" style="width:100%;margin-top:12px" onclick="document.getElementById('modal').classList.add('hidden')">Close</button>`);
}

window.addEventListener('click', () => { if (ui.drawMode === 'poly' && $('#drawUi')) setTimeout(drawUi, 0); }, true);

boot();
})();
