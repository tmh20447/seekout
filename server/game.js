'use strict';
// SeekOut game engine. Pure state + rules; index.js wires it to sockets.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const C = require('./content');
const G = require('./geo');
const R = require('./routing');
const SPEEDS = { real: 1, '2x': 2, '4x': 4, instant: Infinity };

const HAND_LIMIT = 6;
const FOUND_RADIUS_MI = 300 / 5280; // at-home "search" must land within 300 ft
const now = () => Date.now();
const rid = (n = 9) => crypto.randomBytes(n).toString('base64url');
const pick = (s) => s[crypto.randomInt(s.length)];
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function sizeVal(v, size) { if (!Array.isArray(v)) return v; return v[{ small: 0, medium: 1, large: 2 }[size] ?? 1]; }

// Rough play area covering Chattanooga, Hamilton County and the Ringgold / North Georgia side.
const PRESETS = {
  chattanooga: { label: 'Chattanooga metro (incl. Ringgold, East Ridge, Hixson, Signal Mtn)', poly: [
    [-85.47, 35.30], [-85.05, 35.30], [-84.94, 35.12], [-84.97, 34.86], [-85.15, 34.80], [-85.37, 34.84], [-85.50, 34.98], [-85.47, 35.30]] },
};

function presetArea(key) {
  const p = PRESETS[key] || PRESETS.chattanooga;
  return G.turf.polygon([p.poly], { name: p.label });
}

function validateArea(area) {
  try {
    const f = area.type === 'Feature' ? area : G.turf.feature(area);
    if (!['Polygon', 'MultiPolygon'].includes(f.geometry.type)) return null;
    const [w, s, e, n] = G.turf.bbox(f);
    if (G.distMi({ lat: s, lng: w }, { lat: n, lng: e }) > 300) return null; // keep it sane
    const a = G.turf.area(f);
    if (!(a > 50_000)) return null; // > ~0.02 sq mi
    return G.turf.feature(f.geometry, { name: f.properties?.name || 'Custom area' });
  } catch { return null; }
}

class Room {
  constructor(code, hostName, settings = {}) {
    this.code = code;
    this.createdAt = now();
    this.updatedAt = now();
    this.players = {};
    this.history = [];
    this.phase = 'lobby';
    this.round = null;
    this.settings = {
      mode: settings.mode === 'home' ? 'home' : 'gps',
      size: C.SIZES[settings.size] ? settings.size : 'medium',
      preset: 'chattanooga', // the play area is fixed: Chattanooga metro only
      area: null,
      hiderSeesSeekers: !!settings.hiderSeesSeekers,
      speed: SPEEDS[settings.speed] ? settings.speed : 'real', // at-home travel: real ETA or faster
      allowDrive: !!settings.allowDrive,
      hideMin: null, // null = size default
    };
    this.settings.area = presetArea('chattanooga');
    const host = this.addPlayer(hostName);
    this.hostId = host.id;
  }

  addPlayer(name) {
    const id = rid(6);
    const p = { id, token: rid(18), name: String(name || 'Player').trim().slice(0, 24) || 'Player', role: 'seeker',
      pos: null, transit: null, connected: false, joinedAt: now() };
    this.players[id] = p;
    this.touch();
    return p;
  }

  touch() { this.updatedAt = now(); this.dirty = true; }
  // push notification hook (set by the server; not saved to disk)
  notify(who, title, body, tag) {
    if (typeof this._notifier !== 'function') return;
    const list = who === 'all' ? Object.values(this.players) : who === 'hiders' ? this.hiders() : who === 'seekers' ? this.seekers().concat(Object.values(this.players).filter((p) => p.role === 'spectator'))
      : [this.players[who]].filter(Boolean);
    this._notifier(list.map((p) => p.id), { title, body: String(body || '').slice(0, 180), tag: `${this.code}-${tag || 'game'}`, url: `/g/${this.code}` });
  }
  get size() { return this.settings.size; }
  get S() { return C.SIZES[this.size]; }
  hideMs() { return (this.settings.hideMin || this.S.hideMin) * 60_000; }
  hiders() { return Object.values(this.players).filter((p) => p.role === 'hider'); }
  seekers() { return Object.values(this.players).filter((p) => p.role === 'seeker'); }
  log(msg, kind = 'info') { if (this.round) { this.round.log.unshift({ t: now(), msg, kind }); this.round.log.length = Math.min(this.round.log.length, 200); } this.touch(); }

  // ----------------------------------------------------------------- settings
  updateSettings(s) {
    if (this.phase !== 'lobby' && this.phase !== 'over') throw new Error('Change settings between rounds.');
    if (s.mode) this.settings.mode = s.mode === 'home' ? 'home' : 'gps';
    if (s.size && C.SIZES[s.size]) this.settings.size = s.size;
    if ('hiderSeesSeekers' in s) this.settings.hiderSeesSeekers = !!s.hiderSeesSeekers;
    if (s.speed && SPEEDS[s.speed]) this.settings.speed = s.speed;
    if ('allowDrive' in s) this.settings.allowDrive = !!s.allowDrive;
    if ('hideMin' in s) { const m = +s.hideMin; this.settings.hideMin = m >= 1 && m <= 600 ? Math.round(m) : null; }
    if (s.start) {
      const st = { lat: +s.start.lat, lng: +s.start.lng };
      if (!G.inside(st, this.settings.area)) throw new Error('The start point must be inside the play area.');
      this.settings.start = st;
    }
    this.touch();
  }

