'use strict';
// SeekOut server: Express (static + uploads + REST) and Socket.IO (live game).
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');
const C = require('./content');
const G = require('./geo');
const { Store } = require('./game');
const Push = require('./push');

const PORT = +process.env.PORT || 8790;
const DATA = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const BASE = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
fs.mkdirSync(path.join(DATA, 'uploads'), { recursive: true });
G.setCacheDir(path.join(DATA, 'osm-cache'));
const store = new Store(DATA);
Push.init(DATA);
const visibleSocks = new Map(); // playerId -> Set(socketId) of sockets whose page is on screen
function attachNotifier(r) {
  Object.defineProperty(r, '_notifier', { configurable: true, enumerable: false, writable: true, value: (ids, payload) => {
    for (const id of ids) {
      const p = r.players[id]; if (!p?.push?.length) continue;
      if (visibleSocks.get(id)?.size) continue; // they're looking at the app: the animation covers it
      Push.send(p, payload).then(() => { r.dirty = true; }).catch(() => {});
    }
  } });
}
for (const r of store.rooms.values()) attachNotifier(r);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self)');
  next();
});

// vendor libs served locally (no CDN needed)
const nm = path.join(__dirname, '..', 'node_modules');
app.use('/vendor/leaflet', express.static(path.join(nm, 'leaflet', 'dist'), { maxAge: '7d' }));
app.use('/uploads', express.static(path.join(DATA, 'uploads'), { maxAge: '1d', fallthrough: false }));
// Map tiles: fetched server-side from OpenStreetMap (or TILE_URL) and cached in /data/tiles,
// so the app needs no API key and repeat views never leave the server.
const TILE_URL = process.env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_DIR = path.join(DATA, 'tiles');
const TILE_MAX_AGE = 14 * 864e5;
const tileInflight = new Map();
app.get('/tiles/:z/:x/:y.png', async (req, res) => {
  const z = +req.params.z, x = +req.params.x, y = +req.params.y;
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 19 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return res.status(400).end();
  const file = path.join(TILE_DIR, String(z), String(x), `${y}.png`);
  const send = (buf) => { res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'public, max-age=604800'); res.end(buf); };
  try { const st = fs.statSync(file); if (Date.now() - st.mtimeMs < TILE_MAX_AGE) return send(fs.readFileSync(file)); } catch { /* not cached */ }
  const key = `${z}/${x}/${y}`;
  try {
    let p = tileInflight.get(key);
    if (!p) {
      p = (async () => {
        const r = await fetch(TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y), { headers: { 'User-Agent': 'SeekOut/1.0 (self-hosted hide-and-seek game; https://github.com/tmh20447/seekout)' }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error('upstream ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf);
        return buf;
      })().finally(() => tileInflight.delete(key));
      tileInflight.set(key, p);
    }
    send(await p);
  } catch (e) {
    try { return send(fs.readFileSync(file)); } catch { /* no stale copy */ }
    res.status(502).end();
  }
});
app.get('/sw.js', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Service-Worker-Allowed', '/'); res.sendFile(path.join(__dirname, '..', 'public', 'sw.js')); });
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '5m' }));

// tiny rate limiter (per IP, per bucket)
const hits = new Map();
function limited(ip, bucket, max, perMs) {
  const k = `${bucket}|${ip}`; const t = Date.now();
  const a = (hits.get(k) || []).filter((x) => t - x < perMs); a.push(t); hits.set(k, a);
  return a.length > max;
}
setInterval(() => { const t = Date.now(); for (const [k, a] of hits) if (!a.some((x) => t - x < 3600_000)) hits.delete(k); }, 600_000).unref();

app.get('/api/push-key', (req, res) => res.json({ key: Push.publicKey }));
app.get('/api/health', (req, res) => res.json({ ok: true, rooms: store.rooms.size }));
app.get('/api/content', (req, res) => res.json({
  sizes: C.SIZES, categories: Object.fromEntries(Object.entries(C.CATEGORIES).map(([k, v]) => [k, { label: v.label, icon: v.icon, draw: v.draw, keep: v.keep, blurb: v.blurb, photo: !!v.photo, options: v.options.map((o) => ({ id: o, text: v.text(o) })) }])),
  rules: C.RULES, powerups: C.POWERUPS, curses: C.CURSES.map(({ id, name, cost, text }) => ({ id, name, cost, text })), timeBonuses: C.TIME_BONUSES,
}));

