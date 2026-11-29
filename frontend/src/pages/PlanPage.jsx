import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useNavigate } from "react-router-dom";

import { MISSION_TYPES } from "../data/missionTypes";
import { CRITICAL_AREAS } from "../data/criticalAreas";
import { platforms, launchSites } from "../data/jammuData";
import { DJI_DRONES } from "../data/djiDrones";
import { useTerrainData, analyzeTerrain, inCoverage, elevationAt, legTerrainBlock, findTerrainBypass } from "../data/terrainData";
import { generateSmartWaypoints } from "../utils/smartWaypoints";

/* Shared key & route for handing off PlanPage selections to MissionPlanner */
const DRAFT_KEY = "dma.planDraft.v1";
const PLANNER_ROUTE = "/mission-planner";

const STATUS_COLOR = { good: "#22c55e", warn: "#f59e0b", bad: "#ef4444", near: "#f59e0b", info: "#38bdf8" };
const ACTIONS = ["Waypoint", "Survey", "Observe", "Hover", "Photo", "Orbit"];
const LINK_FREQ_GHZ = 2.4;
const GCS_ANT_M = 2;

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

const CHECKLIST_NIGHT = [
  "Night: anti-collision strobe & nav lights ON",
  "Night: thermal camera calibrated & focused",
  "Night: landing zone lit / marked",
  "Night: night-ops permission checked (Digital Sky)",
];
const ALL_CHECKS = [...CHECKLIST, ...CHECKLIST_NIGHT];

/* ── DJI drones as selectable platforms ───────────────────────────────────── */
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

function radioLOS(gcs, gcsAMSL, p, pAMSL) {
  const D = haversine(gcs, p);
  if (D < 50 || gcsAMSL == null || pAMSL == null) return { status: "clear", D };
  let worst = null;
  for (let k = 1; k < 60; k++) {
    const t = k / 60;
    const g = elevationAt(gcs.lat + (p.lat - gcs.lat) * t, gcs.lng + (p.lng - gcs.lng) * t);
    if (g == null) continue;
    const d1 = D * t, d2 = D - d1;
    const bulge = (d1 * d2) / (2 * 8.5e6);
    const line = gcsAMSL + (pAMSL - gcsAMSL) * t;
    const fres = 17.32 * Math.sqrt(((d1 / 1000) * (d2 / 1000)) / (LINK_FREQ_GHZ * (D / 1000)));
    const margin = line - (g + bulge);
    const score = margin - 0.6 * fres;
    if (!worst || score < worst.score) worst = { score, margin, fres, g, d1 };
  }
  if (!worst) return { status: "unknown", D };
  return {
    status: worst.margin < 0 ? "blocked" : worst.score < 0 ? "marginal" : "clear",
    D, obsElev: worst.g, obsDistM: worst.d1, margin: worst.margin,
  };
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

/* ── AI Route Optimizer ───────────────────────────────────────────────────── */
const defaultAction = (missionTypeId) => (missionTypeId === "SURV" ? "Survey" : missionTypeId === "RECON" ? "Observe" : "Waypoint");
const zoneKindLabel = (k) => (k === "red" ? "no-fly zone" : k === "yellow" ? "caution zone" : "sensitive area");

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
    if (haversine(z, a) < z.radiusM || haversine(z, b) < z.radiusM) continue;
    const h = segApproach(a, b, z);
    if (h.dist < z.radiusM * 1.05 && (!best || h.t < best.h.t)) best = { z, h };
  }
  if (!best) return [];
  const { z, h } = best;
  const n = Math.hypot(h.P.x, h.P.y);
  let ux, uy;
  if (n > 1) { ux = h.P.x / n; uy = h.P.y / n; }
  else { const len = Math.hypot(h.dx, h.dy) || 1; ux = -h.dy / len; uy = h.dx / len; }
  const D = {
    ...fromLocal(z, { x: ux * z.radiusM * 1.35, y: uy * z.radiusM * 1.35 }),
    alt: altitudeM, action: `Detour — avoid ${z.name}`, role: "Airspace Detour", source: "detour", kind: "zone", zone: z.name,
    why: `Keeps the drone ${fmtKm(z.radiusM * 0.35)} outside ${z.name} (${zoneKindLabel(z.kind)}).`,
    ifRemoved: `Do not skip: flying straight enters ${z.name}.`,
  };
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
        const needAlt = ridge != null ? Math.ceil((ridge + minClear - launchElev) / 10) * 10 : 0;
        const pts = by.map((p) => ridge != null
          ? { ...p, alt: legAlt, action: `Terrain bypass — ridge ${Math.round(ridge)} m`, role: "Terrain Bypass", source: "detour", kind: "terrain",
              why: `Goes around a ${Math.round(ridge)} m ridge (flying straight needs ${needAlt} m).`,
              ifRemoved: `Do not skip: flying straight hits the ${Math.round(ridge)} m ridge.` }
          : { ...p, alt: legAlt, action: `Detour — avoid ${zoneBlock.name}`, role: "Airspace Detour", source: "detour", kind: "zone", zone: zoneBlock.name,
              why: `Keeps clear of ${zoneBlock.name} (${zoneKindLabel(zoneBlock.kind)}).`,
              ifRemoved: `Do not skip: flying straight enters ${zoneBlock.name}.` });
        if (ridge != null) { tAdded += pts.length; tLegs++; tExtra += routeLen(a, pts, b) - haversine(a, b); }
        else detourZones.set(zoneBlock.name, (detourZones.get(zoneBlock.name) || 0) + pts.length);
        out.push(...pts);
        continue;
      }
      if (ridge != null) {
        const need = Math.ceil((ridge + minClear - launchElev) / 10) * 10;
        log.push({ level: "bad", text: `No terrain-free path at ${legAlt} m on leg ${i + 1} (ridge ${Math.round(ridge)} m) — raise to ≥ ${need} m or move points` });
      }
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

function manualPlan(points) {
  let wp = 0;
  return {
    waypoints: points.map((p) => (p.source === "detour" ? { ...p, id: `AV${p.uid}`, label: "↷" } : { ...p, id: `WP${++wp}`, label: String(wp) })),
    log: [{ level: "info", text: "Auto re-plan is off — using your exact waypoint order." }],
    savedM: 0,
  };
}

/* ── Wind & Drone Tolerance ───────────────────────────────────────────────── */
function bearingDeg(a, b) {
  const p1 = toRad(a.lat), p2 = toRad(b.lat), dl = toRad(b.lng - a.lng);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
function legWinds(path, weather, cruiseKmh) {
  const out = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const L = haversine(a, b);
    if (L < 300) continue;
    const brg = bearingDeg(a, b);
    const rel = toRad(brg - weather.windDir);
    const head = weather.wind * Math.cos(rel);
    const gsKmh = Math.max(5, cruiseKmh - head * 1.852);
    out.push({ i, from: a.id, to: b.id, head, gsKmh });
  }
  return out;
}
function windLimitKt(drone) {
  if (drone.isDJI) { const ms = parseFloat(drone.dji.maxWindResist); if (ms) return { kt: Math.round(ms * 1.944), src: `${drone.dji.name} spec (${ms} m/s)` }; }
  const own = drone.maxWind_kt ?? drone.windLimitKt ?? drone.maxWindKt;
  if (Number.isFinite(own)) return { kt: own, src: "platform data" };
  const fixedWing = /fixed|wing/i.test(drone.name || "");
  return { kt: fixedWing ? 30 : 23, src: fixedWing ? "typical fixed-wing" : "typical multirotor" };
}
const compass16 = (deg) => ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"][Math.round(deg / 22.5) % 16];