  setRole(id, role) {
    if (this.phase !== 'lobby' && this.phase !== 'over') throw new Error('Roles are set between rounds.');
    if (!this.players[id]) throw new Error('No such player');
    this.players[id].role = ['hider', 'seeker', 'spectator'].includes(role) ? role : 'seeker';
    this.touch();
  }

  // ---------------------------------------------------------------- round flow
  startRound() {
    if (this.phase !== 'lobby' && this.phase !== 'over') throw new Error('A round is already running.');
    if (!this.hiders().length) throw new Error('Pick at least one hider.');
    if (!this.seekers().length) throw new Error('Need at least one seeker.');
    const t = now();
    const deck = shuffle(C.buildDeck());
    this.round = {
      n: (this.history.length || 0) + 1, startedAt: t, hideEndsAt: t + this.hideMs(), seekStartedAt: null, foundAt: null,
      zone: null, oldZones: [], hiderPos: null, remaining: this.settings.area, shapes: [],
      asked: [], questions: [], pending: null,
      effects: [], tasks: [], pickCat: null, riddle: null,
      deck, discard: [], hand: [], handLimit: HAND_LIMIT, drawPending: null,
      thermo: {}, frozenUntil: 0, moveUntil: 0, log: [],
    };
    this.phase = 'hiding';
    for (const p of Object.values(this.players)) p.transit = null;
    // at home, everyone starts from the middle of the play area
    if (this.settings.mode === 'home') {
      let st = this.settings.start;
      if (!st) { const c = G.turf.centroid(this.settings.area).geometry.coordinates; st = { lat: c[1], lng: c[0] }; }
      for (const p of Object.values(this.players)) p.pos = { lat: st.lat, lng: st.lng, t: now() };
      this.round.hiderPos = { lat: st.lat, lng: st.lng };
    }
    this.notify('all', '🏁 Round started', `${this.hiders().map((h) => h.name).join(' & ')} is hiding. Seekers start in ${Math.round(this.hideMs() / 60000)} min.`, 'phase');
    this.log(`Round ${this.round.n} started. ${this.hiders().map((h) => h.name).join(' & ')} hiding for ${Math.round(this.hideMs() / 60000)} min.`, 'phase');
  }

  lockZone() {
    const r = this.round;
    const pos = r.hiderPos;
    if (!pos) { // hider never reported a location: zone at area centroid, flagged
      const c = G.turf.centroid(this.settings.area).geometry.coordinates;
      r.hiderPos = { lat: c[1], lng: c[0] };
      this.log('Hider had no location when hiding ended; using the middle of the play area.', 'warn');
    }
    r.zone = { center: { ...r.hiderPos }, mi: this.S.zoneMi };
  }

  beginSeeking() {
    const r = this.round;
    for (const h of this.hiders()) { if (h.transit) { const ps = this.posOf(h); h.pos = { lat: ps.lat, lng: ps.lng, t: now() }; h.transit = null; r.hiderPos = { lat: ps.lat, lng: ps.lng }; } }
    this.lockZone();
    r.seekStartedAt = now();
    this.phase = 'seeking';
    this.log('Hiding period over. Seekers, go! The hiding zone is locked.', 'phase');
    this.notify('seekers', '🏃 Seekers, go!', 'The hiding period is over. Start asking questions.', 'phase');
    this.notify('hiders', '🔒 Your hiding zone is locked', `Stay inside your ${this.S.zoneMi} mi zone. The seekers are coming.`, 'phase');
  }

  enterEndgame(byName) {
    if (this.phase !== 'seeking') return;
    this.phase = 'endgame';
    for (const h of this.hiders()) { if (h.transit) { const ps = this.posOf(h); h.pos = { lat: ps.lat, lng: ps.lng, t: now() }; h.transit = null; this.round.hiderPos = { lat: ps.lat, lng: ps.lng }; } }
    this.log(`${byName} entered the hiding zone. Endgame! The hider is frozen in place.`, 'phase');
    this.notify('hiders', '🚨 Endgame!', `${byName} is inside your zone. You\u2019re frozen. Don\u2019t move!`, 'phase');
    this.notify('seekers', '🚨 Endgame!', `${byName} entered the hiding zone. Find them!`, 'phase');
  }