app.post('/api/rooms', (req, res) => {
  if (limited(req.ip, 'create', 10, 3600_000)) return res.status(429).json({ error: 'Too many new rooms. Try later.' });
  try {
    const { name, settings } = req.body || {};
    const r = store.create(name, settings || {}); attachNotifier(r);
    const host = r.players[r.hostId];
    res.json({ code: r.code, playerId: host.id, token: host.token });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/rooms/:code/join', (req, res) => {
  if (limited(req.ip, 'join', 30, 600_000)) return res.status(429).json({ error: 'Slow down.' });
  const r = store.get(req.params.code);
  if (!r) return res.status(404).json({ error: 'No game with that code.' });
  if (Object.keys(r.players).length >= 24) return res.status(400).json({ error: 'Room is full.' });
  const p = r.addPlayer((req.body || {}).name);
  if (r.phase !== 'lobby' && r.phase !== 'over') p.role = 'spectator';
  broadcast(r);
  res.json({ code: r.code, playerId: p.id, token: p.token });
});

// photo answers (hider) and curse/task photos (anyone in room)
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => { const d = path.join(DATA, 'uploads', req.room.code); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + ({ 'image/png': '.png', 'image/webp': '.webp' }[file.mimetype] || '.jpg')),
  }),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png|webp|heic|heif)$/.test(file.mimetype)),
});
function auth(req, res, next) {
  const r = store.get(req.params.code); const tok = req.get('x-token');
  const p = r && Object.values(r.players).find((x) => x.token === tok);
  if (!p) return res.status(403).json({ error: 'Not in this game.' });
  req.room = r; req.player = p; next();
}
app.post('/api/rooms/:code/photo', auth, (req, res, next) => {
  if (limited(req.ip, 'upload', 40, 3600_000)) return res.status(429).json({ error: 'Too many uploads.' });
  next();
}, upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Send a JPG, PNG or WEBP photo.' });
  const url = `${BASE}/uploads/${req.room.code}/${req.file.filename}`;
  try {
    if (req.body.purpose === 'answer') {
      if (req.player.role !== 'hider') throw new Error('Only the hider answers.');
      req.room.answer(req.player.name, url);
    } else {
      req.room.log(`${req.player.name} sent a photo${req.body.note ? `: ${String(req.body.note).slice(0, 80)}` : ''}.`, 'photo');
      req.room.round && req.room.round.log[0] && (req.room.round.log[0].photo = url);
    }
    broadcast(req.room);
    res.json({ ok: true, url });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// ---------------------------------------------------------------- sockets
const server = http.createServer(app);
const io = new Server(server, { path: '/socket.io', maxHttpBufferSize: 2e6, cors: { origin: false } });
const sockOf = new Map(); // playerId -> Set(socketId)

function broadcast(r) {
  for (const p of Object.values(r.players)) {
    const set = sockOf.get(p.id); if (!set || !set.size) continue;
    const v = r.viewFor(p.id);
    for (const sid of set) io.to(sid).emit('state', v);
  }
}

io.on('connection', (socket) => {
  const { code, token } = socket.handshake.auth || {};
  const r = store.get(code);
  const p = r && Object.values(r.players).find((x) => x.token === token);
  if (!p) { socket.emit('fatal', 'This game link is no longer valid.'); return socket.disconnect(true); }
  if (!sockOf.has(p.id)) sockOf.set(p.id, new Set());
  sockOf.get(p.id).add(socket.id);
  p.connected = true; r.touch();
  socket.emit('state', r.viewFor(p.id));
  broadcast(r);

  let last = 0;
  const handle = (ev, fn) => socket.on(ev, async (data, ack) => {
    const t = Date.now(); if (t - last < 150 && ev !== 'gps') { if (typeof ack === 'function') ack({ error: 'Too fast.' }); return; } last = t;
    try {
      const out = await fn(data || {});
      if (typeof ack === 'function') ack({ ok: true, ...(out && typeof out === 'object' ? out : {}) });
      broadcast(r);
    } catch (e) { if (typeof ack === 'function') ack({ error: e.message || String(e) }); }
  });
  const host = () => { if (p.id !== r.hostId) throw new Error('Only the host can do that.'); };
  const hider = () => { if (p.role !== 'hider') throw new Error('Only the hider can do that.'); };

  handle('gps', (d) => { r.reportGps(p.id, d); });
  handle('rename', (d) => { p.name = String(d.name || '').trim().slice(0, 24) || p.name; r.touch(); });
  handle('settings', (d) => { host(); r.updateSettings(d); });
  handle('role', (d) => { if (d.playerId !== p.id) host(); r.setRole(d.playerId, d.role); });
  handle('kick', (d) => { host(); if (d.playerId === r.hostId) throw new Error('Can\u2019t kick the host.'); delete r.players[d.playerId]; r.touch(); });
  handle('makeHost', (d) => { host(); if (!r.players[d.playerId]) throw new Error('No such player'); r.hostId = d.playerId; r.touch(); });
  handle('start', () => { host(); r.startRound(); });
  handle('skipHiding', () => { host(); if (r.phase !== 'hiding') throw new Error('Not in the hiding period.'); r.round.hideEndsAt = Date.now(); r.tick(); });
  handle('abort', () => { host(); r.abortRound(); });
  handle('travel', async (d) => await r.travel(p.id, d.to, d.mode));
  handle('setStart', (d) => { if (r.settings.mode !== 'home' || r.phase !== 'hiding' || p.role !== 'hider') throw new Error('Not now.'); r.round.hiderPos = { lat: +d.lat, lng: +d.lng }; p.pos = { lat: +d.lat, lng: +d.lng, t: Date.now() }; p.transit = null; r.touch(); });
  handle('ask', async (d) => { await r.ask(p.id, d.cat, d.opt); });
  handle('thermoStart', () => { if (p.role !== 'seeker') throw new Error('Seekers only.'); r.markThermoStart(p.id); });
  handle('answer', () => { hider(); r.answer(p.name); });
  handle('keep', (d) => { hider(); r.keepCards(d.uids || []); });
  handle('discard', (d) => { hider(); r.discardCards(d.uids || []); r.log(`Hider discarded ${(d.uids || []).length} card(s).`, 'cards'); });
  handle('play', async (d) => { hider(); await r.play(d.uid, d.args || {}); });
  handle('pickCat', (d) => { hider(); r.setPickCat(d.cat); });
  handle('taskDone', (d) => { if (p.role !== 'seeker' && p.id !== r.hostId) throw new Error('Seekers only.'); r.finishTask(d.id, p.name); });
  handle('riddle', (d) => ({ correct: r.solveRiddle(d.answer, p.name) }));
  handle('search', (d) => { const out = r.search(p.id, d.at || r.posOf(p)); return { found: !!(out && out !== 'claimed'), claimed: out === 'claimed' }; });
  handle('foundMe', () => { hider(); r.found(`${p.name} (self-reported)`); });
  handle('confirmFound', () => { hider(); r.confirmFound(p.name); });
  handle('denyClaim', () => { hider(); r.denyClaim(p.name); });
  handle('pushSub', (d) => { Push.addSub(p, d.sub); r.touch(); return { count: p.push.length }; });
  handle('pushTest', () => { if (!p.push?.length) throw new Error('No notification subscription on this player yet.'); return Push.send(p, { title: '🔔 SeekOut notifications are on', body: 'You\u2019ll get questions, curses and answers here when the app isn\u2019t open.', tag: `${r.code}-test`, url: `/g/${r.code}` }).then(() => ({ sent: true })); });
  socket.on('vis', (d) => { if (!visibleSocks.has(p.id)) visibleSocks.set(p.id, new Set()); const set = visibleSocks.get(p.id); if (d && d.visible) set.add(socket.id); else set.delete(socket.id); });
  handle('chat', (d) => { const m = String(d.text || '').trim().slice(0, 200); if (m) r.log(`${p.name}: ${m}`, 'chat'); });

  socket.on('disconnect', () => {
    const set = sockOf.get(p.id); if (set) set.delete(socket.id);
    visibleSocks.get(p.id)?.delete(socket.id);
    if (!set || !set.size) { p.connected = false; r.touch(); broadcast(r); }
  });
});

// game clock
setInterval(() => {
  for (const r of store.rooms.values()) {
    try {
      const moving = Object.values(r.players).some((p) => p.transit);
      if (r.tick() || moving) broadcast(r);
    } catch (e) { console.error('tick', r.code, e); }
  }
}, 1000);
setInterval(() => store.flush(), 5000);
setInterval(() => store.expire(+process.env.ROOM_EXPIRE_DAYS || 14), 3600_000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { store.flush(); process.exit(0); });

server.listen(PORT, () => console.log(`SeekOut listening on :${PORT} (data: ${DATA})`));
