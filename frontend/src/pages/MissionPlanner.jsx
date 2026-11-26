import React, { useState, useEffect, useMemo, useRef, useCallback, Suspense, lazy } from "react";
import { MapContainer, TileLayer, Circle, Polyline, Marker, Popup, Rectangle, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

import { MISSION_TYPES } from "../data/missionTypes";
import { CRITICAL_AREAS } from "../data/criticalAreas";
import { platforms, launchSites } from "../data/jammuData";
import { DJI_DRONES } from "../data/djiDrones";
import { suggestWaypoints } from "../utils/waypoints";
// Keep these three files in the same folder, or adjust the two paths below.
import { useTerrainData, analyzeTerrain, profileAt, inCoverage, elevationAt, legTerrainBlock, findTerrainBypass } from "../data/terrainData";
const MissionTerrain3D = lazy(() => import("../components/Terrain3D").then((m) => ({ default: m.MissionTerrain3D })));

/* ═══════════════════════════════════════════════════════════════════════════
   DRONE MISSION ASSIST — Mission Planner v3
   All-in-one planning station: platform, route (sites or custom lat/lng),
   editable waypoints with AI re-planning, weather, geofence, energy,
   checklist, simulation, briefing and export.
   ═══════════════════════════════════════════════════════════════════════════ */

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png",
  iconUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png",
  shadowUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png",
});

const startIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-site" style="--c:#22c55e">S</div>`, iconSize: [22, 22], iconAnchor: [11, 11] });
const endIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-site" style="--c:#38bdf8">E</div>`, iconSize: [22, 22], iconAnchor: [11, 11] });
const droneIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-drone"><span></span><b>✦</b></div>`, iconSize: [36, 36], iconAnchor: [18, 18] });
const strikeIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-strike"><span></span><b>✕</b></div>`, iconSize: [34, 34], iconAnchor: [17, 17] });

const iconCache = new Map();
function wpIcon(label, kind) {
  const key = `${label}|${kind}`;
  if (!iconCache.has(key)) {
    const c = kind === "detour" ? "#f59e0b" : kind === "locked" ? "#22c55e" : "#4ade80";
    iconCache.set(key, new L.DivIcon({ className: "dma-dot", html: `<div class="dma-wp ${kind}" style="--c:${c}">${label}</div>`, iconSize: [24, 24], iconAnchor: [12, 12] }));
  }
  return iconCache.get(key);
}

const STATUS_COLOR = { good: "#22c55e", warn: "#f59e0b", bad: "#ef4444", near: "#f59e0b", info: "#38bdf8" };
const READY_COLOR = { GO: "#22c55e", CAUTION: "#f59e0b", "NO-GO": "#ef4444" };
const ACTIONS = ["Waypoint", "Survey", "Observe", "Hover", "Photo", "Orbit"];

const CHECKLIST = [
  "Batteries charged & pre-heated",
  "Propellers & airframe inspected",
  "Firmware & no-fly database updated",
  "Airspace clearance / NOTAM checked",
  "Comms link tested, RTH altitude set",
  "GNSS lock & compass calibrated",
  "Payload / sensors secured & tested",
  "Crew briefed on emergency procedures",
];

const SAVE_KEY = "dma.savedMissions.v1";

/* ── DJI drones as selectable platforms ───────────────────────────────────── */
// DJI drones carry integrated sensors, so payload is fixed (hidden in the UI).
// Planning cruise speed is a conservative 12 m/s; DJI firmware altitude cap is 500 m AGL.
const DJI_CRUISE_MS = 12;
const DJI_MAX_ALT_AGL = 500;
function djiToPlatform(d) {
  const endurance = parseFloat(d.maxFlightTime) || 30;
  return {
    id: `DJI_${d.id}`,
    name: d.name,
    payload: 0,
    maxAlt: DJI_MAX_ALT_AGL,
    endurance_sea: endurance,
    range_sea: Math.round(DJI_CRUISE_MS * 3.6 * (endurance / 60)),
    isDJI: true,
    dji: d,
  };
}
const DJI_PLATFORMS = DJI_DRONES.map(djiToPlatform);
const ALL_PLATFORMS = [...platforms, ...DJI_PLATFORMS];

/* ── Geometry ─────────────────────────────────────────────────────────────── */
const R_EARTH = 6371000;
const M_PER_DEG = 111320;
const toRad = (d) => (d * Math.PI) / 180;
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const validLL = (p) => p && isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}
const toLocal = (c, p) => ({ x: (p.lng - c.lng) * Math.cos(toRad(c.lat)) * M_PER_DEG, y: (p.lat - c.lat) * M_PER_DEG });
const fromLocal = (c, v) => ({ lat: c.lat + v.y / M_PER_DEG, lng: c.lng + v.x / (Math.cos(toRad(c.lat)) * M_PER_DEG) });

// Closest approach of segment a–b to zone centre z (local metres).
function segApproach(a, b, z) {
  const A = toLocal(z, a), B = toLocal(z, b);
  const dx = B.x - A.x, dy = B.y - A.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? clamp01(-(A.x * dx + A.y * dy) / l2) : 0;
  const P = { x: A.x + t * dx, y: A.y + t * dy };
  return { dist: Math.hypot(P.x, P.y), P, t, dx, dy };
}

function buildPath(start, waypoints, end, altitudeM) {
  const raw = [
    ...(start ? [{ ...start, id: "START", alt: 0, action: "Launch" }] : []),
    ...waypoints,
    ...(end ? [{ ...end, id: "END", alt: 0, action: "Land" }] : []),
  ].map((p) => ({ ...p, alt: p.alt ?? altitudeM }));
  return raw.filter((p, i) => i === 0 || i === raw.length - 1 || haversine(raw[i - 1], p) > 30);
}

function legDistances(path) {
  let cum = 0;
  return path.map((p, i) => {
    const d = i === 0 ? 0 : haversine(path[i - 1], p);
    cum += d;
    return { legM: d, cumM: cum };
  });
}

function interpolatePath(path, legs, frac) {
  if (path.length === 0) return null;
  if (path.length === 1) return { ...path[0], leg: 0 };
  const total = legs[legs.length - 1].cumM;
  const target = clamp01(frac) * total;
  for (let i = 1; i < path.length; i++) {
    if (legs[i].cumM >= target) {
      const t = (target - legs[i - 1].cumM) / (legs[i].legM || 1);
      const a = path[i - 1], b = path[i];
      return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t, alt: Math.round(a.alt + (b.alt - a.alt) * t), leg: i, nextId: b.id };
    }
  }
  const last = path[path.length - 1];
  return { ...last, leg: path.length - 1, nextId: last.id };
}

/* ── Geofence ─────────────────────────────────────────────────────────────── */
const NEAR_BUFFER_M = 2000;
function geofenceCheck(path, areas) {
  if (path.length < 2) return [];
  const hits = [];
  for (const a of areas) {
    let min = Infinity;
    for (let i = 0; i < path.length - 1; i++) min = Math.min(min, segApproach(path[i], path[i + 1], a).dist);
    if (min < a.radiusM) hits.push({ area: a, minDistM: min, penetrationM: a.radiusM - min, severity: a.kind === "red" ? "bad" : "warn" });
    else if (min < a.radiusM + NEAR_BUFFER_M) hits.push({ area: a, minDistM: min, clearanceM: min - a.radiusM, severity: "near" });
  }
  const order = { bad: 0, warn: 1, near: 2 };
  return hits.sort((x, y) => order[x.severity] - order[y.severity]);
}

/* ═══ AI ROUTE PLANNER ═══════════════════════════════════════════════════════
   Runs locally in the browser:
   1. Drops AI-suggested points that fall inside restricted zones (keeps pinned ones, flags them)
   2. Orders points for the shortest path (nearest-neighbour + 2-opt)
   3. Inserts detour points around restricted / caution zones the legs would cross
   4. Assigns altitude and mission actions
   ═══════════════════════════════════════════════════════════════════════════ */
const defaultAction = (missionTypeId) => (missionTypeId === "SURV" ? "Survey" : missionTypeId === "RECON" ? "Observe" : "Waypoint");

function routeLen(start, pts, end) {
  const seq = [start, ...pts, end].filter(Boolean);
  let d = 0;
  for (let i = 1; i < seq.length; i++) d += haversine(seq[i - 1], seq[i]);
  return d;
}

function orderPoints(start, end, pts) {
  if (pts.length < 2) return pts.slice();
  const rem = pts.slice();
  const out = [];
  let cur = start;
  while (rem.length) {
    let bi = 0, bd = Infinity;
    rem.forEach((p, i) => { const d = haversine(cur, p); if (d < bd) { bd = d; bi = i; } });
    cur = rem.splice(bi, 1)[0];
    out.push(cur);
  }
  const seq = [start, ...out, end];
  let improved = true, iter = 0;
  while (improved && iter < 60) {
    improved = false; iter++;
    for (let i = 1; i < seq.length - 2; i++) {
      for (let k = i + 1; k < seq.length - 1; k++) {
        const d0 = haversine(seq[i - 1], seq[i]) + haversine(seq[k], seq[k + 1]);
        const d1 = haversine(seq[i - 1], seq[k]) + haversine(seq[i], seq[k + 1]);
        if (d1 + 1 < d0) { seq.splice(i, k - i + 1, ...seq.slice(i, k + 1).reverse()); improved = true; }
      }
    }
  }
  return seq.slice(1, -1);
}

function detourLeg(a, b, zones, altitudeM, depth = 0) {
  if (depth > 5) return [];
  let best = null;
  for (const z of zones) {
    if (haversine(z, a) < z.radiusM || haversine(z, b) < z.radiusM) continue; // can't avoid if an endpoint is inside
    const h = segApproach(a, b, z);
    if (h.dist < z.radiusM * 1.05 && (!best || h.t < best.h.t)) best = { z, h };
  }
  if (!best) return [];
  const { z, h } = best;
  const n = Math.hypot(h.P.x, h.P.y);
  let ux, uy;
  if (n > 1) { ux = h.P.x / n; uy = h.P.y / n; }
  else { const len = Math.hypot(h.dx, h.dy) || 1; ux = -h.dy / len; uy = h.dx / len; }
  const D = { ...fromLocal(z, { x: ux * z.radiusM * 1.35, y: uy * z.radiusM * 1.35 }), alt: altitudeM, action: `Detour — avoid ${z.name}`, source: "detour", zone: z.name };
  return [...detourLeg(a, D, zones, altitudeM, depth + 1), D, ...detourLeg(D, b, zones, altitudeM, depth + 1)];
}

function optimizeRoute({ start, end, points, areas, altitudeM, missionTypeId, terrainOpts }) {
  const log = [];
  if (!start || !end) return { waypoints: points, log: [{ level: "warn", text: "Set start and end to plan a route" }], savedM: 0 };
  const restricted = areas.filter((a) => a.kind === "red");
  const avoidZones = areas.filter((a) => a.kind === "red" || a.kind === "yellow");
  const tOn = !!terrainOpts?.enabled;
  const minClear = terrainOpts?.minClearM ?? 60;
  const launchElev = terrainOpts?.launchElev ?? 0;

  const kept = [];
  let droppedHigh = 0;
  for (const p of points) {
    const inside = restricted.find((a) => haversine(a, p) < a.radiusM);
    if (inside && !p.locked) { log.push({ level: "warn", text: `Dropped suggested point — inside restricted ${inside.name}` }); continue; }
    if (inside && p.locked) log.push({ level: "bad", text: `Pinned point is inside restricted ${inside.name} — move it` });
    if (tOn) {
      const g = elevationAt(p.lat, p.lng);
      const ceil = launchElev + (p.alt ?? altitudeM);
      if (g != null && g + minClear > ceil) {
        if (!p.locked) { droppedHigh++; continue; }
        log.push({ level: "bad", text: `Pinned point sits on ${Math.round(g)} m terrain — above its ${Math.round(ceil)} m flight level` });
      }
    }
    kept.push({ ...p, action: p.action || defaultAction(missionTypeId), alt: p.alt ?? altitudeM });
  }
  if (droppedHigh) log.push({ level: "warn", text: `Dropped ${droppedHigh} suggested point${droppedHigh > 1 ? "s" : ""} on terrain above cruise altitude` });

  const before = routeLen(start, kept, end);
  const ordered = orderPoints(start, end, kept);
  const after = routeLen(start, ordered, end);
  if (before - after > 50) log.push({ level: "good", text: `Re-ordered ${kept.length} points for shortest path — saved ${(before - after) / 1000 >= 0.1 ? ((before - after) / 1000).toFixed(1) + " km" : Math.round(before - after) + " m"}` });

  const seq = [start, ...ordered, end];
  const out = [];
  const detourZones = new Map();
  const firstCruise = ordered.length ? ordered[0].alt ?? altitudeM : altitudeM;
  const lastCruise = ordered.length ? ordered[ordered.length - 1].alt ?? altitudeM : altitudeM;
  let tAdded = 0, tLegs = 0, tExtra = 0;
  for (let i = 0; i < seq.length - 1; i++) {
    const a = seq[i], b = seq[i + 1];
    if (i > 0) out.push(a);
    if (tOn) {
      // terrain-aware: one A* pass that avoids both ridges and restricted / caution zones
      const altA = i === 0 ? firstCruise : a.alt ?? altitudeM;
      const altB = i === seq.length - 2 ? lastCruise : b.alt ?? altitudeM;
      const legAlt = Math.min(altA, altB);
      const ceilingAMSL = launchElev + legAlt;
      const zonesHere = avoidZones.filter((z) => haversine(z, a) >= z.radiusM && haversine(z, b) >= z.radiusM);
      const ridge = legTerrainBlock(a, b, { ceilingAMSL, minClearM: minClear });
      const zoneBlock = zonesHere.find((z) => segApproach(a, b, z).dist < z.radiusM * 1.05);
      if (ridge == null && !zoneBlock) continue;
      const by = findTerrainBypass(a, b, { ceilingAMSL, minClearM: minClear, zones: zonesHere });
      if (by && by.length) {
        const pts = by.map((p) => ridge != null
          ? { ...p, alt: legAlt, action: `Terrain bypass — ridge ${Math.round(ridge)} m`, source: "detour", kind: "terrain" }
          : { ...p, alt: legAlt, action: `Detour — avoid ${zoneBlock.name}`, source: "detour", kind: "zone", zone: zoneBlock.name });
        if (ridge != null) { tAdded += pts.length; tLegs++; tExtra += routeLen(a, pts, b) - haversine(a, b); }
        else detourZones.set(zoneBlock.name, (detourZones.get(zoneBlock.name) || 0) + pts.length);
        out.push(...pts);
        continue;
      }
      if (ridge != null) {
        const need = Math.ceil((ridge + minClear - launchElev) / 10) * 10;
        log.push({ level: "bad", text: `No terrain-free path at ${legAlt} m on leg ${i + 1} (ridge ${Math.round(ridge)} m) — raise to ≥ ${need} m or move points` });
      }
      // fall through to the simple zone detour
    }
    const det = detourLeg(a, b, avoidZones, altitudeM);
    det.forEach((d) => detourZones.set(d.zone, (detourZones.get(d.zone) || 0) + 1));
    out.push(...det);
  }
  detourZones.forEach((n, zone) => log.push({ level: "info", text: `Routed around ${zone} (+${n} detour point${n > 1 ? "s" : ""})` }));
  if (tAdded) log.push({ level: "info", text: `⛰ Terrain bypass: re-routed ${tLegs} leg${tLegs > 1 ? "s" : ""} around ridges (+${tAdded} points, +${(tExtra / 1000).toFixed(1)} km)` });

  let wp = 0, av = 0;
  const waypoints = out.map((p) => (p.source === "detour"
    ? { ...p, id: `AV${++av}`, label: p.kind === "terrain" ? "⛰" : "↷" }
    : { ...p, id: `WP${++wp}`, label: String(wp) }));

  if (!log.length) log.push({ level: "good", text: kept.length ? "Route already optimal — no changes needed" : "Direct route is clear of restricted zones" });
  return { waypoints, log, savedM: Math.max(0, before - after) };
}