  found(byName) {
    if (this.phase !== 'seeking' && this.phase !== 'endgame') throw new Error('Nobody is hiding right now.');
    const r = this.round;
    r.foundAt = now();
    this.phase = 'over';
    const seekMs = r.foundAt - (r.seekStartedAt || r.hideEndsAt);
    const bonusMin = r.hand.filter((c) => c.type === 'time').reduce((s, c) => s + C.cardInfo(c, this.size).minutes, 0);
    const total = seekMs / 60000 + bonusMin;
    const entry = { n: r.n, hiders: this.hiders().map((h) => h.name), seekers: this.seekers().map((s) => s.name), mode: this.settings.mode, size: this.size,
      seekMin: +(seekMs / 60000).toFixed(1), bonusMin, totalMin: +total.toFixed(1), questions: r.questions.length, at: r.foundAt, hiderPos: r.hiderPos };
    this.history.push(entry);
    this.log(`${byName} found the hider! Hidden ${entry.seekMin} min + ${bonusMin} min bonus = ${entry.totalMin} min.`, 'phase');
    this.notify('all', '🎉 Hider found!', `${entry.hiders.join(' & ')} lasted ${entry.totalMin} min (${entry.seekMin} + ${bonusMin} bonus).`, 'phase');
    return entry;
  }

  confirmFound(byName) { if (!this.round?.claim) throw new Error('No claim to confirm.'); return this.found(this.round.claim.by + ' (confirmed by ' + byName + ')'); }
  denyClaim(byName) { if (!this.round?.claim) return; this.log(`${byName} says that wasn\u2019t them. Keep looking!`, 'phase'); this.round.claim = null; }

  abortRound() { if (this.round) this.log('Round ended by host (no score).', 'phase'); this.phase = 'over'; }