/* ── Sun / Day-Night ──────────────────────────────────────────────────────── */
const SUN_RAD = Math.PI / 180, J1970 = 2440588, J2000 = 2451545, OBLIQ = SUN_RAD * 23.4397;
function sunPosition(date, lat, lng) {
  const d = date.valueOf() / 864e5 - 0.5 + J1970 - J2000;
  const M = SUN_RAD * (357.5291 + 0.98560028 * d);
  const C = SUN_RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const Lsun = M + C + SUN_RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(OBLIQ) * Math.sin(Lsun));
  const ra = Math.atan2(Math.sin(Lsun) * Math.cos(OBLIQ), Math.cos(Lsun));
  const H = SUN_RAD * (280.16 + 360.9856235 * d) - SUN_RAD * -lng - ra;
  const phi = SUN_RAD * lat;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi));
  return { altitude: alt / SUN_RAD, azimuth: ((az / SUN_RAD) + 180 + 360) % 360 };
}
function sunTimes(date, lat, lng) {
  const base = new Date(date); base.setHours(0, 0, 0, 0);
  const res = {};
  let prev = null;
  for (let m = 0; m <= 1440; m += 10) {
    const t = new Date(base.getTime() + m * 6e4);
    const a = sunPosition(t, lat, lng).altitude;
    if (prev) {
      for (const [key, th, dir] of [["sunrise", -0.833, 1], ["sunset", -0.833, -1], ["dawn", -6, 1], ["dusk", -6, -1]]) {
        if (!res[key] && (prev.a - th) * (a - th) <= 0 && Math.sign(a - prev.a) === dir) {
          res[key] = new Date(prev.t.getTime() + ((th - prev.a) / (a - prev.a || 1)) * (t - prev.t));
        }
      }
    }
    prev = { t, a };
  }
  return res;
}
const lightPhase = (elev) => (elev >= 6 ? "day" : elev >= 0 ? "golden" : elev >= -6 ? "twilight" : "night");
const PHASE_LABEL = { day: "Daylight", golden: "Low sun", twilight: "Twilight", night: "Night" };
const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];
const fmtClock = (d) => (d ? d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "—");

/* ── Camera & Visibility ──────────────────────────────────────────────────── */
const SENSORS = {
  DJI_M4T: { day: { name: "Wide 48 MP", hfov: 82, px: 8064 }, zoom: { name: "Tele 48 MP", hfov: 15, px: 8064 }, thermal: { name: "Thermal 1280×1024", hfov: 45, px: 1280 } },
  DJI_M3T: { day: { name: "Wide 48 MP", hfov: 84, px: 8000 }, zoom: { name: "Tele 12 MP (7×)", hfov: 15, px: 4000 }, thermal: { name: "Thermal 640×512", hfov: 61, px: 640 } },
  DJI_M350: { day: { name: "H30T wide 48 MP", hfov: 82, px: 8064 }, zoom: { name: "H30T zoom", hfov: 10, px: 4000 }, thermal: { name: "H30T thermal 1280", hfov: 45, px: 1280 } },
  default: { day: { name: "Mapping camera 20 MP", hfov: 84, px: 5472 }, zoom: null, thermal: { name: "Thermal 640", hfov: 50, px: 640 } },
};
const GSD_LEVELS = [
  { max: 2, label: "Fine detail", hint: "read signs, spot cracks and small objects" },
  { max: 5, label: "Good detail", hint: "people and vehicles clearly recognisable" },
  { max: 15, label: "Overview", hint: "good for mapping and area awareness" },
  { max: Infinity, label: "Low detail", hint: "only large features visible" },
];
const gsdLevel = (g) => GSD_LEVELS.find((l) => g <= l.max);
const footprintM = (cam, agl) => 2 * Math.max(1, agl) * Math.tan((cam.hfov * SUN_RAD) / 2);
const gsdCmOf = (cam, agl) => (footprintM(cam, agl) / cam.px) * 100;
const altForGsd = (cam, gsdCm) => (gsdCm / 100) * cam.px / (2 * Math.tan((cam.hfov * SUN_RAD) / 2));

function cloudBaseOf(w) {
  if (w.cloud < 30) return null;
  return Math.round(Math.max(150, Math.min(3000, 2600 - w.cloud * 18 - w.rain * 120)) / 10) * 10;
}

function cameraModel({ sensors, camMode, phase, sun, weather, aglM, targetGsd }) {
  const dark = phase === "night" || phase === "twilight";
  const key = camMode === "auto" ? (dark ? "thermal" : "day") : camMode;
  const cam = sensors[key] || sensors.day;
  const camKey = sensors[key] ? key : "day";
  const fp = footprintM(cam, aglM);
  const gsd = gsdCmOf(cam, aglM);
  const level = gsdLevel(gsd);
  const cloudBase = cloudBaseOf(weather);
  const issues = [];
  let score = 100;
  const add = (lvl, text, pen) => { issues.push({ level: lvl, text }); score -= pen; };

  if (dark && camKey !== "thermal") add("bad", `${PHASE_LABEL[phase]} — the daylight camera will see very little. Switch to thermal.`, 45);
  if (cloudBase != null && aglM > cloudBase - 30) add("bad", `Estimated cloud base ~${cloudBase} m: at ${Math.round(aglM)} m the camera would be in cloud. Fly below ${cloudBase - 50} m.`, 35);
  const visM = weather.visibility * 1000;
  if (visM < aglM * 1.5) add("bad", `Visibility ${weather.visibility} km is too short for ${Math.round(aglM)} m height — images will be washed out.`, 30);
  else if (visM < aglM * 4 && camKey !== "thermal") add("warn", `Haze: visibility ${weather.visibility} km reduces contrast at this height. Thermal cuts through haze better.`, 12);
  if (weather.rain > 2) add(camKey === "thermal" ? "warn" : "bad", `Heavy rain ${weather.rain} mm/h: water on the lens blurs images${camKey === "thermal" ? " and lowers thermal contrast" : ""}.`, camKey === "thermal" ? 15 : 25);
  else if (weather.rain > 0.5) add("warn", `Light rain ${weather.rain} mm/h: expect some droplets on the lens — wipe between flights.`, 8);
  if (weather.gust > 25) add("warn", `Gusts ${weather.gust} kt shake the gimbal — use a faster shutter or hover longer per photo.`, 8);
  if (phase === "golden") add("warn", `Low sun (${Math.round(sun.altitude)}°) in the ${compass(sun.azimuth)}: long shadows and glare when the camera faces ${compass(sun.azimuth)}.`, 8);
  if (camKey === "thermal" && phase === "day" && sun.altitude > 45 && weather.temp > 32) add("warn", "Midday heat: warm ground lowers thermal contrast. Early morning or night gives clearer thermal images.", 12);
  if (gsd > targetGsd * 1.05) add("warn", `Detail ${gsd.toFixed(1)} cm/px is coarser than your ${targetGsd} cm/px target — fly at ${Math.round(altForGsd(cam, targetGsd))} m or use zoom.`, 10);
  if (!issues.length) issues.push({ level: "good", text: "Light, weather and height all suit this camera." });

  score = Math.max(0, Math.min(100, score));
  return {
    cam, camKey, footprintM: fp, gsd, level, cloudBase, issues, score,
    verdict: score >= 75 ? "Good imaging conditions" : score >= 50 ? "Usable with care" : "Poor imaging conditions",
    altForTarget: altForGsd(cam, targetGsd),
  };
}

