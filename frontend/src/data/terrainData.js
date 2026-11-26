// terrainData.js — shared terrain loader + route-vs-terrain analysis.
// Used by MissionPlanner (2D, readiness, profile) and Terrain3D (3D fly-through).
// Pure JS (no three.js) so the planner can run collision checks without loading 3D.

import { useEffect, useState } from "react";

const ENV = (typeof import.meta !== "undefined" && import.meta.env) || {};
const HEIGHTMAP_URL = ENV.VITE_HEIGHTMAP_URL || "/jammu_heightmap.json";
const BOUNDS_URL = ENV.VITE_TERRAIN_BOUNDS_URL || "/jammu_terrain_bounds.json";

export const FALLBACK_BOUNDS = { west: 74.4, south: 32.4, east: 75.3, north: 33.1, size: 20.0 };
const NODATA = -32768;

const state = { bounds: FALLBACK_BOUNDS, heightmap: null, ready: false, error: null };
const listeners = new Set();
let loadPromise = null;

/** Load bounds + heightmap once (cached for the whole app). */
export function loadTerrain() {
  if (loadPromise) return loadPromise;
  loadPromise = Promise.all([
    fetch(BOUNDS_URL)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((b) => {
        if ([b.west, b.south, b.east, b.north].every(Number.isFinite)) state.bounds = { ...FALLBACK_BOUNDS, ...b };
      })
      .catch((e) => console.warn("[Terrain] bounds fallback:", e.message)),
    fetch(HEIGHTMAP_URL)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((j) => {
        state.heightmap = { ...j, data: Int16Array.from(j.data) };
        console.log("[Terrain] Heightmap loaded:", j.rows, "×", j.cols);
      })
      .catch((e) => { state.error = e.message; console.warn("[Terrain] Heightmap not available:", e.message); }),
  ]).then(() => {
    state.ready = true;
    listeners.forEach((f) => f());
    return state;
  });
  return loadPromise;
}

export const getTerrain = () => state;

/** React hook: re-renders when terrain finishes loading. */
export function useTerrainData() {
  const [, force] = useState(0);
  useEffect(() => {
    const f = () => force((n) => n + 1);
    listeners.add(f);
    loadTerrain();
    return () => listeners.delete(f);
  }, []);
  return state;
}

/** Ground elevation (m AMSL) at lat/lng, bilinear; null outside coverage. */
export function elevationAt(lat, lng) {
  const h = state.heightmap;
  if (!h) return null;
  const fx = (lng - h.west) / h.dx;
  const fy = (h.north - lat) / h.dy;
  if (fx < 0 || fy < 0 || fx > h.cols - 1 || fy > h.rows - 1) {
    const c = Math.floor(fx), r = Math.floor(fy);
    if (r < 0 || c < 0 || r >= h.rows || c >= h.cols) return null;
    const v = h.data[r * h.cols + c];
    return v === NODATA ? null : v;
  }
  const c0 = Math.floor(fx), r0 = Math.floor(fy);
  const c1 = Math.min(c0 + 1, h.cols - 1), r1 = Math.min(r0 + 1, h.rows - 1);
  const tx = fx - c0, ty = fy - r0;
  const g = (r, c) => { const v = h.data[r * h.cols + c]; return v === NODATA ? null : v; };
  const v00 = g(r0, c0), v01 = g(r0, c1), v10 = g(r1, c0), v11 = g(r1, c1);
  if (v00 == null || v01 == null || v10 == null || v11 == null) return [v00, v01, v10, v11].find((v) => v != null) ?? null;
  return (v00 * (1 - tx) + v01 * tx) * (1 - ty) + (v10 * (1 - tx) + v11 * tx) * ty;
}