  // ---------------------------------------------------------------- positions
  posOf(p) {
    if (!p) return null;
    if (p.transit) {
      const tr = p.transit; const t = now(); const path = tr.path;
      if (t >= tr.arriveAt) return { ...tr.to, moving: false };
      let i = 1; while (i < path.length && path[i].t <= t) i++;
      if (i >= path.length) return { ...tr.to, moving: true };
      const a = path[i - 1], b = path[i]; const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
      return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f, moving: true };
    }
    return p.pos;
  }

  reportGps(id, pos) {
    const p = this.players[id];
    if (!p || this.settings.mode !== 'gps') return;
    if (!(Math.abs(pos.lat) <= 90 && Math.abs(pos.lng) <= 180)) return;
    const prev = p.pos;
    p.pos = { lat: +pos.lat, lng: +pos.lng, acc: Math.min(+pos.acc || 0, 5000), t: now() };
    if (p.role === 'hider' && this.round) this.updateHiderPos(p.pos, prev);
    this.checkZone(p);
  }

  updateHiderPos(pos) {
    const r = this.round;
    if (this.phase === 'endgame') return; // frozen
    if (this.phase === 'seeking' && r.zone && G.distMi(r.zone.center, pos) > r.zone.mi + 0.05 && !(r.moveUntil > now())) {
      r.outOfZone = true; // GPS hider wandered: warn, keep last legal position for answers
      return;
    }
    r.outOfZone = false;
    r.hiderPos = { lat: pos.lat, lng: pos.lng };
  }

  async travel(id, to, mode) {
    const p = this.players[id];
    if (this.settings.mode !== 'home') throw new Error('Tap-to-travel is only for at-home games.');
    if (!p || p.role === 'spectator') throw new Error('Spectators don\u2019t move.');
    if (!this.round || this.phase === 'over') throw new Error('Wait for the round to start.');
    if (!(Math.abs(to.lat) <= 90 && Math.abs(to.lng) <= 180)) throw new Error('Bad spot');
    to = { lat: +to.lat, lng: +to.lng };
    const r = this.round;
    if (p.role === 'hider') {
      if (this.phase === 'endgame') throw new Error('You\u2019re frozen \u2014 the seekers are in your zone.');
      if (this.phase === 'seeking' && !(r.moveUntil > now()) && r.zone) {
        if (G.distMi(r.zone.center, to) > r.zone.mi) throw new Error(`You must stay inside your hiding zone (${r.zone.mi} mi).`);
      }
    } else {
      if (this.phase === 'hiding') throw new Error('Seekers wait until the hiding period ends.');
      if (r.frozenUntil > now()) throw new Error('You\u2019re frozen right now.');
    }
    mode = ['transit', 'walk', 'drive'].includes(mode) ? mode : 'transit';
    if (mode === 'drive' && !this.settings.allowDrive) throw new Error('Driving is turned off for this game. Use transit or walk.');
    const from = this.posOf(p) || to;
    const rt = await R.route(from, to, mode);
    const slow = this.activeEffect('slow');
    const div = SPEEDS[this.settings.speed] || 1;
    const scale = (slow ? slow.mult : 1) / div;
    const t0 = now();
    const total = Number.isFinite(div) ? Math.max(2000, rt.seconds * 1000 * scale) : 2000;
    const path = rt.path.map((q) => ({ lat: q.lat, lng: q.lng, t: t0 + Math.min(total, Number.isFinite(div) ? q.s * 1000 * scale : (q.s / Math.max(rt.seconds, 1)) * total) }));
    p.pos = { lat: from.lat, lng: from.lng, t: t0 };
    p.transit = { from: { lat: from.lat, lng: from.lng }, to, startedAt: t0, arriveAt: t0 + total, path, mode, summary: rt.summary, provider: rt.provider, realMin: Math.round(rt.seconds / 60) };
    if (p.role !== 'hider') this.log(`${p.name} is traveling (${rt.summary}${this.settings.speed !== 'real' ? `, ${this.settings.speed} speed` : ''}). Arrives in ${Math.max(1, Math.round(total / 60000))} min.`, 'travel');
    this.touch();
    return { minutes: total / 60000, realMinutes: rt.seconds / 60, summary: rt.summary, provider: rt.provider };
  }

  checkZone(p) {
    const r = this.round;
    if (!r || this.phase !== 'seeking' || p.role !== 'seeker' || !r.zone) return;
    const pos = this.posOf(p);
    if (pos && G.distMi(pos, r.zone.center) <= r.zone.mi) this.enterEndgame(p.name);
  }

  search(id, at) {
    const p = this.players[id];
    if (!p || p.role !== 'seeker') throw new Error('Only seekers search.');
    if (this.phase !== 'endgame' && this.phase !== 'seeking') throw new Error('Not now.');
    if (this.settings.mode === 'home') {
      const pos = this.posOf(p);
      if (!pos || pos.moving) throw new Error('Arrive somewhere first, then search.');
      if (G.distMi(pos, at) > 0.1) throw new Error('You can only search within about 500 ft of where you are standing.');
      if (G.distMi(at, this.round.hiderPos) <= FOUND_RADIUS_MI) return this.found(p.name);
      this.log(`${p.name} searched a spot and found nothing.`, 'info');
      return null;
    }
    // in person: seeker claims, hider confirms
    this.round.claim = { by: p.name, at: now() };
    this.log(`${p.name} says they found the hider. Hider, confirm!`, 'phase');
    this.notify('hiders', '👀 Did they find you?', `${p.name} says they found you. Open the app to confirm.`, 'claim');
    return 'claimed';
  }

  // ------------------------------------------------------------------ effects
  activeEffect(kind) { const r = this.round; if (!r) return null; return r.effects.find((e) => e.kind === kind && e.until > now()) || null; }
  questionBlockReason(cat) {
    const r = this.round;
    if (!r) return 'No round running.';
    if (this.phase !== 'seeking' && this.phase !== 'endgame') return this.phase === 'hiding' ? 'Hiding period: no questions yet.' : 'Round is over.';
    if (r.pending) return 'Wait for the current question to be answered.';
    if (r.drawPending) return 'The hider is still choosing cards.';
    if (r.moveUntil > now()) return 'The hider is relocating. You\u2019re frozen.';
    const b = this.activeEffect('block'); if (b) return `Curse: no questions for ${Math.ceil((b.until - now()) / 60000)} more min.`;
    const bc = r.effects.find((e) => e.kind === 'blockCat' && e.cat === cat && e.until > now()); if (bc) return `Curse: no ${C.CATEGORIES[cat].label} questions for ${Math.ceil((bc.until - now()) / 60000)} more min.`;
    const t = r.tasks.find((x) => !x.done); if (t) return `Finish the curse task first: ${t.name}.`;
    if (r.riddle && !r.riddle.solved) return 'Solve the riddle first.';
    if (r.pickCat && r.pickCat.cat && cat && r.pickCat.cat !== cat) return `Curse: your next question must be ${C.CATEGORIES[r.pickCat.cat].label}.`;
    if (r.pickCat && !r.pickCat.cat) return 'Waiting for the hider to choose your next category.';
    return null;
  }

  // ---------------------------------------------------------------- questions
  async ask(id, cat, opt) {
    const p = this.players[id];
    const r = this.round;
    if (!p || p.role !== 'seeker') throw new Error('Only seekers ask questions.');
    const def = C.CATEGORIES[cat];
    if (!def || !def.options.includes(String(opt))) throw new Error('Unknown question.');
    const why = this.questionBlockReason(cat); if (why) throw new Error(why);
    if (r.asked.includes(`${cat}:${opt}`)) throw new Error('That exact question was already asked this round.');
    const seekerPos = this.posOf(p);
    if (!seekerPos) throw new Error(this.settings.mode === 'gps' ? 'Waiting for your GPS location.' : 'Place yourself on the map first.');
    if (seekerPos.moving && cat !== 'photo') throw new Error('Arrive at your destination before asking.');
    if (!r.hiderPos) throw new Error('Still waiting for the hider\u2019s location. Ask them to open the app.');
    const q = { id: rid(6), cat, opt: String(opt), text: def.text(String(opt)), by: p.name, byId: id, askedAt: now(), at: { lat: seekerPos.lat, lng: seekerPos.lng }, thermoStart: r.thermo[id] || null, status: 'pending' };
    const echo = r.effects.find((e) => e.kind === 'delay' && !e.used);
    const extra = echo ? (echo.used = true, echo.min * 60_000) : 0;
    q.deadline = now() + (def.photo ? this.S.photoMin : this.S.answerMin) * 60_000 + extra;
    if (!def.photo) {
      const res = await G.evaluate(cat, String(opt), seekerPos, r.hiderPos, this.settings.area, { start: r.thermo[id] });
      q.result = res; // kept private until revealed
    }
    if (this.round !== r || r.pending) throw new Error('Something changed. Try again.');
    r.asked.push(`${cat}:${opt}`);
    r.questions.unshift(q);
    r.pending = q.id;
    if (r.pickCat) r.pickCat = null;
    if (cat === 'thermometer') delete r.thermo[id];
    this.log(`${p.name} asked: ${q.text}`, 'question');
    this.notify('hiders', `${def.icon} New ${def.label} question`, `${q.text} (answer within ${Math.round((q.deadline - now()) / 60000)} min)`, 'question');
    return q;
  }

  markThermoStart(id) {
    const p = this.players[id]; const pos = this.posOf(p);
    if (!pos) throw new Error('No location yet.');
    this.round.thermo[id] = { lat: pos.lat, lng: pos.lng };
    this.log(`${p.name} marked a thermometer starting point.`, 'info');
    this.touch();
  }

  answer(byName, photoUrl) {
    const r = this.round; const q = r && r.questions.find((x) => x.id === r.pending);
    if (!q) throw new Error('No question to answer.');
    const def = C.CATEGORIES[q.cat];
    if (def.photo) {
      if (!photoUrl) throw new Error('Attach a photo.');
      q.photo = photoUrl; q.answerText = 'Photo sent.';
    } else {
      q.answerText = q.result.text; q.answer = q.result.answer;
      r.remaining = G.applyResult(r.remaining, q.result);
      if (q.result.draw) r.shapes.push({ qid: q.id, cat: q.cat, ...q.result.draw, answer: q.answer });
    }
    q.status = 'answered'; q.answeredAt = now(); q.answeredBy = byName;
    delete q.result;
    r.pending = null;
    this.log(`Answer: ${q.answerText}`, 'answer');
    this.notify('seekers', `${def.icon} ${def.label} answered`, `${q.text} → ${q.answerText}`, 'answer');
    this.startDraw(def.draw, def.keep);
  }

  autoAnswer() {
    const r = this.round; const q = r && r.questions.find((x) => x.id === r.pending);
    if (!q) return;
    if (C.CATEGORIES[q.cat].photo) {
      q.status = 'expired'; r.pending = null; q.answerText = 'The hider ran out of time. No photo, and no cards drawn.';
      this.notify('seekers', '⌛ Photo timed out', 'The hider ran out of time. Ask your next question.', 'answer');
      this.log('Photo timer ran out. The hider gets no cards for it.', 'warn');
      return;
    }
    this.answer('auto');
  }

  // --------------------------------------------------------------------- cards
  drawCards(n) {
    const r = this.round; const out = [];
    for (let i = 0; i < n; i++) {
      if (!r.deck.length) { if (!r.discard.length) break; r.deck = shuffle(r.discard); r.discard = []; }
      out.push(r.deck.pop());
    }
    return out;
  }

  startDraw(draw, keep) {
    const r = this.round;
    const cards = this.drawCards(draw);
    if (!cards.length) return;
    if (r.drawPending) { r.drawPending.cards.push(...cards); r.drawPending.keep += keep; } // stack if somehow overlapping
    else r.drawPending = { cards, keep: Math.min(keep, cards.length) };
    this.touch();
  }

  keepCards(uids) {
    const r = this.round; const d = r.drawPending;
    if (!d) throw new Error('Nothing to choose.');
    const set = new Set(uids);
    if (set.size !== d.keep) throw new Error(`Keep exactly ${d.keep}.`);
    const kept = d.cards.filter((c) => set.has(c.uid));
    if (kept.length !== d.keep) throw new Error('Pick from the drawn cards.');
    r.hand.push(...kept);
    r.discard.push(...d.cards.filter((c) => !set.has(c.uid)));
    r.drawPending = null;
    this.log(`Hider kept ${kept.length} card${kept.length > 1 ? 's' : ''}.`, 'cards');
    this.touch();
  }

  overLimit() { const r = this.round; return r ? Math.max(0, r.hand.length - r.handLimit) : 0; }

  discardCards(uids) {
    const r = this.round; const set = new Set(uids);
    const out = r.hand.filter((c) => set.has(c.uid));
    if (out.length !== set.size) throw new Error('Card not in hand.');
    r.hand = r.hand.filter((c) => !set.has(c.uid));
    r.discard.push(...out);
    this.touch();
    return out;
  }

  async play(uid, args = {}) {
    const r = this.round;
    if (!r || (this.phase !== 'seeking' && this.phase !== 'endgame' && this.phase !== 'hiding')) throw new Error('Cards can be played during a round.');
    const card = r.hand.find((c) => c.uid === uid);
    if (!card) throw new Error('That card isn\u2019t in your hand.');
    if (r.drawPending) throw new Error('Choose your drawn cards first.');
    const info = C.cardInfo(card, this.size);
    if (card.type === 'time') throw new Error('Time bonuses just sit in your hand. They count when you\u2019re found.');

    if (card.type === 'power') {
      const pq = r.questions.find((x) => x.id === r.pending);
      switch (card.id) {
        case 'veto': {
          if (!pq) throw new Error('Veto is played on a question waiting for your answer.');
          this.discardCards([uid]);
          pq.status = 'vetoed'; pq.answerText = 'Vetoed by the hider.'; delete pq.result; r.pending = null;
          this.log('The hider played Veto. No answer.', 'cards');
          this.notify('seekers', '🚫 Vetoed', `The hider vetoed: ${pq.text}`, 'answer');
          const def = C.CATEGORIES[pq.cat]; this.startDraw(def.draw, def.keep);
          return;
        }
        case 'randomize': {
          if (!pq) throw new Error('Randomize is played on a question waiting for your answer.');
          const def = C.CATEGORIES[pq.cat];
          const left = def.options.filter((o) => !r.asked.includes(`${pq.cat}:${o}`));
          if (!left.length) throw new Error('No other questions left in that category.');
          const newOpt = pick(left);
          let result = null;
          if (!def.photo) result = await G.evaluate(pq.cat, newOpt, pq.at, r.hiderPos, this.settings.area, { start: pq.thermoStart });
          this.discardCards([uid]);
          r.asked.push(`${pq.cat}:${newOpt}`);
          pq.opt = newOpt; pq.text = def.text(newOpt); pq.result = result; pq.randomized = true;
          this.log(`The hider played Randomize. The question is now: ${pq.text}`, 'cards');
          return;
        }
        case 'duplicate': {
          const target = r.hand.find((c) => c.uid === args.target && c.uid !== uid);
          if (!target) throw new Error('Pick a card to copy.');
          const copy = { ...target, uid: `d${rid(4)}` };
          r.hand = r.hand.filter((c) => c.uid !== uid); r.hand.push(copy); r.discard.push(card);
          this.log(`The hider duplicated a card.`, 'cards'); return;
        }
        case 'discard1': case 'discard2': {
          const need = card.id === 'discard1' ? 1 : 2; const draw = card.id === 'discard1' ? 2 : 3;
          const ds = (args.discard || []).filter((x) => x !== uid);
          if (ds.length !== need) throw new Error(`Pick ${need} card${need > 1 ? 's' : ''} to discard.`);
          this.discardCards([uid, ...ds]);
          r.hand.push(...this.drawCards(draw));
          this.log(`The hider discarded ${need} and drew ${draw}.`, 'cards'); return;
        }
        case 'expand': { this.discardCards([uid]); r.handLimit += 1; this.log('The hider\u2019s hand limit grew by one.', 'cards'); return; }
        case 'move': {
          if (this.phase !== 'seeking') throw new Error('Move can only be played while the seekers are seeking (not in the endgame).');
          this.discardCards([uid]);
          r.oldZones.push(r.zone);
          r.moveUntil = now() + this.hideMs() / 2;
          r.frozenUntil = r.moveUntil;
          r.zone = null; r.remaining = this.settings.area; r.shapes = [];
          this.notify('seekers', '📦 The hider is moving!', `You\u2019re frozen for ${Math.round(this.hideMs() / 120000)} min. The map resets.`, 'curse');
          this.log(`The hider is relocating! Seekers are frozen for ${Math.round(this.hideMs() / 120000)} min. Their old zone is revealed and the map resets.`, 'curse');
          return;
        }
      }
      throw new Error('Unknown powerup.');
    }

    // curses
    const def = C.CURSES.find((c) => c.id === card.id);
    const ds = (args.discard || []).filter((x) => x !== uid);
    if (ds.length !== def.cost) throw new Error(`Casting this costs ${def.cost} discard${def.cost > 1 ? 's' : ''}. Pick ${def.cost} other card${def.cost > 1 ? 's' : ''}.`);
    if (this.phase === 'hiding') throw new Error('Curses are cast once the seekers are seeking.');
    this.discardCards([uid, ...ds]);
    const e = def.effect; const t = now(); const msgs = [];
    const add = (kind, min, extra = {}) => { r.effects.push({ kind, until: t + min * 60_000, from: def.name, ...extra }); };
    if (e.block) { const m = sizeVal(e.block.min, this.size); add('block', m); msgs.push(`no questions for ${m} min`); }
    if (e.blockCat) { add('blockCat', e.blockCat.min, { cat: e.blockCat.cat }); }
    if (e.fog) { add('fog', sizeVal(e.fog.min, this.size)); }
    if (e.blind) { add('blind', e.blind.min); }
    if (e.slow) { add('slow', e.slow.min, { mult: e.slow.mult }); }
    if (e.delay) { r.effects.push({ kind: 'delay', min: e.delay.min, until: t + 6 * 3600_000, from: def.name, used: false }); }
    if (e.freeze) { const m = sizeVal(e.freeze.min, this.size); r.frozenUntil = Math.max(r.frozenUntil, t + m * 60_000); add('freeze', m); }
    if (e.dice) { const roll = crypto.randomInt(1, 7); const per = sizeVal(e.dice.per, this.size); add('block', roll * per); msgs.push(`rolled a ${roll}: no questions for ${roll * per} min`); }
    if (e.coin) {
      const heads = crypto.randomInt(2) === 0; msgs.push(heads ? 'heads, the seekers are safe' : 'tails, their next question will be canceled');
      if (!heads) r.effects.push({ kind: 'cancelNext', until: t + 6 * 3600_000, from: def.name, castAt: t });
    }
    if (e.pickCat) { r.pickCat = { cat: args.cat && C.CATEGORIES[args.cat] ? args.cat : null }; }
    if (e.riddle) { const [qq, a] = pick(C.RIDDLES); r.riddle = { q: qq, a, solved: false, from: def.name }; }
    if (e.task) r.tasks.push({ id: rid(4), name: def.name, text: def.text, note: String(args.note || '').slice(0, 140), done: false });
    this.notify('seekers', `🔮 ${def.name}`, `${msgs.length ? msgs.join('; ') + '. ' : ''}${def.text}`, 'curse');
    this.log(`Curse cast: ${def.name}${msgs.length ? ` (${msgs.join('; ')})` : ''}${args.note ? `. Note: ${String(args.note).slice(0, 140)}` : ''}`, 'curse');
  }

  setPickCat(cat) { const r = this.round; if (!r?.pickCat) throw new Error('No category to pick.'); if (!C.CATEGORIES[cat]) throw new Error('Unknown category'); r.pickCat.cat = cat; this.log(`Hider chose the seekers\u2019 next category: ${C.CATEGORIES[cat].label}.`, 'curse'); }
  finishTask(id, by) { const t = this.round?.tasks.find((x) => x.id === id); if (!t) throw new Error('No such task'); t.done = true; this.log(`${by} marked "${t.name}" done.`, 'curse'); }
  solveRiddle(ans, by) {
    const r = this.round; if (!r?.riddle) throw new Error('No riddle.');
    const ok = String(ans || '').toLowerCase().replace(/[^a-z]/g, '').includes(r.riddle.a.replace(/[^a-z]/g, ''));
    if (ok) { r.riddle.solved = true; this.log(`${by} solved the riddle.`, 'curse'); } else this.log(`${by} guessed the riddle wrong.`, 'curse');
    return ok;
  }

  // --------------------------------------------------------------------- tick
  tick() {
    let changed = false;
    const r = this.round; const t = now();
    for (const p of Object.values(this.players)) {
      if (p.transit && t >= p.transit.arriveAt) {
        if (p.transit.arriveAt - p.transit.startedAt > 120_000) this.notify(p.id, '📍 You\u2019ve arrived', `${p.transit.summary || 'Trip'} complete.`, 'travel');
        p.pos = { ...p.transit.to, t }; p.transit = null; changed = true;
        if (p.role === 'hider' && r) this.updateHiderPos(p.pos);
      }
      if (p.transit && p.role === 'hider' && r && this.phase !== 'endgame') { const ps = this.posOf(p); if (ps) r.hiderPos = { lat: ps.lat, lng: ps.lng }; }
      if (r && p.role === 'seeker') { const before = this.phase; this.checkZone(p); if (this.phase !== before) changed = true; }
    }
    if (!r) return changed;
    if (this.phase === 'hiding' && !r.warned5 && r.hideEndsAt - t <= 5 * 60_000 && this.hideMs() > 10 * 60_000) { r.warned5 = true; this.notify('hiders', '⏳ 5 minutes left', 'Your hiding zone locks in 5 minutes. Get where you want to be.', 'phase'); }
    if (this.phase === 'hiding' && t >= r.hideEndsAt) { this.beginSeeking(); changed = true; }
    if (r.moveUntil && t >= r.moveUntil && !r.zone && this.phase === 'seeking') { this.lockZone(); r.moveUntil = 0; this.log('The hider has settled. New zone locked. Seekers, go!', 'phase'); this.notify('seekers', '🏃 Unfrozen!', 'The hider has settled into a new zone. Go!', 'phase'); changed = true; }
    if (r.pending) {
      const q = r.questions.find((x) => x.id === r.pending);
      const cancel = r.effects.find((e) => e.kind === 'cancelNext' && !e.used && e.until > t);
      if (q && cancel && q.askedAt >= (cancel.castAt || 0)) {
        cancel.used = true; q.status = 'canceled'; q.answerText = 'Canceled by the Coin Toss curse.'; delete q.result; r.pending = null;
        const def = C.CATEGORIES[q.cat]; this.startDraw(def.draw, def.keep); this.log('Coin Toss curse: that question was canceled.', 'curse'); this.notify('seekers', '🪙 Question canceled', 'The Coin Toss curse canceled your question.', 'answer'); changed = true;
      } else if (q && t >= q.deadline) { this.autoAnswer(); changed = true; }
    }
    const before = r.effects.length;
    r.effects = r.effects.filter((e) => e.until > t && !(e.used && e.kind !== 'delay'));
    if (r.effects.length !== before) changed = true;
    if (changed) this.touch();
    return changed;
  }

  // ------------------------------------------------------------- views
  viewFor(id) {
    const me = this.players[id];
    const r = this.round;
    const isHider = me?.role === 'hider';
    const isSpec = me?.role === 'spectator';
    const over = this.phase === 'over' || this.phase === 'lobby';
    const t = now();
    const fog = r && !isHider && !over && this.activeEffect('fog');
    const blind = r && !isHider && !over && this.activeEffect('blind');
    const players = Object.values(this.players).map((p) => {
      const pos = this.posOf(p);
      let showPos = false;
      if (p.id === id) showPos = true;
      else if (p.role === 'seeker') showPos = isSpec || over || (isHider ? this.settings.hiderSeesSeekers : !blind);
      else if (p.role === 'hider') showPos = isHider || over;
      return { id: p.id, name: p.name, role: p.role, connected: p.connected, host: p.id === this.hostId,
        pos: showPos ? pos : null, transit: showPos && p.transit ? { to: p.transit.to, arriveAt: p.transit.arriveAt, summary: p.transit.summary, mode: p.transit.mode, path: p.id === id ? p.transit.path.map((q) => [q.lat, q.lng]) : null } : null };
    });
    const v = {
      code: this.code, me: me ? { id: me.id, name: me.name, role: me.role, host: me.id === this.hostId } : null,
      phase: this.phase, settings: { ...this.settings }, players, history: this.history, now: t,
      sizes: C.SIZES, google: R.hasGoogle(), speeds: Object.keys(SPEEDS), presets: Object.fromEntries(Object.entries(PRESETS).map(([k, p]) => [k, p.label])),
    };
    if (r) {
      const showHider = isHider || isSpec || over;
      v.round = {
        n: r.n, startedAt: r.startedAt, hideEndsAt: r.hideEndsAt, seekStartedAt: r.seekStartedAt, foundAt: r.foundAt,
        zone: showHider ? r.zone : null, zoneMi: this.S.zoneMi, oldZones: r.oldZones,
        hiderPos: showHider ? r.hiderPos : null, outOfZone: isHider ? !!r.outOfZone : undefined,
        remaining: fog ? null : r.remaining, shapes: fog ? [] : r.shapes, fog: !!fog,
        asked: r.asked, pending: r.pending,
        questions: r.questions.slice(0, 60).map((q) => { const o = { ...q }; delete o.result; if (!isHider && !over) delete o.byId; return o; }),
        effects: r.effects.filter((e) => e.until > t && e.kind !== 'delay' && e.kind !== 'cancelNext').map((e) => ({ kind: e.kind, until: e.until, from: e.from, cat: e.cat, mult: e.mult })),
        tasks: r.tasks, pickCat: r.pickCat, riddle: r.riddle ? { q: r.riddle.q, solved: r.riddle.solved, from: r.riddle.from } : null,
        frozenUntil: r.frozenUntil, moveUntil: r.moveUntil, claim: r.claim || null,
        handCount: r.hand.length, handLimit: r.handLimit, deckCount: r.deck.length,
        thermoStart: r.thermo[id] || null,
        log: r.log.slice(0, 80),
        blockReason: me?.role === 'seeker' ? this.questionBlockReason(null) : null,
      };
      if (isHider || over) {
        v.round.hand = r.hand.map((c) => C.cardInfo(c, this.size));
        v.round.drawPending = r.drawPending ? { keep: r.drawPending.keep, cards: r.drawPending.cards.map((c) => C.cardInfo(c, this.size)) } : null;
        v.round.overLimit = this.overLimit();
        const pq = r.questions.find((x) => x.id === r.pending);
        if (pq && pq.result && isHider) v.round.pendingPreview = pq.result.text;
      }
    }
    return v;
  }

  toJSON() {
    const { dirty, _notifier, ...rest } = this; return rest;
  }
  static fromJSON(o) { const r = Object.create(Room.prototype); Object.assign(r, o); r.settings.preset = 'chattanooga'; r.settings.area = presetArea('chattanooga'); if (r.settings.start && !G.inside(r.settings.start, r.settings.area)) r.settings.start = null; return r; }
}