// Fallback generator when ../utils/waypoints can't handle the input (e.g. DJI platform or custom coordinates).
function patternWaypoints(start, end, missionTypeId, altitudeM) {
  const action = defaultAction(missionTypeId);
  const dist = haversine(start, end);
  if (dist < 200) {
    return Array.from({ length: 8 }, (_, i) => {
      const ang = (i / 8) * 2 * Math.PI;
      return { ...fromLocal(start, { x: Math.cos(ang) * 1500, y: Math.sin(ang) * 1500 }), alt: altitudeM, action };
    });
  }
  const n = Math.max(3, Math.min(12, Math.round(dist / 3000)));
  const off = missionTypeId === "SURV" ? Math.min(1500, dist * 0.06) : 0;
  const B = toLocal(start, end);
  const len = Math.hypot(B.x, B.y) || 1;
  const px = -B.y / len, py = B.x / len;
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1, t = i / (n + 1), s = off ? (i % 2 ? 1 : -1) * off : 0;
    return { ...fromLocal(start, { x: B.x * t + px * s, y: B.y * t + py * s }), alt: altitudeM, action };
  });
}

/* ── Weather simulation (unchanged model) ─────────────────────────────────── */
function hash(n) {
  let h = 2166136261;
  const s = String(n);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000;
}
function weatherAt(lat, lng, when) {
  const d = new Date(when);
  const hour = d.getHours();
  const dayOfYear = Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 86400000);
  const seed = `${lat.toFixed(2)}_${lng.toFixed(2)}_${dayOfYear}_${hour}`;
  const latFactor = (35 - Math.abs(lat)) * 0.8;
  const seasonal = Math.cos(((dayOfYear - 172) / 365) * 2 * Math.PI) * -8 + 4;
  const diurnal = Math.sin(((hour - 6) / 24) * 2 * Math.PI) * 6;
  const noiseT = (hash(seed + "t") - 0.5) * 6;
  const temp = Math.round(latFactor + seasonal + diurnal + noiseT + 12);
  const windBase = 8 + Math.abs(hour - 12) * 0.6;
  const wind = Math.round(windBase + hash(seed + "w") * 18);
  const gust = Math.round(wind + 6 + hash(seed + "g") * 14);
  const monsoon = dayOfYear >= 152 && dayOfYear <= 273;
  const rainChance = monsoon ? 0.55 : 0.15;
  const rainRoll = hash(seed + "r");
  const rain = rainRoll < rainChance ? parseFloat((rainRoll * 6).toFixed(1)) : 0;
  let vis = 10;
  if (rain > 1) vis = Math.max(2, 10 - rain * 2);
  if (hour < 8 && temp < 8 && hash(seed + "f") < 0.4) vis = Math.max(1, vis - 4);
  const cloud = rainRoll < rainChance ? 60 + Math.round(hash(seed + "c") * 40) : Math.round(hash(seed + "c") * 50);
  const icingRisk = temp < 0 ? "HIGH" : temp < 5 ? "MEDIUM" : "LOW";
  return {
    temp, wind, gust, rain, visibility: Math.round(vis), cloud, icingRisk,
    condition: rain > 2 ? "Rain" : rain > 0.3 ? "Showers" : cloud > 70 ? "Cloudy" : cloud > 30 ? "Partly Cloudy" : "Clear",
    source: "Simulated forecast (deterministic)",
  };
}
function weatherRisk(weather, missionTypeId) {
  const reasons = []; let score = 0;
  if (weather.gust > 35) { score += 40; reasons.push({ level: "bad", text: `Gusts ${weather.gust} kt exceed safe limit` }); }
  else if (weather.gust > 25) { score += 20; reasons.push({ level: "warn", text: `Gusts ${weather.gust} kt — caution` }); }
  if (weather.rain > 2) { score += 30; reasons.push({ level: "bad", text: `Heavy rain ${weather.rain} mm/h` }); }
  else if (weather.rain > 0.5) { score += 12; reasons.push({ level: "warn", text: `Light rain ${weather.rain} mm/h` }); }
  if (weather.visibility < 3) { score += 25; reasons.push({ level: "bad", text: `Low visibility ${weather.visibility} km` }); }
  else if (weather.visibility < 6) { score += 10; reasons.push({ level: "warn", text: `Reduced visibility ${weather.visibility} km` }); }
  if (weather.temp < 0) { score += 15; reasons.push({ level: "warn", text: `Freezing ${weather.temp}°C — battery capacity reduced` }); }
  else if (weather.temp > 42) { score += 15; reasons.push({ level: "warn", text: `Extreme heat ${weather.temp}°C` }); }
  if (weather.icingRisk === "HIGH") { score += 30; reasons.push({ level: "bad", text: "Icing risk HIGH" }); }
  if (missionTypeId === "ATK" && weather.visibility < 5) { score += 20; reasons.push({ level: "bad", text: "Mission requires clear visibility" }); }
  if (missionTypeId === "SURV" && weather.cloud > 80) { score += 15; reasons.push({ level: "warn", text: "Heavy cloud reduces surveillance" }); }
  score = Math.min(100, score);
  const rating = score < 25 ? "LOW" : score < 55 ? "MODERATE" : score < 75 ? "HIGH" : "NO-GO";
  if (!reasons.length) reasons.push({ level: "good", text: "Weather within safe limits" });
  return { score, rating, reasons };
}
const ratingColorOf = (r) => (r === "LOW" ? "#22c55e" : r === "MODERATE" ? "#f59e0b" : r === "HIGH" ? "#ef4444" : "#dc2626");

/* ── Energy / endurance model ─────────────────────────────────────────────── */
function energyModel({ drone, payloadKg, weather, distanceM, altitudeM, waypoints }) {
  const payloadFactor = drone.payload > 0 ? 1 - Math.min(payloadKg / drone.payload, 1) * 0.12 : 1;
  const tempFactor =
    weather.temp < 15 ? Math.max(0.6, 1 - (15 - weather.temp) * 0.01)
    : weather.temp > 35 ? Math.max(0.7, 1 - (weather.temp - 35) * 0.015)
    : 1;
  const windFactor = 1 - Math.min(0.3, weather.wind * 0.006);
  const availableMin = drone.endurance_sea * payloadFactor * tempFactor * windFactor;
  const reserveMin = availableMin * 0.2;
  const cruiseKmh = drone.endurance_sea > 0 ? drone.range_sea / (drone.endurance_sea / 60) : 60;
  const groundKmh = Math.max(10, cruiseKmh * (1 - Math.min(0.35, weather.wind * 0.008)));
  const transitMin = (distanceM / 1000 / groundKmh) * 60;
  const climbMin = ((altitudeM / 2.5) / 60) * 2;
  const taskPoints = waypoints.filter((w) => /hover|loiter|orbit|scan|survey|observe|capture|photo|inspect/i.test(w.action || "")).length;
  const taskMin = taskPoints * 1.0;
  const requiredMin = transitMin + climbMin + taskMin;
  const marginMin = availableMin - reserveMin - requiredMin;
  const usage = requiredMin / Math.max(availableMin, 0.001);
  const status = marginMin < 0 ? "bad" : marginMin < availableMin * 0.1 ? "warn" : "good";
  const roundTripRadiusM = Math.max(0, ((availableMin - reserveMin - climbMin) / 2 / 60) * groundKmh * 1000);
  return { payloadFactor, tempFactor, windFactor, availableMin, reserveMin, cruiseKmh, groundKmh, transitMin, climbMin, taskMin, requiredMin, marginMin, usage, status, roundTripRadiusM };
}

/* ── DJI forecast fit ─────────────────────────────────────────────────────── */
function parseTempRange(str = "") {
  const m = str.match(/(-?\d+)\s*[^\dC\s-]{0,2}C\s*to\s*(-?\d+)\s*[^\dC\s-]{0,2}C/);
  return m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
}
function djiFit(drone, weather) {
  const checks = [];
  const op = parseTempRange(drone.tempLimits?.operating);
  if (op) checks.push({ ok: weather.temp >= op[0] && weather.temp <= op[1], text: `Forecast ${weather.temp}°C vs operating ${op[0]}°C to ${op[1]}°C` });
  const opt = parseTempRange(drone.tempLimits?.batteryOptimal);
  if (opt && weather.temp < opt[0]) checks.push({ ok: null, text: `Below battery optimum (${opt[0]}°C) — pre-heat, expect ~${Math.round(opt[0] - weather.temp)}% capacity loss` });
  const windMs = parseFloat(drone.maxWindResist);
  if (!isNaN(windMs)) {
    const limitKt = Math.round(windMs * 1.944);
    checks.push({ ok: weather.gust <= limitKt, text: `Gusts ${weather.gust} kt vs wind limit ${limitKt} kt (${windMs} m/s)` });
  }
  if (weather.rain > 0.5) {
    const ip = /IP\d{2}/.test(drone.tempLimits?.operating || "");
    checks.push({ ok: ip ? true : null, text: ip ? "Rated for rain (IP rating)" : `Rain ${weather.rain} mm/h — no IP rating listed` });
  }
  const fail = checks.some((c) => c.ok === false);
  const warn = checks.some((c) => c.ok === null);
  return { checks, status: fail ? "bad" : warn ? "warn" : "good" };
}

