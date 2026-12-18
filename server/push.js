'use strict';
// Web Push for SeekOut. VAPID keys are generated once and kept in /data.
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');

let publicKey = null;

function init(dataDir) {
  const f = path.join(dataDir, 'vapid.json');
  let keys;
  if (fs.existsSync(f)) keys = JSON.parse(fs.readFileSync(f, 'utf8'));
  else { keys = webpush.generateVAPIDKeys(); fs.writeFileSync(f, JSON.stringify(keys), { mode: 0o600 }); }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:seekout@localhost', keys.publicKey, keys.privateKey);
  publicKey = keys.publicKey;
}

function validSub(s) {
  return s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
}

function addSub(player, sub) {
  if (!validSub(sub)) throw new Error('Bad push subscription.');
  player.push = (player.push || []).filter((s) => s.endpoint !== sub.endpoint);
  player.push.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  if (player.push.length > 4) player.push = player.push.slice(-4);
}

async function send(player, payload) {
  if (!player?.push?.length) return;
  const body = JSON.stringify(payload);
  const keep = [];
  await Promise.all(player.push.map(async (s) => {
    try { await webpush.sendNotification(s, body, { TTL: 3600, urgency: 'high', topic: (payload.tag || 'seekout').slice(0, 32).replace(/[^\w-]/g, '') }); keep.push(s); }
    catch (e) { if (e.statusCode !== 404 && e.statusCode !== 410) keep.push(s); }
  }));
  player.push = keep;
}

module.exports = { init, addSub, send, get publicKey() { return publicKey; } };
