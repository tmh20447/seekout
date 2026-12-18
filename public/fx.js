/* SeekOut animations: card draws, curses, incoming questions, answers. */
'use strict';
window.FX = (() => {
  const el = () => document.getElementById('fx');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const reduce = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((r) => setTimeout(r, reduce() ? Math.min(ms, 80) : ms));
  const queue = []; let busy = false;
  let muted = localStorage.getItem('seekout:mute') === '1';

  // ---------------------------------------------------------------- sound
  let ac = null;
  const unlock = () => { try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === 'suspended') ac.resume(); } catch { /* no audio */ } };
  ['pointerdown', 'keydown', 'touchstart'].forEach((e) => window.addEventListener(e, unlock, { passive: true }));
  function tone(freq, dur, { type = 'sine', vol = 0.18, slide = 0, delay = 0 } = {}) {
    if (muted || !ac) return;
    const t = ac.currentTime + delay; const o = ac.createOscillator(); const g = ac.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t); if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq + slide), t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur + 0.05);
  }
  function noise(dur, vol = 0.12, delay = 0) {
    if (muted || !ac) return;
    const len = Math.floor(ac.sampleRate * dur); const b = ac.createBuffer(1, len, ac.sampleRate); const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const s = ac.createBufferSource(); s.buffer = b; const f = ac.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 2200; const g = ac.createGain(); g.gain.value = vol;
    s.connect(f).connect(g).connect(ac.destination); s.start(ac.currentTime + delay);
  }
  const S = {
    swish: (d = 0) => noise(0.18, 0.1, d),
    flip: (d = 0) => { noise(0.06, 0.12, d); tone(880, 0.08, { type: 'triangle', vol: 0.06, delay: d }); },
    chime: () => { tone(988, 0.25, { vol: 0.14 }); tone(1319, 0.4, { vol: 0.12, delay: 0.12 }); tone(1760, 0.5, { vol: 0.08, delay: 0.24 }); },
    boom: () => { tone(110, 0.9, { type: 'sawtooth', vol: 0.22, slide: -70 }); tone(55, 1.2, { vol: 0.3, slide: -20 }); noise(0.5, 0.15); },
    tick: (d = 0) => tone(1400, 0.03, { type: 'square', vol: 0.05, delay: d }),
    ding: () => { tone(1568, 0.2, { vol: 0.12 }); tone(2093, 0.35, { vol: 0.1, delay: 0.1 }); },
    good: () => { tone(660, 0.12, { vol: 0.12 }); tone(990, 0.25, { vol: 0.12, delay: 0.1 }); },
  };
  const buzz = (p) => { try { if (!muted && navigator.vibrate) navigator.vibrate(p); } catch { /* none */ } };

  // ---------------------------------------------------------------- engine
  function run(fn) { queue.push(fn); if (!busy) next(); }
  // never play while the page isn't on screen: wait until the player opens the app
  const visible = () => new Promise((res) => { if (document.visibilityState === 'visible') return res(); const h = () => { if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', h); setTimeout(res, 350); } }; document.addEventListener('visibilitychange', h); });
  async function next() {
    if (!queue.length) { busy = false; return; }
    busy = true; await visible();
    const fn = queue.shift(); if (!fn) { busy = false; return; }
    busy = true; const f = el();
    try { await fn(f); } catch (e) { console.error(e); }
    f.classList.remove('show', 'cursed', 'shake'); await wait(260); f.innerHTML = '';
    next();
  }
  function closer(f, label, autoMs) {
    return new Promise((res) => {
      const b = document.createElement('button'); b.className = 'primary fx-btn'; b.textContent = label; f.appendChild(b);
      setTimeout(() => b.classList.add('in'), 30);
      let done = false; const fin = () => { if (!done) { done = true; res(); } };
      b.onclick = fin; f.onclick = (e) => { if (e.target === f) fin(); };
      if (autoMs) setTimeout(fin, autoMs);
    });
  }

  // ---------------------------------------------------------------- 1) drawing cards
  function draw(cards, keep, cardHtml) {
    run(async (f) => {
      f.innerHTML = `<div class="fx-title">You drew ${cards.length} card${cards.length > 1 ? 's' : ''}</div><div class="fx-hand">${cards.map((c, i) => `<div class="fx-card" data-i="${i}"><div class="back"></div><div class="face">${cardHtml(c)}</div></div>`).join('')}</div><div class="fx-deck"></div>`;
      f.classList.add('show');
      const els = [...f.querySelectorAll('.fx-card')];
      const deck = f.querySelector('.fx-deck').getBoundingClientRect();
      await wait(200);
      for (const [i, c] of els.entries()) {
        const r = c.getBoundingClientRect();
        c.style.setProperty('--dx', `${deck.left + deck.width / 2 - (r.left + r.width / 2)}px`);
        c.style.setProperty('--dy', `${deck.top - r.top}px`);
        c.style.setProperty('--rot', `${(i - els.length / 2) * 12}deg`);
        c.classList.add('dealing', 'dealt'); S.swish(); buzz(15);
        await wait(240);
      }
      await wait(450);
      for (const [i, c] of els.entries()) {
        c.classList.add('flip'); S.flip(); buzz(10);
        if (cards[i].type === 'curse' || (cards[i].minutes || 0) >= 16) setTimeout(() => c.classList.add('glow'), 300);
        await wait(380);
      }
      await wait(300);
      await closer(f, `Choose ${keep} to keep`);
    });
  }

  // ---------------------------------------------------------------- 2) curses
  function curse(def, extra, note, cardHtml) {
    run(async (f) => {
      const card = { type: 'curse', name: def.name, text: def.text, cost: def.cost };
      f.classList.add('cursed');
      f.innerHTML = `<div class="fx-runes"></div><div class="fx-title" style="color:#cf9bff">You\u2019ve been cursed</div><div class="fx-curse">${cardHtml(card)}</div><div class="fx-extra"></div>${note ? `<div class="small" style="margin-top:8px"><b>Hider says:</b> ${esc(note)}</div>` : ''}`;
      f.classList.add('show');
      await wait(250);
      f.querySelector('.fx-curse').classList.add('slam');
      await wait(330); S.boom(); buzz([60, 40, 120]); f.classList.add('shake');
      await wait(600); f.classList.remove('shake');
      const ex = f.querySelector('.fx-extra');
      if (def.id === 'coin' && extra) {
        const tails = /tails/i.test(extra);
        ex.innerHTML = `<div class="fx-coin" style="--end:${tails ? 1980 : 1800}deg"><div class="h">HEADS</div><div class="t">TAILS</div></div><div class="fx-extra" id="cres"></div>`;
        const coin = ex.querySelector('.fx-coin'); await wait(100); coin.classList.add('go');
        for (let i = 0; i < 12; i++) S.tick(i * 0.16);
        await wait(2300);
        ex.querySelector('#cres').textContent = tails ? 'Tails: your next question is canceled!' : 'Heads: you\u2019re safe!';
        tails ? (S.boom(), buzz(150)) : (S.good(), buzz(30));
      } else if (def.id === 'dice' && extra) {
        const m = extra.match(/rolled a (\d)/); const roll = m ? +m[1] : 1;
        ex.innerHTML = `<div class="fx-die roll">🎲</div><div class="fx-extra" id="dres"></div>`;
        const die = ex.querySelector('.fx-die');
        for (let i = 0; i < 14; i++) { die.textContent = 1 + Math.floor(Math.random() * 6); S.tick(); await wait(70 + i * 12); }
        die.classList.remove('roll'); die.textContent = roll; S.boom(); buzz([80, 40, 80]);
        ex.querySelector('#dres').textContent = extra.replace(/^rolled a \d: /, '').replace(/^./, (c) => c.toUpperCase());
      } else if (extra) ex.textContent = extra;
      await closer(f, 'Ugh. OK', 20000);
    });
  }

  // ---------------------------------------------------------------- 3) incoming question
  function question(q, cat) {
    run(async (f) => {
      f.innerHTML = `<div class="fx-title">Incoming question from ${esc(q.by)}</div><div style="position:relative;width:140px;height:110px;display:flex;align-items:center;justify-content:center"><div class="fx-ring"></div><div class="fx-ring r2"></div><div class="fx-ring r3"></div><div class="fx-q-icon">${cat.icon}</div></div>
        <div class="fx-q-cat">${esc(cat.label)}</div><div class="fx-q-text"><span class="tt"></span><span class="cur"></span></div>
        <div class="fx-q-meta">You draw ${cat.draw}, keep ${cat.keep} · answer due in <b data-until="${q.deadline}"></b></div>`;
      f.classList.add('show');
      await wait(450); S.chime(); buzz([40, 60, 40, 60, 120]);
      const tt = f.querySelector('.tt'); const txt = q.text;
      for (let i = 0; i < txt.length; i++) { tt.textContent = txt.slice(0, i + 1); if (i % 3 === 0) S.tick(); await wait(reduce() ? 0 : 22); }
      f.querySelector('.cur').remove();
      await closer(f, cat.photo ? '📷 Answer with a photo' : 'Answer');
    });
  }

  // ---------------------------------------------------------------- 4) answer arrives (seekers)
  function answer(q, cat) {
    run(async (f) => {
      const word = (q.answer || q.answerText || '').toString();
      const big = { yes: '✅ YES', no: '❌ NO', hotter: '🔥 HOTTER', colder: '🧊 COLDER', closer: '⬇️ CLOSER', farther: '⬆️ FARTHER' }[word.toLowerCase()] || (q.photo ? '📷 Photo received' : q.status === 'vetoed' ? '🚫 VETOED' : '');
      f.innerHTML = `<div class="fx-title">${cat.icon} ${esc(cat.label)} answered</div><div class="small muted" style="max-width:520px">${esc(q.text)}</div>${big ? `<div class="fx-ans">${big}</div>` : ''}<div style="margin-top:10px;font-size:17px;max-width:520px">${esc(q.answerText || '')}</div>${q.photo ? `<img src="${esc(q.photo)}" style="max-width:min(420px,86vw);max-height:46vh;border-radius:12px;margin-top:12px">` : ''}`;
      f.classList.add('show'); await wait(200);
      q.status === 'vetoed' ? S.boom() : S.ding(); buzz(60);
      await closer(f, 'Show me the map', q.photo ? 0 : 9000);
    });
  }

  return { draw, curse, question, answer, get muted() { return muted; }, set muted(v) { muted = !!v; localStorage.setItem('seekout:mute', v ? '1' : '0'); } };
})();
