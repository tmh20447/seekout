'use strict';
// Geometry + OpenStreetMap lookups for SeekOut.
const turf = require('@turf/turf');
const fs = require('fs');
const path = require('path');
const { POI } = require('./content');

const MI = { units: 'miles' };
const fc = (...f) => turf.featureCollection(f.filter(Boolean));

function pt(p) { return turf.point([p.lng, p.lat]); }
function distMi(a, b) { return turf.distance(pt(a), pt(b), MI); }
function circle(c, mi, steps = 64) { return turf.circle([c.lng, c.lat], mi, { units: 'miles', steps }); }

function safeIntersect(a, b) { try { return turf.intersect(fc(a, b)); } catch { return a; } }
function safeDiff(a, b) { try { return turf.difference(fc(a, b)); } catch { return a; } }
function safeUnion(features) {
  if (!features.length) return null;
  try { return features.length === 1 ? features[0] : turf.union(turf.featureCollection(features)); }
  catch { // fall back to pairwise
    let u = features[0];
    for (let i = 1; i < features.length; i++) { try { u = turf.union(fc(u, features[i])) || u; } catch { /* skip */ } }
    return u;
  }
}

function inside(p, poly) { if (!poly) return false; try { return turf.booleanPointInPolygon(pt(p), poly); } catch { return false; } }

// A bbox (with padding) that comfortably contains the play area.
function paddedBbox(area, padMi = 15) {
  const b = turf.bbox(area);
  const sw = turf.destination([b[0], b[1]], padMi * 1.4142, 225, MI).geometry.coordinates;
  const ne = turf.destination([b[2], b[3]], padMi * 1.4142, 45, MI).geometry.coordinates;
  return [sw[0], sw[1], ne[0], ne[1]];
}

// Voronoi cell (clipped to bbox) for each POI point. Returns array aligned with pois.
function voronoiCells(pois, bbox) {
  if (pois.length === 1) return [turf.bboxPolygon(bbox)];
  const pts = turf.featureCollection(pois.map((p, i) => turf.point([p.lng, p.lat], { i })));
  const v = turf.voronoi(pts, { bbox });
  const cells = new Array(pois.length).fill(null);
  (v.features || []).forEach((f, i) => { if (f) cells[i] = f; });
  return cells;
}

function nearest(p, pois) {
  let best = null, bd = Infinity;
  for (const q of pois) { const d = distMi(p, q); if (d < bd) { bd = d; best = q; } }
  return best ? { poi: best, mi: bd } : null;
}

// Half of the plane closer to B than to A, clipped to bbox (thermometer).
function closerToB(A, B, bbox) {
  const cells = voronoiCells([A, B], bbox);
  return cells[1];
}

// ---------------------------------------------------------------------------
// Overpass (OpenStreetMap) lookups with disk cache.
// ---------------------------------------------------------------------------
const OVERPASS = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
let cacheDir = null;
const mem = new Map();
function setCacheDir(d) { cacheDir = d; fs.mkdirSync(d, { recursive: true }); }