export function inCoverage(lat, lng) {
  const b = state.bounds;
  return lat >= b.south && lat <= b.north && lng >= b.west && lng <= b.east;
}

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
function hav(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const ceil10 = (v) => Math.ceil(v / 10) * 10;

/**
 * Fly the planned path over the heightmap.
 *  path      : planner path [{id, lat, lng, alt, uid?}, …] — START first, END last
 *  altitudeM : default altitude (used for direct START→END legs and AI detours)
 *  altRef    : "takeoff" → waypoint alt is height above the launch point (DJI default; terrain can be hit)
 *              "terrain" → waypoint alt is height above ground (terrain-follow)
 *  minClearM : required terrain clearance
 * Climb-out and descent are modelled as smooth ramps over the first/last ≤600 m.
 */
export function analyzeTerrain({ path, altitudeM, altRef = "takeoff", minClearM = 60 }) {
  const base = {
    available: !!state.heightmap, samples: [], points: [], legs: [], strike: null, minClear: null, minClearAt: null,
    maxGround: null, noData: 0, totalM: 0, launchElev: null, cruisePlaneAMSL: null, altRef, minClearM,
    fix: { byUid: new Map(), defaultNeeded: 0, maxNeeded: 0, needed: false }, warnings: [],
  };
  if (!state.heightmap || !path || path.length < 2) return base;

  const n = path.length;
  const legLen = [];
  let total = 0;
  for (let i = 0; i < n - 1; i++) { const L = hav(path[i], path[i + 1]); legLen.push(L); total += L; }
  const cellM = state.heightmap.dy * 111320;
  const sampleM = Math.max(cellM * 0.75, total / 1500, 15);

  const cruise = path.map((p, i) => {
    if (i === 0) return n > 2 ? path[1].alt : altitudeM;
    if (i === n - 1) return n > 2 ? path[n - 2].alt : altitudeM;
    return p.alt ?? altitudeM;
  });

  let launchElev = elevationAt(path[0].lat, path[0].lng);
  if (launchElev == null) {
    base.warnings.push("Launch point is outside terrain data — using nearest available elevation");
    for (const p of path) { const g = elevationAt(p.lat, p.lng); if (g != null) { launchElev = g; break; } }
    if (launchElev == null) launchElev = 0;
  }
  const endGround = elevationAt(path[n - 1].lat, path[n - 1].lng) ?? launchElev;
  const rampUp = Math.min(600, legLen[0] * 0.4);
  const rampDown = Math.min(600, legLen[n - 2] * 0.4);

  const samples = [];
  const points = [];
  const legs = [];
  let cum = 0, strike = null, minClear = Infinity, minClearAt = null, maxGround = -Infinity, noData = 0;

  for (let i = 0; i < n - 1; i++) {
    const a = path[i], b = path[i + 1], L = legLen[i];
    const k = Math.max(1, Math.ceil(L / sampleM));
    const leg = { index: i, from: a.id, to: b.id, minClear: Infinity, maxGround: -Infinity, strike: false };
    for (let j = i === 0 ? 0 : 1; j <= k; j++) {
      const t = j / k, s = t * L;
      const lat = a.lat + (b.lat - a.lat) * t;
      const lng = a.lng + (b.lng - a.lng) * t;
      const g = elevationAt(lat, lng);
      const cr = cruise[i] + (cruise[i + 1] - cruise[i]) * t;
      const up = i === 0 ? smooth(rampUp > 0 ? s / rampUp : 1) : 1;
      const down = i === n - 2 ? smooth(rampDown > 0 ? (L - s) / rampDown : 1) : 1;
      const inRamp = up < 1 || down < 1;

      let f;
      if (altRef === "terrain") {
        f = g == null ? null : g + cr * Math.min(up, down);
      } else {
        f = launchElev + cr * up;
        if (down < 1) f = endGround + (f - endGround) * down;
      }
      const clear = g != null && f != null ? f - g : null;
      const d = cum + s;
      const sample = { d, lat, lng, ground: g, flight: f, clear, leg: i, inRamp };
      samples.push(sample);

      if (g == null) noData++;
      else {
        maxGround = Math.max(maxGround, g);
        if (!inRamp) leg.maxGround = Math.max(leg.maxGround, g);
      }
      if (clear != null) {
        if (clear < -1 && !strike) {
          // interpolate to the exact ground-contact point between the previous sample and this one
          const prev = samples[samples.length - 2];
          let hit = sample;
          if (prev && prev.clear != null && prev.clear >= 0) {
            const k2 = prev.clear / (prev.clear - clear);
            const mixv = (x, y) => x + (y - x) * k2;
            const fl = mixv(prev.flight, f);
            hit = { ...sample, d: mixv(prev.d, d), lat: mixv(prev.lat, lat), lng: mixv(prev.lng, lng), flight: fl, ground: fl, clear: 0 };
          }
          strike = { ...hit, from: a.id, to: b.id };
          leg.strike = true;
        }
        else if (clear < -1) leg.strike = true;
        if (up >= 0.5 && down >= 0.5) {
          leg.minClear = Math.min(leg.minClear, clear);
          if (clear < minClear) { minClear = clear; minClearAt = sample; }
        }
      }
      if (i === 0 && j === 0) points.push({ index: 0, ...sample });
      if (j === k) points.push({ index: i + 1, ...sample });
    }
    legs.push(leg);
    cum += L;
  }

  // Altitude fix: each leg's cruise must clear its highest ground + minClear.
  const fix = { byUid: new Map(), defaultNeeded: 0, maxNeeded: 0, needed: false };
  if (altRef === "takeoff") {
    const give = (idx, need) => {
      if (idx <= 0 || idx >= n - 1) return;
      const p = path[idx];
      if (p.uid != null) fix.byUid.set(p.uid, Math.max(fix.byUid.get(p.uid) || 0, need));
      else fix.defaultNeeded = Math.max(fix.defaultNeeded, need);
    };
    legs.forEach((leg) => {
      if (!Number.isFinite(leg.maxGround)) return;
      const need = ceil10(leg.maxGround + minClearM - launchElev);
      fix.maxNeeded = Math.max(fix.maxNeeded, need);
      if (n === 2) fix.defaultNeeded = Math.max(fix.defaultNeeded, need);
      give(leg.index, need);
      give(leg.index + 1, need);
    });
    fix.needed = fix.defaultNeeded > altitudeM || [...fix.byUid].some(([uid, need]) => {
      const p = path.find((q) => q.uid === uid);
      return p && need > p.alt;
    });
  }

  if (strike) strike.ridge = Number.isFinite(legs[strike.leg]?.maxGround) ? legs[strike.leg].maxGround : strike.ground;
  if (noData) base.warnings.push(`${Math.round((noData / samples.length) * 100)}% of the route is outside terrain data`);

  return {
    ...base,
    samples, points, legs, strike, noData, fix,
    minClear: Number.isFinite(minClear) ? minClear : null,
    minClearAt,
    maxGround: Number.isFinite(maxGround) ? maxGround : null,
    totalM: cum,
    launchElev,
    endGround,
    cruisePlaneAMSL: altRef === "takeoff" ? launchElev + altitudeM : null,
  };
}

/* ═══ TERRAIN BYPASS (AI route around ridges) ═══════════════════════════════
   A leg is "blocked" when ground + minClear rises above the leg's cruise altitude (AMSL).
   findTerrainBypass runs A* over a heightmap grid (also avoiding restricted zones),
   then pulls the path tight with line-of-sight checks so only a few waypoints remain.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Highest ground (m) on a→b if any point breaks ceilingAMSL − minClearM, else null. */
export function legTerrainBlock(a, b, { ceilingAMSL, minClearM = 60, skipEndsM = 300 }) {
  if (!state.heightmap) return null;
  const L = hav(a, b);
  const stepM = Math.max(state.heightmap.dy * 111320 * 0.5, 20);
  const k = Math.max(2, Math.ceil(L / stepM));
  const limit = ceilingAMSL - minClearM;
  let worst = null;
  for (let j = 0; j <= k; j++) {
    const s = (j / k) * L;
    if (s < skipEndsM || L - s < skipEndsM) continue;
    const t = j / k;
    const g = elevationAt(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t);
    if (g != null && g > limit) worst = Math.max(worst ?? -Infinity, g);
  }
  return worst;
}

class MinHeap {
  constructor() { this.k = []; this.v = []; }
  push(key, val) {
    const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= k[i]) break; [k[p], k[i]] = [k[i], k[p]]; [v[p], v[i]] = [v[i], v[p]]; i = p; }
  }
  pop() {
    const k = this.k, v = this.v; const top = v[0]; const lk = k.pop(), lv = v.pop();
    if (k.length) {
      k[0] = lk; v[0] = lv; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < k.length && k[l] < k[m]) m = l;
        if (r < k.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]]; [v[m], v[i]] = [v[i], v[m]]; i = m;
      }
    }
    return top;
  }
  get size() { return this.v.length; }
}