/* ── Export helpers ───────────────────────────────────────────────────────── */
function download(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const xml = (s) => String(s ?? "").replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
function toGeoJSON(missionId, path) {
  return JSON.stringify({
    type: "FeatureCollection",
    features: [
      { type: "Feature", properties: { name: missionId, kind: "route" }, geometry: { type: "LineString", coordinates: path.map((p) => [p.lng, p.lat, p.alt]) } },
      ...path.map((p) => ({ type: "Feature", properties: { id: p.id, alt: p.alt, action: p.action }, geometry: { type: "Point", coordinates: [p.lng, p.lat, p.alt] } })),
    ],
  }, null, 2);
}
function toKML(missionId, path) {
  const coords = path.map((p) => `${p.lng},${p.lat},${p.alt}`).join(" ");
  const marks = path.map((p) => `<Placemark><name>${xml(p.id)}</name><description>${xml(p.action)} · ${p.alt} m</description><Point><altitudeMode>relativeToGround</altitudeMode><coordinates>${p.lng},${p.lat},${p.alt}</coordinates></Point></Placemark>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xml(missionId)}</name>
<Style id="route"><LineStyle><color>ff5ec522</color><width>3</width></LineStyle></Style>
<Placemark><name>Route</name><styleUrl>#route</styleUrl><LineString><altitudeMode>relativeToGround</altitudeMode><coordinates>${coords}</coordinates></LineString></Placemark>
${marks}
</Document></kml>`;
}

const fmtMin = (m) => {
  if (!isFinite(m)) return "—";
  const s = Math.max(0, Math.round(m * 60));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const fmtKm = (m) => `${(m / 1000).toFixed(1)} km`;
const fmtLL = (p) => (p ? `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}` : "—");
const isTyping = (el) => el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.isContentEditable);
const pad = (n) => String(n).padStart(2, "0");
const round6 = (v) => Math.round(v * 1e6) / 1e6;

/* ═══════════════════════════════════════════════════════════════════════════
   UI PIECES
   ═══════════════════════════════════════════════════════════════════════════ */
function GlobalStyles() {
  return (
    <style>{`
      @keyframes dma-pulse { 0% { transform: scale(.6); opacity: .9 } 100% { transform: scale(2.4); opacity: 0 } }
      @keyframes dma-scan { 0% { transform: translateY(-100%) } 100% { transform: translateY(100%) } }
      @keyframes dma-blink { 0%,100% { opacity: 1 } 50% { opacity: .35 } }
      .dma-drone { position: relative; width: 36px; height: 36px; display: grid; place-items: center; }
      .dma-drone span { position: absolute; inset: 6px; border-radius: 50%; border: 2px solid #38bdf8; animation: dma-pulse 1.6s ease-out infinite; }
      .dma-drone b { color: #38bdf8; font-size: 18px; text-shadow: 0 0 10px #38bdf8, 0 0 20px #38bdf8; }
      .dma-site { width: 22px; height: 22px; border-radius: 6px; display: grid; place-items: center; font: 900 11px/1 ui-monospace, monospace;
        color: #040d08; background: var(--c); box-shadow: 0 0 14px var(--c); border: 2px solid #040d08; }
      .dma-wp { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font: 900 10px/1 ui-monospace, monospace;
        color: var(--c); background: #040d08; border: 2px solid var(--c); box-shadow: 0 0 10px var(--c); }
      .dma-wp.locked { background: var(--c); color: #040d08; }
      .dma-wp.detour { border-style: dashed; font-size: 13px; }
      .dma-strike { position: relative; width: 34px; height: 34px; display: grid; place-items: center; }
      .dma-strike span { position: absolute; inset: 4px; border-radius: 50%; border: 2px solid #ef4444; animation: dma-pulse 1.2s ease-out infinite; }
      .dma-strike b { color: #ef4444; font-size: 18px; font-weight: 900; text-shadow: 0 0 10px #ef4444; }
      .dma-grid { background-image: linear-gradient(rgba(34,197,94,.06) 1px, transparent 1px), linear-gradient(90deg, rgba(34,197,94,.06) 1px, transparent 1px); background-size: 28px 28px; }
      .dma-scanline::after { content: ""; position: absolute; inset: 0; pointer-events: none; z-index: 400; background: linear-gradient(transparent 0%, rgba(34,197,94,.07) 50%, transparent 100%); animation: dma-scan 6s linear infinite; }
      .dma-blink { animation: dma-blink 1.2s ease-in-out infinite; }
      .dma-picking .leaflet-container { cursor: crosshair !important; }
      .dma-scroll::-webkit-scrollbar { width: 6px; height: 6px } .dma-scroll::-webkit-scrollbar-thumb { background: rgba(34,197,94,.25); border-radius: 3px }
      @media print { .dma-noprint { display: none !important } }
    `}</style>
  );
}

function StepCard({ n, title, right, children, tone }) {
  return (
    <div className="glass rounded-xl p-4 border" style={{ borderColor: tone ? `${tone}55` : "rgba(255,255,255,0.06)" }}>
      <div className="flex items-center justify-between mb-3 gap-2">
        <div className="text-[11px] font-black text-accent uppercase tracking-wider flex items-center gap-2">
          <span className="w-5 h-5 rounded-md grid place-items-center bg-accent/15 border border-accent/30 text-[10px]">{n}</span>
          {title}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}
function Pill({ color, children, blink }) {
  return (
    <span className={`text-[9px] px-2 py-0.5 rounded font-black tracking-wider whitespace-nowrap ${blink ? "dma-blink" : ""}`}
      style={{ background: `${color}20`, color, border: `1px solid ${color}60` }}>{children}</span>
  );
}
function ReadinessRing({ score, status }) {
  const c = READY_COLOR[status];
  const r = 26, C = 2 * Math.PI * r;
  return (
    <svg width="66" height="66" viewBox="0 0 66 66" className="flex-shrink-0">
      <circle cx="33" cy="33" r={r} fill="none" stroke="rgba(255,255,255,.08)" strokeWidth="6" />
      <circle cx="33" cy="33" r={r} fill="none" stroke={c} strokeWidth="6" strokeLinecap="round"
        strokeDasharray={`${(score / 100) * C} ${C}`} transform="rotate(-90 33 33)" style={{ filter: `drop-shadow(0 0 6px ${c})`, transition: "stroke-dasharray .5s" }} />
      <text x="33" y="31" textAnchor="middle" fill="#fff" fontSize="15" fontWeight="900" fontFamily="ui-monospace,monospace">{score}</text>
      <text x="33" y="44" textAnchor="middle" fill={c} fontSize="8" fontWeight="900" letterSpacing="1">{status}</text>
    </svg>
  );
}
function HudBar({ missionId, clock, readiness, mission, drone }) {
  const c = READY_COLOR[readiness.status];
  return (
    <header className="glass rounded-xl px-4 py-2.5 flex items-center gap-4 flex-shrink-0 relative overflow-hidden dma-grid border" style={{ borderColor: `${c}40` }}>
      <ReadinessRing score={readiness.score} status={readiness.status} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[10px] uppercase tracking-[0.3em] text-accent font-bold">Drone Mission Assist</span>
          <span className="text-[10px] font-mono text-slate-500">{missionId}</span>
        </div>
        <div className="text-white font-black text-lg leading-tight truncate">
          {mission?.name || "Mission"} <span className="text-slate-500 font-normal">·</span> <span className="text-slate-300 text-sm font-semibold">{drone?.name}</span>
          {drone?.isDJI && <span className="ml-2 align-middle"><Pill color="#38bdf8">DJI</Pill></span>}
        </div>
        <div className="flex gap-x-3 gap-y-0.5 flex-wrap mt-0.5">
          {readiness.blockers.slice(0, 2).map((b, i) => <span key={`b${i}`} className="text-[10px] text-bad">✕ {b}</span>)}
          {readiness.warnings.slice(0, readiness.blockers.length ? 1 : 3).map((w, i) => <span key={`w${i}`} className="text-[10px] text-warn">▲ {w}</span>)}
          {!readiness.blockers.length && !readiness.warnings.length && <span className="text-[10px] text-good">● All systems nominal — cleared for launch</span>}
        </div>
      </div>
      <div className="hidden md:block text-right font-mono flex-shrink-0">
        <div className="text-[18px] text-white font-black tracking-wider">{clock.toLocaleTimeString("en-IN", { hour12: false })}</div>
        <div className="text-[10px] text-slate-500">IST · {clock.toISOString().slice(11, 19)}Z</div>
      </div>
    </header>
  );
}
function WeatherCell({ label, value }) {
  return (
    <div className="bg-panelLight rounded border border-white/5 px-1.5 py-1">
      <div className="text-[8px] uppercase text-slate-500">{label}</div>
      <div className="text-[10px] text-white font-bold font-mono">{value}</div>
    </div>
  );
}
function Summary({ label, value, color, sub }) {
  return (
    <div className="glass rounded-xl p-3 border" style={{ borderColor: `${color}33` }}>
      <div className="text-[10px] uppercase text-slate-500 tracking-wider">{label}</div>
      <div className="text-lg font-black mt-0.5 font-mono truncate" style={{ color }}>{value}</div>
      {sub && <div className="text-[9px] text-slate-500 truncate">{sub}</div>}
    </div>
  );
}
function Bar({ frac, color }) {
  return (
    <div className="h-1.5 rounded bg-white/10 overflow-hidden">
      <div className="h-full transition-all" style={{ width: `${clamp01(frac) * 100}%`, background: color, boxShadow: `0 0 8px ${color}` }} />
    </div>
  );
}
function HudRow({ k, v, c }) {
  return (
    <div className="flex justify-between gap-2 py-[1px]">
      <span className="text-slate-500" style={c ? { color: c } : undefined}>{k}</span>
      <span className="text-white text-right truncate">{v}</span>
    </div>
  );
}
function ActionBtn({ children, onClick, disabled, primary, active, title }) {
  return (
    <button onClick={onClick} disabled={disabled} title={title}
      className={`w-full text-[10px] font-bold px-2 py-1.5 rounded-lg border transition disabled:opacity-40 disabled:cursor-not-allowed ${
        primary ? "bg-good text-slatebase border-good hover:bg-good/90"
        : active ? "bg-sky-500/20 border-sky-400/60 text-sky-300"
        : "bg-panelLight border-white/10 text-slate-200 hover:border-accent/50 hover:text-white"}`}>
      {children}
    </button>
  );
}
function Empty({ text, action, actionLabel }) {
  return (
    <div className="h-full grid place-items-center text-center">
      <div>
        <div className="text-3xl mb-1 opacity-40">⌖</div>
        <div className="text-[11px] text-slate-400">{text}</div>
        {action && <button onClick={action} className="mt-2 text-[11px] px-3 py-1 rounded bg-good/20 text-good border border-good/40 font-bold">{actionLabel}</button>}
      </div>
    </div>
  );
}

/* Decimal input that lets you type freely ("32.", "-") and only commits valid numbers */
function NumIn({ value, onChange, min, max, placeholder, className = "", ariaLabel }) {
  const [txt, setTxt] = useState(value == null ? "" : String(round6(value)));
  useEffect(() => {
    if (value == null) return;
    if (parseFloat(txt) !== value) setTxt(String(round6(value)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const v = parseFloat(txt);
  const bad = txt !== "" && (!isFinite(v) || (min != null && v < min) || (max != null && v > max));
  return (
    <input type="text" inputMode="decimal" value={txt} placeholder={placeholder} aria-label={ariaLabel}
      onChange={(e) => {
        setTxt(e.target.value);
        const n = parseFloat(e.target.value);
        if (isFinite(n) && (min == null || n >= min) && (max == null || n <= max)) onChange(n);
      }}
      className={`bg-panelLight rounded-md px-2 py-1.5 border text-white font-mono text-[11px] w-full min-w-0 ${bad ? "border-bad" : "border-white/10"} ${className}`} />
  );
}

/* Route end-point picker: launch site or custom lat/lng */
function PointPicker({ label, color, siteId, onSite, custom, onCustom, picking, onPick }) {
  return (
    <div className="mb-3">
      <div className="flex items-center justify-between mb-1">
        <div className="text-[10px] uppercase font-bold" style={{ color }}>{label}</div>
        <button onClick={onPick} className={`text-[10px] px-2 py-0.5 rounded border ${picking ? "border-sky-400 text-sky-300 bg-sky-500/15 dma-blink" : "border-white/10 text-slate-400 hover:text-white"}`}>
          ⌖ {picking ? "Click map…" : "Pick on map"}
        </button>
      </div>
      <select value={siteId} onChange={(e) => onSite(e.target.value)}
        className="w-full bg-panelLight text-sm rounded-lg p-2.5 border border-white/10 text-white">
        {launchSites.map((s, i) => <option key={s.name} value={`L${i + 1}`}>{s.name}</option>)}
        <option value="CUSTOM">✎ Custom coordinates (lat / lng)</option>
      </select>
      {siteId === "CUSTOM" && (
        <div className="grid grid-cols-2 gap-2 mt-2">
          <div><div className="text-[9px] text-slate-500 mb-0.5">LAT (−90…90)</div><NumIn value={custom.lat} min={-90} max={90} onChange={(lat) => onCustom({ ...custom, lat })} ariaLabel={`${label} latitude`} /></div>
          <div><div className="text-[9px] text-slate-500 mb-0.5">LNG (−180…180)</div><NumIn value={custom.lng} min={-180} max={180} onChange={(lng) => onCustom({ ...custom, lng })} ariaLabel={`${label} longitude`} /></div>
        </div>
      )}
    </div>
  );
}

/* ── DJI modal ── */
function DroneDataModal({ drone, weather, onClose }) {
  if (!drone) return null;
  const fit = djiFit(drone, weather);
  return (
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/80 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="glass rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-y-auto dma-scroll p-0 border border-accent/30 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="sticky top-0 bg-panelLight/95 backdrop-blur z-10 p-5 border-b border-accent/20 rounded-t-2xl">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-accent/20 grid place-items-center text-2xl">{drone.icon}</div>
              <div>
                <div className="text-[10px] uppercase tracking-[0.3em] text-accent font-bold">DJI Platform Data</div>
                <h2 className="text-2xl font-black text-white">{drone.name}</h2>
                <div className="text-[11px] text-slate-400">{drone.class}</div>
              </div>
            </div>
            <button onClick={onClose} className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 text-slate-400 hover:text-white text-xl transition" aria-label="Close">✕</button>
          </div>
        </div>
        <div className="p-5 space-y-5">
          <FitCard fit={fit} />
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatBox icon="⚖️" label="Weight" value={drone.weight} />
            <StatBox icon="⏱️" label="Max Flight Time" value={drone.maxFlightTime} />
            <StatBox icon="💨" label="Wind Resistance" value={drone.maxWindResist} />
            <StatBox icon="⛰️" label="Max Altitude" value={drone.maxTakeoffAlt} />
          </div>
          <Section title="Sensors & Payload" icon="📷">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <DataRow label="Wide Camera" value={drone.sensors.wide} />
              <DataRow label="Telephoto" value={drone.sensors.tele} />
              <DataRow label="Thermal" value={drone.sensors.thermal} />
              <DataRow label="Laser Rangefinder" value={drone.sensors.laser} />
            </div>
          </Section>
          <Section title="AI Vision & Obstacle Avoidance" icon="👁️">
            <p className="text-[12px] text-slate-300 mb-2">{drone.aiVision.summary}</p>
            <div className="flex flex-wrap gap-1.5">
              {drone.aiVision.features.map((f, i) => <span key={i} className="text-[10px] px-2 py-0.5 rounded-full bg-accent/15 text-accent border border-accent/30">{f}</span>)}
            </div>
          </Section>
          <Section title="Jammer / GNSS Interference" icon="📡"><p className="text-[12px] text-slate-300">{drone.jammer}</p></Section>
          {drone.enduranceFactors && (
            <Section title="Endurance Factors" icon="⏳">
              <DataRow label="Battery Life" value={drone.enduranceFactors.batteryLife} />
              <DataRow label="Wind Impact" value={drone.enduranceFactors.windImpact} />
              <DataRow label="Payload Impact" value={drone.enduranceFactors.payloadImpact} />
            </Section>
          )}
          <Section title="Temperature Limits & Failure Modes" icon="🌡️">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <DataRow label="Operating Range" value={drone.tempLimits.operating} />
              <DataRow label="Battery Optimal" value={drone.tempLimits.batteryOptimal} />
              <DataRow label="High-Temp Failure" value={drone.tempLimits.highTempFailure} accent="bad" icon="🔥" />
              <DataRow label="Low-Temp Failure" value={drone.tempLimits.lowTempFailure} accent="bad" icon="❄️" />
            </div>
          </Section>
          <Section title="Battery Performance vs Temperature" icon="🔋">
            <div className="bg-panelLight/50 rounded-lg p-3 border border-white/5">
              <DataRow label="Type" value={drone.battery.type} />
              <DataRow label="Model / Capacity" value={`${drone.battery.model} · ${drone.battery.capacity}`} />
              <DataRow label="Cycle Life" value={drone.battery.cycleLife} />
              <p className="text-[11px] text-slate-300 mt-2 border-t border-white/5 pt-2"><span className="text-warn">⚠️ Behavior:</span> {drone.battery.behavior}</p>
            </div>
          </Section>
          <div className="text-[10px] text-slate-500 pt-2 border-t border-white/10 flex items-center gap-1">📄 Source: {drone.source}</div>
        </div>
      </div>
    </div>
  );
}
function FitCard({ fit, compact }) {
  const c = STATUS_COLOR[fit.status];
  return (
    <div className={`rounded-xl border ${compact ? "p-2.5" : "p-3"}`} style={{ borderColor: `${c}55`, background: `${c}0d` }}>
      <div className="flex items-center justify-between mb-1.5">
        <h4 className="text-[10px] font-black uppercase tracking-wider" style={{ color: c }}>🎯 Fit for this forecast</h4>
        <Pill color={c}>{fit.status === "good" ? "SUITABLE" : fit.status === "warn" ? "MARGINAL" : "UNSUITABLE"}</Pill>
      </div>
      {fit.checks.map((ch, i) => (
        <div key={i} className="text-[10px] flex items-start gap-2 py-0.5">
          <span style={{ color: ch.ok === true ? "#22c55e" : ch.ok === false ? "#ef4444" : "#f59e0b" }}>{ch.ok === true ? "✓" : ch.ok === false ? "✕" : "▲"}</span>
          <span className="text-slate-300">{ch.text}</span>
        </div>
      ))}
    </div>
  );
}
function StatBox({ icon, label, value }) {
  return (
    <div className="bg-panelLight rounded-xl p-3 border border-white/5 flex items-center gap-3">
      <span className="text-lg">{icon}</span>
      <div><div className="text-[9px] uppercase text-slate-500 tracking-wider">{label}</div><div className="text-[12px] text-white font-bold">{value}</div></div>
    </div>
  );
}
function Section({ title, icon, children }) {
  return (
    <div>
      <div className="flex items-center gap-2 mb-2 border-b border-accent/20 pb-1"><span className="text-sm">{icon}</span><h4 className="text-[11px] font-black text-accent uppercase tracking-wider">{title}</h4></div>
      {children}
    </div>
  );
}
function DataRow({ label, value, accent, icon }) {
  return (
    <div className="flex justify-between items-start text-[11px] py-1 border-b border-white/5 last:border-0 gap-2">
      <span className="text-slate-400 flex items-center gap-1 flex-shrink-0">{icon && <span>{icon}</span>}{label}</span>
      <span className={`font-mono text-right break-words ${accent === "bad" ? "text-bad" : "text-white"}`}>{value}</span>
    </div>
  );
}

/* ── Map ── */
function MapResizer({ expanded }) {
  const map = useMap();
  useEffect(() => {
    const ids = [30, 200, 450].map((t) => setTimeout(() => map.invalidateSize(), t));
    return () => ids.forEach(clearTimeout);
  }, [expanded, map]);
  return null;
}

function FitBounds({ path, fitKey }) {
  const map = useMap();
  useEffect(() => {
    if (path.length > 1) map.fitBounds(L.latLngBounds(path.map((p) => [p.lat, p.lng])), { padding: [50, 50] });
    else if (path.length === 1) map.setView([path[0].lat, path[0].lng], 11);
    // Only refit when start/end move or the user presses "Fit" — not while editing waypoints.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, map]);
  return null;
}
function MapClicker({ mode, onPick }) {
  useMapEvents({ click(e) { if (mode) onPick(mode, { lat: round6(e.latlng.lat), lng: round6(e.latlng.lng) }); } });
  return null;
}

function MissionMap({ path, waypoints, geoHits, weather, rangeRing, start, end, simPos, simTrail, showZones, showRange,
  clickMode, onMapPick, onMoveStart, onMoveEnd, onMovePoint, fitKey, coverage, terrain, expanded }) {
  const strike = terrain?.strike;
  const strikeLeg = strike ? [path[strike.leg], path[strike.leg + 1]].filter(Boolean).map((p) => [p.lat, p.lng]) : null;
  const hitIds = useMemo(() => new Map(geoHits.map((h) => [h.area.id, h.severity])), [geoHits]);
  const mid = path.length ? path[Math.floor(path.length / 2)] : { lat: 22.5, lng: 79.0 };
  const line = path.map((p) => [p.lat, p.lng]);
  const ll = (e) => { const p = e.target.getLatLng(); return { lat: round6(p.lat), lng: round6(p.lng) }; };
  return (
    <MapContainer center={[22.5, 79.0]} zoom={5} style={{ height: "100%", width: "100%", borderRadius: "12px" }} scrollWheelZoom className="leaflet-dark">
      <TileLayer attribution="&copy; OpenStreetMap" url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" />
      <MapClicker mode={clickMode} onPick={onMapPick} />
      {showZones && CRITICAL_AREAS.map((a) => {
        const color = a.kind === "red" ? "#ef4444" : a.kind === "yellow" ? "#f59e0b" : "#a855f7";
        const hit = hitIds.get(a.id);
        const inside = hit === "bad" || hit === "warn";
        return (
          <Circle key={a.id} center={[a.lat, a.lng]} radius={a.radiusM}
            pathOptions={{ color, fillColor: color, fillOpacity: inside ? 0.3 : 0.12, weight: inside ? 3 : 1.5, dashArray: inside ? null : "5 5" }}>
            <Popup><strong>{a.name}</strong><br />{a.kind.toUpperCase()} · {(a.radiusM / 1000).toFixed(1)} km{inside ? <><br /><b style={{ color }}>⚠ ROUTE CONFLICT</b></> : null}</Popup>
          </Circle>
        );
      })}
      {showRange && start && rangeRing > 0 && (
        <Circle center={[start.lat, start.lng]} radius={rangeRing} pathOptions={{ color: "#38bdf8", fillOpacity: 0.03, weight: 1.5, dashArray: "2 8" }}>
          <Popup>Round-trip radius on usable battery · {fmtKm(rangeRing)}</Popup>
        </Circle>
      )}
      {weather.rain > 0.5 && (
        <Circle center={[mid.lat, mid.lng]} radius={weather.rain > 2 ? 40000 : 20000}
          pathOptions={{ color: "#38bdf8", fillColor: "#38bdf8", fillOpacity: 0.12, weight: 2, dashArray: "8 4" }}>
          <Popup>Rain cell · {weather.rain} mm/h</Popup>
        </Circle>
      )}
      {line.length > 1 && (
        <>
          <Polyline positions={line} pathOptions={{ color: "#22c55e", weight: 9, opacity: 0.18 }} />
          <Polyline positions={line} pathOptions={{ color: "#22c55e", weight: 3, dashArray: "8 5" }} />
        </>
      )}
      {coverage && (
        <Rectangle bounds={[[coverage.south, coverage.west], [coverage.north, coverage.east]]}
          pathOptions={{ color: "#22d3ee", weight: 1.5, dashArray: "6 6", fillOpacity: 0.02 }}>
          <Popup>3D terrain data coverage<br />{coverage.south.toFixed(2)}–{coverage.north.toFixed(2)}°N · {coverage.west.toFixed(2)}–{coverage.east.toFixed(2)}°E</Popup>
        </Rectangle>
      )}
      {strikeLeg?.length === 2 && <Polyline positions={strikeLeg} pathOptions={{ color: "#ef4444", weight: 5, opacity: 0.85 }} />}
      {strike && (
        <Marker position={[strike.lat, strike.lng]} icon={strikeIcon} zIndexOffset={900}>
          <Popup><b style={{ color: "#ef4444" }}>⚠ Terrain impact</b><br />{strike.from} → {strike.to}<br />Ridge {Math.round(strike.ridge)} m · flight {Math.round(strike.flight)} m AMSL</Popup>
        </Marker>
      )}
      {simTrail.length > 1 && <Polyline positions={simTrail} pathOptions={{ color: "#38bdf8", weight: 4, opacity: 0.9 }} />}
      {waypoints.map((w) => {
        const kind = w.source === "detour" ? "detour" : w.locked ? "locked" : "ai";
        const draggable = w.uid != null;
        return (
          <Marker key={w.uid != null ? `u${w.uid}` : `${w.id}-${w.lat}`} position={[w.lat, w.lng]} icon={wpIcon(w.label, kind)} draggable={draggable}
            eventHandlers={draggable ? { dragend: (e) => onMovePoint(w.uid, ll(e)) } : undefined}>
            <Popup>
              <strong style={{ color: kind === "detour" ? "#f59e0b" : "#22c55e" }}>{w.id}</strong> · {kind === "detour" ? "AI detour" : w.locked ? "Pinned (user)" : "AI suggested"}<br />
              Alt {w.alt} m · {w.action}<br /><span style={{ fontFamily: "monospace" }}>{fmtLL(w)}</span>
              {draggable && <><br /><i>Drag to move</i></>}
            </Popup>
          </Marker>
        );
      })}
      {start && <Marker position={[start.lat, start.lng]} icon={startIcon} draggable eventHandlers={{ dragend: (e) => onMoveStart(ll(e)) }}><Popup>START: {start.name}<br />{fmtLL(start)}</Popup></Marker>}
      {end && <Marker position={[end.lat, end.lng]} icon={endIcon} draggable eventHandlers={{ dragend: (e) => onMoveEnd(ll(e)) }}><Popup>END: {end.name}<br />{fmtLL(end)}</Popup></Marker>}
      {simPos && <Marker position={[simPos.lat, simPos.lng]} icon={droneIcon} zIndexOffset={1000} />}
      <FitBounds path={path} fitKey={fitKey} />
      <MapResizer expanded={expanded} />
    </MapContainer>
  );
}

/* ── Weather timeline (24 h) ── */
function WeatherTimeline({ hours, selectedHour, onPick, best }) {
  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[10px] text-slate-400">24-hour risk forecast for the route midpoint · click a bar to set launch time</div>
        {best && (
          <button onClick={() => onPick(best.hour)} className="text-[10px] px-2 py-1 rounded bg-good/15 text-good border border-good/40 font-bold hover:bg-good/25">
            ★ Best window {pad(best.hour)}:00 · risk {best.risk.score}
          </button>
        )}
      </div>
      <div className="flex-1 flex items-end gap-[3px] min-h-[120px]">
        {hours.map((h) => {
          const c = ratingColorOf(h.risk.rating);
          const sel = h.hour === selectedHour;
          return (
            <button key={h.hour} onClick={() => onPick(h.hour)} title={`${h.hour}:00 · ${h.weather.condition} · ${h.weather.temp}°C · gust ${h.weather.gust} kt · risk ${h.risk.score} (${h.risk.rating})`}
              className="flex-1 h-full flex flex-col justify-end items-center group">
              <div className="w-full rounded-t transition-all" style={{ height: `${Math.max(6, h.risk.score)}%`, background: c, opacity: sel ? 1 : 0.55, boxShadow: sel ? `0 0 12px ${c}` : "none", outline: sel ? "1px solid #fff" : "none" }} />
              <div className={`text-[8px] font-mono mt-1 ${sel ? "text-white" : "text-slate-500"}`}>{pad(h.hour)}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ── Terrain elevation profile ── */
function TerrainProfile({ analysis, simD, crashed }) {
  const s = analysis.samples;
  const total = analysis.totalM || 1;
  const vals = [];
  s.forEach((x) => { if (x.ground != null) vals.push(x.ground); if (x.flight != null) vals.push(x.flight); });
  if (analysis.cruisePlaneAMSL != null) vals.push(analysis.cruisePlaneAMSL);
  if (!vals.length) return <Empty text="Route is outside terrain data coverage." />;
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const padV = (hi - lo) * 0.12 + 20; lo -= padV; hi += padV;
  const W = 1000, H = 160;
  const X = (d) => (d / total) * W;
  const Y = (v) => H - ((v - lo) / (hi - lo)) * H;
  const groundPts = s.map((x) => `${X(x.d).toFixed(1)},${Y(x.ground ?? lo).toFixed(1)}`).join(" ");
  const colorOf = (c) => (c == null ? "#64748b" : c < 0 ? "#ef4444" : c < analysis.minClearM ? "#f59e0b" : "#22c55e");
  const noDataRuns = [];
  s.forEach((x, i) => { if (x.ground == null) { const last = noDataRuns[noDataRuns.length - 1]; if (last && last.end === i - 1) last.end = i; else noDataRuns.push({ start: i, end: i }); } });
  return (
    <div className="relative w-full h-full">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-full">
        <defs>
          <linearGradient id="dmaGround" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#a16207" stopOpacity="0.85" /><stop offset="100%" stopColor="#14532d" stopOpacity="0.35" />
          </linearGradient>
        </defs>
        <polygon points={`0,${H} ${groundPts} ${W},${H}`} fill="url(#dmaGround)" />
        <polyline points={groundPts} fill="none" stroke="#fbbf24" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
        {noDataRuns.map((r, i) => (
          <rect key={i} x={X(s[r.start].d)} y={0} width={Math.max(2, X(s[r.end].d) - X(s[r.start].d))} height={H} fill="#64748b" opacity="0.15" />
        ))}
        {analysis.cruisePlaneAMSL != null && (
          <line x1={0} x2={W} y1={Y(analysis.cruisePlaneAMSL)} y2={Y(analysis.cruisePlaneAMSL)} stroke="#22d3ee" strokeDasharray="6 5" strokeWidth="1" vectorEffect="non-scaling-stroke" opacity="0.6" />
        )}
        {analysis.points.map((p) => (
          <line key={p.index} x1={X(p.d)} x2={X(p.d)} y1={0} y2={H} stroke="#ffffff" strokeOpacity="0.12" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
        ))}
        {s.map((x, i) => {
          if (i === 0 || x.flight == null || s[i - 1].flight == null) return null;
          return <line key={i} x1={X(s[i - 1].d)} y1={Y(s[i - 1].flight)} x2={X(x.d)} y2={Y(x.flight)} stroke={colorOf(x.clear)} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />;
        })}
        {analysis.strike && (
          <>
            <line x1={X(analysis.strike.d)} x2={X(analysis.strike.d)} y1={0} y2={H} stroke="#ef4444" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            <circle cx={X(analysis.strike.d)} cy={Y(analysis.strike.ground)} r="6" fill="#ef4444" />
          </>
        )}
        {simD > 0 && <line x1={X(simD)} x2={X(simD)} y1={0} y2={H} stroke={crashed ? "#ef4444" : "#38bdf8"} strokeWidth="2" vectorEffect="non-scaling-stroke" />}
      </svg>
      <div className="absolute top-0 left-1 text-[9px] font-mono text-slate-400">{Math.round(hi)} m</div>
      <div className="absolute bottom-0 left-1 text-[9px] font-mono text-slate-400">{Math.round(lo)} m</div>
      {analysis.points.filter((p) => p.index > 0 && p.index < analysis.points.length - 1).map((p) => (
        <div key={p.index} className="absolute top-0 text-[8px] font-mono text-slate-400 -translate-x-1/2" style={{ left: `${(p.d / total) * 100}%` }}>{p.index}</div>
      ))}
      {analysis.strike && (
        <div className="absolute top-3 text-[9px] font-mono text-red-300 bg-red-950/80 border border-red-500/50 rounded px-1.5 -translate-x-1/2 whitespace-nowrap"
          style={{ left: `${Math.min(88, Math.max(12, (analysis.strike.d / total) * 100))}%` }}>
          ⚠ IMPACT @ {Math.round(analysis.strike.ground)} m
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   MAIN PAGE
   ═══════════════════════════════════════════════════════════════════════════ */
const siteOf = (id) => launchSites.find((s, i) => `L${i + 1}` === id);
const siteLL = (i) => (launchSites[i] ? { lat: launchSites[i].lat, lng: launchSites[i].lng } : { lat: 32.7, lng: 74.86 });

export default function MissionPlanner() {
  const initial = useRef(new Date()).current;
  const defaultDate = `${initial.getFullYear()}-${pad(initial.getMonth() + 1)}-${pad(initial.getDate())}`;
  const defaultTime = `${pad(initial.getHours())}:${pad(initial.getMinutes())}`;

  const [missionTypeId, setMissionTypeId] = useState(MISSION_TYPES.some((m) => m.id === "SURV") ? "SURV" : MISSION_TYPES[0]?.id);
  const [droneId, setDroneId] = useState(ALL_PLATFORMS.some((p) => p.id === "P1") ? "P1" : ALL_PLATFORMS[0]?.id);
  const [djiModal, setDjiModal] = useState(null);
  const [payloadKg, setPayloadKg] = useState(2.0);
  const [altitudeM, setAltitudeM] = useState(400);
  const [startId, setStartId] = useState("L1");
  const [endId, setEndId] = useState(launchSites.length > 1 ? "L2" : "L1");
  const [customStart, setCustomStart] = useState(() => siteLL(0));
  const [customEnd, setCustomEnd] = useState(() => siteLL(1));
  const [missionDate, setMissionDate] = useState(defaultDate);
  const [missionTime, setMissionTime] = useState(defaultTime);
  const [userPoints, setUserPoints] = useState([]); // { uid, lat, lng, alt, action, locked, source: "ai"|"user"|"detour" }
  const [autoReplan, setAutoReplan] = useState(true);
  const [terrainBypass, setTerrainBypass] = useState(true);
  const [clickMode, setClickMode] = useState(null); // "start" | "end" | "wp" | null
  const [newPt, setNewPt] = useState({ lat: "", lng: "" });
  const [fitNonce, setFitNonce] = useState(0);
  const [checks, setChecks] = useState(() => CHECKLIST.map(() => false));
  const [tab, setTab] = useState("analysis");
  const [showZones, setShowZones] = useState(true);
  const [showRange, setShowRange] = useState(true);
  const [clock, setClock] = useState(initial);
  const [toast, setToast] = useState(null);
  const [saved, setSaved] = useState(() => { try { return JSON.parse(localStorage.getItem(SAVE_KEY) || "[]"); } catch { return []; } });
  const [simFrac, setSimFrac] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(60);
  const [view, setView] = useState("2d"); // "2d" | "3d"
  const [mapExpanded, setMapExpanded] = useState(false);
  const [showStrip, setShowStrip] = useState(true);
  const [altRef, setAltRef] = useState("takeoff"); // "takeoff" | "terrain"
  const [minClearM, setMinClearM] = useState(60);
  const [crashed, setCrashed] = useState(false);
  const fileRef = useRef(null);
  const terrainInfo = useTerrainData();
  const uidRef = useRef(1);

  const mission = MISSION_TYPES.find((m) => m.id === missionTypeId) || MISSION_TYPES[0];
  const drone = ALL_PLATFORMS.find((p) => p.id === droneId) || ALL_PLATFORMS[0];
  const effPayload = drone.isDJI ? 0 : Math.min(payloadKg, drone.payload);

  const start = useMemo(() => {
    if (startId === "CUSTOM") return validLL(customStart) ? { name: "Custom start", ...customStart } : null;
    return siteOf(startId) || null;
  }, [startId, customStart]);
  const end = useMemo(() => {
    if (endId === "CUSTOM") return validLL(customEnd) ? { name: "Custom end", ...customEnd } : null;
    return siteOf(endId) || null;
  }, [endId, customEnd]);

  useEffect(() => { const id = setInterval(() => setClock(new Date()), 1000); return () => clearInterval(id); }, []);
  useEffect(() => { if (!toast) return; const id = setTimeout(() => setToast(null), 2600); return () => clearTimeout(id); }, [toast]);
  const notify = useCallback((text, tone = "good") => setToast({ text, tone }), []);

  useEffect(() => { if (drone) setAltitudeM((a) => Math.min(a, drone.maxAlt)); }, [drone]);

  const payloadOK = drone.isDJI || payloadKg <= drone.payload;
  const altOK = altitudeM <= drone.maxAlt;

  const missionWhen = useMemo(() => {
    const d = new Date(`${missionDate}T${missionTime || "00:00"}:00`);
    return isNaN(d) ? new Date() : d;
  }, [missionDate, missionTime]);

  const midPt = useMemo(() => (start && end ? { lat: (start.lat + end.lat) / 2, lng: (start.lng + end.lng) / 2 } : start || end || { lat: 22.5, lng: 79.0 }), [start, end]);
  const weather = useMemo(() => weatherAt(midPt.lat, midPt.lng, missionWhen), [midPt, missionWhen]);
  const wRisk = useMemo(() => weatherRisk(weather, missionTypeId), [weather, missionTypeId]);
  const ratingColor = ratingColorOf(wRisk.rating);
  const fit = drone.isDJI ? djiFit(drone.dji, weather) : null;

  const hours = useMemo(() => {
    const base = new Date(missionWhen); base.setMinutes(0, 0, 0);
    return Array.from({ length: 24 }, (_, h) => {
      const t = new Date(base); t.setHours(h);
      const w = weatherAt(midPt.lat, midPt.lng, t);
      return { hour: h, weather: w, risk: weatherRisk(w, missionTypeId) };
    });
  }, [missionWhen, midPt, missionTypeId]);
  const bestWindow = useMemo(() => hours.reduce((b, h) => (!b || h.risk.score < b.risk.score ? h : b), null), [hours]);

  /* terrain-aware planning: only in "above take-off" mode with a heightmap loaded */
  const terrainOpts = useMemo(() => {
    const enabled = terrainBypass && altRef === "takeoff" && !!terrainInfo.heightmap && !!start;
    return { enabled, minClearM, launchElev: enabled ? elevationAt(start.lat, start.lng) ?? 0 : 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terrainBypass, altRef, minClearM, terrainInfo.ready, terrainInfo.heightmap, start]);

  /* ── AI plan: re-computed automatically whenever points / route / zones change ── */
  const plan = useMemo(() => {
    if (autoReplan) return optimizeRoute({ start, end, points: userPoints, areas: CRITICAL_AREAS, altitudeM, missionTypeId, terrainOpts });
    let wp = 0;
    return {
      waypoints: userPoints.map((p) => (p.source === "detour" ? { ...p, id: `AV${p.uid}`, label: "↷" } : { ...p, id: `WP${++wp}`, label: String(wp) })),
      log: [{ level: "info", text: "Auto re-plan is off — showing your order exactly. Press AI Re-plan to optimise." }],
      savedM: 0,
    };
  }, [autoReplan, start, end, userPoints, altitudeM, missionTypeId, terrainOpts]);
  const waypoints = plan.waypoints;

  const path = useMemo(() => buildPath(start, waypoints, end, altitudeM), [start, end, waypoints, altitudeM]);
  const legs = useMemo(() => legDistances(path), [path]);
  const distanceM = legs.length ? legs[legs.length - 1].cumM : 0;
  const sameSite = !!start && !!end && haversine(start, end) < 50 && waypoints.length === 0;

  const geoHits = useMemo(() => geofenceCheck(path, CRITICAL_AREAS), [path]);
  const geoBad = geoHits.filter((h) => h.severity === "bad");
  const geoWarn = geoHits.filter((h) => h.severity === "warn");
  const geoNear = geoHits.filter((h) => h.severity === "near");

  const energy = useMemo(() => energyModel({ drone, payloadKg: effPayload, weather, distanceM, altitudeM, waypoints }), [drone, effPayload, weather, distanceM, altitudeM, waypoints]);
  /* ── terrain collision analysis (heightmap) ── */
  const terrain = useMemo(
    () => analyzeTerrain({ path, altitudeM, altRef, minClearM }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [path, altitudeM, altRef, minClearM, terrainInfo.ready, terrainInfo.heightmap]
  );
  const outOfCoverage = terrainInfo.heightmap ? userPoints.filter((p) => !inCoverage(p.lat, p.lng)).length : 0;
  const terrainLow = terrain.minClear != null && terrain.minClear >= 0 && terrain.minClear < minClearM;

  const routeRisk = Math.min(100, Math.round((terrain.strike ? 45 : terrainLow ? 12 : 0) + geoBad.length * 35 + geoWarn.length * 15 + geoNear.length * 4 + Math.max(0, energy.usage - 0.6) * 60 + wRisk.score * 0.3));
  const routeRiskColor = routeRisk < 40 ? "#22c55e" : routeRisk < 65 ? "#f59e0b" : "#ef4444";

  const aiLog = useMemo(() => {
    const extra = [];
    if (energy.status === "bad") extra.push({ level: "bad", text: `Battery short by ${fmtMin(-energy.marginMin)} min — remove points, lower altitude or pick a longer-endurance platform` });
    else if (energy.status === "warn") extra.push({ level: "warn", text: `Battery margin thin (${fmtMin(energy.marginMin)} min)` });
    if (geoBad.length && autoReplan) extra.push({ level: "bad", text: "Start, end or a pinned point sits inside a restricted zone — the planner can't route around it" });
    if (terrain.strike) {
      const need = terrain.fix.maxNeeded;
      extra.push({ level: "bad", text: `Terrain impact on ${terrain.strike.from}→${terrain.strike.to}: ridge ${Math.round(terrain.strike.ridge)} m vs flight ${Math.round(terrain.strike.flight)} m AMSL` });
      extra.push(need > drone.maxAlt
        ? { level: "bad", text: `Needs ${need} m above take-off — over the ${drone.maxAlt} m ceiling. Move waypoints around the ridge.` }
        : { level: "info", text: `Fix: raise to ≥ ${need} m above take-off (Terrain tab → Auto-raise) or switch to terrain-follow` });
    } else if (terrainLow) {
      extra.push({ level: "warn", text: `Lowest terrain clearance ${Math.round(terrain.minClear)} m (< ${minClearM} m required)` });
    } else if (terrain.available && terrain.minClear != null) {
      extra.push({ level: "good", text: `Terrain clear — minimum clearance ${Math.round(terrain.minClear)} m` });
    }
    terrain.warnings.forEach((w) => extra.push({ level: "warn", text: w }));
    return [...plan.log, ...extra];
  }, [plan.log, energy, geoBad.length, autoReplan, terrain, terrainLow, minClearM, drone.maxAlt]);

  const checksDone = checks.filter(Boolean).length;

  const readiness = useMemo(() => {
    const blockers = [], warnings = [];
    if (!start || !end) blockers.push("Start / end coordinates invalid");
    if (!payloadOK) blockers.push("Payload exceeds platform limit");
    if (!altOK) blockers.push("Altitude above platform ceiling");
    if (sameSite) blockers.push("Start and end are the same point");
    if (wRisk.rating === "NO-GO") blockers.push("Weather unsafe");
    else if (wRisk.rating === "HIGH") warnings.push("High weather risk");
    if (fit?.status === "bad") blockers.push(`${drone.name} outside its limits`);
    else if (fit?.status === "warn") warnings.push(`${drone.name} marginal in this weather`);
    geoBad.forEach((h) => blockers.push(`Route enters ${h.area.name}`));
    geoWarn.forEach((h) => warnings.push(`Route enters caution zone ${h.area.name}`));
    if (terrain.strike) blockers.push(`Terrain impact ${terrain.strike.from}→${terrain.strike.to} (${Math.round(terrain.strike.ridge)} m ridge)`);
    else if (terrainLow) warnings.push(`Low terrain clearance (${Math.round(terrain.minClear)} m)`);
    if (outOfCoverage) warnings.push(`${outOfCoverage} waypoint${outOfCoverage > 1 ? "s" : ""} outside terrain data`);
    if (energy.status === "bad") blockers.push(`Battery short by ${fmtMin(-energy.marginMin)} min`);
    else if (energy.status === "warn") warnings.push("Thin battery margin");
    if (checksDone < CHECKLIST.length) warnings.push(`${CHECKLIST.length - checksDone} pre-flight checks pending`);
    const score = Math.max(0, Math.min(100, 100 - blockers.length * 30 - warnings.length * 7 - Math.round(wRisk.score * 0.2)));
    const status = blockers.length ? "NO-GO" : warnings.length ? "CAUTION" : "GO";
    return { blockers, warnings, score, status };
  }, [start, end, payloadOK, altOK, sameSite, wRisk, fit, drone.name, geoBad, geoWarn, energy, checksDone, terrain, terrainLow, outOfCoverage]);

  const missionId = useMemo(() => {
    const key = `${missionTypeId}${droneId}${start ? fmtLL(start) : ""}${end ? fmtLL(end) : ""}`;
    return `DMA-${missionDate.replace(/-/g, "")}-${String(Math.floor(hash(key) * 9000 + 1000))}`;
  }, [missionDate, missionTypeId, droneId, start, end]);

  /* ── waypoint editing ── */
  const newPoint = useCallback((p) => ({ uid: uidRef.current++, alt: altitudeM, action: defaultAction(missionTypeId), locked: false, source: "user", ...p }), [altitudeM, missionTypeId]);
  const updatePoint = (uid, patch) => setUserPoints((ps) => ps.map((p) => (p.uid === uid ? { ...p, ...patch } : p)));
  const removePoint = (uid) => setUserPoints((ps) => ps.filter((p) => p.uid !== uid));
  const movePoint = (uid, dir) => setUserPoints((ps) => {
    const i = ps.findIndex((p) => p.uid === uid), j = i + dir;
    if (i < 0 || j < 0 || j >= ps.length) return ps;
    const n = ps.slice(); [n[i], n[j]] = [n[j], n[i]]; return n;
  });
  const addPoint = (ll) => setUserPoints((ps) => [...ps, newPoint({ ...ll, locked: true, source: "user" })]);
  const pinDetour = (w) => { setUserPoints((ps) => [...ps, newPoint({ lat: round6(w.lat), lng: round6(w.lng), alt: w.alt, action: "Waypoint", locked: true, source: "user" })]); notify("Detour pinned as your waypoint"); };

  const addManual = () => {
    const lat = parseFloat(newPt.lat), lng = parseFloat(newPt.lng);
    if (!validLL({ lat, lng })) { notify("Enter a valid lat (−90…90) and lng (−180…180)", "bad"); return; }
    addPoint({ lat, lng });
    setNewPt({ lat: "", lng: "" });
    notify(autoReplan ? "Point added — AI re-planned the route" : "Point added");
  };

  const onMapPick = useCallback((mode, ll) => {
    if (mode === "start") { setStartId("CUSTOM"); setCustomStart(ll); setClickMode(null); setFitNonce((n) => n + 1); notify("Start set from map"); }
    else if (mode === "end") { setEndId("CUSTOM"); setCustomEnd(ll); setClickMode(null); setFitNonce((n) => n + 1); notify("End set from map"); }
    else if (mode === "wp") { setUserPoints((ps) => [...ps, newPoint({ ...ll, locked: true, source: "user" })]); }
  }, [newPoint, notify]);

  /* ── AI generate / re-plan ── */
  const aiGenerate = useCallback(() => {
    if (!start || !end) { notify("Set valid start and end first", "bad"); return; }
    let pts = null, via = "planner";
    try {
      const r = suggestWaypoints({ start, end, altitudeM, missionTypeId, droneId, payloadKg: effPayload });
      if (r?.waypoints?.length) pts = r.waypoints;
    } catch { /* fall back below */ }
    if (!pts) { pts = patternWaypoints(start, end, missionTypeId, altitudeM); via = "built-in pattern"; }
    setUserPoints((ps) => [
      ...ps.filter((p) => p.locked),
      ...pts.map((w) => newPoint({ lat: w.lat, lng: w.lng, alt: w.alt ?? altitudeM, action: w.action || defaultAction(missionTypeId), source: "ai", locked: false })),
    ]);
    setSimFrac(0); setPlaying(false); setTab("analysis");
    notify(`AI generated ${pts.length} waypoints (${via}) — your pinned points kept`);
  }, [start, end, altitudeM, missionTypeId, droneId, effPayload, newPoint, notify]);

  const aiReplanCommit = useCallback(() => {
    const r = optimizeRoute({ start, end, points: userPoints, areas: CRITICAL_AREAS, altitudeM, missionTypeId, terrainOpts });
    setUserPoints(r.waypoints.map((w) => (w.uid != null
      ? userPoints.find((u) => u.uid === w.uid)
      : newPoint({ lat: round6(w.lat), lng: round6(w.lng), alt: w.alt, action: w.action, source: "detour", kind: w.kind, locked: false }))).filter(Boolean));
    notify("AI re-plan applied to your waypoint list");
  }, [start, end, userPoints, altitudeM, missionTypeId, newPoint, notify, terrainOpts]);

  const mainAction = userPoints.length ? aiReplanCommit : aiGenerate;
  const canPlan = !!start && !!end && wRisk.rating !== "NO-GO";

  const swapRoute = () => {
    setStartId(endId); setEndId(startId);
    setCustomStart(customEnd); setCustomEnd(customStart);
    setFitNonce((n) => n + 1);
  };
  const pickHour = (h) => setMissionTime(`${pad(h)}:00`);

  /* simulation */
  const simTotalSec = Math.max(1, energy.requiredMin * 60);
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      setSimFrac((f) => { const nf = f + (0.1 * simSpeed) / simTotalSec; if (nf >= 1) { setPlaying(false); return 1; } return nf; });
    }, 100);
    return () => clearInterval(id);
  }, [playing, simSpeed, simTotalSec]);
  const simActive = simFrac > 0 && path.length > 1;
  const simPos = simActive ? interpolatePath(path, legs, simFrac) : null;
  const simTrail = useMemo(() => {
    if (!simActive || !simPos) return [];
    const pts = path.slice(0, simPos.leg).map((p) => [p.lat, p.lng]);
    pts.push([simPos.lat, simPos.lng]);
    return pts;
  }, [simActive, simPos, path]);
  const simElapsedMin = simFrac * energy.requiredMin;
  const simBatteryPct = Math.max(0, 100 - (simElapsedMin / Math.max(energy.availableMin, 0.001)) * 100);
  const toggleSim = useCallback(() => {
    if (path.length < 2) return;
    if (simFrac >= 1 || crashed) { setSimFrac(0); setCrashed(false); }
    setPlaying((p) => !p);
  }, [path.length, simFrac, crashed]);
  const resetSim = () => { setPlaying(false); setSimFrac(0); setCrashed(false); };

  /* terrain impact during simulation */
  const strikeFrac = terrain.strike && distanceM > 0 ? terrain.strike.d / distanceM : null;
  useEffect(() => {
    if (strikeFrac == null) { if (crashed) setCrashed(false); return; }
    if (!crashed && simFrac > 0 && simFrac >= strikeFrac) {
      setPlaying(false);
      setSimFrac(strikeFrac);
      setCrashed(true);
      notify(`💥 Terrain impact between ${terrain.strike.from} and ${terrain.strike.to}`, "bad");
    } else if (crashed && simFrac < strikeFrac - 1e-6) {
      setCrashed(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [simFrac, strikeFrac]);
  const simProfile = terrain.available && simFrac > 0 ? profileAt(terrain, simFrac * distanceM) : null;

  /* raise altitudes so every leg clears terrain by minClearM */
  const applyTerrainFix = () => {
    const { byUid, defaultNeeded, maxNeeded } = terrain.fix;
    const cap = drone.maxAlt;
    setUserPoints((ps) => ps.map((p) => {
      const need = byUid.get(p.uid);
      return need && need > p.alt ? { ...p, alt: Math.min(need, cap) } : p;
    }));
    if (defaultNeeded > altitudeM) setAltitudeM(Math.min(Math.ceil(defaultNeeded / 10) * 10, cap));
    resetSim();
    notify(maxNeeded > cap ? `Raised to ceiling ${cap} m — ridge still too high, re-route around it` : `Altitudes raised to clear terrain by ${minClearM} m`, maxNeeded > cap ? "warn" : "good");
  };

  /* brief / export / import / saves */
  const brief = useMemo(() => [
    `MISSION BRIEF — ${missionId}`,
    `Status: ${readiness.status} (readiness ${readiness.score}/100)`,
    `Type: ${mission?.name} | Platform: ${drone.name}${drone.isDJI ? " (DJI, integrated sensors)" : ` | Payload ${effPayload.toFixed(1)} kg`} | Alt ${altitudeM} m AGL`,
    `Launch: ${missionWhen.toLocaleString("en-IN")}`,
    `Start: ${start?.name ?? "—"} (${fmtLL(start)})`,
    `End:   ${end?.name ?? "—"} (${fmtLL(end)})`,
    `Route: ${fmtKm(distanceM)} | ${waypoints.filter((w) => w.source !== "detour").length} waypoints + ${waypoints.filter((w) => w.source === "detour").length} AI detours | route risk ${routeRisk}/100`,
    ...waypoints.map((w) => `  ${w.id.padEnd(5)} ${fmtLL(w)}  ${w.alt} m  ${w.action}${w.locked ? "  [pinned]" : ""}`),
    `Weather: ${weather.condition}, ${weather.temp}°C, wind ${weather.wind} kt gust ${weather.gust} kt, vis ${weather.visibility} km, rain ${weather.rain} mm/h — risk ${wRisk.rating} (${wRisk.score})`,
    `Energy: need ${fmtMin(energy.requiredMin)} | available ${fmtMin(energy.availableMin)} | reserve ${fmtMin(energy.reserveMin)} | margin ${fmtMin(energy.marginMin)} min`,
    `Terrain: ${!terrain.available ? "no heightmap" : terrain.strike ? `IMPACT ${terrain.strike.from}→${terrain.strike.to} (ridge ${Math.round(terrain.strike.ridge)} m, flight ${Math.round(terrain.strike.flight)} m AMSL)` : `clear, min clearance ${terrain.minClear != null ? Math.round(terrain.minClear) + " m" : "—"}`} | altitude ref: ${altRef === "takeoff" ? "above take-off" : "terrain-follow AGL"} | launch elev ${terrain.launchElev != null ? Math.round(terrain.launchElev) + " m" : "—"}`,
    `Geofence: ${geoHits.length ? geoHits.map((h) => `${h.area.name} (${h.severity === "near" ? `clear by ${fmtKm(h.clearanceM)}` : "CONFLICT"})`).join("; ") : "No conflicts"}`,
    `AI planner: ${aiLog.map((l) => l.text).join(" | ")}`,
    `Pre-flight: ${checksDone}/${CHECKLIST.length} complete`,
    ...(readiness.blockers.length ? ["BLOCKERS:", ...readiness.blockers.map((b) => `  - ${b}`)] : []),
    ...(readiness.warnings.length ? ["CAUTIONS:", ...readiness.warnings.map((w) => `  - ${w}`)] : []),
    `Best weather window: ${bestWindow ? `${pad(bestWindow.hour)}:00 (risk ${bestWindow.risk.score})` : "—"}`,
  ].join("\n"), [missionId, readiness, mission, drone, effPayload, altitudeM, missionWhen, start, end, distanceM, waypoints, routeRisk, weather, wRisk, energy, geoHits, aiLog, checksDone, bestWindow, terrain, altRef]);

  const snapshot = () => ({
    app: "drone-mission-assist", version: 3, missionId, savedAt: new Date().toISOString(),
    params: { missionTypeId, droneId, payloadKg, altitudeM, startId, endId, customStart, customEnd, missionDate, missionTime, autoReplan, altRef, minClearM },
    userPoints, checks,
    plan: { waypoints: waypoints.map(({ id, lat, lng, alt, action, source, locked }) => ({ id, lat, lng, alt, action, source, locked })) },
    readiness: { status: readiness.status, score: readiness.score },
  });
  const restore = (data) => {
    if (!data?.params) throw new Error("Not a mission file");
    const p = data.params;
    setMissionTypeId(p.missionTypeId); setDroneId(p.droneId);
    setPayloadKg(Number(p.payloadKg) || 0); setAltitudeM(Number(p.altitudeM) || 400);
    setStartId(p.startId); setEndId(p.endId);
    if (validLL(p.customStart)) setCustomStart(p.customStart);
    if (validLL(p.customEnd)) setCustomEnd(p.customEnd);
    setMissionDate(p.missionDate); setMissionTime(p.missionTime);
    if (typeof p.autoReplan === "boolean") setAutoReplan(p.autoReplan);
    if (p.altRef === "takeoff" || p.altRef === "terrain") setAltRef(p.altRef);
    if (Number.isFinite(p.minClearM)) setMinClearM(p.minClearM);
    if (Array.isArray(data.checks) && data.checks.length === CHECKLIST.length) setChecks(data.checks.map(Boolean));
    const src = Array.isArray(data.userPoints) ? data.userPoints : (data.plan?.waypoints || []).map((w) => ({ ...w, source: "ai", locked: false }));
    setUserPoints(src.filter(validLL).map((w) => ({ uid: uidRef.current++, lat: w.lat, lng: w.lng, alt: w.alt ?? 400, action: w.action || "Waypoint", locked: !!w.locked, source: w.source || "user" })));
    setFitNonce((n) => n + 1);
    resetSim();
  };
  const persist = (list) => { setSaved(list); try { localStorage.setItem(SAVE_KEY, JSON.stringify(list)); } catch { notify("Browser storage unavailable", "warn"); } };
  const saveMission = () => { const s = snapshot(); persist([s, ...saved.filter((x) => x.missionId !== s.missionId)].slice(0, 20)); notify(`Saved ${s.missionId}`); };
  const importFile = (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { try { restore(JSON.parse(reader.result)); notify("Mission imported"); } catch (err) { notify(`Import failed: ${err.message}`, "bad"); } };
    reader.readAsText(f); e.target.value = "";
  };
  const copyBrief = async () => {
    try { await navigator.clipboard.writeText(brief); notify("Brief copied to clipboard"); }
    catch { download(`${missionId}-brief.txt`, brief, "text/plain"); notify("Brief downloaded"); }
  };

  /* keyboard shortcuts */
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") { if (djiModal) setDjiModal(null); else if (clickMode) setClickMode(null); else setMapExpanded(false); return; }
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "g" || e.key === "G") { e.preventDefault(); if (canPlan) mainAction(); }
      else if (e.key === " ") { e.preventDefault(); toggleSim(); }
      else if (e.key === "r" || e.key === "R") resetSim();
      else if (e.key === "s" || e.key === "S") { e.preventDefault(); saveMission(); }
      else if (e.key === "w" || e.key === "W") setClickMode((m) => (m === "wp" ? null : "wp"));
      else if (e.key === "f" || e.key === "F") setMapExpanded((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const toneColor = (t) => STATUS_COLOR[t] || "#22c55e";
  const fitKey = `${start ? fmtLL(start) : ""}|${end ? fmtLL(end) : ""}|${fitNonce}`;
  const routeIndex = useMemo(() => new Map(waypoints.filter((w) => w.uid != null).map((w) => [w.uid, w.id])), [waypoints]);
  const detours = waypoints.filter((w) => w.source === "detour" && w.uid == null);
  const pickHint = clickMode === "start" ? "Click the map to set START" : clickMode === "end" ? "Click the map to set END" : clickMode === "wp" ? "Click the map to add waypoints · Esc to stop" : null;

  return (
    <div className="h-[calc(100vh-120px)] p-4 max-w-[1600px] mx-auto flex flex-col gap-3">
      <GlobalStyles />
      <HudBar missionId={missionId} clock={clock} readiness={readiness} mission={mission} drone={drone} />

      <div className="grid lg:grid-cols-12 gap-4 flex-1 min-h-0">
        {/* ───────── LEFT — PLANNING PANEL ───────── */}
        <aside className="lg:col-span-4 h-full overflow-y-auto dma-scroll pr-1 space-y-3 dma-noprint">
          <StepCard n="1" title="Mission Type">
            <div className="grid grid-cols-2 gap-2">
              {MISSION_TYPES.map((m) => (
                <button key={m.id} onClick={() => setMissionTypeId(m.id)}
                  className={`rounded-lg p-2.5 text-left border transition ${missionTypeId === m.id ? "border-accent bg-accent/10 shadow-[0_0_12px_rgba(34,197,94,.25)]" : "border-white/10 bg-panelLight hover:border-accent/40"}`}>
                  <div className="flex items-center gap-2"><span style={{ color: m.color }} className="text-base">{m.icon}</span><span className="text-[11px] font-bold text-white">{m.name}</span></div>
                  <div className="text-[10px] text-slate-400 mt-1 leading-tight">{m.desc}</div>
                </button>
              ))}
            </div>
          </StepCard>

          <StepCard n="2" title="Drone / Platform" right={drone.isDJI ? <Pill color="#38bdf8">DJI</Pill> : null}>
            <select value={droneId} onChange={(e) => setDroneId(e.target.value)}
              className="w-full bg-panelLight text-sm rounded-lg p-2.5 border border-white/10 mb-3 text-white font-semibold">
              <optgroup label="Mission platforms">
                {platforms.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </optgroup>
              <optgroup label="DJI surveillance drones">
                {DJI_PLATFORMS.map((p) => {
                  const f = djiFit(p.dji, weather).status;
                  return <option key={p.id} value={p.id}>{p.dji.icon} {p.name} · {p.dji.maxFlightTime} {f === "good" ? "✓" : f === "warn" ? "▲" : "✕"}</option>;
                })}
              </optgroup>
            </select>

            {drone.isDJI ? (
              <div className="space-y-2 mb-3">
                <FitCard fit={fit} compact />
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-500">Integrated sensors — no external payload</span>
                  <button onClick={() => setDjiModal(drone.dji)} className="px-2 py-0.5 rounded bg-accent/20 text-accent border border-accent/30 font-bold">View full specs</button>
                </div>
              </div>
            ) : (
              <div className="mb-3">
                <div className="flex justify-between text-[10px] uppercase text-slate-500 mb-1">
                  <span>Payload (kg)</span>
                  <span className={`font-mono ${payloadOK ? "text-good" : "text-bad"}`}>{payloadKg.toFixed(1)} / {drone.payload} kg</span>
                </div>
                <input type="range" min={0} max={drone.payload} step={0.1} value={Math.min(payloadKg, drone.payload)}
                  onChange={(e) => setPayloadKg(parseFloat(e.target.value))} className="w-full" />
              </div>
            )}

            <div className="grid grid-cols-3 gap-2 text-[10px]">
              <div className="bg-panelLight rounded p-2 border border-white/5"><div className="text-slate-500">Endurance*</div><div className="text-accent font-bold font-mono">{energy.availableMin.toFixed(0)} min</div></div>
              <div className="bg-panelLight rounded p-2 border border-white/5"><div className="text-slate-500">Range</div><div className="text-accent font-bold font-mono">{(drone.range_sea * energy.payloadFactor).toFixed(0)} km</div></div>
              <div className="bg-panelLight rounded p-2 border border-white/5"><div className="text-slate-500">Ground spd</div><div className="text-accent font-bold font-mono">{energy.groundKmh.toFixed(0)} km/h</div></div>
            </div>
            <div className="text-[9px] text-slate-500 mt-1.5">
              *Corrected for {drone.isDJI ? "" : `payload ×${energy.payloadFactor.toFixed(2)}, `}temperature ×{energy.tempFactor.toFixed(2)}, wind ×{energy.windFactor.toFixed(2)}
              {drone.isDJI && ` · planning cruise ${DJI_CRUISE_MS} m/s`}
            </div>
          </StepCard>

          <StepCard n="3" title="Altitude" right={<span className={`text-[10px] font-mono ${altOK ? "text-good" : "text-bad"}`}>{altitudeM} / {drone.maxAlt} m</span>}>
            <input type="range" min={Math.min(50, drone.maxAlt)} max={drone.maxAlt} step={10} value={altitudeM}
              onChange={(e) => setAltitudeM(parseInt(e.target.value, 10))} className="w-full" />
            <div className="text-[9px] text-slate-500 mt-1">Default altitude for new waypoints · climb + descent ≈ {fmtMin(energy.climbMin)} min of battery</div>
          </StepCard>

          <StepCard n="4" title="Mission Date & Time">
            <div className="grid grid-cols-2 gap-2">
              <div><div className="text-[10px] uppercase text-slate-500 mb-1">Date</div>
                <input type="date" value={missionDate} onChange={(e) => setMissionDate(e.target.value)} className="w-full bg-panelLight text-sm rounded-lg p-2 border border-white/10 text-white font-mono" /></div>
              <div><div className="text-[10px] uppercase text-slate-500 mb-1">Time</div>
                <input type="time" value={missionTime} onChange={(e) => setMissionTime(e.target.value)} className="w-full bg-panelLight text-sm rounded-lg p-2 border border-white/10 text-white font-mono" /></div>
            </div>
            <div className="flex items-center justify-between mt-2 gap-2">
              <div className="text-[10px] text-slate-500 font-mono truncate">{missionWhen.toLocaleString("en-IN", { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</div>
              {bestWindow && bestWindow.hour !== missionWhen.getHours() && bestWindow.risk.score < wRisk.score && (
                <button onClick={() => pickHour(bestWindow.hour)} className="text-[10px] text-good hover:underline flex-shrink-0">★ Use {pad(bestWindow.hour)}:00 (safer)</button>
              )}
            </div>
          </StepCard>

          <StepCard n="5" title="Weather" tone={ratingColor} right={<Pill color={ratingColor}>{wRisk.rating}</Pill>}>
            <div className="grid grid-cols-3 gap-1.5 text-[10px] mb-3">
              <WeatherCell label="Temp" value={`${weather.temp}°C`} />
              <WeatherCell label="Wind" value={`${weather.wind} kt`} />
              <WeatherCell label="Gust" value={`${weather.gust} kt`} />
              <WeatherCell label="Rain" value={`${weather.rain} mm`} />
              <WeatherCell label="Vis" value={`${weather.visibility} km`} />
              <WeatherCell label="Cloud" value={`${weather.cloud}%`} />
            </div>
            <div className="mb-2"><Bar frac={wRisk.score / 100} color={ratingColor} /></div>
            <div className="space-y-1">
              {wRisk.reasons.map((r, i) => (
                <div key={i} className="text-[10px] flex items-start gap-1.5">
                  <span className={`mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0 ${r.level === "good" ? "bg-good" : r.level === "warn" ? "bg-warn" : "bg-bad"}`} />
                  <span className="text-slate-300">{r.text}</span>
                </div>
              ))}
            </div>
            <div className="text-[9px] text-slate-600 mt-2">{weather.source}</div>
          </StepCard>

          <StepCard n="6" title="Route — Start & End" right={
            <button onClick={swapRoute} className="text-[10px] px-2 py-0.5 rounded border border-white/10 text-slate-300 hover:text-white hover:border-accent/50" title="Swap start and end">⇅ Swap</button>
          }>
            <PointPicker label="Start" color="#22c55e" siteId={startId} onSite={(v) => { setStartId(v); setFitNonce((n) => n + 1); }}
              custom={customStart} onCustom={setCustomStart} picking={clickMode === "start"} onPick={() => setClickMode((m) => (m === "start" ? null : "start"))} />
            <PointPicker label="End" color="#38bdf8" siteId={endId} onSite={(v) => { setEndId(v); setFitNonce((n) => n + 1); }}
              custom={customEnd} onCustom={setCustomEnd} picking={clickMode === "end"} onPick={() => setClickMode((m) => (m === "end" ? null : "end"))} />
            <div className="flex justify-between text-[10px] font-mono">
              <span className="text-slate-500">Route distance</span><span className="text-white">{fmtKm(distanceM)}</span>
            </div>
            <div className="text-[9px] text-slate-500 mt-1">Tip: drag the S / E markers on the map to fine-tune — they switch to custom coordinates.</div>
            {sameSite && <div className="text-[10px] text-bad mt-1">Start and end are the same point — add waypoints for a loop mission.</div>}
          </StepCard>

          <StepCard n="7" title="Waypoints & AI Planner" right={<span className="text-[10px] font-mono text-slate-400">{userPoints.length} yours · {detours.length} AI detours</span>}>
            <div className="grid grid-cols-3 gap-1.5 mb-2">
              <ActionBtn onClick={aiGenerate} disabled={!canPlan} title="Generate mission waypoints with the AI planner">◈ AI Generate</ActionBtn>
              <ActionBtn active={clickMode === "wp"} onClick={() => setClickMode((m) => (m === "wp" ? null : "wp"))} title="Click the map to add points [W]">⌖ {clickMode === "wp" ? "Adding…" : "Add on map"}</ActionBtn>
              <ActionBtn onClick={() => { setUserPoints([]); resetSim(); }} disabled={!userPoints.length}>✕ Clear all</ActionBtn>
            </div>

            <div className="flex gap-1.5 items-end mb-2">
              <div className="flex-1"><div className="text-[9px] text-slate-500 mb-0.5">LAT</div>
                <input value={newPt.lat} onChange={(e) => setNewPt((p) => ({ ...p, lat: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && addManual()} inputMode="decimal" placeholder="32.7266"
                  className="w-full bg-panelLight rounded-md px-2 py-1.5 border border-white/10 text-white font-mono text-[11px]" /></div>
              <div className="flex-1"><div className="text-[9px] text-slate-500 mb-0.5">LNG</div>
                <input value={newPt.lng} onChange={(e) => setNewPt((p) => ({ ...p, lng: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && addManual()} inputMode="decimal" placeholder="74.8570"
                  className="w-full bg-panelLight rounded-md px-2 py-1.5 border border-white/10 text-white font-mono text-[11px]" /></div>
              <button onClick={addManual} className="px-3 py-1.5 rounded-md bg-good/20 text-good border border-good/40 text-[11px] font-black">+ Add</button>
            </div>

            <label className="flex items-center justify-between text-[10px] bg-panelLight rounded-lg px-2.5 py-2 border border-sky-400/20 mb-2 cursor-pointer">
              <span className="text-slate-300"><b className="text-sky-300">AI auto re-plan</b> — re-optimise order & detours whenever you change points</span>
              <input type="checkbox" checked={autoReplan} onChange={(e) => setAutoReplan(e.target.checked)} />
            </label>
            <label className={`flex items-center justify-between text-[10px] bg-panelLight rounded-lg px-2.5 py-2 border border-amber-400/20 mb-2 ${terrainInfo.heightmap && altRef === "takeoff" ? "cursor-pointer" : "opacity-50"}`}
              title={!terrainInfo.heightmap ? "Needs the terrain heightmap" : altRef !== "takeoff" ? "Not needed in terrain-follow mode" : ""}>
              <span className="text-slate-300"><b className="text-amber-300">⛰ Terrain bypass</b> — AI routes around ridges higher than cruise altitude</span>
              <input type="checkbox" checked={terrainBypass} disabled={!terrainInfo.heightmap || altRef !== "takeoff"} onChange={(e) => setTerrainBypass(e.target.checked)} />
            </label>

            {userPoints.length === 0 && (
              <div className="text-[10px] text-slate-500 text-center py-2">No waypoints yet — use AI Generate, type a lat/lng, or click the map.</div>
            )}
            <div className="space-y-1.5">
              {userPoints.map((p, i) => (
                <div key={p.uid} className={`rounded-lg border p-2 ${p.locked ? "border-good/40 bg-good/5" : p.source === "detour" ? "border-warn/30 bg-warn/5" : "border-white/10 bg-panelLight"}`}>
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <span className="text-[10px] font-black font-mono text-white w-10">{routeIndex.get(p.uid) || "—"}</span>
                    <span className="text-[8px] px-1.5 py-0.5 rounded font-bold" style={{ color: p.locked ? "#22c55e" : p.source === "detour" ? "#f59e0b" : "#94a3b8", border: "1px solid currentColor" }}>
                      {p.locked ? "PINNED" : p.source === "detour" ? "DETOUR" : "AI"}
                    </span>
                    <div className="flex-1" />
                    {!autoReplan && <>
                      <button onClick={() => movePoint(p.uid, -1)} disabled={i === 0} className="text-slate-500 hover:text-white disabled:opacity-30 text-[11px] px-1" aria-label="Move up">▲</button>
                      <button onClick={() => movePoint(p.uid, 1)} disabled={i === userPoints.length - 1} className="text-slate-500 hover:text-white disabled:opacity-30 text-[11px] px-1" aria-label="Move down">▼</button>
                    </>}
                    <button onClick={() => updatePoint(p.uid, { locked: !p.locked })} title={p.locked ? "Unpin (AI may drop it if unsafe)" : "Pin as must-visit"}
                      className={`text-[11px] px-1 ${p.locked ? "text-good" : "text-slate-500 hover:text-white"}`}>📌</button>
                    <button onClick={() => removePoint(p.uid)} className="text-slate-500 hover:text-bad text-[11px] px-1" aria-label="Delete point">✕</button>
                  </div>
                  <div className="grid grid-cols-[1fr_1fr_58px] gap-1.5">
                    <NumIn value={p.lat} min={-90} max={90} onChange={(lat) => updatePoint(p.uid, { lat })} ariaLabel="Latitude" />
                    <NumIn value={p.lng} min={-180} max={180} onChange={(lng) => updatePoint(p.uid, { lng })} ariaLabel="Longitude" />
                    <NumIn value={p.alt} min={0} max={drone.maxAlt} onChange={(alt) => updatePoint(p.uid, { alt: Math.round(alt) })} ariaLabel="Altitude m" />
                  </div>
                  <select value={p.action} onChange={(e) => updatePoint(p.uid, { action: e.target.value })}
                    className="mt-1.5 w-full bg-black/20 text-[10px] rounded-md px-1.5 py-1 border border-white/10 text-slate-200">
                    {[...new Set([...ACTIONS, p.action])].map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </div>
              ))}
            </div>

            {detours.length > 0 && (
              <div className="mt-2 space-y-1">
                <div className="text-[9px] uppercase text-warn tracking-wider">AI detours (auto)</div>
                {detours.map((d) => (
                  <div key={d.id} className="flex items-center gap-2 text-[10px] bg-warn/5 border border-warn/25 rounded-md px-2 py-1">
                    <span className="font-mono text-warn w-9">{d.id}</span>
                    <span className="text-slate-300 flex-1 truncate">{d.action}</span>
                    <button onClick={() => pinDetour(d)} className="text-slate-400 hover:text-good" title="Pin as your own waypoint">📌</button>
                  </div>
                ))}
              </div>
            )}

            <div className="mt-2 rounded-lg bg-black/25 border border-sky-400/20 p-2">
              <div className="text-[9px] uppercase tracking-wider text-sky-300 font-black mb-1">◈ AI planner log</div>
              {terrain.strike && altRef === "takeoff" && (
                <button onClick={applyTerrainFix} className="w-full mb-1.5 text-[10px] font-black px-2 py-1.5 rounded-md bg-red-500/15 border border-red-500/50 text-red-300 hover:bg-red-500/25">
                  ⛰ Terrain impact — auto-raise altitudes to clear by {minClearM} m
                </button>
              )}
              {aiLog.map((l, i) => (
                <div key={i} className="text-[10px] flex items-start gap-1.5 py-0.5">
                  <span className="mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: STATUS_COLOR[l.level] }} />
                  <span className="text-slate-300">{l.text}</span>
                </div>
              ))}
            </div>
          </StepCard>

          <StepCard n="8" title="Pre-flight Checklist" tone={checksDone === CHECKLIST.length ? "#22c55e" : undefined} right={<span className="text-[10px] font-mono text-slate-400">{checksDone}/{CHECKLIST.length}</span>}>
            <div className="mb-2"><Bar frac={checksDone / CHECKLIST.length} color={checksDone === CHECKLIST.length ? "#22c55e" : "#f59e0b"} /></div>
            <div className="space-y-1">
              {CHECKLIST.map((item, i) => (
                <label key={item} className="flex items-center gap-2 text-[11px] cursor-pointer select-none py-0.5 group">
                  <input type="checkbox" checked={checks[i]} onChange={() => setChecks((c) => c.map((v, j) => (j === i ? !v : v)))} className="accent-green-500" />
                  <span className={checks[i] ? "text-slate-500 line-through" : "text-slate-200 group-hover:text-white"}>{item}</span>
                </label>
              ))}
            </div>
            <div className="flex gap-2 mt-2">
              <button onClick={() => setChecks(CHECKLIST.map(() => true))} className="text-[10px] text-accent hover:underline">Mark all</button>
              <button onClick={() => setChecks(CHECKLIST.map(() => false))} className="text-[10px] text-slate-500 hover:underline">Clear</button>
            </div>
          </StepCard>

          <div className="sticky bottom-0 pt-1 pb-1 bg-gradient-to-t from-black/60 to-transparent">
            <button onClick={mainAction} disabled={!canPlan}
              className="w-full py-3 rounded-xl bg-good text-slatebase font-black text-sm disabled:opacity-40 disabled:cursor-not-allowed hover:bg-good/90 transition shadow-lg shadow-good/30">
              {wRisk.rating === "NO-GO" ? "⚠ No-Go — Weather Unsafe" : !start || !end ? "Set valid start & end" : userPoints.length ? "◈ AI Re-plan & Apply  [G]" : "◈ AI Generate Waypoints  [G]"}
            </button>
          </div>
        </aside>

        {/* ───────── RIGHT — MAP + ANALYSIS ───────── */}
        <section className="lg:col-span-8 h-full flex flex-col gap-3 min-h-0">
          {mapExpanded && <div className="fixed inset-0 z-[940] bg-black/75 backdrop-blur-sm dma-noprint" onClick={() => setMapExpanded(false)} />}
          {mapExpanded && <div className="flex-1 min-h-0 glass rounded-xl grid place-items-center text-[11px] text-slate-500 border border-dashed border-white/10">Map is open in the expanded view · Esc to return</div>}
          <div className={mapExpanded
            ? "fixed inset-3 md:inset-6 z-[950] glass rounded-2xl p-3 flex flex-col border border-accent/30 shadow-[0_0_60px_rgba(34,197,94,.15)]"
            : "glass rounded-xl p-3 flex-1 flex flex-col min-h-0"}
            style={mapExpanded ? { background: "rgba(4,13,8,0.97)" } : undefined}>
            <div className="flex items-center justify-between mb-2 flex-shrink-0 gap-2 flex-wrap">
              <h3 className="text-[12px] font-black text-good uppercase tracking-wider flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-good dma-blink" /> {view === "3d" ? "3D Terrain Fly-through" : "Live Route Map"}
                {autoReplan && <Pill color="#38bdf8">AI AUTO-PLAN</Pill>}
                {terrain.strike && <Pill color="#ef4444" blink>TERRAIN IMPACT</Pill>}
              </h3>
              <div className="flex items-center gap-2 text-[10px] dma-noprint">
                <div className="flex rounded-lg border border-white/10 overflow-hidden">
                  {[["2d", "◫ 2D Map"], ["3d", "⛰ 3D Terrain"]].map(([v, l]) => (
                    <button key={v} onClick={() => setView(v)}
                      className={`px-2.5 py-1 font-bold transition ${view === v ? "bg-accent text-slatebase" : "text-slate-300 hover:bg-white/5"}`}>{l}</button>
                  ))}
                </div>
                {view === "2d" && <>
                  <label className="flex items-center gap-1 text-slate-400 cursor-pointer"><input type="checkbox" checked={showZones} onChange={(e) => setShowZones(e.target.checked)} /> Zones</label>
                  <label className="flex items-center gap-1 text-slate-400 cursor-pointer"><input type="checkbox" checked={showRange} onChange={(e) => setShowRange(e.target.checked)} /> Range ring</label>
                </>}
                <span className="text-slate-500 font-mono hidden xl:inline">{CRITICAL_AREAS.length} zones · {weather.condition}</span>
                {mapExpanded && terrain.available && path.length > 1 && (
                  <button onClick={() => setShowStrip((v) => !v)} className={`px-2 py-1 rounded-lg border font-bold ${showStrip ? "border-accent/50 text-accent bg-accent/10" : "border-white/10 text-slate-300"}`}>⛰ Profile</button>
                )}
                <button onClick={() => setMapExpanded((v) => !v)} title={mapExpanded ? "Close expanded view [Esc]" : "Expand map [F]"}
                  className="px-2.5 py-1 rounded-lg border border-white/15 text-slate-200 hover:text-white hover:border-accent/60 hover:bg-accent/10 font-bold transition">
                  {mapExpanded ? "✕ Close" : "⛶ Expand"}
                </button>
              </div>
            </div>
            <div className={`flex-1 min-h-0 relative rounded-xl overflow-hidden ${view === "2d" ? "dma-scanline" : ""} ${clickMode && view === "2d" ? "dma-picking" : ""}`}>
              {view === "3d" ? (
                <Suspense fallback={<div className="h-full grid place-items-center text-[12px] text-slate-400">Loading 3D engine…</div>}>
                  <div className="absolute inset-0">
                  <MissionTerrain3D path={path} analysis={terrain} simFrac={simFrac} playing={playing} crashed={crashed} altitudeM={altitudeM}
                    onMovePoint={(uid, ll) => updatePoint(uid, ll)}
                    onMoveStart={(ll) => { setStartId("CUSTOM"); setCustomStart(ll); }}
                    onMoveEnd={(ll) => { setEndId("CUSTOM"); setCustomEnd(ll); }}
                    onAddPoint={(ll) => addPoint(ll)} />
                  </div>
                </Suspense>
              ) : (
              <MissionMap path={path} waypoints={waypoints} geoHits={geoHits} weather={weather} rangeRing={energy.roundTripRadiusM}
                start={start} end={end} simPos={simPos} simTrail={simTrail} showZones={showZones} showRange={showRange}
                clickMode={clickMode} onMapPick={onMapPick} fitKey={fitKey} expanded={mapExpanded}
                coverage={terrainInfo.ready ? terrainInfo.bounds : null} terrain={terrain}
                onMoveStart={(ll) => { setStartId("CUSTOM"); setCustomStart(ll); }}
                onMoveEnd={(ll) => { setEndId("CUSTOM"); setCustomEnd(ll); }}
                onMovePoint={(uid, ll) => updatePoint(uid, ll)} />
              )}

              {/* Map edit toolbar */}
              {view === "2d" && <div className="absolute top-3 left-14 z-[500] glass rounded-lg p-1 border border-white/10 flex items-center gap-1 dma-noprint">
                {[["start", "S Start", "#22c55e"], ["end", "E End", "#38bdf8"], ["wp", "+ Waypoint", "#4ade80"]].map(([m, label, c]) => (
                  <button key={m} onClick={() => setClickMode((cur) => (cur === m ? null : m))}
                    className="text-[10px] font-bold px-2 py-1 rounded-md border transition"
                    style={clickMode === m ? { background: `${c}30`, borderColor: c, color: c } : { borderColor: "transparent", color: "#cbd5e1" }}>
                    {label}
                  </button>
                ))}
                <span className="w-px h-4 bg-white/10" />
                <button onClick={() => setFitNonce((n) => n + 1)} className="text-[10px] font-bold px-2 py-1 rounded-md text-slate-300 hover:text-white" title="Fit route in view">⤢ Fit</button>
              </div>}
              {pickHint && view === "2d" && (
                <div className="absolute top-14 left-1/2 -translate-x-1/2 z-[500] text-[11px] font-bold px-3 py-1.5 rounded-full bg-sky-500/20 border border-sky-400/50 text-sky-200 dma-blink pointer-events-none">
                  {pickHint}
                </div>
              )}

              {/* Telemetry HUD */}
              <div className="absolute top-3 right-3 z-[500] glass rounded-lg px-3 py-2 border border-sky-400/30 font-mono text-[10px] w-[190px] pointer-events-none">
                <div className={`font-black tracking-widest text-[9px] mb-1 ${crashed ? "text-red-400 dma-blink" : "text-sky-400"}`}>
                  TELEMETRY {crashed ? "💥 IMPACT" : simActive ? (playing ? "● LIVE SIM" : "❚❚ PAUSED") : "· STANDBY"}
                </div>
                <HudRow k="ALT" v={`${simPos ? simPos.alt : 0} m ${altRef === "takeoff" ? "rel" : "AGL"}`} />
                {terrain.available && <>
                  <HudRow k="AMSL" v={simProfile?.flight != null ? `${Math.round(simProfile.flight)} m` : "—"} />
                  <HudRow k="CLR" v={simProfile?.clear != null ? `${Math.round(simProfile.clear)} m` : "—"}
                    c={simProfile?.clear == null ? undefined : simProfile.clear < 0 ? "#ef4444" : simProfile.clear < minClearM ? "#f59e0b" : undefined} />
                </>}
                <HudRow k="GS" v={`${energy.groundKmh.toFixed(0)} km/h`} />
                <HudRow k="DIST" v={`${fmtKm(simFrac * distanceM)} / ${fmtKm(distanceM)}`} />
                <HudRow k="T+" v={`${fmtMin(simElapsedMin)}  ETA ${fmtMin(energy.requiredMin - simElapsedMin)}`} />
                <HudRow k="NEXT" v={simPos?.nextId ?? "—"} />
                <div className="flex justify-between mt-1"><span className="text-slate-500">BATT</span><span style={{ color: simBatteryPct < 25 ? "#ef4444" : simBatteryPct < 40 ? "#f59e0b" : "#22c55e" }}>{simBatteryPct.toFixed(0)}%</span></div>
                <Bar frac={simBatteryPct / 100} color={simBatteryPct < 25 ? "#ef4444" : simBatteryPct < 40 ? "#f59e0b" : "#22c55e"} />
              </div>

              {/* Simulation controls */}
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-[500] glass rounded-full px-3 py-1.5 border border-white/10 flex items-center gap-2 dma-noprint">
                <button onClick={toggleSim} disabled={path.length < 2} className="w-8 h-8 rounded-full bg-sky-500/20 border border-sky-400/50 text-sky-300 hover:bg-sky-500/30 disabled:opacity-40" title="Play / pause [Space]">{playing ? "❚❚" : "▶"}</button>
                <button onClick={resetSim} className="w-7 h-7 rounded-full border border-white/10 text-slate-400 hover:text-white text-xs" title="Reset [R]">↺</button>
                <input type="range" min={0} max={1} step={0.001} value={simFrac} onChange={(e) => { setPlaying(false); setSimFrac(parseFloat(e.target.value)); }} className="w-40" aria-label="Simulation position" />
                <select value={simSpeed} onChange={(e) => setSimSpeed(Number(e.target.value))} className="bg-transparent text-[10px] text-slate-300 font-mono border border-white/10 rounded px-1 py-0.5">
                  {[30, 60, 120, 300, 600].map((s) => <option key={s} value={s} className="bg-slate-900">{s}×</option>)}
                </select>
              </div>
            </div>

            {/* Expanded view: mission strip with terrain profile + key numbers */}
            {mapExpanded && showStrip && (
              <div className="mt-3 flex-shrink-0 grid md:grid-cols-[1fr_260px] gap-3 dma-noprint">
                <div className="h-[130px] bg-black/30 rounded-lg border border-white/5 p-1">
                  {terrain.available && path.length > 1
                    ? <TerrainProfile analysis={terrain} simD={simFrac * distanceM} crashed={crashed} />
                    : <Empty text="Terrain profile needs the heightmap and a route." />}
                </div>
                <div className="grid grid-cols-2 gap-1.5 content-start">
                  <Summary label="Readiness" value={readiness.status} color={READY_COLOR[readiness.status]} sub={`${readiness.score}/100`} />
                  <Summary label="Distance" value={fmtKm(distanceM)} color="#22c55e" sub={`${waypoints.length} waypoints`} />
                  <Summary label="Flight time" value={fmtMin(energy.requiredMin)} color={toneColor(energy.status)} sub={`of ${fmtMin(energy.availableMin)}`} />
                  <Summary label="Min clearance" value={terrain.minClear != null ? `${Math.round(terrain.minClear)} m` : "—"}
                    color={terrain.strike ? "#ef4444" : terrainLow ? "#f59e0b" : "#22c55e"} sub={terrain.strike ? "terrain impact" : "terrain"} />
                </div>
              </div>
            )}
          </div>

          {/* Bottom tabbed panel */}
          <div className="glass rounded-xl flex-shrink-0 h-[250px] flex flex-col min-h-0">
            <div className="flex items-center gap-1 px-3 pt-2 border-b border-white/5 flex-shrink-0 dma-noprint">
              {[["analysis", "◈ Analysis"], ["terrain", `⛰ Terrain${terrain.strike ? " ⚠" : ""}`], ["waypoints", `⌖ Flight Plan (${path.length})`], ["timeline", "☁ 24h Weather"], ["brief", "▤ Brief & Export"]].map(([id, label]) => (
                <button key={id} onClick={() => setTab(id)}
                  className={`text-[11px] font-bold px-3 py-1.5 rounded-t-lg border-b-2 transition ${tab === id ? "text-accent border-accent bg-accent/5" : "text-slate-400 border-transparent hover:text-white"}`}>{label}</button>
              ))}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto dma-scroll p-3">
              {tab === "analysis" && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                    <Summary label="Waypoints" value={waypoints.length || "—"} color="#22c55e" sub={`${detours.length} AI detours`} />
                    <Summary label="Route Risk" value={`${routeRisk}/100`} color={routeRiskColor} sub="zones · energy · weather" />
                    <Summary label="Weather" value={`${wRisk.score}`} color={ratingColor} sub={wRisk.rating} />
                    <Summary label="Distance" value={fmtKm(distanceM)} color="#22c55e" sub={plan.savedM > 50 ? `AI saved ${fmtKm(plan.savedM)}` : `${path.length} points`} />
                    <Summary label="Flight Time" value={fmtMin(energy.requiredMin)} color={toneColor(energy.status)} sub={`of ${fmtMin(energy.availableMin)} available`} />
                  </div>
                  <div className="grid md:grid-cols-2 gap-3">
                    <div className="bg-panelLight/60 rounded-lg p-3 border border-white/5">
                      <div className="flex items-center justify-between mb-2">
                        <div className="text-[10px] font-black text-accent uppercase tracking-wider">🔋 Energy Budget</div>
                        <Pill color={toneColor(energy.status)}>{energy.status === "good" ? "SUFFICIENT" : energy.status === "warn" ? "TIGHT" : "INSUFFICIENT"}</Pill>
                      </div>
                      <div className="h-3 rounded bg-white/5 overflow-hidden flex mb-2 border border-white/5">
                        <div title="Transit" style={{ width: `${(energy.transitMin / energy.availableMin) * 100}%`, background: "#22c55e" }} />
                        <div title="Climb/descent" style={{ width: `${(energy.climbMin / energy.availableMin) * 100}%`, background: "#38bdf8" }} />
                        <div title="Tasks" style={{ width: `${(energy.taskMin / energy.availableMin) * 100}%`, background: "#a855f7" }} />
                        <div className="ml-auto" title="Reserve" style={{ width: "20%", background: "repeating-linear-gradient(45deg,#ef444455 0 4px,transparent 4px 8px)" }} />
                      </div>
                      <div className="grid grid-cols-2 gap-x-4 text-[10px] font-mono">
                        <HudRow k="● Transit" v={`${fmtMin(energy.transitMin)} min`} c="#22c55e" />
                        <HudRow k="● Climb/desc" v={`${fmtMin(energy.climbMin)} min`} c="#38bdf8" />
                        <HudRow k="● Tasks" v={`${fmtMin(energy.taskMin)} min`} c="#a855f7" />
                        <HudRow k="▨ Reserve 20%" v={`${fmtMin(energy.reserveMin)} min`} c="#ef4444" />
                        <HudRow k="Margin" v={`${energy.marginMin >= 0 ? "+" : "−"}${fmtMin(Math.abs(energy.marginMin))} min`} c={toneColor(energy.status)} />
                        <HudRow k="Usage" v={`${Math.round(energy.usage * 100)}%`} />
                      </div>
                    </div>
                    <div className="bg-panelLight/60 rounded-lg p-3 border border-white/5">
                      <div className="flex items-center justify-between mb-2">
                        <div className="text-[10px] font-black text-accent uppercase tracking-wider">⛔ Geofence / Airspace</div>
                        <Pill color={geoBad.length ? "#ef4444" : geoWarn.length ? "#f59e0b" : "#22c55e"}>{geoBad.length ? `${geoBad.length} CONFLICT` : geoWarn.length ? `${geoWarn.length} CAUTION` : "CLEAR"}</Pill>
                      </div>
                      {geoHits.length === 0 && <div className="text-[11px] text-good">✓ Route keeps &gt;{NEAR_BUFFER_M / 1000} km clear of all {CRITICAL_AREAS.length} critical areas.</div>}
                      <div className="space-y-1">
                        {geoHits.slice(0, 6).map((h) => (
                          <div key={h.area.id} className="text-[10px] flex items-start gap-1.5">
                            <span style={{ color: STATUS_COLOR[h.severity] }}>{h.severity === "near" ? "◌" : "✕"}</span>
                            <span className="text-slate-300 flex-1">{h.area.name} <span className="text-slate-500">({h.area.kind})</span></span>
                            <span className="font-mono" style={{ color: STATUS_COLOR[h.severity] }}>{h.severity === "near" ? `clear ${fmtKm(h.clearanceM)}` : `${fmtKm(h.penetrationM)} inside`}</span>
                          </div>
                        ))}
                      </div>
                      {geoBad.length > 0 && <div className="text-[10px] text-slate-500 mt-2">{autoReplan ? "Move the start/end or pinned point out of the zone." : "Turn on AI auto re-plan to route around zones."}</div>}
                    </div>
                  </div>
                </div>
              )}

              {tab === "waypoints" && (
                path.length < 2 ? (
                  <Empty text="Set start & end, then AI-generate or add waypoints." action={canPlan ? aiGenerate : null} actionLabel="◈ AI Generate" />
                ) : (
                  <table className="w-full text-[10px] font-mono">
                    <thead className="text-slate-500 uppercase text-left sticky top-0 bg-panelLight">
                      <tr><th className="py-1 pr-2">#</th><th>ID</th><th>Src</th><th>Lat</th><th>Lng</th><th>Alt</th><th>Action</th><th className="text-right">Leg</th><th className="text-right">Cum.</th><th className="text-right">ETA</th></tr>
                    </thead>
                    <tbody>
                      {path.map((p, i) => {
                        const active = simPos && simPos.leg === i;
                        const src = p.id === "START" || p.id === "END" ? "—" : p.source === "detour" ? "AI-AV" : p.locked ? "USER" : "AI";
                        return (
                          <tr key={`${p.id}-${i}`} className={`border-t border-white/5 ${active ? "bg-sky-500/10 text-sky-300" : "text-slate-300"}`}>
                            <td className="py-1 pr-2 text-slate-500">{i}</td>
                            <td className="text-white">{p.id}</td>
                            <td style={{ color: src === "AI-AV" ? "#f59e0b" : src === "USER" ? "#22c55e" : "#94a3b8" }}>{src}</td>
                            <td>{p.lat.toFixed(5)}</td><td>{p.lng.toFixed(5)}</td><td>{p.alt} m</td>
                            <td className="font-sans">{p.action}</td>
                            <td className="text-right">{fmtKm(legs[i].legM)}</td>
                            <td className="text-right">{fmtKm(legs[i].cumM)}</td>
                            <td className="text-right">{fmtMin((legs[i].cumM / 1000 / energy.groundKmh) * 60)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )
              )}

              {tab === "terrain" && (
                !terrain.available ? (
                  <Empty text={terrainInfo.ready ? "No heightmap found — add jammu_heightmap.json to /public (or set VITE_HEIGHTMAP_URL)." : "Loading terrain data…"} />
                ) : path.length < 2 ? (
                  <Empty text="Set start & end to see the terrain profile." />
                ) : (
                  <div className="grid md:grid-cols-4 gap-3 h-full">
                    <div className="md:col-span-3 h-[180px] bg-black/25 rounded-lg border border-white/5 p-1">
                      <TerrainProfile analysis={terrain} simD={simFrac * distanceM} crashed={crashed} />
                    </div>
                    <div className="space-y-1.5 text-[10px]">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500 uppercase">Status</span>
                        <Pill color={terrain.strike ? "#ef4444" : terrainLow ? "#f59e0b" : "#22c55e"}>{terrain.strike ? "IMPACT" : terrainLow ? "LOW CLEARANCE" : "CLEAR"}</Pill>
                      </div>
                      <div className="font-mono">
                        <HudRow k="Launch elev" v={`${Math.round(terrain.launchElev)} m`} />
                        <HudRow k="Highest ground" v={terrain.maxGround != null ? `${Math.round(terrain.maxGround)} m` : "—"} />
                        <HudRow k="Min clearance" v={terrain.minClear != null ? `${Math.round(terrain.minClear)} m` : "—"} c={terrain.strike ? "#ef4444" : terrainLow ? "#f59e0b" : "#22c55e"} />
                        {terrain.cruisePlaneAMSL != null && <HudRow k="Cruise AMSL" v={`${Math.round(terrain.cruisePlaneAMSL)} m`} />}
                      </div>
                      <div>
                        <div className="text-slate-500 mb-0.5">Altitude reference</div>
                        <select value={altRef} onChange={(e) => { setAltRef(e.target.value); resetSim(); }} className="w-full bg-panelLight rounded-md px-1.5 py-1 border border-white/10 text-white">
                          <option value="takeoff">Above take-off (DJI default)</option>
                          <option value="terrain">Terrain-follow (AGL)</option>
                        </select>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-slate-500 whitespace-nowrap">Min clearance (m)</span>
                        <NumIn value={minClearM} min={0} max={1000} onChange={(v) => setMinClearM(Math.round(v))} ariaLabel="Minimum terrain clearance" />
                      </div>
                      {altRef === "takeoff" && (terrain.strike || terrainLow) && (
                        <ActionBtn primary onClick={applyTerrainFix}>⛰ Auto-raise to {Math.min(terrain.fix.maxNeeded, drone.maxAlt)} m</ActionBtn>
                      )}
                      <ActionBtn onClick={() => setView("3d")}>▶ Watch in 3D</ActionBtn>
                    </div>
                  </div>
                )
              )}

              {tab === "timeline" && <WeatherTimeline hours={hours} selectedHour={missionWhen.getHours()} onPick={pickHour} best={bestWindow} />}

              {tab === "brief" && (
                <div className="grid md:grid-cols-3 gap-3 h-full">
                  <pre className="md:col-span-2 text-[10px] text-slate-300 bg-black/30 rounded-lg p-3 border border-white/5 whitespace-pre-wrap font-mono overflow-y-auto dma-scroll max-h-[180px]">{brief}</pre>
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-1.5">
                      <ActionBtn onClick={copyBrief}>⧉ Copy brief</ActionBtn>
                      <ActionBtn onClick={() => window.print()}>⎙ Print</ActionBtn>
                      <ActionBtn onClick={() => download(`${missionId}.json`, JSON.stringify(snapshot(), null, 2), "application/json")}>⬇ Mission JSON</ActionBtn>
                      <ActionBtn disabled={path.length < 2} onClick={() => download(`${missionId}.geojson`, toGeoJSON(missionId, path), "application/geo+json")}>⬇ GeoJSON</ActionBtn>
                      <ActionBtn disabled={path.length < 2} onClick={() => download(`${missionId}.kml`, toKML(missionId, path), "application/vnd.google-earth.kml+xml")}>⬇ KML</ActionBtn>
                      <ActionBtn onClick={() => fileRef.current?.click()}>⬆ Import</ActionBtn>
                    </div>
                    <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={importFile} />
                    <ActionBtn primary onClick={saveMission}>💾 Save mission  [S]</ActionBtn>
                    <div className="text-[9px] uppercase text-slate-500 tracking-wider pt-1">Saved missions</div>
                    <div className="space-y-1 max-h-[70px] overflow-y-auto dma-scroll">
                      {saved.length === 0 && <div className="text-[10px] text-slate-600">None yet</div>}
                      {saved.map((s) => (
                        <div key={s.missionId} className="flex items-center gap-1 text-[10px]">
                          <button onClick={() => { try { restore(s); notify(`Loaded ${s.missionId}`); } catch (err) { notify(err.message, "bad"); } }} className="flex-1 text-left font-mono text-slate-300 hover:text-accent truncate">
                            <span style={{ color: READY_COLOR[s.readiness?.status] || "#94a3b8" }}>●</span> {s.missionId}
                          </button>
                          <button onClick={() => persist(saved.filter((x) => x.missionId !== s.missionId))} className="text-slate-600 hover:text-bad px-1" aria-label="Delete">✕</button>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="px-3 py-1 text-[9px] text-slate-600 border-t border-white/5 font-mono flex-shrink-0 dma-noprint">
              Shortcuts: G AI plan · W add-on-map · Space play/pause · R reset sim · S save · Esc cancel
            </div>
          </div>
        </section>
      </div>

      {djiModal && <DroneDataModal drone={djiModal} weather={weather} onClose={() => setDjiModal(null)} />}

      {toast && (
        <div className="fixed bottom-6 right-6 z-[1100] glass rounded-lg px-4 py-2.5 border text-[12px] font-bold shadow-2xl" style={{ borderColor: `${toneColor(toast.tone)}70`, color: toneColor(toast.tone) }}>
          {toast.text}
        </div>
      )}
    </div>
  );
}