async function fetchPois(cat, bbox) {
  const def = POI[cat];
  if (!def) throw new Error('Unknown place type');
  const r = (x) => Math.round(x * 100) / 100;
  const key = `${cat}_${bbox.map(r).join('_')}`;
  if (mem.has(key)) return mem.get(key);
  const file = cacheDir && path.join(cacheDir, key.replace(/[^\w.-]/g, '_') + '.json');
  if (file && fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 30 * 864e5) {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')); mem.set(key, v); return v;
  }
  const bb = `${bbox[1]},${bbox[0]},${bbox[3]},${bbox[2]}`;
  const q = `[out:json][timeout:60];(${def.sel.map((s) => `${s}(${bb});`).join('')});out center tags 2000;`;
  const res = await fetch(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(q),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'SeekOut/1.0 (self-hosted hide and seek game)' } });
  if (!res.ok) throw new Error(`Map data service busy (${res.status}). Try again in a minute.`);
  const j = await res.json();
  const seen = new Set();
  const out = [];
  for (const e of j.elements || []) {
    const lat = e.lat ?? e.center?.lat, lng = e.lon ?? e.center?.lon;
    if (lat == null || lng == null) continue;
    const name = e.tags?.name || e.tags?.['name:en'] || def.label;
    const k = `${name}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
    if (seen.has(k)) continue; seen.add(k);
    out.push({ lat, lng, name });
  }
  if (out.length > 600) out.length = 600;
  mem.set(key, out);
  if (file) fs.writeFileSync(file, JSON.stringify(out));
  return out;
}

// ---------------------------------------------------------------------------
// Evaluate a question. Returns { answer, text, keep?, exclude? , reveal? }
// keep / exclude are polygons applied to the remaining area.
// ---------------------------------------------------------------------------
async function evaluate(cat, opt, seeker, hider, area, extra = {}) {
  const bbox = paddedBbox(area, 25);
  if (cat === 'radar') {
    const mi = parseFloat(opt);
    const within = distMi(seeker, hider) <= mi;
    const c = circle(seeker, mi);
    return { answer: within ? 'yes' : 'no', text: within ? `Yes, within ${opt} mi.` : `No, more than ${opt} mi away.`, keep: within ? c : null, exclude: within ? null : c,
      draw: { type: 'circle', center: seeker, mi } };
  }
  if (cat === 'thermometer') {
    const A = extra.start; const B = seeker;
    if (!A) throw new Error('Mark a starting point first.');
    const need = parseFloat(opt);
    const moved = distMi(A, B);
    if (moved + 0.02 < need) throw new Error(`You\u2019ve only moved ${moved.toFixed(2)} mi from your start. Travel at least ${opt} mi.`);
    const hotter = distMi(hider, B) < distMi(hider, A);
    const half = closerToB(A, B, bbox);
    return { answer: hotter ? 'hotter' : 'colder', text: hotter ? 'Hotter.' : 'Colder.', keep: hotter ? half : null, exclude: hotter ? null : half,
      draw: { type: 'line', a: A, b: B } };
  }
  if (cat === 'matching' || cat === 'measuring' || cat === 'tentacles') {
    let poiType = opt, radius = null;
    if (cat === 'tentacles') { const [p, d] = opt.split('@'); poiType = p; radius = parseFloat(d); }
    const pois = await fetchPois(poiType, bbox);
    if (!pois.length) throw new Error(`No ${POI[poiType].label}s found near the play area. Pick another question.`);
    const label = POI[poiType].label;
    if (cat === 'matching') {
      const ns = nearest(seeker, pois), nh = nearest(hider, pois);
      const same = ns.poi === nh.poi;
      const cells = voronoiCells(pois, bbox);
      const cell = cells[pois.indexOf(ns.poi)];
      return { answer: same ? 'yes' : 'no', text: same ? `Yes. Their nearest ${label} is also ${ns.poi.name}.` : `No. Their nearest ${label} is not ${ns.poi.name}.`,
        keep: same ? cell : null, exclude: same ? null : cell, draw: { type: 'poi', pois: [ns.poi] } };
    }
    if (cat === 'measuring') {
      const ns = nearest(seeker, pois), nh = nearest(hider, pois);
      const closer = nh.mi < ns.mi;
      const near = pois.filter((p) => turf.booleanPointInPolygon(pt(p), turf.bboxPolygon(paddedBbox(area, ns.mi + 1))));
      const disks = safeUnion(near.slice(0, 400).map((p) => circle(p, ns.mi, 32)));
      return { answer: closer ? 'closer' : 'farther', text: closer ? `Closer. They\u2019re nearer to a ${label} than your ${ns.mi.toFixed(2)} mi.` : `Farther. Their nearest ${label} is more than ${ns.mi.toFixed(2)} mi away.`,
        keep: closer ? disks : null, exclude: closer ? null : disks, draw: { type: 'poi', pois: [ns.poi] } };
    }
    // tentacles
    const inRange = pois.filter((p) => distMi(seeker, p) <= radius);
    if (!inRange.length) throw new Error(`There are no ${label}s within ${radius} mi of you. Pick another question.`);
    const c = circle(seeker, radius);
    if (distMi(seeker, hider) > radius) {
      return { answer: 'outside', text: `They\u2019re not within ${radius} mi of you.`, exclude: c, draw: { type: 'circle', center: seeker, mi: radius } };
    }
    const nh = nearest(hider, inRange);
    const cells = voronoiCells(inRange, bbox);
    const cell = cells[inRange.indexOf(nh.poi)];
    return { answer: nh.poi.name, text: `Closest to ${nh.poi.name}.`, keep: cell ? safeIntersect(c, cell) : c,
      draw: { type: 'poi', pois: inRange } };
  }
  throw new Error('Unknown question');
}

function applyResult(remaining, r) {
  let out = remaining;
  if (r.keep) out = safeIntersect(out, r.keep) || out;
  if (r.exclude) out = safeDiff(out, r.exclude) || out;
  return out;
}

module.exports = { turf, distMi, circle, inside, paddedBbox, evaluate, applyResult, fetchPois, setCacheDir, safeIntersect, safeDiff };