/**
 * Route around terrain (and zones) between a and b at a fixed cruise ceiling.
 * Returns intermediate points [{lat,lng}, …] (may be empty if direct is clear), or null if no path exists.
 */
export function findTerrainBypass(a, b, { ceilingAMSL, minClearM = 60, zones = [], maxGrid = 130 }) {
  const h = state.heightmap;
  if (!h) return null;
  const limit = ceilingAMSL - minClearM;
  const zoneHit = (lat, lng) => zones.some((z) => hav(z, { lat, lng }) < z.radiusM * 1.12);
  const blockedAt = (lat, lng) => { const g = elevationAt(lat, lng); return (g != null && g > limit) || zoneHit(lat, lng); };

  const dist = hav(a, b);
  const marginM = Math.max(5000, dist * 0.6);
  const midLat = (a.lat + b.lat) / 2;
  const mLat = marginM / 111320, mLng = marginM / (111320 * Math.cos(rad(midLat)));
  const hmSouth = h.north - h.rows * h.dy, hmEast = h.west + h.cols * h.dx;
  const north = Math.min(Math.max(a.lat, b.lat) + mLat, h.north);
  const south = Math.max(Math.min(a.lat, b.lat) - mLat, hmSouth);
  const west = Math.max(Math.min(a.lng, b.lng) - mLng, h.west);
  const east = Math.min(Math.max(a.lng, b.lng) + mLng, hmEast);
  if (south >= north || west >= east) return null;

  const stepLat = Math.max(h.dy, (north - south) / maxGrid);
  const stepLng = Math.max(h.dx, (east - west) / maxGrid);
  const R = Math.ceil((north - south) / stepLat) + 1, C = Math.ceil((east - west) / stepLng) + 1;
  const cy = stepLat * 111320, cx = stepLng * 111320 * Math.cos(rad(midLat)), cd = Math.hypot(cx, cy);
  const ll = (r, c) => ({ lat: north - r * stepLat, lng: west + c * stepLng });
  const cellOf = (p) => [
    Math.min(R - 1, Math.max(0, Math.round((north - p.lat) / stepLat))),
    Math.min(C - 1, Math.max(0, Math.round((p.lng - west) / stepLng))),
  ];

  const blocked = new Uint8Array(R * C);
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { const p = ll(r, c); if (blockedAt(p.lat, p.lng)) blocked[r * C + c] = 1; }
  // inflate obstacles by one cell for a safety margin
  const inflated = blocked.slice();
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    if (!blocked[r * C + c]) continue;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && cc >= 0 && rr < R && cc < C) inflated[rr * C + cc] = 1;
    }
  }
  const [sr, sc] = cellOf(a), [er, ec] = cellOf(b);
  const S = sr * C + sc, E = er * C + ec;
  // start / end are always reachable (their own cell is free)
  blocked[S] = 0; blocked[E] = 0;

  const g = new Float64Array(R * C).fill(Infinity);
  const came = new Int32Array(R * C).fill(-1);
  const closed = new Uint8Array(R * C);
  const hdist = (i) => { const r = (i / C) | 0, c = i % C; return Math.hypot((r - er) * cy, (c - ec) * cx); };
  const heap = new MinHeap();
  g[S] = 0; heap.push(hdist(S), S);
  const nb = [[-1, 0, cy], [1, 0, cy], [0, -1, cx], [0, 1, cx], [-1, -1, cd], [-1, 1, cd], [1, -1, cd], [1, 1, cd]];
  let found = false;
  while (heap.size) {
    const i = heap.pop();
    if (closed[i]) continue;
    if (i === E) { found = true; break; }
    closed[i] = 1;
    const r = (i / C) | 0, c = i % C;
    for (const [dr, dc, w] of nb) {
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= R || cc >= C) continue;
      const j = rr * C + cc;
      if (blocked[j] || closed[j]) continue;
      // cells next to obstacles are allowed but expensive → keeps a safety margin without dead-ends
      const ng = g[i] + w * (inflated[j] ? 4 : 1);
      if (ng < g[j]) { g[j] = ng; came[j] = i; heap.push(ng + hdist(j), j); }
    }
  }
  if (!found) return null;

  const cells = [];
  for (let i = came[E]; i !== -1 && i !== S; i = came[i]) cells.push(i);
  cells.reverse();
  const pts = [a, ...cells.map((i) => ll((i / C) | 0, i % C)), b];

  // line-of-sight check (ignores the first/last 300 m: take-off / landing approach)
  const clearLine = (p, q) => {
    const L = hav(p, q);
    const k = Math.max(2, Math.ceil(L / Math.max(h.dy * 111320 * 0.5, 20)));
    for (let j = 1; j < k; j++) {
      const t = j / k;
      if ((p === a && t * L < 300) || (q === b && (1 - t) * L < 300)) continue;
      if (blockedAt(p.lat + (q.lat - p.lat) * t, p.lng + (q.lng - p.lng) * t)) return false;
    }
    return true;
  };
  const out = [];
  let i = 0;
  while (i < pts.length - 1) {
    let j = pts.length - 1;
    while (j > i + 1 && !clearLine(pts[i], pts[j])) j--;
    if (j < pts.length - 1) out.push({ lat: pts[j].lat, lng: pts[j].lng });
    i = j;
  }
  return out;
}

/** Interpolate the analysed flight profile at horizontal distance d (m). */
export function profileAt(analysis, d) {
  const s = analysis?.samples;
  if (!s || !s.length) return null;
  if (d <= s[0].d) return s[0];
  if (d >= s[s.length - 1].d) return s[s.length - 1];
  let lo = 0, hi = s.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (s[m].d < d) lo = m; else hi = m; }
  const a = s[lo], b = s[hi], t = (d - a.d) / (b.d - a.d || 1);
  const mix = (x, y) => (x == null || y == null ? (t < 0.5 ? x : y) : x + (y - x) * t);
  const ground = mix(a.ground, b.ground), flight = mix(a.flight, b.flight);
  return { d, lat: mix(a.lat, b.lat), lng: mix(a.lng, b.lng), ground, flight, clear: ground != null && flight != null ? flight - ground : null, leg: a.leg };
}