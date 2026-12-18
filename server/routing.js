'use strict';
// Real-world travel times for at-home games.
// Order: Google Directions (transit, needs GOOGLE_MAPS_API_KEY) -> Transitous (free, many cities)
//        -> OSRM walking / driving -> straight-line estimate.
// Returns { seconds, path:[{lat,lng,s}], summary, provider } where s = seconds from now.

const GKEY = process.env.GOOGLE_MAPS_API_KEY || '';
const TRANSITOUS = process.env.TRANSITOUS_URL || 'https://api.transitous.org';
const OSRM = process.env.OSRM_URL || 'https://router.project-osrm.org';
const UA = { 'User-Agent': 'SeekOut/1.0 (self-hosted hide and seek game)' };

function decodePolyline(str, precision = 5) {
  let index = 0, lat = 0, lng = 0; const out = []; const f = Math.pow(10, precision);
  while (index < str.length) {
    let b, shift = 0, result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    shift = 0; result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    out.push({ lat: lat / f, lng: lng / f });
  }
  return out;
}

function hav(a, b) {
  const R = 3958.8, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// spread a polyline over [s0, s1] seconds proportionally to distance
function timed(points, s0, s1) {
  if (!points.length) return [];
  if (points.length === 1) return [{ ...points[0], s: s1 }];
  const seg = []; let tot = 0;
  for (let i = 1; i < points.length; i++) { const d = hav(points[i - 1], points[i]); seg.push(d); tot += d; }
  const out = [{ ...points[0], s: s0 }]; let acc = 0;
  for (let i = 1; i < points.length; i++) { acc += seg[i - 1]; out.push({ ...points[i], s: s0 + (tot ? acc / tot : i / (points.length - 1)) * (s1 - s0) }); }
  return out;
}

function thin(path, max = 400) {
  if (path.length <= max) return path;
  const step = path.length / max; const out = [];
  for (let i = 0; i < max; i++) out.push(path[Math.floor(i * step)]);
  out.push(path[path.length - 1]);
  return out;
}

async function getJson(url, opt = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try { const r = await fetch(url, { ...opt, signal: ctl.signal, headers: { ...UA, ...(opt.headers || {}) } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}

async function google(from, to, mode) {
  if (!GKEY) return null;
  const u = `https://maps.googleapis.com/maps/api/directions/json?origin=${from.lat},${from.lng}&destination=${to.lat},${to.lng}&mode=${mode}&departure_time=now&key=${GKEY}`;
  const j = await getJson(u);
  if (j.status !== 'OK' || !j.routes?.length) return null;
  const leg = j.routes[0].legs[0];
  const nowS = Date.now() / 1000;
  let s = leg.departure_time ? Math.max(0, leg.departure_time.value - nowS) : 0; // wait for the first departure
  const total = leg.arrival_time ? Math.max(1, leg.arrival_time.value - nowS) : leg.duration.value;
  let path = [{ ...from, s: 0 }];
  if (s > 0) path.push({ ...from, s });
  const parts = [];
  for (const st of leg.steps) {
    const pts = decodePolyline(st.polyline.points, 5);
    let s1;
    if (st.transit_details?.departure_time && st.transit_details?.arrival_time) {
      const dep = Math.max(s, st.transit_details.departure_time.value - nowS);
      if (dep > s) path.push({ ...pts[0], s: dep }); // waiting at the stop
      s1 = Math.max(dep, st.transit_details.arrival_time.value - nowS);
      path.push(...timed(pts, dep, s1));
      const l = st.transit_details.line || {};
      parts.push(`${(l.vehicle?.name || 'Transit')} ${l.short_name || l.name || ''}`.trim());
    } else {
      s1 = s + st.duration.value;
      path.push(...timed(pts, s, s1));
      if (st.travel_mode === 'WALKING' && st.duration.value > 120) parts.push(`walk ${Math.round(st.duration.value / 60)} min`);
      if (st.travel_mode === 'DRIVING') parts.push('drive');
    }
    s = s1;
  }
  path.push({ ...to, s: Math.max(s, total) });
  return { seconds: Math.max(s, total), path: thin(path), summary: parts.join(' → ') || mode, provider: 'Google' };
}

async function transitous(from, to) {
  const u = `${TRANSITOUS}/api/v1/plan?fromPlace=${from.lat},${from.lng}&toPlace=${to.lat},${to.lng}&time=${new Date().toISOString()}&directModes=WALK&numItineraries=3`;
  const j = await getJson(u);
  const its = [...(j.itineraries || []), ...(j.direct || [])];
  if (!its.length) return null;
  const nowMs = Date.now();
  let best = null;
  for (const it of its) { const end = Date.parse(it.endTime); if (!best || end < Date.parse(best.endTime)) best = it; }
  const path = [{ ...from, s: 0 }]; const parts = [];
  for (const l of best.legs) {
    const s0 = Math.max(0, (Date.parse(l.startTime) - nowMs) / 1000);
    const s1 = Math.max(s0, (Date.parse(l.endTime) - nowMs) / 1000);
    const pts = l.legGeometry?.points ? decodePolyline(l.legGeometry.points, l.legGeometry.precision || 6) : [{ lat: l.from.lat, lng: l.from.lon }, { lat: l.to.lat, lng: l.to.lon }];
    if (pts.length) { path.push({ ...pts[0], s: s0 }); path.push(...timed(pts, s0, s1)); }
    if (l.mode === 'WALK') { if (s1 - s0 > 120) parts.push(`walk ${Math.round((s1 - s0) / 60)} min`); }
    else parts.push(`${l.mode.toLowerCase()} ${l.routeShortName || ''}`.trim());
  }
  const total = Math.max(1, (Date.parse(best.endTime) - nowMs) / 1000);
  path.push({ ...to, s: total });
  return { seconds: total, path: thin(path), summary: parts.join(' → ') || 'walk', provider: 'Transitous' };
}

async function osrm(from, to, profile) {
  const u = `${OSRM}/route/v1/${profile}/${from.lng},${from.lat};${to.lng},${to.lat}?overview=simplified&geometries=polyline`;
  const j = await getJson(u);
  const rt = j.routes?.[0]; if (!rt) return null;
  // the public OSRM server only has a car profile; scale for walking
  const miles = rt.distance / 1609.34;
  const seconds = profile === 'foot' ? (miles / 3) * 3600 : rt.duration;
  const pts = decodePolyline(rt.geometry, 5);
  return { seconds, path: thin(timed([from, ...pts, to], 0, seconds)), summary: profile === 'foot' ? `walk ${miles.toFixed(1)} mi` : `drive ${miles.toFixed(1)} mi`, provider: 'OSRM' };
}

function straight(from, to, mph, label) {
  const miles = hav(from, to) * 1.3; // roads aren't straight
  const seconds = (miles / mph) * 3600;
  return { seconds, path: timed([from, to], 0, seconds), summary: `${label} ~${miles.toFixed(1)} mi (estimate)`, provider: 'estimate' };
}

// mode: transit | walk | drive
async function route(from, to, mode) {
  const tries = [];
  if (mode === 'transit') tries.push(() => google(from, to, 'transit'), () => transitous(from, to), () => osrm(from, to, 'foot'));
  else if (mode === 'drive') tries.push(() => google(from, to, 'driving'), () => osrm(from, to, 'driving'));
  else tries.push(() => google(from, to, 'walking'), () => osrm(from, to, 'foot'));
  for (const t of tries) { try { const r = await t(); if (r && r.seconds > 0) return r; } catch (e) { /* next provider */ } }
  return mode === 'drive' ? straight(from, to, 30, 'drive') : straight(from, to, 3, 'walk');
}

module.exports = { route, decodePolyline, hasGoogle: () => !!GKEY };