// ------------------------------------------------------------------- store
class Store {
  constructor(dir) {
    this.dir = dir; this.rooms = new Map();
    fs.mkdirSync(path.join(dir, 'rooms'), { recursive: true });
    for (const f of fs.readdirSync(path.join(dir, 'rooms'))) {
      if (!f.endsWith('.json')) continue;
      try { const o = JSON.parse(fs.readFileSync(path.join(dir, 'rooms', f), 'utf8')); const r = Room.fromJSON(o); for (const p of Object.values(r.players)) p.connected = false; this.rooms.set(r.code, r); } catch (e) { console.error('room load failed', f, e.message); }
    }
  }
  newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c; do { c = Array.from({ length: 5 }, () => A[crypto.randomInt(A.length)]).join(''); } while (this.rooms.has(c)); return c; }
  create(hostName, settings) { const r = new Room(this.newCode(), hostName, settings); this.rooms.set(r.code, r); this.save(r); return r; }
  get(code) { return this.rooms.get(String(code || '').toUpperCase().trim()); }
  save(r) { r.dirty = false; fs.writeFileSync(path.join(this.dir, 'rooms', `${r.code}.json`), JSON.stringify(r)); }
  flush() { for (const r of this.rooms.values()) if (r.dirty) this.save(r); }
  expire(days = 14) {
    const cut = now() - days * 864e5;
    for (const [code, r] of this.rooms) if (r.updatedAt < cut) {
      this.rooms.delete(code);
      try { fs.unlinkSync(path.join(this.dir, 'rooms', `${code}.json`)); } catch { /* gone */ }
      try { fs.rmSync(path.join(this.dir, 'uploads', code), { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}

module.exports = { Room, Store, PRESETS, HAND_LIMIT };
