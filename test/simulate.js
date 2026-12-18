'use strict';
// End-to-end simulation: mock Overpass, start the server, play an at-home round.
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const PORT = 18790, MOCK = 18791;
const DATA = fs.mkdtempSync('/tmp/seekout-test-');
const assert = (c, m) => { if (!c) { console.error('ASSERT FAILED:', m); process.exitCode = 1; throw new Error(m); } else console.log('  ✓', m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fake POIs around Chattanooga
const POIS = [
  { lat: 35.0457, lon: -85.3089, name: 'Downtown Library' }, { lat: 35.0623, lon: -85.2504, name: 'Eastgate Library' },
  { lat: 35.1210, lon: -85.2410, name: 'Northgate Library' }, { lat: 35.0080, lon: -85.2050, name: 'East Ridge Library' },
  { lat: 34.9470, lon: -85.1180, name: 'Ringgold Library' },
];
const mock = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ elements: POIS.map((p, i) => ({ type: 'node', id: i, lat: p.lat, lon: p.lon, tags: { name: p.name } })) }));
}); }).listen(MOCK);

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], { env: { ...process.env, PORT, DATA_DIR: DATA, OVERPASS_URL: `http://127.0.0.1:${MOCK}/` }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));
  await sleep(1200);
  const B = `http://127.0.0.1:${PORT}`;
  const post = async (p, body) => { const r = await fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); };
  try {
    console.log('rooms & joining');
    const host = await post('/api/rooms', { name: 'Tyler', settings: { mode: 'home', size: 'small' } });
    assert(host.code && host.token, 'room created ' + host.code);
    const h2 = await post(`/api/rooms/${host.code}/join`, { name: 'Chelleigh' });
    const s2 = await post(`/api/rooms/${host.code}/join`, { name: 'Dylan' });
    assert(h2.token && s2.token, 'two players joined');

    const st = {}; const socks = {};
    const conn = (name, j) => new Promise((res) => { const s = io(B, { auth: { code: host.code, token: j.token }, transports: ['websocket'] }); s.on('state', (v) => (st[name] = v)); s.on('connect', () => res(s)); socks[name] = s; });
    await conn('host', host); await conn('hider', h2); await conn('seeker2', s2);
    const em = async (who, ev, d) => { await sleep(170); return new Promise((res) => socks[who].emit(ev, d || {}, (r) => res(r || {}))); };
    await sleep(300);
    assert(st.host.players.length === 3, 'host sees 3 players');

    console.log('settings & roles');
    let r = await em('host', 'settings', { speed: 'instant', hideMin: 1, preset: 'downtown', area: { type: 'Polygon', coordinates: [[[0,0],[1,0],[1,1],[0,0]]] } });
    assert(r.ok, 'settings saved (instant travel, 1 min head start)');
    assert(st.host.settings.preset === 'chattanooga' && /Chattanooga/.test(st.host.settings.area.properties.name), 'play area stays Chattanooga metro (other areas ignored)');
    r = await em('host', 'settings', { start: { lat: 35.0456, lng: -85.3097 } });
    assert(r.ok, 'start point set');
    r = await em('host', 'role', { playerId: h2.playerId, role: 'hider' }); assert(r.ok, 'Chelleigh set as hider');
    r = await em('seeker2', 'start'); assert(r.error, 'non-host cannot start: ' + r.error);
    r = await em('host', 'start'); assert(r.ok, 'round started');
    await sleep(300);
    assert(st.hider.phase === 'hiding', 'phase is hiding');
    assert(st.host.round.hiderPos === null, 'seeker cannot see hider position');
    assert(st.hider.round.hiderPos, 'hider sees own position');

    console.log('travel (real routing via OSRM/Transitous, instant speed)');
    r = await em('host', 'travel', { to: { lat: 35.05, lng: -85.30 }, mode: 'transit' });
    assert(r.error && /wait/i.test(r.error), 'seekers cannot move during hiding');
    r = await em('hider', 'travel', { to: { lat: 35.0390, lng: -85.2985 }, mode: 'walk' });
    assert(r.ok, `hider travels: ${r.summary} via ${r.provider}, real ${Math.round(r.realMinutes)} min`);
    r = await em('hider', 'travel', { to: { lat: 35.0390, lng: -85.2985 }, mode: 'drive' });
    assert(r.error, 'driving blocked when not allowed');
    await sleep(2600);

    console.log('seeking');
    r = await em('host', 'skipHiding'); assert(r.ok, 'host ended hiding early');
    await sleep(400);
    assert(st.host.phase === 'seeking', 'phase is seeking');
    assert(st.hider.round.zone, 'hider sees zone');
    assert(!st.host.round.zone, 'seeker does not see zone');

    r = await em('host', 'ask', { cat: 'radar', opt: '0.5' }); assert(r.ok, 'asked radar 0.5 mi');
    await sleep(300);
    assert(st.hider.round.pendingPreview, 'hider sees honest answer preview: ' + st.hider.round.pendingPreview);
    r = await em('seeker2', 'ask', { cat: 'radar', opt: '1' }); assert(r.error, 'second question blocked while one pending');
    r = await em('hider', 'answer'); assert(r.ok, 'hider sent answer');
    await sleep(300);
    const qa = st.host.round.questions[0];
    assert(qa.status === 'answered', 'seekers see answer: ' + qa.answerText);
    assert(st.host.round.shapes.length === 1, 'map shading shape recorded');
    const dp = st.hider.round.drawPending; assert(dp && dp.cards.length === 2 && dp.keep === 1, 'hider drew 2, keeps 1');
    r = await em('host', 'ask', { cat: 'radar', opt: '1' }); assert(r.error, 'questions blocked while hider chooses cards');
    r = await em('hider', 'keep', { uids: [dp.cards[0].uid] }); assert(r.ok, 'kept 1 card: ' + dp.cards[0].name);
    r = await em('host', 'ask', { cat: 'radar', opt: '0.5' }); assert(r.error, 'same question cannot be asked twice');

    console.log('matching (OSM data) + photo + thermometer');
    await sleep(200);
    r = await em('seeker2', 'ask', { cat: 'matching', opt: 'library' }); assert(r.ok, 'asked matching library');
    await sleep(200);
    const prev = st.hider.round.pendingPreview; r = await em('hider', 'answer'); assert(r.ok && prev, 'answered matching: ' + prev);
    await sleep(200);
    let d = st.hider.round.drawPending; r = await em('hider', 'keep', { uids: [d.cards[0].uid] }); assert(r.ok, 'kept from matching draw');
    r = await em('host', 'ask', { cat: 'thermometer', opt: '0.5' }); assert(r.error, 'thermometer needs a start: ' + r.error);
    r = await em('host', 'thermoStart'); assert(r.ok, 'thermometer start marked');
    r = await em('host', 'travel', { to: { lat: 35.0580, lng: -85.3097 }, mode: 'walk' }); assert(r.ok, 'seeker walked ~0.85 mi');
    await sleep(2600);
    r = await em('host', 'ask', { cat: 'thermometer', opt: '0.5' }); assert(r.ok, 'asked thermometer');
    await sleep(300); const tprev = st.hider.round.pendingPreview; r = await em('hider', 'answer'); assert(r.ok && tprev, 'thermometer answered: ' + tprev);
    await sleep(200); d = st.hider.round.drawPending; r = await em('hider', 'keep', { uids: [d.cards[0].uid] }); assert(r.ok, 'kept');

    r = await em('seeker2', 'ask', { cat: 'photo', opt: 'sky' }); assert(r.ok, 'asked photo');
    await sleep(200);
    const fd = new FormData(); fd.append('photo', new Blob([Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64')], { type: 'image/jpeg' }), 'p.jpg'); fd.append('purpose', 'answer');
    let up = await fetch(`${B}/api/rooms/${host.code}/photo`, { method: 'POST', headers: { 'x-token': h2.token }, body: fd }); let uj = await up.json();
    assert(up.ok && uj.url, 'hider uploaded photo answer ' + uj.url);
    const img = await fetch(B + uj.url); assert(img.ok, 'photo is served');
    await sleep(200); d = st.hider.round.drawPending; assert(d && d.cards.length === 1, 'photo: draw 1');
    r = await em('hider', 'keep', { uids: [d.cards[0].uid] }); assert(r.ok, 'kept');

    console.log('cards: force a curse into hand and cast it');
    // deal a known curse for testing via a direct state tweak through the store file is messy; instead draw until we see one
    const hand = st.hider.round.hand; console.log('   hand:', hand.map((c) => c.name).join(', '));
    const anyPower = hand.find((c) => c.type === 'power' && ['expand'].includes(c.id));
    if (anyPower) { r = await em('hider', 'play', { uid: anyPower.uid }); assert(r.ok, 'played ' + anyPower.name); }
    const curse = hand.find((c) => c.type === 'curse');
    if (curse) { const others = hand.filter((c) => c.uid !== curse.uid).slice(0, curse.cost).map((c) => c.uid);
      r = await em('hider', 'play', { uid: curse.uid, args: { discard: others, note: 'Miller Park', cat: 'radar' } });
      console.log('   cast', curse.name, r.ok ? 'ok' : r.error); }
    const tb = hand.find((c) => c.type === 'time'); if (tb) { r = await em('hider', 'play', { uid: tb.uid }); assert(r.error, 'time bonus cannot be played'); }

    console.log('endgame & found');
    const z = st.hider.round.zone.center;
    const tasks = st.host.round.tasks.filter((t) => !t.done); for (const t of tasks) await em('host', 'taskDone', { id: t.id });
    if (st.host.round.riddle && !st.host.round.riddle.solved) await em('host', 'riddle', { answer: 'x' });
    r = await em('host', 'travel', { to: z, mode: 'walk' });
    if (r.error && /frozen/i.test(r.error)) { console.log('   (frozen by a curse; test skips endgame travel)'); }
    else { assert(r.ok, 'seeker travels into the zone'); await sleep(2800);
      assert(st.host.phase === 'endgame', 'endgame triggered when seeker entered zone');
      r = await em('hider', 'travel', { to: { lat: z.lat + 0.001, lng: z.lng }, mode: 'walk' }); assert(r.error, 'hider frozen in endgame');
      r = await em('host', 'search', { at: { lat: z.lat + 0.004, lng: z.lng } }); assert(!r.found, 'search ~0.28 mi off: not found (' + (r.error || 'nothing there') + ')');
      r = await em('host', 'search', { at: z }); assert(r.ok && r.found, 'search at the hider spot: FOUND');
      await sleep(300);
      assert(st.host.phase === 'over', 'round over');
      const hst = st.host.history[0]; assert(hst && hst.hiders[0] === 'Chelleigh', `scored: ${hst.seekMin} min + ${hst.bonusMin} bonus = ${hst.totalMin}`);
      assert(st.host.round.hiderPos, 'hider position revealed after round'); }

    console.log('security');
    const bad = io(B, { auth: { code: host.code, token: 'nope' }, transports: ['websocket'] });
    const fatal = await new Promise((res) => { bad.on('fatal', (m) => res(m)); setTimeout(() => res(null), 1500); });
    assert(fatal, 'bad token rejected'); bad.close();
    up = await fetch(`${B}/api/rooms/${host.code}/photo`, { method: 'POST', headers: { 'x-token': 'bad' }, body: new FormData() });
    assert(up.status === 403, 'upload without token rejected');
    const page = await fetch(`${B}/g/${host.code}`); assert(page.ok && (await page.text()).includes('app.js'), 'game page served');
    const lf = await fetch(`${B}/vendor/leaflet/leaflet.js`); assert(lf.ok, 'leaflet served locally');

    console.log('persistence');
    await sleep(5500);
    assert(fs.existsSync(path.join(DATA, 'rooms', host.code + '.json')), 'room saved to disk');
    for (const s of Object.values(socks)) s.close();
    console.log(process.exitCode ? '\nFAILED' : '\nALL GOOD');
  } finally { srv.kill(); mock.close(); }
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 200));