/* ── Weather & Energy Models ──────────────────────────────────────────────── */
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
  const windDir = Math.round((260 + (hash(seed + "d") - 0.5) * 140 + 360) % 360);
  return {
    temp, wind, gust, windDir, rain, visibility: Math.round(vis), cloud, icingRisk,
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
  return { payloadFactor, tempFactor, windFactor, availableMin, reserveMin, cruiseKmh, groundKmh, transitMin, climbMin, taskMin, requiredMin, marginMin, usage, status };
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

/* ── Formatters ───────────────────────────────────────────────────────────── */
const fmtMin = (m) => {
  if (!isFinite(m)) return "—";
  const s = Math.max(0, Math.round(m * 60));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const fmtKm = (m) => `${(m / 1000).toFixed(1)} km`;
const pad = (n) => String(n).padStart(2, "0");
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const siteOf = (id) => launchSites.find((s, i) => `L${i + 1}` === id);
const siteLL = (i) => (launchSites[i] ? { lat: launchSites[i].lat, lng: launchSites[i].lng } : { lat: 32.7, lng: 74.86 });

/* ── UI Pieces ────────────────────────────────────────────────────────────── */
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
function Pill({ color, children }) {
  return (
    <span className="text-[9px] px-2 py-0.5 rounded font-black tracking-wider whitespace-nowrap"
      style={{ background: `${color}20`, color, border: `1px solid ${color}60` }}>{children}</span>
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
function Bar({ frac, color }) {
  return (
    <div className="h-1.5 rounded bg-white/10 overflow-hidden">
      <div className="h-full transition-all" style={{ width: `${clamp01(frac) * 100}%`, background: color, boxShadow: `0 0 8px ${color}` }} />
    </div>
  );
}
function ActionBtn({ children, onClick, disabled, primary, title }) {
  return (
    <button onClick={onClick} disabled={disabled} title={title}
      className={`w-full text-[10px] font-bold px-2 py-1.5 rounded-lg border transition disabled:opacity-40 disabled:cursor-not-allowed ${
        primary ? "bg-good text-slatebase border-good hover:bg-good/90"
        : "bg-panelLight border-white/10 text-slate-200 hover:border-accent/50 hover:text-white"}`}>
      {children}
    </button>
  );
}
function Line({ k, v, color }) {
  return (
    <div className="flex justify-between text-[11px] py-1 border-b border-white/5 last:border-0 gap-2">
      <span className="text-slate-400">{k}</span>
      <span className="font-bold font-mono text-right truncate" style={{ color: color || "#fff" }}>{v}</span>
    </div>
  );
}
function MetricCard({ title, right, children }) {
  return (
    <div className="glass rounded-xl p-4 brackets">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="text-[11px] font-black text-accent uppercase tracking-wider">{title}</div>
        {right}
      </div>
      {children}
    </div>
  );
}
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
function PointPicker({ label, color, siteId, onSite, custom, onCustom }) {
  return (
    <div className="mb-3">
      <div className="text-[10px] uppercase font-bold mb-1" style={{ color }}>{label}</div>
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
function DroneDataModal({ drone, weather, onClose }) {
  if (!drone) return null;
  const fit = djiFit(drone, weather);
  return (
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/80 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="glass rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-0 border border-accent/30 shadow-2xl" onClick={(e) => e.stopPropagation()}>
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
            {[["⚖️", "Weight", drone.weight], ["⏱️", "Max Flight Time", drone.maxFlightTime], ["💨", "Wind Resistance", drone.maxWindResist], ["⛰️", "Max Altitude", drone.maxTakeoffAlt]].map(([ic, l, v]) => (
              <div key={l} className="bg-panelLight rounded-xl p-3 border border-white/5 flex items-center gap-3">
                <span className="text-lg">{ic}</span>
                <div><div className="text-[9px] uppercase text-slate-500 tracking-wider">{l}</div><div className="text-[12px] text-white font-bold">{v}</div></div>
              </div>
            ))}
          </div>
          <div className="space-y-1">
            <div className="text-[11px] font-black text-accent uppercase tracking-wider border-b border-accent/20 pb-1 mb-2">📷 Sensors & Payload</div>
            <Line k="Wide Camera" v={drone.sensors.wide} />
            <Line k="Telephoto" v={drone.sensors.tele} />
            <Line k="Thermal" v={drone.sensors.thermal} />
            <Line k="Laser Rangefinder" v={drone.sensors.laser} />
          </div>
          <div className="space-y-1">
            <div className="text-[11px] font-black text-accent uppercase tracking-wider border-b border-accent/20 pb-1 mb-2">🌡️ Temperature & Battery</div>
            <Line k="Operating Range" v={drone.tempLimits.operating} />
            <Line k="Battery Optimal" v={drone.tempLimits.batteryOptimal} />
            <Line k="Battery" v={`${drone.battery.model} · ${drone.battery.capacity}`} />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   PLAN PAGE — Full Steps 1–9 Setup + Live Readiness Summary → MissionPlanner
   ═══════════════════════════════════════════════════════════════════════════ */
export default function PlanPage({ plannerPath = PLANNER_ROUTE, onProceed }) {
  const navigate = useNavigate();
  const initial = useRef(new Date()).current;
  const defaultDate = `${initial.getFullYear()}-${pad(initial.getMonth() + 1)}-${pad(initial.getDate())}`;
  const defaultTime = `${pad(initial.getHours())}:${pad(initial.getMinutes())}`;

  const savedDraft = useMemo(() => {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
      return d?.params ? d : null;
    } catch { return null; }
  }, []);
  const dp = savedDraft?.params;
  const uidRef = useRef(1);

  const [missionTypeId, setMissionTypeId] = useState(dp?.missionTypeId || (MISSION_TYPES.some((m) => m.id === "SURV") ? "SURV" : MISSION_TYPES[0]?.id));
  const [droneId, setDroneId] = useState(dp?.droneId || (ALL_PLATFORMS.some((p) => p.id === "P1") ? "P1" : ALL_PLATFORMS[0]?.id));
  const [djiModal, setDjiModal] = useState(null);
  const [payloadKg, setPayloadKg] = useState(Number.isFinite(dp?.payloadKg) ? dp.payloadKg : 2.0);
  const [altitudeM, setAltitudeM] = useState(Number.isFinite(dp?.altitudeM) ? dp.altitudeM : 400);
  const [startId, setStartId] = useState(dp?.startId || "L1");
  const [endId, setEndId] = useState(dp?.endId || (launchSites.length > 1 ? "L2" : "L1"));
  const [customStart, setCustomStart] = useState(() => (validLL(dp?.customStart) ? dp.customStart : siteLL(0)));
  const [customEnd, setCustomEnd] = useState(() => (validLL(dp?.customEnd) ? dp.customEnd : siteLL(1)));
  const [missionDate, setMissionDate] = useState(dp?.missionDate || defaultDate);
  const [missionTime, setMissionTime] = useState(dp?.missionTime || defaultTime);
  const [userPoints, setUserPoints] = useState(() =>
    Array.isArray(savedDraft?.userPoints)
      ? savedDraft.userPoints.filter(validLL).map((w) => ({
          uid: uidRef.current++, lat: w.lat, lng: w.lng, alt: w.alt ?? 400,
          action: w.action || "Waypoint", locked: !!w.locked, source: w.source || "user",
          kind: w.kind, role: w.role, why: w.why, ifRemoved: w.ifRemoved,
        }))
      : []
  );
  const [autoReplan, setAutoReplan] = useState(typeof dp?.autoReplan === "boolean" ? dp.autoReplan : true);
  const [terrainBypass, setTerrainBypass] = useState(typeof dp?.terrainBypass === "boolean" ? dp.terrainBypass : true);
  const [newPt, setNewPt] = useState({ lat: "", lng: "" });
  const [checks, setChecks] = useState(() =>
    Array.isArray(savedDraft?.checks) ? ALL_CHECKS.map((_, i) => !!savedDraft.checks[i]) : ALL_CHECKS.map(() => false)
  );
  const [altRef, setAltRef] = useState(dp?.altRef === "terrain" ? "terrain" : "takeoff");
  const [minClearM, setMinClearM] = useState(Number.isFinite(dp?.minClearM) ? dp.minClearM : 60);
  const [routeProfile, setRouteProfile] = useState(["shortest", "safest", "camera"].includes(dp?.routeProfile) ? dp.routeProfile : "shortest");
  const [lightMode, setLightMode] = useState(["auto", "day", "night"].includes(dp?.lightMode) ? dp.lightMode : "auto");
  const [camMode, setCamMode] = useState(["auto", "day", "zoom", "thermal"].includes(dp?.camMode) ? dp.camMode : "auto");
  const [targetGsd, setTargetGsd] = useState(Number.isFinite(dp?.targetGsd) ? dp.targetGsd : 5);
  const [toast, setToast] = useState(null);

  const terrainInfo = useTerrainData();
  useEffect(() => { if (!toast) return; const id = setTimeout(() => setToast(null), 2600); return () => clearTimeout(id); }, [toast]);
  const notify = useCallback((text, tone = "good") => setToast({ text, tone }), []);

  const mission = MISSION_TYPES.find((m) => m.id === missionTypeId) || MISSION_TYPES[0];
  const drone = ALL_PLATFORMS.find((p) => p.id === droneId) || ALL_PLATFORMS[0];
  const effPayload = drone.isDJI ? 0 : Math.min(payloadKg, drone.payload);

  useEffect(() => { if (drone) setAltitudeM((a) => Math.min(a, drone.maxAlt)); }, [drone]);

  const start = useMemo(() => {
    if (startId === "CUSTOM") return validLL(customStart) ? { name: "Custom start", ...customStart } : null;
    return siteOf(startId) || null;
  }, [startId, customStart]);
  const end = useMemo(() => {
    if (endId === "CUSTOM") return validLL(customEnd) ? { name: "Custom end", ...customEnd } : null;
    return siteOf(endId) || null;
  }, [endId, customEnd]);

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
  const wLimit = windLimitKt(drone);

  const hours = useMemo(() => {
    const base = new Date(missionWhen); base.setMinutes(0, 0, 0);
    return Array.from({ length: 24 }, (_, h) => {
      const t = new Date(base); t.setHours(h);
      const w = weatherAt(midPt.lat, midPt.lng, t);
      return { hour: h, weather: w, risk: weatherRisk(w, missionTypeId), sunAlt: sunPosition(t, midPt.lat, midPt.lng).altitude };
    });
  }, [missionWhen, midPt, missionTypeId]);
  const bestWindow = useMemo(() => hours.reduce((b, h) => (!b || h.risk.score < b.risk.score ? h : b), null), [hours]);

  /* ── Light & Camera ── */
  const sun = useMemo(() => sunPosition(missionWhen, midPt.lat, midPt.lng), [missionWhen, midPt]);
  const sunT = useMemo(() => sunTimes(missionWhen, midPt.lat, midPt.lng), [missionWhen, midPt]);
  const autoPhase = lightPhase(sun.altitude);
  const phase = lightMode === "auto" ? autoPhase : lightMode === "night" ? "night" : "day";
  const isNight = phase === "night" || phase === "twilight";

  const sensors = SENSORS[drone.id] || SENSORS.default;
  const planCam = (camMode === "auto" ? (isNight ? sensors.thermal : sensors.day) : sensors[camMode]) || sensors.day;
  const cloudBase = cloudBaseOf(weather);
  const camAlt = useMemo(() => {
    let a = Math.min(altitudeM, altForGsd(planCam, targetGsd));
    if (cloudBase != null) a = Math.min(a, cloudBase - 60);
    return Math.max(60, Math.round(a / 10) * 10);
  }, [altitudeM, planCam, targetGsd, cloudBase]);

  const planAlt = routeProfile === "camera" ? Math.max(50, Math.min(altitudeM, camAlt)) : altitudeM;

  /* ── Terrain & Route Evaluation ── */
  const terrainOpts = useMemo(() => {
    const enabled = terrainBypass && altRef === "takeoff" && !!terrainInfo.heightmap && !!start;
    return { enabled, minClearM, launchElev: enabled ? elevationAt(start.lat, start.lng) ?? 0 : 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terrainBypass, altRef, minClearM, terrainInfo.ready, terrainInfo.heightmap, start]);

  const plan = useMemo(() => {
    const pts = routeProfile === "camera" ? userPoints.map((p) => (p.locked ? p : { ...p, alt: Math.min(p.alt ?? planAlt, planAlt) })) : userPoints;
    return autoReplan
      ? optimizeRoute({ start, end, points: pts, areas: CRITICAL_AREAS, altitudeM: planAlt, missionTypeId, terrainOpts })
      : manualPlan(userPoints);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, end, userPoints, planAlt, missionTypeId, terrainOpts, autoReplan, routeProfile, terrainInfo.ready]);

  const waypoints = plan.waypoints;
  const path = useMemo(() => buildPath(start, waypoints, end, planAlt), [start, waypoints, end, planAlt]);
  const legs = useMemo(() => legDistances(path), [path]);
  const distanceM = legs.length ? legs[legs.length - 1].cumM : 0;
  const geoHits = useMemo(() => geofenceCheck(path, CRITICAL_AREAS), [path]);
  const terrain = useMemo(
    () => analyzeTerrain({ path, altitudeM: planAlt, altRef, minClearM }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [path, planAlt, altRef, minClearM, terrainInfo.ready]
  );
  const energy = useMemo(
    () => energyModel({ drone, payloadKg: effPayload, weather, distanceM, altitudeM: planAlt, waypoints }),
    [drone, effPayload, weather, distanceM, planAlt, waypoints]
  );

  const sameSite = !!start && !!end && haversine(start, end) < 50 && waypoints.length === 0;
  const geoBad = geoHits.filter((h) => h.severity === "bad");
  const geoWarn = geoHits.filter((h) => h.severity === "warn");
  const geoNear = geoHits.filter((h) => h.severity === "near");
  const outOfCoverage = terrainInfo.heightmap ? userPoints.filter((p) => !inCoverage(p.lat, p.lng)).length : 0;
  const terrainLow = terrain.minClear != null && terrain.minClear >= 0 && terrain.minClear < minClearM;

  const avgAgl = useMemo(() => {
    if (terrain.available && terrain.samples.length) {
      const c = terrain.samples.filter((x) => !x.inRamp && x.clear != null).map((x) => x.clear);
      if (c.length) return Math.max(10, c.reduce((a, b) => a + b, 0) / c.length);
    }
    return planAlt;
  }, [terrain, planAlt]);

  const camInfo = useMemo(
    () => cameraModel({ sensors, camMode, phase, sun, weather, aglM: avgAgl, targetGsd }),
    [sensors, camMode, phase, sun, weather, avgAgl, targetGsd]
  );

  const windLegs = useMemo(() => legWinds(path, weather, energy.cruiseKmh), [path, weather, energy.cruiseKmh]);
  const worstHead = windLegs.reduce((w, l) => (!w || l.head > w.head ? l : w), null);
  const landingBattPct = Math.max(0, 100 - (energy.requiredMin / Math.max(energy.availableMin, 0.001)) * 100);
  const routeRisk = Math.min(100, Math.round((terrain.strike ? 45 : terrainLow ? 12 : 0) + geoBad.length * 35 + geoWarn.length * 15 + geoNear.length * 4 + Math.max(0, energy.usage - 0.6) * 60 + wRisk.score * 0.3));
  const routeRiskColor = routeRisk < 40 ? "#22c55e" : routeRisk < 65 ? "#f59e0b" : "#ef4444";

  const activeChecks = isNight ? ALL_CHECKS.length : CHECKLIST.length;
  const checksDone = checks.slice(0, activeChecks).filter(Boolean).length;

  const readiness = useMemo(() => {
    const blockers = [], warnings = [];
    if (!start || !end) blockers.push("Start / end coordinates invalid");
    if (!payloadOK) blockers.push("Payload exceeds platform limit");
    if (!altOK) blockers.push("Altitude above platform ceiling");
    if (sameSite) blockers.push("Start and end are the same point");
    if (wRisk.rating === "NO-GO") blockers.push("Weather unsafe");
    else if (wRisk.rating === "HIGH") warnings.push("High weather risk");
    if (!drone.isDJI) {
      if (weather.gust > wLimit.kt) blockers.push(`Gusts ${weather.gust} kt exceed ${drone.name} wind limit (${wLimit.kt} kt)`);
      else if (weather.gust > wLimit.kt * 0.85) warnings.push(`Gusts ${weather.gust} kt close to wind limit (${wLimit.kt} kt)`);
    }
    if (fit?.status === "bad") blockers.push(`${drone.name} outside its limits`);
    else if (fit?.status === "warn") warnings.push(`${drone.name} marginal in this weather`);
    geoBad.forEach((h) => blockers.push(`Route enters ${h.area.name}`));
    geoWarn.forEach((h) => warnings.push(`Route enters caution zone ${h.area.name}`));
    if (terrain.strike) blockers.push(`Terrain impact ${terrain.strike.from}→${terrain.strike.to} (${Math.round(terrain.strike.ridge)} m ridge)`);
    else if (terrainLow) warnings.push(`Low terrain clearance (${Math.round(terrain.minClear)} m)`);
    if (outOfCoverage) warnings.push(`${outOfCoverage} waypoint${outOfCoverage > 1 ? "s" : ""} outside terrain data`);
    if (energy.status === "bad") blockers.push(`Battery short by ${fmtMin(-energy.marginMin)} min`);
    else if (energy.status === "warn") warnings.push("Thin battery margin");
    if (checksDone < activeChecks) warnings.push(`${activeChecks - checksDone} pre-flight checks pending`);
    if (isNight) warnings.push(`${PHASE_LABEL[phase]} flight — thermal camera, strobes and night permission needed`);
    if (!isNight && sunT.sunset && new Date(missionWhen.getTime() + energy.requiredMin * 6e4) > sunT.sunset && missionWhen < sunT.sunset)
      warnings.push(`Mission ends after sunset (${fmtClock(sunT.sunset)}) — plan a night landing`);
    if (camInfo.score < 50) warnings.push(`Camera: ${camInfo.verdict.toLowerCase()}`);
    const score = Math.max(0, Math.min(100, 100 - blockers.length * 30 - warnings.length * 7 - Math.round(wRisk.score * 0.2)));
    const status = blockers.length ? "NO-GO" : warnings.length ? "CAUTION" : "GO";
    return { blockers, warnings, score, status };
  }, [start, end, payloadOK, altOK, sameSite, wRisk, fit, drone.isDJI, drone.name, geoBad, geoWarn, energy, checksDone, activeChecks, terrain, terrainLow, outOfCoverage, isNight, phase, sunT, missionWhen, camInfo, weather, wLimit.kt]);

  const aiLog = useMemo(() => {
    const extra = [];
    if (energy.status === "bad") extra.push({ level: "bad", text: `Battery short by ${fmtMin(-energy.marginMin)} min` });
    else if (energy.status === "warn") extra.push({ level: "warn", text: `Battery margin thin (${fmtMin(energy.marginMin)} min)` });
    if (terrain.strike) extra.push({ level: "bad", text: `Terrain impact on ${terrain.strike.from}→${terrain.strike.to} (ridge ${Math.round(terrain.strike.ridge)} m)` });
    else if (terrainLow) extra.push({ level: "warn", text: `Lowest terrain clearance ${Math.round(terrain.minClear)} m (< ${minClearM} m)` });
    else if (terrain.available && terrain.minClear != null) extra.push({ level: "good", text: `Terrain clear — min clearance ${Math.round(terrain.minClear)} m` });
    return [...plan.log, ...extra];
  }, [plan.log, energy, terrain, terrainLow, minClearM]);

  /* ── Waypoint & Route Handlers ── */
  const newPoint = useCallback((p) => ({ uid: uidRef.current++, alt: altitudeM, action: defaultAction(missionTypeId), locked: false, source: "user", ...p }), [altitudeM, missionTypeId]);
  const updatePoint = (uid, patch) => setUserPoints((ps) => ps.map((p) => (p.uid === uid ? { ...p, ...patch } : p)));
  const removePoint = (uid) => setUserPoints((ps) => ps.filter((p) => p.uid !== uid));
  const movePoint = (uid, dir) => setUserPoints((ps) => {
    const i = ps.findIndex((p) => p.uid === uid), j = i + dir;
    if (i < 0 || j < 0 || j >= ps.length) return ps;
    const n = ps.slice(); [n[i], n[j]] = [n[j], n[i]]; return n;
  });
  const pinDetour = (w) => {
    setUserPoints((ps) => [...ps, newPoint({ lat: round6(w.lat), lng: round6(w.lng), alt: w.alt, action: "Waypoint", role: w.role || "Pinned Detour", why: w.why, ifRemoved: w.ifRemoved, locked: true, source: "user" })]);
    notify("Detour pinned as your waypoint");
  };
  const addManual = () => {
    const lat = parseFloat(newPt.lat), lng = parseFloat(newPt.lng);
    if (!validLL({ lat, lng })) { notify("Enter valid lat (−90…90) and lng (−180…180)", "bad"); return; }
    setUserPoints((ps) => [...ps, newPoint({ lat, lng, role: "Operator Point", locked: true, source: "user" })]);
    setNewPt({ lat: "", lng: "" });
    notify("Waypoint added");
  };
  const aiGenerate = () => {
    if (!start || !end) { notify("Set valid start and end first", "bad"); return; }
        const { waypoints: pts, summary } = generateSmartWaypoints({
          start, end, mission, missionTypeId, drone, altitudeM, altRef, minClearM,
          weather, wLimit, sun, isNight, cam: camInfo.cam, targetGsd, cloudBase, energy,
          areas: CRITICAL_AREAS, elevationAt,
          terrainAvailable: !!terrainInfo.heightmap,
          launchElev: terrainInfo.heightmap ? elevationAt(start.lat, start.lng) : null,
          radioLOS, gcsAntM: GCS_ANT_M,
        });
      setUserPoints((ps) => [
      ...ps.filter((p) => p.locked),
      ...pts.map((w) => newPoint({
        lat: w.lat, lng: w.lng, alt: w.alt ?? altitudeM,
        action: w.action || defaultAction(missionTypeId),
        role: w.role || "Mission Point",
        why: w.why,
        ifRemoved: w.ifRemoved,
        source: "ai", locked: false,
      })),
    ]);
    notify(`AI: ${summary}`);
  };
  const swapRoute = () => { setStartId(endId); setEndId(startId); setCustomStart(customEnd); setCustomEnd(customStart); };
  const pickHour = (h) => setMissionTime(`${pad(h)}:00`);
  const applyTerrainFix = () => {
    const { byUid, defaultNeeded, maxNeeded } = terrain.fix;
    const cap = drone.maxAlt;
    setUserPoints((ps) => ps.map((p) => { const need = byUid.get(p.uid); return need && need > p.alt ? { ...p, alt: Math.min(need, cap) } : p; }));
    if (defaultNeeded > altitudeM) setAltitudeM(Math.min(Math.ceil(defaultNeeded / 10) * 10, cap));
    notify(maxNeeded > cap ? `Raised to ceiling ${cap} m — ridge still too high` : `Altitudes raised to clear terrain by ${minClearM} m`, maxNeeded > cap ? "warn" : "good");
  };

  /* ── Handoff to MissionPlanner ── */
  const buildDraft = () => ({
    fromPlanPage: true,
    savedAt: new Date().toISOString(),
    params: {
      missionTypeId, droneId, payloadKg, altitudeM,
      startId, endId, customStart, customEnd,
      missionDate, missionTime, autoReplan, terrainBypass,
      altRef, minClearM, routeProfile, lightMode, camMode, targetGsd,
    },
    userPoints: userPoints.map(({ lat, lng, alt, action, locked, source, kind, role, why, ifRemoved }) => ({
      lat, lng, alt, action, locked, source, kind, role, why, ifRemoved,
    })),
    checks,
  });

  const goToMissionPlanner = () => {
    const planDraft = buildDraft();
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(planDraft)); } catch { /* ignore */ }
    if (onProceed) onProceed(planDraft);
    else navigate(plannerPath, { state: { planDraft } });
  };

  const resetAll = () => {
    try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
    setMissionTypeId(MISSION_TYPES.some((m) => m.id === "SURV") ? "SURV" : MISSION_TYPES[0]?.id);
    setDroneId(ALL_PLATFORMS.some((p) => p.id === "P1") ? "P1" : ALL_PLATFORMS[0]?.id);
    setPayloadKg(2.0); setAltitudeM(400);
    setStartId("L1"); setEndId(launchSites.length > 1 ? "L2" : "L1");
    setCustomStart(siteLL(0)); setCustomEnd(siteLL(1));
    setMissionDate(defaultDate); setMissionTime(defaultTime);
    setUserPoints([]); setAutoReplan(true); setTerrainBypass(true);
    setChecks(ALL_CHECKS.map(() => false));
    setAltRef("takeoff"); setMinClearM(60); setRouteProfile("shortest");
    setLightMode("auto"); setCamMode("auto"); setTargetGsd(5);
    notify("Plan reset to defaults");
  };

  const routeIndex = useMemo(() => new Map(waypoints.filter((w) => w.uid != null).map((w) => [w.uid, w.id])), [waypoints]);
  const detours = waypoints.filter((w) => w.source === "detour" && w.uid == null);
  const canPlan = !!start && !!end && wRisk.rating !== "NO-GO";

  const cfg = readiness.status === "GO"
    ? { color: "#22c55e", glow: "glow-good", border: "border-good/50", text: "text-good", label: "GO" }
    : readiness.status === "CAUTION"
    ? { color: "#f59e0b", glow: "glow-warn", border: "border-warn/50", text: "text-warn", label: "CAUTION" }
    : { color: "#ef4444", glow: "glow-bad", border: "border-bad/50", text: "text-bad", label: "NO-GO" };

  const windRatio = weather.gust / wLimit.kt;
  const windColor = windRatio > 1 ? "#ef4444" : windRatio > 0.85 ? "#f59e0b" : "#22c55e";

  return (
    <div className="p-4 md:p-6 grid lg:grid-cols-12 gap-4 max-w-[1550px] mx-auto items-start">

      {/* ───────── LEFT — STEPS 1 TO 9 (Mission Type → Pre-flight Checklist) ───────── */}
      <aside className="lg:col-span-5 xl:col-span-4 space-y-3">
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
          </div>
        </StepCard>

        <StepCard n="3" title="Altitude" right={<span className={`text-[10px] font-mono ${altOK ? "text-good" : "text-bad"}`}>{altitudeM} / {drone.maxAlt} m</span>}>
          <input type="range" min={Math.min(50, drone.maxAlt)} max={drone.maxAlt} step={10} value={altitudeM}
            onChange={(e) => setAltitudeM(parseInt(e.target.value, 10))} className="w-full" />
          <div className="text-[9px] text-slate-500 mt-1">Default altitude for new waypoints · climb + descent ≈ {fmtMin(energy.climbMin)} min</div>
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

        <StepCard n="6" title="Light & Camera" tone={camInfo.score >= 75 ? "#22c55e" : camInfo.score >= 50 ? "#f59e0b" : "#ef4444"}
          right={<Pill color={isNight ? "#818cf8" : phase === "golden" ? "#f59e0b" : "#fbbf24"}>{isNight ? "☾" : "☀"} {PHASE_LABEL[phase].toUpperCase()}</Pill>}>
          <div className="flex rounded-lg border border-white/10 overflow-hidden mb-2 text-[10px] font-bold">
            {[["auto", "◐ Auto"], ["day", "☀ Day"], ["night", "☾ Night"]].map(([m, l]) => (
              <button key={m} onClick={() => setLightMode(m)} className={`flex-1 py-1.5 transition ${lightMode === m ? "bg-accent text-slatebase" : "text-slate-300 hover:bg-white/5"}`}>{l}</button>
            ))}
          </div>
          <div className="text-[10px] text-slate-400 mb-2 leading-relaxed">
            Sun <b className="text-white">{Math.round(sun.altitude)}°</b> {sun.altitude > 0 ? `in the ${compass(sun.azimuth)}` : "below horizon"} ·
            sunrise <b className="text-white">{fmtClock(sunT.sunrise)}</b> · sunset <b className="text-white">{fmtClock(sunT.sunset)}</b>
          </div>
          <div className="grid grid-cols-2 gap-2 mb-2">
            <div>
              <div className="text-[9px] uppercase text-slate-500 mb-0.5">Camera</div>
              <select value={camMode} onChange={(e) => setCamMode(e.target.value)} className="w-full bg-panelLight text-[11px] rounded-md p-1.5 border border-white/10 text-white">
                <option value="auto">Auto ({isNight ? "thermal" : "daylight"})</option>
                <option value="day">Daylight — {sensors.day.name}</option>
                {sensors.zoom && <option value="zoom">Zoom — {sensors.zoom.name}</option>}
                <option value="thermal">Thermal — {sensors.thermal.name}</option>
              </select>
            </div>
            <div>
              <div className="text-[9px] uppercase text-slate-500 mb-0.5">Detail needed</div>
              <select value={targetGsd} onChange={(e) => setTargetGsd(Number(e.target.value))} className="w-full bg-panelLight text-[11px] rounded-md p-1.5 border border-white/10 text-white">
                <option value={2}>2 cm/px — fine detail</option>
                <option value={5}>5 cm/px — people & vehicles</option>
                <option value={10}>10 cm/px — overview</option>
                <option value={20}>20 cm/px — wide area</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[10px] mb-2">
            <div className="bg-panelLight rounded p-1.5 border border-white/5">
              <div className="text-[8px] uppercase text-slate-500">Detail</div>
              <div className="font-mono font-bold" style={{ color: camInfo.gsd <= targetGsd * 1.05 ? "#22c55e" : "#f59e0b" }}>{camInfo.gsd.toFixed(1)} cm/px</div>
            </div>
            <div className="bg-panelLight rounded p-1.5 border border-white/5">
              <div className="text-[8px] uppercase text-slate-500">Image width</div>
              <div className="font-mono font-bold text-white">{camInfo.footprintM >= 1000 ? fmtKm(camInfo.footprintM) : `${Math.round(camInfo.footprintM)} m`}</div>
            </div>
            <div className="bg-panelLight rounded p-1.5 border border-white/5">
              <div className="text-[8px] uppercase text-slate-500">Cloud base</div>
              <div className="font-mono font-bold text-white">{camInfo.cloudBase != null ? `~${camInfo.cloudBase} m` : "clear"}</div>
            </div>
          </div>
          <div className="space-y-1">
            {camInfo.issues.map((r, i) => (
              <div key={i} className="text-[10px] flex items-start gap-1.5">
                <span className="mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: STATUS_COLOR[r.level] }} />
                <span className="text-slate-300">{r.text}</span>
              </div>
            ))}
          </div>
          {camInfo.gsd > targetGsd * 1.05 && (
            <div className="grid grid-cols-2 gap-1.5 mt-2">
              <ActionBtn onClick={() => { setAltitudeM(Math.max(50, Math.min(drone.maxAlt, Math.floor(camInfo.altForTarget / 10) * 10))); notify(`Altitude set for ${targetGsd} cm/px`); }}>
                ⇣ Fly at {Math.max(50, Math.floor(camInfo.altForTarget / 10) * 10)} m
              </ActionBtn>
              <ActionBtn onClick={() => { setRouteProfile("camera"); notify("Switched to Best-camera profile"); }}>📷 Best-camera route</ActionBtn>
            </div>
          )}
        </StepCard>

        <StepCard n="7" title="Route — Start & End" right={
          <button onClick={swapRoute} className="text-[10px] px-2 py-0.5 rounded border border-white/10 text-slate-300 hover:text-white hover:border-accent/50" title="Swap start and end">⇅ Swap</button>
        }>
          <PointPicker label="Start" color="#22c55e" siteId={startId} onSite={setStartId} custom={customStart} onCustom={setCustomStart} />
          <PointPicker label="End" color="#38bdf8" siteId={endId} onSite={setEndId} custom={customEnd} onCustom={setCustomEnd} />
          <div className="flex justify-between text-[10px] font-mono">
            <span className="text-slate-500">Route distance</span><span className="text-white">{fmtKm(distanceM)}</span>
          </div>
          {sameSite && <div className="text-[10px] text-bad mt-1">Start and end are the same point — add waypoints for a loop mission.</div>}
        </StepCard>

        <StepCard n="8" title="Waypoints & AI Planner" right={<span className="text-[10px] font-mono text-slate-400">{userPoints.length} yours · {detours.length} AI detours</span>}>
          <div className="grid grid-cols-2 gap-1.5 mb-2">
            <ActionBtn onClick={aiGenerate} disabled={!canPlan}>◈ AI Generate</ActionBtn>
            <ActionBtn onClick={() => setUserPoints([])} disabled={!userPoints.length}>✕ Clear all</ActionBtn>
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
            <span className="text-slate-300"><b className="text-sky-300">AI auto re-plan</b> — optimise order & zone detours</span>
            <input type="checkbox" checked={autoReplan} onChange={(e) => setAutoReplan(e.target.checked)} />
          </label>
          <label className={`flex items-center justify-between text-[10px] bg-panelLight rounded-lg px-2.5 py-2 border border-amber-400/20 mb-2 ${terrainInfo.heightmap && altRef === "takeoff" ? "cursor-pointer" : "opacity-50"}`}>
            <span className="text-slate-300"><b className="text-amber-300">⛰ Terrain bypass</b> — route around ridges</span>
            <input type="checkbox" checked={terrainBypass} disabled={!terrainInfo.heightmap || altRef !== "takeoff"} onChange={(e) => setTerrainBypass(e.target.checked)} />
          </label>

          {userPoints.length === 0 && (
            <div className="text-[10px] text-slate-500 text-center py-2">No waypoints yet — AI Generate, type lat/lng, or place them on the map in Mission Planner.</div>
          )}
          <div className="space-y-1.5">
            {userPoints.map((p, i) => (
              <div key={p.uid} className={`rounded-lg border p-2 ${p.locked ? "border-good/40 bg-good/5" : p.source === "detour" ? "border-warn/30 bg-warn/5" : "border-white/10 bg-panelLight"}`}>
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="text-[10px] font-black font-mono text-white w-10">{routeIndex.get(p.uid) || "—"}</span>
                  <span className="text-[8px] px-1.5 py-0.5 rounded font-bold" style={{ color: p.locked ? "#22c55e" : p.source === "detour" ? "#f59e0b" : "#94a3b8", border: "1px solid currentColor" }}>
                    {p.locked ? "PINNED" : p.source === "detour" ? "DETOUR" : "AI"}
                  </span>
                  {p.role && <span className="text-[10px] font-bold text-sky-300 truncate">{p.role}</span>}
                  <div className="flex-1" />
                  {!autoReplan && <>
                    <button onClick={() => movePoint(p.uid, -1)} disabled={i === 0} className="text-slate-500 hover:text-white disabled:opacity-30 text-[11px] px-1">▲</button>
                    <button onClick={() => movePoint(p.uid, 1)} disabled={i === userPoints.length - 1} className="text-slate-500 hover:text-white disabled:opacity-30 text-[11px] px-1">▼</button>
                  </>}
                  <button onClick={() => updatePoint(p.uid, { locked: !p.locked })} className={`text-[11px] px-1 ${p.locked ? "text-good" : "text-slate-500 hover:text-white"}`} title="Pin/unpin">📌</button>
                  <button onClick={() => removePoint(p.uid)} className="text-slate-500 hover:text-bad text-[11px] px-1" aria-label="Delete point">✕</button>
                </div>
                {p.why && <div className="text-[10px] text-slate-300 leading-snug mb-1.5">{p.why}</div>}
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
                <div key={d.id} className="text-[10px] bg-warn/5 border border-warn/25 rounded-md px-2 py-1 flex items-center gap-2">
                  <span className="font-mono text-warn w-9">{d.id}</span>
                  <span className="text-slate-300 flex-1 truncate">{d.action}</span>
                  <button onClick={() => pinDetour(d)} className="text-slate-400 hover:text-good" title="Pin as your own waypoint">📌</button>
                </div>
              ))}
            </div>
          )}

          <div className="mt-2 rounded-lg bg-black/25 border border-sky-400/20 p-2">
            <div className="text-[9px] uppercase tracking-wider text-sky-300 font-black mb-1">◈ AI planner log</div>
            {aiLog.map((l, i) => (
              <div key={i} className="text-[10px] flex items-start gap-1.5 py-0.5">
                <span className="mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: STATUS_COLOR[l.level] }} />
                <span className="text-slate-300">{l.text}</span>
              </div>
            ))}
          </div>
        </StepCard>

        <StepCard n="9" title="Pre-flight Checklist" tone={checksDone === activeChecks ? "#22c55e" : undefined} right={<span className="text-[10px] font-mono text-slate-400">{checksDone}/{activeChecks}</span>}>
          <div className="mb-2"><Bar frac={checksDone / activeChecks} color={checksDone === activeChecks ? "#22c55e" : "#f59e0b"} /></div>
          {isNight && <div className="text-[10px] text-indigo-300 mb-1.5">☾ Night flight — 4 extra night checks added below.</div>}
          <div className="space-y-1">
            {ALL_CHECKS.slice(0, activeChecks).map((item, i) => (
              <label key={item} className="flex items-center gap-2 text-[11px] cursor-pointer select-none py-0.5 group">
                <input type="checkbox" checked={checks[i]} onChange={() => setChecks((c) => c.map((v, j) => (j === i ? !v : v)))} className="accent-green-500" />
                <span className={checks[i] ? "text-slate-500 line-through" : "text-slate-200 group-hover:text-white"}>{item}</span>
              </label>
            ))}
          </div>
          <div className="flex gap-2 mt-2">
            <button onClick={() => setChecks(ALL_CHECKS.map((_, i) => i < activeChecks))} className="text-[10px] text-accent hover:underline">Mark all</button>
            <button onClick={() => setChecks(ALL_CHECKS.map(() => false))} className="text-[10px] text-slate-500 hover:underline">Clear</button>
          </div>
        </StepCard>

        <div className="sticky bottom-3 pt-1">
          <button onClick={goToMissionPlanner}
            className="w-full py-3.5 rounded-xl bg-good text-slatebase font-black text-sm hover:bg-good/90 transition shadow-lg shadow-good/30">
            {readiness.status === "NO-GO" ? "Open in Mission Planner (Fix Issues) →" : "Proceed to Mission Planner →"}
          </button>
        </div>
      </aside>

      {/* ───────── RIGHT — LIVE FEASIBILITY, READINESS & LAUNCH PANEL ───────── */}
      <section className="lg:col-span-7 xl:col-span-8 space-y-4 lg:sticky lg:top-4">

        {/* VERDICT BANNER */}
        <div className={`relative overflow-hidden rounded-2xl border ${cfg.border} ${cfg.glow} p-6 brackets`}
             style={{ background: `linear-gradient(120deg, ${cfg.color}20, transparent 65%)` }}>
          <div className="absolute -right-24 -top-24 w-72 h-72 rounded-full blur-[80px]" style={{ background: `${cfg.color}35` }} />
          <div className="relative flex items-start justify-between flex-wrap gap-6">
            <div className="flex-1 min-w-[240px]">
              <div className="flex items-center gap-2 flex-wrap mb-2">
                <span className="text-[10px] uppercase tracking-[0.3em] text-slate-300 font-bold">Mission Readiness</span>
                {isNight && <Pill color="#818cf8">☾ NIGHT</Pill>}
                {terrain.strike && <Pill color="#ef4444">TERRAIN IMPACT</Pill>}
                <Pill color="#38bdf8">{mission?.name}</Pill>
              </div>
              <div className={`text-5xl font-black ${cfg.text} text-glow tracking-tight`}>{cfg.label}</div>
              <div className="text-[11px] text-slate-300 mt-2 font-mono">
                {drone.name} · {start?.name ?? "—"} → {end?.name ?? "—"} · {fmtKm(distanceM)} · {planAlt} m ({altRef === "takeoff" ? "rel" : "AGL"})
              </div>
              <div className="mt-4 space-y-1.5 max-w-xl">
                {readiness.blockers.map((b, i) => (
                  <div key={`b${i}`} className="text-[11px] flex items-start gap-2 text-red-200">
                    <span className="mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0 bg-bad" />{b}
                  </div>
                ))}
                {readiness.warnings.map((w, i) => (
                  <div key={`w${i}`} className="text-[11px] flex items-start gap-2 text-amber-100">
                    <span className="mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0 bg-warn" />{w}
                  </div>
                ))}
                {readiness.blockers.length === 0 && readiness.warnings.length === 0 && (
                  <div className="text-[11px] flex items-center gap-2 text-good font-bold">
                    <span className="w-1.5 h-1.5 rounded-full bg-good" /> All checks passed — ready to launch in Mission Planner.
                  </div>
                )}
              </div>
            </div>
            <div className="text-right flex-shrink-0 flex flex-col items-end justify-between gap-4">
              <div>
                <div className="text-[10px] uppercase text-slate-400 tracking-widest">Readiness Score</div>
                <div className="text-6xl font-black text-glow" style={{ color: cfg.color }}>{readiness.score}</div>
                <div className="text-[10px] uppercase text-slate-400 tracking-widest mt-1">/100 · Weather {wRisk.rating}</div>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={resetAll} className="px-3 py-2.5 rounded-xl border border-white/15 text-slate-300 hover:text-white text-xs font-bold transition">
                  ↺ Reset
                </button>
                <button onClick={goToMissionPlanner}
                  className="px-5 py-2.5 rounded-xl bg-good text-slatebase font-black text-xs hover:bg-good/90 transition shadow-lg shadow-good/30">
                  Go to Mission Planner →
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* METRIC GRID */}
        <div className="grid md:grid-cols-3 gap-3">
          <MetricCard title="01 · Energy & Endurance" right={<Pill color={STATUS_COLOR[energy.status]}>{energy.status === "good" ? "OK" : energy.status === "warn" ? "TIGHT" : "SHORT"}</Pill>}>
            <div className="h-2.5 rounded bg-white/5 overflow-hidden flex mb-3 border border-white/5">
              <div title="Transit" style={{ width: `${(energy.transitMin / energy.availableMin) * 100}%`, background: "#22c55e" }} />
              <div title="Climb/desc" style={{ width: `${(energy.climbMin / energy.availableMin) * 100}%`, background: "#38bdf8" }} />
              <div title="Tasks" style={{ width: `${(energy.taskMin / energy.availableMin) * 100}%`, background: "#a855f7" }} />
              <div className="ml-auto" title="Reserve 20%" style={{ width: "20%", background: "repeating-linear-gradient(45deg,#ef444455 0 4px,transparent 4px 8px)" }} />
            </div>
            <Line k="Available" v={`${fmtMin(energy.availableMin)} min`} />
            <Line k="Required" v={`${fmtMin(energy.requiredMin)} min`} color={STATUS_COLOR[energy.status]} />
            <Line k="Margin (after 20%)" v={`${energy.marginMin >= 0 ? "+" : "−"}${fmtMin(Math.abs(energy.marginMin))} min`} color={STATUS_COLOR[energy.status]} />
            <Line k="Battery at landing" v={landingBattPct <= 0 ? "Runs dry" : `${Math.round(landingBattPct)}%`} color={landingBattPct <= 0 ? "#ef4444" : landingBattPct < 20 ? "#f59e0b" : "#22c55e"} />
            <Line k="Ground speed" v={`${energy.groundKmh.toFixed(0)} km/h`} />
          </MetricCard>

          <MetricCard title="02 · Weather & Wind" right={<Pill color={ratingColor}>{wRisk.rating} · {wRisk.score}</Pill>}>
            <Line k="Condition" v={weather.condition} />
            <Line k="Wind / Gust" v={`${weather.wind} / ${weather.gust} kt ${compass16(weather.windDir)}`} color={windColor} />
            <Line k="Drone wind limit" v={`${wLimit.kt} kt`} />
            <div className="my-2">
              <Bar frac={Math.min(1, windRatio)} color={windColor} />
            </div>
            <Line k="Temp / Rain" v={`${weather.temp}°C · ${weather.rain} mm/h`} />
            <Line k="Vis / Cloud base" v={`${weather.visibility} km · ${cloudBase != null ? `~${cloudBase} m` : "clear"}`} />
            {worstHead && worstHead.head > 2 && (
              <div className="text-[10px] text-amber-300 mt-2">Max headwind {Math.round(worstHead.head)} kt on {worstHead.from}→{worstHead.to}</div>
            )}
          </MetricCard>

          <MetricCard title="03 · Airspace, Terrain & Cam" right={<Pill color={geoBad.length || terrain.strike ? "#ef4444" : "#22c55e"}>{geoBad.length || terrain.strike ? "ACTION" : "CLEAR"}</Pill>}>
            <Line k="Geofence" v={geoBad.length ? `${geoBad.length} conflict` : geoWarn.length ? `${geoWarn.length} caution` : "Clear"} color={geoBad.length ? "#ef4444" : geoWarn.length ? "#f59e0b" : "#22c55e"} />
            <Line k="Terrain" v={!terrain.available ? "No DEM" : terrain.strike ? `IMPACT (${Math.round(terrain.strike.ridge)} m)` : `${Math.round(terrain.minClear ?? 0)} m clr`} color={terrain.strike ? "#ef4444" : terrainLow ? "#f59e0b" : "#22c55e"} />
            <Line k="Route risk" v={`${routeRisk}/100`} color={routeRiskColor} />
            <Line k="Camera" v={camInfo.cam.name} />
            <Line k="Image detail" v={`${camInfo.gsd.toFixed(1)} cm/px`} color={camInfo.gsd <= targetGsd * 1.05 ? "#22c55e" : "#f59e0b"} />
            <Line k="Checklist" v={`${checksDone} / ${activeChecks}`} color={checksDone === activeChecks ? "#22c55e" : "#f59e0b"} />
            {altRef === "takeoff" && (terrain.strike || terrainLow) && (
              <div className="mt-2">
                <ActionBtn primary onClick={applyTerrainFix}>⛰ Auto-raise to {Math.min(terrain.fix.maxNeeded, drone.maxAlt)} m</ActionBtn>
              </div>
            )}
          </MetricCard>
        </div>

        {/* ROUTE & ALTITUDE SETTINGS */}
        <div className="glass rounded-xl p-4 brackets">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <h3 className="text-[12px] font-black text-accent tracking-wider uppercase">◈ Route Profile & Terrain Settings</h3>
            <span className="text-[10px] text-slate-400 font-mono">{waypoints.length} waypoints · {detours.length} AI detours</span>
          </div>
          <div className="grid md:grid-cols-3 gap-3 text-[11px]">
            <div>
              <div className="text-[9px] uppercase text-slate-500 mb-1">Route Option</div>
              <div className="flex rounded-lg border border-white/10 overflow-hidden text-[10px] font-bold">
                {[["shortest", "➝ Shortest"], ["safest", "🛡 Safest"], ["camera", "📷 Camera"]].map(([k, l]) => (
                  <button key={k} onClick={() => setRouteProfile(k)} className={`flex-1 py-1.5 transition ${routeProfile === k ? "bg-accent text-slatebase" : "text-slate-300 hover:bg-white/5"}`}>{l}</button>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[9px] uppercase text-slate-500 mb-1">Altitude Reference</div>
              <select value={altRef} onChange={(e) => setAltRef(e.target.value)} className="w-full bg-panelLight rounded-lg px-2 py-1.5 border border-white/10 text-white text-[11px]">
                <option value="takeoff">Above take-off (DJI default)</option>
                <option value="terrain">Terrain-follow (AGL)</option>
              </select>
            </div>
            <div>
              <div className="text-[9px] uppercase text-slate-500 mb-1">Min Terrain Clearance (m)</div>
              <NumIn value={minClearM} min={0} max={1000} onChange={(v) => setMinClearM(Math.round(v))} ariaLabel="Minimum terrain clearance" />
            </div>
          </div>
        </div>

        {/* 24-HOUR WEATHER WINDOW */}
        <div className="glass rounded-xl p-4 brackets">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
            <h3 className="text-[12px] font-black text-accent tracking-wider uppercase">☁ 24-Hour Weather Window</h3>
            {bestWindow && (
              <button onClick={() => pickHour(bestWindow.hour)} className="text-[10px] px-2 py-1 rounded bg-good/15 text-good border border-good/40 font-bold hover:bg-good/25">
                ★ Best window {pad(bestWindow.hour)}:00 · risk {bestWindow.risk.score}
              </button>
            )}
          </div>
          <div className="flex items-end gap-[3px] h-[110px]">
            {hours.map((h) => {
              const c = ratingColorOf(h.risk.rating);
              const sel = h.hour === missionWhen.getHours();
              return (
                <button key={h.hour} onClick={() => pickHour(h.hour)}
                  title={`${pad(h.hour)}:00 · ${h.weather.condition} · ${h.weather.temp}°C · gust ${h.weather.gust} kt · risk ${h.risk.score} (${h.risk.rating})`}
                  className="flex-1 h-full flex flex-col justify-end items-center">
                  <div className="w-full rounded-t transition-all" style={{ height: `${Math.max(8, h.risk.score)}%`, background: c, opacity: sel ? 1 : 0.55, outline: sel ? "1px solid #fff" : "none" }} />
                  <div className={`text-[8px] font-mono mt-1 ${sel ? "text-white font-bold" : "text-slate-500"}`}>{pad(h.hour)}</div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {djiModal && <DroneDataModal drone={djiModal} weather={weather} onClose={() => setDjiModal(null)} />}

      {toast && (
        <div className="fixed bottom-6 right-6 z-[1100] glass rounded-lg px-4 py-2.5 border text-[12px] font-bold shadow-2xl"
          style={{ borderColor: `${STATUS_COLOR[toast.tone] || "#22c55e"}70`, color: STATUS_COLOR[toast.tone] || "#22c55e" }}>
          {toast.text}
        </div>
      )}
    </div>
  );
}