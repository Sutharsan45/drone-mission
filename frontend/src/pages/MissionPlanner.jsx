import React, { useState, useEffect, useMemo, useRef, useCallback, Suspense, lazy } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { MapContainer, TileLayer, Circle, Polyline, Marker, Popup, Rectangle, useMap, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

import { MISSION_TYPES } from "../data/missionTypes";
import { CRITICAL_AREAS } from "../data/criticalAreas";
import { platforms, launchSites } from "../data/jammuData";
import { DJI_DRONES } from "../data/djiDrones";
import { useTerrainData, analyzeTerrain, profileAt, elevationAt, legTerrainBlock, findTerrainBypass } from "../data/terrainData";
import { generateSmartWaypoints, tempAtElevation, snowIcingStatus } from "../utils/smartWaypoints";
import { buildRouteSuggestions } from "../utils/routeSuggestions";
import { PLATFORM_CLASSES, EW_MODES, auditWaypointDomains, auditRouteDomains } from "../utils/mountainAudit";
import DroneCamFeed from "../components/DroneCamFeed";

const MissionTerrain3D = lazy(() => import("../components/Terrain3D").then((m) => ({ default: m.MissionTerrain3D })));

/* ═══════════════════════════════════════════════════════════════════════════
   DRONE MISSION ASSIST — Mission Planner
   • Live In-Flight HUD: Compass, Weather/Icing, Wind, Cloud Clearance, Alt, Lat/Lng
   • 3 Suggested Routes (Direct, Safest, Best Camera) + clickable map previews
   • Compare Matrix (3 Routes + All Waypoints): highlighted Restricted Zones,
     detailed Weather/Wind, plain-English User View + 5 Mountain UAV Domains
   • Straight-line-first AI waypoints + 4-part operator Why? briefing
   • 4×–60× simulation playback + 3D Terrain & expandable Drone Cam feed
   ═══════════════════════════════════════════════════════════════════════════ */

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png",
  iconUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png",
  shadowUrl: "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png",
});

const startIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-hit"><div class="dma-site" style="--c:#22c55e">S</div></div>`, iconSize: [40, 40], iconAnchor: [20, 20] });
const endIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-hit"><div class="dma-site" style="--c:#38bdf8">E</div></div>`, iconSize: [40, 40], iconAnchor: [20, 20] });
const droneIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-drone"><span></span><b>✦</b></div>`, iconSize: [36, 36], iconAnchor: [18, 18] });
const strikeIcon = new L.DivIcon({ className: "dma-dot", html: `<div class="dma-strike"><span></span><b>✕</b></div>`, iconSize: [34, 34], iconAnchor: [17, 17] });

const iconCache = new Map();
function wpIcon(label, kind) {
  const key = `${label}|${kind}`;
  if (!iconCache.has(key)) {
    const c = kind === "detour" ? "#f59e0b" : kind === "locked" ? "#22c55e" : "#4ade80";
    iconCache.set(key, new L.DivIcon({
      className: "dma-dot",
      html: `<div class="dma-hit${kind === "detour" ? " fixed" : ""}"><div class="dma-wp ${kind}" style="--c:${c}">${label}</div></div>`,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
    }));
  }
  return iconCache.get(key);
}

const STATUS_COLOR = { good: "#22c55e", warn: "#f59e0b", bad: "#ef4444", near: "#f59e0b", info: "#38bdf8" };
const READY_COLOR = { GO: "#22c55e", CAUTION: "#f59e0b", "NO-GO": "#ef4444" };
const ACTIONS = ["Waypoint", "Survey", "Observe", "Hover", "Photo", "Orbit"];
const SIM_SPEEDS = [4, 8, 15, 25, 40, 60];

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

const SAVE_KEY = "dma.savedMissions.v1";
const DRAFT_KEY = "dma.planDraft.v1";
const PLAN_ROUTE = "/plan";

const MAP_LAYERS = {
  sat: {
    label: "Satellite",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attr: "Imagery © Esri",
    maxNativeZoom: 19,
  },
  street: {
    label: "Street",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attr: "© OpenStreetMap",
    maxNativeZoom: 19,
  },
  topo: {
    label: "Topo",
    url: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
    attr: "© OpenTopoMap",
    maxNativeZoom: 17,
  },
};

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
const DJI_PLATFORMS = (DJI_DRONES || []).map(djiToPlatform);
const ALL_PLATFORMS = [...(platforms || []), ...DJI_PLATFORMS];

/* ── Cameras & Daylight / Solar Helpers ───────────────────────────────────── */
const CAMERAS = {
  day: { name: "EO Wide 24mm", fovDeg: 74, pxW: 4000, nightOk: false },
  zoom: { name: "EO Zoom 70mm", fovDeg: 28, pxW: 4000, nightOk: false },
  thermal: { name: "LWIR Thermal 640", fovDeg: 45, pxW: 640, nightOk: true },
};

function footprintM(cam, aglM) {
  const h = Math.max(10, aglM || 100);
  return 2 * h * Math.tan(((cam.fovDeg || 60) * Math.PI) / 360);
}
function gsdCmOf(cam, aglM) {
  return (footprintM(cam, aglM) * 100) / Math.max(1, cam.pxW || 4000);
}
function altForGsd(cam, targetCm) {
  const halfTan = Math.tan(((cam.fovDeg || 60) * Math.PI) / 360) || 0.5;
  const foot = (Math.max(0.5, targetCm) * (cam.pxW || 4000)) / 100;
  return Math.round(foot / (2 * halfTan));
}

function solarElevDeg(date, lat = 32.73, lng = 74.86) {
  const startYear = new Date(date.getFullYear(), 0, 0);
  const doy = Math.floor((date - startYear) / 86400000);
  const utcHours = date.getUTCHours() + date.getUTCMinutes() / 60;
  const decl = 23.44 * Math.sin(((2 * Math.PI) / 365) * (doy - 81));
  const solarNoon = 12 - lng / 15;
  const ha = (utcHours - solarNoon) * 15;
  const latR = (lat * Math.PI) / 180;
  const decR = (decl * Math.PI) / 180;
  const haR = (ha * Math.PI) / 180;
  const sinE = Math.sin(latR) * Math.sin(decR) + Math.cos(latR) * Math.cos(decR) * Math.cos(haR);
  return (Math.asin(Math.max(-1, Math.min(1, sinE))) * 180) / Math.PI;
}

/* ── Geometry & Formatting ────────────────────────────────────────────────── */
const R_EARTH = 6371000;
const M_PER_DEG = 111320;
const toRad = (d) => (d * Math.PI) / 180;
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const validLL = (p) => p && isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const fmtKm = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);
const fmtMin = (m) => {
  if (!isFinite(m) || m < 0) return "—";
  const mm = Math.floor(m);
  const ss = Math.round((m - mm) * 60);
  return mm >= 60 ? `${Math.floor(mm / 60)}h ${mm % 60}m` : `${mm}m ${String(ss).padStart(2, "0")}s`;
};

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

function interpolatePath(path, legs, frac) {
  if (path.length === 0) return null;
  if (path.length === 1) return { ...path[0], leg: 0 };
  const total = legs[legs.length - 1].cumM;
  const target = clamp01(frac) * total;
  for (let i = 1; i < path.length; i++) {
    if (legs[i].cumM >= target) {
      const t = (target - legs[i - 1].cumM) / (legs[i].legM || 1);
      const a = path[i - 1], b = path[i];
      return {
        lat: a.lat + (b.lat - a.lat) * t,
        lng: a.lng + (b.lng - a.lng) * t,
        alt: Math.round(a.alt + (b.alt - a.alt) * t),
        leg: i,
        nextId: b.id,
      };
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

/* ═══ AI ROUTE OPTIMIZER ═══════════════════════════════════════════════════ */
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

const zoneKindLabel = (k) => (k === "red" ? "no-fly zone" : k === "yellow" ? "caution zone" : "sensitive area");

function detourLeg(a, b, zones, altitudeM, depth = 0, note = "") {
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
  const shiftM = Math.round(z.radiusM * 1.35 - h.dist);
  const D = {
    ...fromLocal(z, { x: ux * z.radiusM * 1.35, y: uy * z.radiusM * 1.35 }),
    alt: altitudeM,
    action: `Detour — avoid ${z.name}`,
    source: "detour",
    kind: "zone",
    zone: z.name,
    role: `Airspace bypass around ${z.name}`,
    deviationM: Math.max(50, shiftM),
    deviationDir: "offset",
    why: `Keeps the drone ${fmtKm(z.radiusM * 0.35)} outside ${z.name} (${zoneKindLabel(z.kind)}). Flying straight would have cut ${fmtKm(Math.max(0, z.radiusM - h.dist))} into it.${note}`,
    ifRemoved: `Removing this turn sends the straight leg ${fmtKm(Math.max(0, z.radiusM - h.dist))} into ${z.name}.`,
  };
  return [...detourLeg(a, D, zones, altitudeM, depth + 1, note), D, ...detourLeg(D, b, zones, altitudeM, depth + 1, note)];
}

function optimizeRoute({ start, end, points, areas, altitudeM, missionTypeId, terrainOpts, zoneScale = 1 }) {
  const note = zoneScale > 1 ? ` (Safest route: zones padded by +${Math.round((zoneScale - 1) * 100)}%.)` : "";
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
  if (before - after > 50) {
    log.push({
      level: "good",
      text: `Re-ordered ${kept.length} points for shortest path — saved ${(before - after) / 1000 >= 0.1 ? ((before - after) / 1000).toFixed(1) + " km" : Math.round(before - after) + " m"}`,
    });
  }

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
        const pts = by.map((p) => {
          const devM = Math.round(segApproach(a, b, p).dist);
          return ridge != null
            ? {
                ...p,
                alt: legAlt,
                action: `Terrain bypass — ridge ${Math.round(ridge)} m`,
                source: "detour",
                kind: "terrain",
                role: `Ridge bypass (${Math.round(ridge)} m peak)`,
                deviationM: devM,
                deviationDir: "bypass",
                why: `Goes around a ${Math.round(ridge)} m ridge. Flying straight would need ${needAlt} m above take-off; this path stays at ${legAlt} m and keeps at least ${minClear} m above ground.${zoneBlock ? ` Also stays clear of ${zoneBlock.name}.` : ""}`,
                ifRemoved: `Removing this bypass drives the straight track into the ${Math.round(ridge)} m ridge unless you raise altitude to ≥ ${needAlt} m.`,
              }
            : {
                ...p,
                alt: legAlt,
                action: `Detour — avoid ${zoneBlock.name}`,
                source: "detour",
                kind: "zone",
                zone: zoneBlock.name,
                role: `Airspace & terrain bypass around ${zoneBlock.name}`,
                deviationM: devM,
                deviationDir: "bypass",
                why: `Keeps clear of ${zoneBlock.name} (${zoneKindLabel(zoneBlock.kind)}) over terrain safe at ${legAlt} m.${note}`,
                ifRemoved: `Removing this detour cuts straight into ${zoneBlock.name}.`,
              };
        });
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
    const det = detourLeg(a, b, avoidZones, altitudeM, 0, note);
    det.forEach((d) => detourZones.set(d.zone, (detourZones.get(d.zone) || 0) + 1));
    out.push(...det);
  }
  detourZones.forEach((n, zone) => log.push({ level: "info", text: `Routed around ${zone} (+${n} detour point${n > 1 ? "s" : ""})` }));
  if (tAdded) log.push({ level: "info", text: `⛰ Terrain bypass: re-routed ${tLegs} leg${tLegs > 1 ? "s" : ""} around ridges (+${tAdded} points, +${(tExtra / 1000).toFixed(1)} km)` });

  let wp = 0, av = 0;
  const waypoints = out.map((p) => (p.source === "detour"
    ? { ...p, id: `AV${++av}`, label: p.kind === "terrain" ? "⛰" : "↷" }
    : { ...p, id: `WP${++wp}`, label: String(wp) }));

  if (!log.length) log.push({ level: "good", text: kept.length ? "Route already optimal — straight legs clear of hazards" : "Direct straight route is clear of restricted zones" });
  return { waypoints, log, savedM: Math.max(0, before - after) };
}

/* ═══ FLIGHT-PLAN STANDARDS ════════════════════════════════════════════════ */
const CORRIDOR_M = 250;
const LINK_FREQ_GHZ = 2.4;
const GCS_ANT_M = 2;
const TASK_RE = /hover|loiter|orbit|scan|survey|observe|capture|photo|inspect/i;
const WP_TYPES = {
  LP: "Launch point", LZ: "Landing zone", TP: "Turn point", CP: "Checkpoint", OP: "Observation point", SV: "Survey point",
};
function wpType(p) {
  if (p.id === "START") return { code: "LP", name: WP_TYPES.LP };
  if (p.id === "END") return { code: "LZ", name: WP_TYPES.LZ };
  if (p.source === "detour") return { code: "TP", name: p.kind === "terrain" ? "Turn point (terrain)" : "Turn point (airspace)" };
  if (/survey/i.test(p.action || "")) return { code: "SV", name: WP_TYPES.SV };
  if (TASK_RE.test(p.action || "")) return { code: "OP", name: WP_TYPES.OP };
  return { code: "CP", name: WP_TYPES.CP };
}

function latLngToUTM(lat, lng) {
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const zone = Math.floor((lng + 180) / 6) + 1;
  const lon0 = toRad((zone - 1) * 6 - 180 + 3);
  const p = toRad(lat), l = toRad(lng);
  const N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2), T = Math.tan(p) ** 2, C = ep2 * Math.cos(p) ** 2, A = Math.cos(p) * (l - lon0);
  const M = a * ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * p
    - ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * p)
    + ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * p)
    - ((35 * e2 ** 3) / 3072) * Math.sin(6 * p));
  const easting = k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120) + 500000;
  let northing = k0 * (M + N * Math.tan(p) * ((A * A) / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 + ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720));
  if (lat < 0) northing += 10000000;
  return { zone, easting, northing };
}
function toMGRS(lat, lng, digits = 5) {
  if (lat < -80 || lat > 84) return "—";
  const { zone, easting, northing } = latLngToUTM(lat, lng);
  const band = "CDEFGHJKLMNPQRSTUVWXX"[Math.floor((lat + 80) / 8)];
  const col = ["ABCDEFGH", "JKLMNPQR", "STUVWXYZ"][(zone - 1) % 3][Math.floor(easting / 100000) - 1];
  const row = "ABCDEFGHJKLMNPQRSTUV"[(Math.floor(northing / 100000) + (zone % 2 === 0 ? 5 : 0)) % 20];
  const e = String(Math.floor(easting % 100000)).padStart(5, "0").slice(0, digits);
  const n = String(Math.floor(northing % 100000)).padStart(5, "0").slice(0, digits);
  return `${zone}${band} ${col}${row} ${e} ${n}`;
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
    D,
    obsElev: worst.g,
    obsDistM: worst.d1,
    margin: worst.margin,
  };
}

/* ═══ WIND, WEATHER & ICING ════════════════════════════════════════════════ */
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
    if (L < 30) continue;
    const brg = bearingDeg(a, b);
    const rel = toRad(brg - (weather.windDir ?? 270));
    const head = (weather.wind ?? 0) * Math.cos(rel);
    const cross = Math.abs((weather.wind ?? 0) * Math.sin(rel));
    const gsKmh = Math.max(5, cruiseKmh - head * 1.852);
    out.push({ i, from: a.id, to: b.id, L, brg, head, cross, gsKmh, mid: { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 } });
  }
  return out;
}
function windLimitKt(drone) {
  if (drone?.isDJI) {
    const ms = parseFloat(drone.dji?.maxWindResist);
    if (ms) return { kt: Math.round(ms * 1.944), src: `${drone.dji.name} spec (${ms} m/s)` };
  }
  const own = drone?.maxWind_kt ?? drone?.windLimitKt ?? drone?.maxWindKt;
  if (Number.isFinite(own)) return { kt: own, src: "platform data" };
  const fixedWing = /fixed|wing/i.test(drone?.name || "");
  return { kt: fixedWing ? 30 : 23, src: fixedWing ? "typical fixed-wing" : "typical multirotor" };
}
const compass16 = (deg) => ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"][Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

function normalizeIcing(raw, tempC, weather) {
  if (raw && typeof raw === "object") {
    const level = raw.level || (raw.severity === "high" || raw.icing ? "bad" : raw.severity === "moderate" ? "warn" : "good");
    const label = raw.label || raw.status || raw.text || (level === "bad" ? "Snow / Icing" : level === "warn" ? "Cold / Frost" : "No icing");
    const detail = raw.detail || raw.reason || raw.note || "";
    return { level, label, detail };
  }
  if (typeof raw === "string") {
    const bad = /ice|icing|snow|freez|severe/i.test(raw);
    const warn = /cold|frost|caution|marginal/i.test(raw);
    return { level: bad ? "bad" : warn ? "warn" : "good", label: raw, detail: "" };
  }
  const wet = (weather?.rain ?? 0) > 0 || (weather?.cloud ?? 0) > 75 || (weather?.vis ?? 10) < 4;
  if (tempC <= 0 && wet) return { level: "bad", label: "Snow / Icing risk", detail: `${tempC.toFixed(1)}°C with moisture` };
  if (tempC <= 2) return { level: "warn", label: "Near-freezing", detail: `${tempC.toFixed(1)}°C — monitor props & battery` };
  return { level: "good", label: "No icing", detail: `${tempC.toFixed(1)}°C` };
}

const WEATHER_PRESETS = [
  { id: "clear", name: "Clear VFR", temp: 22, wind: 7, gust: 11, windDir: 280, rain: 0, vis: 12, cloud: 15, cloudBaseM: 2200 },
  { id: "breezy", name: "Mountain Gusts", temp: 14, wind: 17, gust: 25, windDir: 310, rain: 0, vis: 10, cloud: 40, cloudBaseM: 1500 },
  { id: "rain", name: "Monsoon Shower", temp: 16, wind: 14, gust: 21, windDir: 220, rain: 4.5, vis: 4, cloud: 85, cloudBaseM: 450 },
  { id: "snow", name: "High-Alt Snow / Icing", temp: 2, wind: 15, gust: 22, windDir: 330, rain: 1.8, vis: 3.5, cloud: 90, cloudBaseM: 500 },
];

/* ═══ ROUTE PROFILES ═══════════════════════════════════════════════════════ */
const PROFILES = {
  shortest: {
    label: "Shortest", icon: "➝", color: "#38bdf8", zoneScale: 1, clearMul: 1,
    blurb: "Most direct legal path: least flying time and battery.",
  },
  safest: {
    label: "Safest", icon: "🛡", color: "#22c55e", zoneScale: 1.5, clearMul: 2,
    blurb: "Pads every zone by 50% and doubles terrain clearance.",
  },
  camera: {
    label: "Best camera", icon: "📷", color: "#a855f7", zoneScale: 1, clearMul: 1, camera: true,
    blurb: "Flies lower for sharper GSD detail while staying clear of terrain.",
  },
};

/* ═══ ENERGY & READINESS ═══════════════════════════════════════════════════ */
const BINGO_PCT = 25;
const JOKER_PCT = 35;

function computeEnergy({ drone, payloadKg, altitudeM, distanceM, weather, legWindList, launchElevM = 300 }) {
  const baseEndur = drone?.endurance_sea || 35;
  const baseRangeKm = drone?.range_sea || 20;
  const cruiseKmh = Math.max(18, Math.min(85, (baseRangeKm / (baseEndur / 60)) || 42));
  const altAMSL = launchElevM + altitudeM;
  const altFactor = Math.max(0.6, 1 - Math.max(0, altAMSL - 500) / 14000);
  const coldFactor = weather.temp < 5 ? Math.max(0.65, 1 - (5 - weather.temp) * 0.022) : 1;
  const maxPay = drone?.isDJI ? 0 : (drone?.payload || 2);
  const payRatio = maxPay > 0 ? Math.min(1.3, payloadKg / maxPay) : 0;
  const payFactor = drone?.isDJI ? 1 : Math.max(0.65, 1 - payRatio * 0.28);
  const effEndur = Math.max(5, baseEndur * altFactor * coldFactor * payFactor);

  let flightMin = 0;
  if (legWindList && legWindList.length) {
    for (const lw of legWindList) flightMin += ((lw.L / 1000) / lw.gsKmh) * 60;
  } else {
    flightMin = ((distanceM / 1000) / cruiseKmh) * 60;
  }
  if (distanceM > 0) flightMin += 1.2;
  const groundKmh = flightMin > 0 ? (distanceM / 1000) / (flightMin / 60) : cruiseKmh;
  const battUsedPct = Math.min(130, (flightMin / effEndur) * 100);
  const battRemainPct = Math.max(0, 100 - battUsedPct);
  return { cruiseKmh, groundKmh, effEndur, flightMin, battUsedPct, battRemainPct, altFactor, coldFactor, payFactor };
}

/* ═══ MAP HELPERS ══════════════════════════════════════════════════════════ */
function MapBridge({ mapRef, addMode, onAdd }) {
  const map = useMap();
  useEffect(() => { mapRef.current = map; }, [map, mapRef]);
  useMapEvents({
    click(e) {
      if (addMode) onAdd({ lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) });
    },
  });
  return null;
}

function downloadFile(name, content, mime = "text/plain") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ═══ MAIN COMPONENT ═══════════════════════════════════════════════════════ */
export default function MissionPlanner() {
  const location = useLocation();
  const navigate = useNavigate();

  // Hydrate draft passed from PlanPage (Router state first, then localStorage)
  const initialDraft = useMemo(() => {
    const fromState = location.state?.planDraft;
    if (fromState?.params) return fromState;
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.params) return parsed;
      }
    } catch { /* ignore */ }
    return null;
  }, [location.state]);

  const dp = initialDraft?.params || {};
  const defaultStart = launchSites?.[0]?.id || "CUSTOM";
  const defaultEnd = launchSites?.[1]?.id || launchSites?.[0]?.id || "CUSTOM";
  const defaultDrone = ALL_PLATFORMS?.[0]?.id || "P1";
  const defaultMission = MISSION_TYPES?.[0]?.id || "RECON";

  // Must stay declared BEFORE userPoints state initializer (avoids TDZ)
  const uidRef = useRef(1);
  const nextUid = () => `u_${uidRef.current++}`;

  /* ── Planning parameters ── */
  const [missionTypeId, setMissionTypeId] = useState(dp.missionTypeId || defaultMission);
  const [droneId, setDroneId] = useState(dp.droneId || defaultDrone);
  const [payloadKg, setPayloadKg] = useState(dp.payloadKg ?? 1);
  const [altitudeM, setAltitudeM] = useState(dp.altitudeM ?? 120);
  const [altRef, setAltRef] = useState(dp.altRef || "AGL");
  const [startId, setStartId] = useState(dp.startId || defaultStart);
  const [endId, setEndId] = useState(dp.endId || defaultEnd);
  const [customStart, setCustomStart] = useState(dp.customStart || { lat: 32.7266, lng: 74.8570, name: "Custom Start" });
  const [customEnd, setCustomEnd] = useState(dp.customEnd || { lat: 32.8150, lng: 74.9450, name: "Custom End" });
  const [missionDate, setMissionDate] = useState(dp.missionDate || new Date().toISOString().slice(0, 10));
  const [missionTime, setMissionTime] = useState(dp.missionTime || "09:30");

  const [autoReplan, setAutoReplan] = useState(dp.autoReplan ?? true);
  const [terrainBypass, setTerrainBypass] = useState(dp.terrainBypass ?? true);
  const [minClearM, setMinClearM] = useState(dp.minClearM ?? 60);
  const [routeProfile, setRouteProfile] = useState(dp.routeProfile || "shortest");
  const [lightMode, setLightMode] = useState(dp.lightMode || "auto");
  const [camMode, setCamMode] = useState(dp.camMode || "auto");
  const [targetGsd, setTargetGsd] = useState(dp.targetGsd ?? 4.0);

  const [userPoints, setUserPoints] = useState(() => {
    const src = initialDraft?.userPoints;
    if (Array.isArray(src) && src.length) {
      return src.map((p) => ({
        uid: nextUid(),
        lat: p.lat,
        lng: p.lng,
        alt: p.alt,
        action: p.action || "Waypoint",
        locked: !!p.locked,
        source: p.source || "ai",
        kind: p.kind,
        role: p.role,
        why: p.why,
        ifRemoved: p.ifRemoved,
        deviationM: p.deviationM,
        deviationDir: p.deviationDir,
      }));
    }
    return [];
  });

  const [checks, setChecks] = useState(() => (initialDraft?.checks && typeof initialDraft.checks === "object" ? initialDraft.checks : {}));

  /* ── Weather state ── */
  const [weatherPresetId, setWeatherPresetId] = useState("clear");
  const [weather, setWeather] = useState(WEATHER_PRESETS[0]);
  const [weatherSrc, setWeatherSrc] = useState("Preset");
  const [hourly24, setHourly24] = useState([]);

  /* ── UI & Workspace state ── */
  const [leftOpen, setLeftOpen] = useState(!initialDraft);
  const [view, setView] = useState("2d");
  const [mapLayer, setMapLayer] = useState("sat");
  const [addMode, setAddMode] = useState(false);
  const [camFeedOpen, setCamFeedOpen] = useState(true);
  const [hudExpanded, setHudExpanded] = useState(true);
  const [showProfileChart, setShowProfileChart] = useState(true);
  const [selectedWpId, setSelectedWpId] = useState(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [routesModalOpen, setRoutesModalOpen] = useState(false);
  const [compareTab, setCompareTab] = useState("routes");
  const [compareDomain, setCompareDomain] = useState("overview");
  const [compareFilter, setCompareFilter] = useState("all");
  const [platformClass, setPlatformClass] = useState(dp.platformClass || "quad");
  const [ewMode, setEwMode] = useState(dp.ewMode || "permissive");
  const [briefOpen, setBriefOpen] = useState(false);
  const [savedOpen, setSavedOpen] = useState(false);
  const [savedMissions, setSavedMissions] = useState(() => {
    try { return JSON.parse(localStorage.getItem(SAVE_KEY) || "[]"); } catch { return []; }
  });
  const [saveName, setSaveName] = useState("");
  const [toast, setToast] = useState(null);

  /* ── Simulation state (4×–60× playback) ── */
  const [playing, setPlaying] = useState(false);
  const [simFrac, setSimFrac] = useState(0);
  const [simSpeed, setSimSpeed] = useState(15);

  const mapRef = useRef(null);
  const showToast = useCallback((msg, tone = "info") => {
    setToast({ msg, tone });
    setTimeout(() => setToast((t) => (t?.msg === msg ? null : t)), 3200);
  }, []);

  /* ── Resolve Start / End / Drone / Mission / Time ── */
  const missionType = useMemo(() => MISSION_TYPES.find((m) => m.id === missionTypeId) || MISSION_TYPES[0], [missionTypeId]);
  const drone = useMemo(() => ALL_PLATFORMS.find((p) => p.id === droneId) || ALL_PLATFORMS[0], [droneId]);
  const wLimit = useMemo(() => windLimitKt(drone), [drone]);

  const start = useMemo(() => {
    if (startId === "CUSTOM") return validLL(customStart) ? { ...customStart, name: customStart.name || "Custom Start" } : null;
    return launchSites.find((s) => s.id === startId) || launchSites[0] || null;
  }, [startId, customStart]);

  const end = useMemo(() => {
    if (endId === "CUSTOM") return validLL(customEnd) ? { ...customEnd, name: customEnd.name || "Custom End" } : null;
    return launchSites.find((s) => s.id === endId) || launchSites[1] || launchSites[0] || null;
  }, [endId, customEnd]);

  const missionWhen = useMemo(() => {
    const d = new Date(`${missionDate}T${missionTime || "09:30"}:00`);
    return isNaN(d.getTime()) ? new Date() : d;
  }, [missionDate, missionTime]);

  const solarElev = useMemo(() => solarElevDeg(missionWhen, start?.lat ?? 32.73, start?.lng ?? 74.86), [missionWhen, start]);
  const isNight = lightMode === "night" || (lightMode === "auto" && solarElev < 3);

  const camInfo = useMemo(() => {
    const camKey = camMode === "auto" ? (isNight ? "thermal" : "day") : camMode;
    return { camKey, cam: CAMERAS[camKey] || CAMERAS.day };
  }, [camMode, isNight]);

  const activeProfile = PROFILES[routeProfile] || PROFILES.shortest;
  const planAlt = useMemo(() => {
    if (activeProfile.camera) {
      const ideal = altForGsd(camInfo.cam, targetGsd);
      return Math.max(40, Math.min(drone?.maxAlt || 500, ideal));
    }
    return Math.max(20, Math.min(drone?.maxAlt || 500, Number(altitudeM) || 120));
  }, [activeProfile, camInfo, targetGsd, altitudeM, drone]);

  const profMinClear = Math.round(minClearM * (activeProfile.clearMul || 1));

  /* ── Terrain dataset ── */
  const terrainState = useTerrainData();
  const terrainReady = !!(terrainState?.ready || terrainState?.loaded || (start && elevationAt(start.lat, start.lng) != null));
  const terrainBounds = terrainState?.bounds || null;

  /* ── Live Weather fetch (Open-Meteo) ── */
  const fetchLiveWeather = useCallback(async () => {
    if (!start) return;
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${start.lat}&longitude=${start.lng}&hourly=temperature_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation,visibility,cloud_cover&wind_speed_unit=kn&forecast_days=2&timezone=auto`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("Weather unavailable");
      const data = await res.json();
      const H = data.hourly;
      if (!H?.time?.length) throw new Error("Empty forecast");
      const targetIso = `${missionDate}T${String(missionWhen.getHours()).padStart(2, "0")}:00`;
      let idx = H.time.findIndex((t) => t === targetIso);
      if (idx < 0) idx = 0;
      const cloud = H.cloud_cover?.[idx] ?? 20;
      const rain = H.precipitation?.[idx] ?? 0;
      const visKm = Math.min(20, Math.max(0.5, (H.visibility?.[idx] ?? 12000) / 1000));
      setWeather({
        id: "live",
        name: "Live Forecast",
        temp: Math.round((H.temperature_2m?.[idx] ?? 20) * 10) / 10,
        wind: Math.round(H.wind_speed_10m?.[idx] ?? 8),
        gust: Math.round(H.wind_gusts_10m?.[idx] ?? 12),
        windDir: Math.round(H.wind_direction_10m?.[idx] ?? 270),
        rain: Math.round(rain * 10) / 10,
        vis: Math.round(visKm * 10) / 10,
        cloud: Math.round(cloud),
        cloudBaseM: rain > 1 ? 450 : cloud > 80 ? 700 : cloud > 50 ? 1300 : 2400,
      });
      setWeatherSrc("Live (Open-Meteo)");
      const slots = H.time.slice(0, 24).map((t, i) => {
        const w = H.wind_speed_10m?.[i] ?? 8;
        const g = H.wind_gusts_10m?.[i] ?? 12;
        const r = H.precipitation?.[i] ?? 0;
        const v = (H.visibility?.[i] ?? 12000) / 1000;
        const score = (g > wLimit.kt || r > 3 || v < 2) ? "bad" : (w > wLimit.kt * 0.75 || r > 0.5 || v < 5) ? "warn" : "good";
        return { time: t.slice(11, 16), hour: t.slice(11, 13), wind: Math.round(w), rain: r, score };
      });
      setHourly24(slots);
      showToast("Updated live weather forecast", "good");
    } catch {
      setWeatherSrc("Preset (offline)");
      showToast("Live weather unreachable — using preset", "warn");
    }
  }, [start, missionDate, missionWhen, wLimit.kt, showToast]);

  /* ── Scaled Critical Areas for active route profile ── */
  const scaledAreas = useMemo(() => {
    const s = activeProfile.zoneScale || 1;
    return CRITICAL_AREAS.map((a) => ({ ...a, radiusM: Math.round(a.radiusM * s) }));
  }, [activeProfile.zoneScale]);

  /* ── Route optimization & path build ── */
  const launchElevEst = useMemo(() => {
    if (!start) return 300;
    const e = elevationAt(start.lat, start.lng);
    return e != null ? e : 300;
  }, [start, terrainReady]);

  const optimized = useMemo(() => {
    if (!autoReplan) {
      const labeled = userPoints.map((p, idx) => ({
        ...p,
        id: p.source === "detour" ? `AV${idx + 1}` : `WP${idx + 1}`,
        label: p.source === "detour" ? (p.kind === "terrain" ? "⛰" : "↷") : String(idx + 1),
        alt: p.alt ?? planAlt,
      }));
      return { waypoints: labeled, log: [{ level: "info", text: "Auto re-plan paused — using manual waypoint order" }], savedM: 0 };
    }
    return optimizeRoute({
      start,
      end,
      points: userPoints,
      areas: scaledAreas,
      altitudeM: planAlt,
      missionTypeId,
      zoneScale: activeProfile.zoneScale || 1,
      terrainOpts: { enabled: terrainBypass && terrainReady, minClearM: profMinClear, launchElev: launchElevEst },
    });
  }, [autoReplan, userPoints, start, end, scaledAreas, planAlt, missionTypeId, activeProfile.zoneScale, terrainBypass, terrainReady, profMinClear, launchElevEst]);

  const path = useMemo(() => buildPath(start, optimized.waypoints, end, planAlt), [start, optimized.waypoints, end, planAlt]);
  const legs = useMemo(() => legDistances(path), [path]);
  const distanceM = legs.length ? legs[legs.length - 1].cumM : 0;

  /* ── Terrain Analysis ── */
  const terrain = useMemo(() => {
    if (!path.length || !terrainReady) {
      return { available: false, launchElev: launchElevEst, samples: [], minClearM: null, strike: null };
    }
    try {
      const a = analyzeTerrain(path, { altitudeM: planAlt, altRef, minClearM: profMinClear });
      return a || { available: false, launchElev: launchElevEst, samples: [], minClearM: null, strike: null };
    } catch {
      return { available: false, launchElev: launchElevEst, samples: [], minClearM: null, strike: null };
    }
  }, [path, terrainReady, planAlt, altRef, profMinClear, launchElevEst]);

  /* ── Geofence, Wind, Energy & Readiness ── */
  const geofence = useMemo(() => geofenceCheck(path, CRITICAL_AREAS), [path]);

  const baseCruiseKmh = useMemo(() => {
    const endur = drone?.endurance_sea || 35;
    const rng = drone?.range_sea || 20;
    return Math.max(18, Math.min(85, (rng / (endur / 60)) || 42));
  }, [drone]);

  const legWindList = useMemo(() => legWinds(path, weather, baseCruiseKmh), [path, weather, baseCruiseKmh]);

  const energy = useMemo(() => computeEnergy({
    drone,
    payloadKg: drone?.isDJI ? 0 : payloadKg,
    altitudeM: planAlt,
    distanceM,
    weather,
    legWindList,
    launchElevM: terrain.launchElev ?? launchElevEst,
  }), [drone, payloadKg, planAlt, distanceM, weather, legWindList, terrain.launchElev, launchElevEst]);

  const readiness = useMemo(() => {
    const reasons = [];
    let verdict = "GO";
    const bump = (lvl) => {
      if (lvl === "NO-GO") verdict = "NO-GO";
      else if (lvl === "CAUTION" && verdict === "GO") verdict = "CAUTION";
    };

    if (!start || !end) { bump("NO-GO"); reasons.push({ level: "bad", text: "Set both launch and landing points" }); }
    if (terrain.strike) { bump("NO-GO"); reasons.push({ level: "bad", text: `Terrain impact predicted at ${fmtKm(terrain.strike.distM || 0)}` }); }
    else if (terrain.available && terrain.minClearM != null && terrain.minClearM < profMinClear) {
      bump("CAUTION");
      reasons.push({ level: "warn", text: `Min terrain clearance ${Math.round(terrain.minClearM)} m (< ${profMinClear} m target)` });
    }
    const redHits = geofence.filter((g) => g.severity === "bad");
    const warnHits = geofence.filter((g) => g.severity === "warn");
    if (redHits.length) { bump("NO-GO"); reasons.push({ level: "bad", text: `Crosses ${redHits.length} no-fly zone(s): ${redHits.map((h) => h.area.name).join(", ")}` }); }
    if (warnHits.length) { bump("CAUTION"); reasons.push({ level: "warn", text: `Enters caution zone: ${warnHits.map((h) => h.area.name).join(", ")}` }); }

    if (energy.battRemainPct < 10) { bump("NO-GO"); reasons.push({ level: "bad", text: `Insufficient battery (${Math.round(energy.battRemainPct)}% left)` }); }
    else if (energy.battRemainPct < BINGO_PCT) { bump("CAUTION"); reasons.push({ level: "warn", text: `Arrives below ${BINGO_PCT}% Bingo reserve (${Math.round(energy.battRemainPct)}% left)` }); }

    if (weather.gust > wLimit.kt) { bump("NO-GO"); reasons.push({ level: "bad", text: `Gusts ${weather.gust} kt exceed ${drone.name} limit (${wLimit.kt} kt)` }); }
    else if (weather.wind > wLimit.kt * 0.75) { bump("CAUTION"); reasons.push({ level: "warn", text: `Strong wind ${weather.wind} kt (limit ${wLimit.kt} kt)` }); }

    const cruiseTemp = tempAtElevation(weather.temp, (terrain.launchElev ?? launchElevEst) + planAlt, terrain.launchElev ?? launchElevEst);
    const cruiseIce = normalizeIcing(snowIcingStatus(cruiseTemp, weather), cruiseTemp, weather);
    if (cruiseIce.level === "bad") { bump("NO-GO"); reasons.push({ level: "bad", text: `Icing / snow hazard at cruise (${cruiseTemp.toFixed(1)}°C)` }); }
    else if (cruiseIce.level === "warn") { bump("CAUTION"); reasons.push({ level: "warn", text: `Near-freezing at cruise (${cruiseTemp.toFixed(1)}°C)` }); }

    if (weather.rain >= 3) { bump("NO-GO"); reasons.push({ level: "bad", text: `Heavy rain (${weather.rain} mm/h) — unsafe for electronics & optics` }); }
    else if (weather.rain > 0) { bump("CAUTION"); reasons.push({ level: "warn", text: `Light precipitation (${weather.rain} mm/h)` }); }

    if (isNight && camInfo.camKey !== "thermal") { bump("CAUTION"); reasons.push({ level: "warn", text: "Night mission with daylight EO camera — switch to Thermal" }); }
    if (!reasons.length) reasons.push({ level: "good", text: "All terrain, airspace, weather, icing and battery checks clear" });
    return { verdict, reasons };
  }, [start, end, terrain, profMinClear, geofence, energy.battRemainPct, weather, wLimit.kt, drone.name, launchElevEst, planAlt, isNight, camInfo.camKey]);

  /* ── Simulation loop (4×–60×, 50 ms tick) ── */
  const simActive = playing || simFrac > 0;
  const strikeFrac = terrain.strike?.frac ?? (terrain.strike?.distM && distanceM > 0 ? terrain.strike.distM / distanceM : null);
  const crashed = !!(strikeFrac != null && simFrac >= strikeFrac && simFrac > 0);
  const simElapsedMin = simFrac * (energy.flightMin || 1);
  const simBatteryPct = Math.max(0, 100 - simFrac * energy.battUsedPct);
  const batteryDead = simActive && simBatteryPct <= 0.1;

  useEffect(() => {
    if (!playing) return;
    if (crashed || batteryDead || simFrac >= 1) { setPlaying(false); return; }
    const totalSec = Math.max(10, (energy.flightMin || 1) * 60);
    const tickMs = 50;
    const id = setInterval(() => {
      setSimFrac((f) => {
        const next = f + ((tickMs / 1000) * simSpeed) / totalSec;
        if (strikeFrac != null && next >= strikeFrac) { setPlaying(false); return strikeFrac; }
        if (next >= 1) { setPlaying(false); return 1; }
        return next;
      });
    }, tickMs);
    return () => clearInterval(id);
  }, [playing, simSpeed, energy.flightMin, strikeFrac, crashed, batteryDead, simFrac]);

  const toggleSim = useCallback(() => {
    if (crashed || batteryDead || simFrac >= 1) { setSimFrac(0); setPlaying(true); }
    else setPlaying((p) => !p);
  }, [crashed, batteryDead, simFrac]);

  const resetSim = useCallback(() => { setPlaying(false); setSimFrac(0); }, []);

  /* ── 3 Suggested Routes (Direct, Safest, Best Camera) with live reasons ── */
  const suggested = useMemo(() => buildRouteSuggestions({
    start, end, missionTypeId, drone, payloadKg,
    baseAltitudeM: Number(altitudeM) || 120,
    minClearM, areas: CRITICAL_AREAS, weather, wLimit, camInfo, targetGsd,
    terrainReady: terrainReady && terrainBypass,
    launchElev: terrain.launchElev ?? launchElevEst,
    elevationAt, radioLOS, gcsAntM: GCS_ANT_M,
    optimizeRoute, buildPath, legDistances, analyzeTerrain, geofenceCheck,
    legWinds, computeEnergy, altForGsd, gsdCmOf, footprintM, isNight, bingoPct: BINGO_PCT,
  }), [start, end, missionTypeId, drone, payloadKg, altitudeM, minClearM, weather, wLimit, camInfo, targetGsd, terrainReady, terrainBypass, terrain.launchElev, launchElevEst, isNight]);

  const applySuggestedRoute = useCallback((r) => {
    setRouteProfile(r.id);
    setAltitudeM(r.cruiseAlt);
    setUserPoints(r.waypoints.map((p) => ({
      uid: nextUid(),
      lat: +Number(p.lat).toFixed(6),
      lng: +Number(p.lng).toFixed(6),
      alt: p.alt ?? r.cruiseAlt,
      action: p.action || defaultAction(missionTypeId),
      locked: !!p.locked,
      source: p.source || "ai",
      kind: p.kind,
      zone: p.zone,
      role: p.role,
      why: p.why,
      ifRemoved: p.ifRemoved,
      deviationM: p.deviationM,
      deviationDir: p.deviationDir,
    })));
    resetSim();
    setRoutesModalOpen(false);
    showToast(`Applied ${r.label} (${fmtKm(r.distanceM)}, ${r.cruiseAlt} m cruise)`, "good");
  }, [missionTypeId, resetSim, showToast]);

  const simPos = useMemo(() => (simActive ? interpolatePath(path, legs, simFrac) : null), [simActive, path, legs, simFrac]);
  const simProfile = terrain.available && simFrac > 0 ? profileAt(terrain, simFrac * distanceM) : null;

  /* ── Drone-cam feed data ── */
  const feedPos = simPos || (path[0] ? { lat: path[0].lat, lng: path[0].lng, alt: 0, leg: 1, nextId: path[1]?.id } : null);
  const feedLeg = Math.min(path.length - 1, Math.max(1, feedPos?.leg ?? 1));
  const feedHeading = path.length > 1 ? bearingDeg(path[feedLeg - 1], path[feedLeg]) : 0;
  const feedAgl = simProfile?.clear != null ? Math.max(5, simProfile.clear) : (simPos ? Math.max(10, simPos.alt) : planAlt);
  const feedLink = simPos && start && terrain.available && simProfile?.flight != null && terrain.launchElev != null
    ? radioLOS(start, terrain.launchElev + GCS_ANT_M, simPos, simProfile.flight).status
    : "clear";
  const hudRight = view === "3d" && camFeedOpen ? "right-[332px]" : "right-3";

  /* ── Live In-Flight HUD data (Compass, Weather, Wind, Cloud Clearance, Altitude, Lat/Lng) ── */
  const flightHud = useMemo(() => {
    const baseElev = terrain.launchElev ?? launchElevEst;
    const relM = Math.round(simPos ? simPos.alt : planAlt);
    const gndRaw = simProfile?.ground ?? (feedPos ? elevationAt(feedPos.lat, feedPos.lng) : null);
    const amslM = Math.round(simProfile?.flight ?? (baseElev + relM));
    const gndM = gndRaw != null ? Math.round(gndRaw) : Math.round(baseElev);
    const aglM = Math.max(0, Math.round(feedAgl));
    const hdgDeg = Math.round(((feedHeading % 360) + 360) % 360);
    const hdgCard = compass16(hdgDeg);
    const windDir = weather.windDir ?? 280;
    const relRad = toRad(hdgDeg - windDir);
    const headKt = Math.round((weather.wind ?? 0) * Math.cos(relRad));
    const crossKt = Math.round(Math.abs((weather.wind ?? 0) * Math.sin(relRad)));
    const tempC = tempAtElevation(weather.temp ?? 15, amslM, baseElev);
    const icing = normalizeIcing(snowIcingStatus(tempC, weather), tempC, weather);
    const cloudBaseM = weather.cloudBaseM || 1800;
    const cloudClearM = Math.round(cloudBaseM - aglM);
    const cloudStatus = cloudClearM <= 0 ? "bad" : cloudClearM < 150 ? "warn" : "good";
    return {
      hdgDeg, hdgCard, aglM, relM, amslM, gndM,
      windKt: weather.wind ?? 0, gustKt: weather.gust ?? 0, windDir, windCard: compass16(windDir),
      headKt, crossKt, tempC, icing,
      rain: weather.rain ?? 0, vis: weather.vis ?? 10,
      cloudBaseM, cloudClearM, cloudStatus,
      lat: feedPos?.lat ?? null, lng: feedPos?.lng ?? null,
      mgrs: feedPos ? toMGRS(feedPos.lat, feedPos.lng, 4) : "—",
    };
  }, [terrain.launchElev, launchElevEst, simPos, planAlt, simProfile, feedPos, feedAgl, feedHeading, weather]);

  useEffect(() => {
    if (playing) setHudExpanded(true);
  }, [playing]);

  /* ═══ WAYPOINT ASSESSMENT & 4-PART OPERATOR BRIEFING ═══════════════════════
     assessWaypoint MUST stay declared BEFORE briefWaypoint (avoids TDZ). */
  const assessWaypoint = useCallback((p, idx) => {
    const prev = idx > 0 ? path[idx - 1] : null;
    const legM = legs[idx]?.legM ?? 0;
    const cumM = legs[idx]?.cumM ?? 0;
    const frac = distanceM > 0 ? cumM / distanceM : 0;
    const baseElev = terrain.launchElev ?? launchElevEst;
    const gnd = elevationAt(p.lat, p.lng);
    const flightAMSL = baseElev + (p.alt ?? planAlt);
    const agl = gnd != null ? flightAMSL - gnd : (p.alt ?? planAlt);
    const clearStatus = agl < 0 ? "bad" : agl < profMinClear ? "warn" : "good";

    let nearestZone = null;
    for (const a of CRITICAL_AREAS) {
      const d = prev ? segApproach(prev, p, a).dist : haversine(p, a);
      const margin = d - a.radiusM;
      if (!nearestZone || margin < nearestZone.margin) nearestZone = { area: a, distM: d, margin };
    }
    const zoneStatus = !nearestZone ? "good"
      : nearestZone.margin < 0 ? (nearestZone.area.kind === "red" ? "bad" : "warn")
      : nearestZone.margin < 800 ? "warn" : "good";

    const lw = prev ? legWindList.find((w) => w.i === idx) : null;
    const headKt = lw ? lw.head : 0;
    const crossKt = lw ? lw.cross : 0;
    const brg = lw ? lw.brg : (prev ? bearingDeg(prev, p) : 0);
    const windStatus = (weather.gust > wLimit.kt || crossKt > wLimit.kt * 0.75) ? "bad"
      : (headKt > 12 || crossKt > 10 || weather.wind > wLimit.kt * 0.65) ? "warn" : "good";

    const tempC = tempAtElevation(weather.temp, flightAMSL, baseElev);
    const icing = normalizeIcing(snowIcingStatus(tempC, weather), tempC, weather);
    const rainBad = weather.rain >= 3 || (weather.cloudBaseM && agl >= weather.cloudBaseM);
    const rainWarn = weather.rain > 0 || weather.vis < 5 || (weather.cloudBaseM && agl >= weather.cloudBaseM * 0.85);
    const weatherStatus = (icing.level === "bad" || rainBad) ? "bad"
      : (icing.level === "warn" || rainWarn || windStatus === "warn") ? "warn" : "good";

    const los = start && idx > 0
      ? radioLOS(start, baseElev + GCS_ANT_M, p, flightAMSL)
      : { status: "clear", D: 0, margin: 999 };

    const etaMin = frac * (energy.flightMin || 0);
    const battArrival = Math.max(0, 100 - frac * (energy.battUsedPct || 0));
    const battStatus = battArrival < 10 ? "bad" : battArrival < BINGO_PCT ? "warn" : "good";

    const safeAgl = Math.max(10, agl);
    const gsdCm = gsdCmOf(camInfo.cam, safeAgl);
    const swathM = footprintM(camInfo.cam, safeAgl);

    const devM = p.deviationM != null
      ? Math.round(p.deviationM)
      : (start && end && idx > 0 && idx < path.length - 1 ? Math.round(segApproach(start, end, p).dist) : 0);
    const isDiverted = devM >= 60 || p.source === "detour";

    const worst = [clearStatus, zoneStatus, windStatus, weatherStatus, los.status === "blocked" ? "bad" : los.status === "marginal" ? "warn" : "good", battStatus];
    const overall = worst.includes("bad") ? "bad" : worst.includes("warn") ? "warn" : "good";

    return {
      idx, prev, legM, cumM, baseElev, gnd, flightAMSL, agl, clearStatus,
      nearestZone, zoneStatus, headKt, crossKt, brg, windStatus,
      tempC, icing, rainBad, rainWarn, weatherStatus,
      los, etaMin, battArrival, battStatus, gsdCm, swathM,
      devM, isDiverted, overall,
    };
  }, [path, legs, distanceM, terrain.launchElev, launchElevEst, planAlt, profMinClear, legWindList, weather, wLimit.kt, start, end, energy.flightMin, energy.battUsedPct, camInfo.cam]);

  const briefWaypoint = useCallback((p, idx) => {
    const a = assessWaypoint(p, idx);
    const prevId = a.prev ? (a.prev.id === "START" ? "LP" : a.prev.id) : null;
    const curId = p.id === "START" ? "LP" : p.id === "END" ? "LZ" : p.id;
    const wpt = wpType(p);

    const legTitle = prevId ? `1 · Leg ${prevId} → ${curId}` : `1 · Launch Point (${curId})`;
    const legBullets = [];
    if (prevId) {
      if (a.isDiverted) {
        legBullets.push(`Diverted ${fmtKm(a.devM)} ${p.deviationDir && p.deviationDir !== "offset" ? `(${p.deviationDir}) ` : ""}off the straight line.`);
        if (p.why) legBullets.push(`Why not straight: ${p.why}`);
      } else {
        legBullets.push(`Straight track (${fmtKm(a.legM)}, bearing ${String(Math.round(a.brg)).padStart(3, "0")}° ${compass16(a.brg)}) — no artificial zig-zag; straight corridor is usable.`);
        if (p.why) legBullets.push(p.why);
      }
      const windText = Math.abs(a.headKt) < 2
        ? `calm along-track, crosswind ${Math.round(a.crossKt)} kt`
        : `${a.headKt > 0 ? "headwind" : "tailwind"} ${Math.round(Math.abs(a.headKt))} kt, crosswind ${Math.round(a.crossKt)} kt (limit ${wLimit.kt} kt)`;
      const rainText = weather.rain > 0 ? `rain ${weather.rain} mm/h` : "dry (0 mm/h)";
      const visText = `vis ${weather.vis} km, cloud base ~${weather.cloudBaseM || 1500} m`;
      const iceText = `${a.tempC.toFixed(1)}°C at ${Math.round(a.flightAMSL)} m AMSL (${a.icing.label})`;
      const terrText = a.gnd != null ? `${Math.round(a.agl)} m AGL over ${Math.round(a.gnd)} m ground (min ${profMinClear} m)` : `${Math.round(a.agl)} m planned AGL`;
      const airText = a.nearestZone ? `${a.nearestZone.margin >= 0 ? `${fmtKm(a.nearestZone.margin)} clear of` : `${fmtKm(-a.nearestZone.margin)} INSIDE`} ${a.nearestZone.area.name}` : "clear of charted zones";
      const linkText = `radio LOS ${a.los.status.toUpperCase()}${a.los.margin != null && a.los.margin < 500 ? ` (${Math.round(a.los.margin)} m margin)` : ""}`;
      legBullets.push(`Conclusion — Terrain: ${terrText} · Airspace: ${airText} · Wind: ${windText} · Rain/Vis: ${rainText}, ${visText} · Snow/Icing: ${iceText} · Link: ${linkText}.`);
    } else {
      legBullets.push(`Take-off from ${p.name || "Launch Site"} at ${Math.round(a.baseElev)} m AMSL. Climbs to ${planAlt} m before starting leg 1.`);
      legBullets.push(`Surface weather: ${weather.temp}°C, wind ${weather.wind} kt (gust ${weather.gust} kt) from ${compass16(weather.windDir)}, ${weather.rain > 0 ? `rain ${weather.rain} mm/h` : "dry"}, vis ${weather.vis} km.`);
    }

    const roleBullets = [
      `${wpt.code} (${wpt.name}) — Action: ${p.action || "Waypoint"}${p.role ? ` · ${p.role}` : ""}.`,
      `Altitude ${p.alt ?? planAlt} m rel (${Math.round(a.flightAMSL)} m AMSL) · Camera ${camInfo.cam.name}: ${fmtKm(a.swathM)} swath at ${a.gsdCm.toFixed(1)} cm/px detail.`,
    ];

    const riskBullets = [
      `Clearance: ${Math.round(a.agl)} m AGL (${a.clearStatus === "good" ? "Safe" : a.clearStatus === "warn" ? "Low clearance" : "TERRAIN HIT"}) · Radio link: ${a.los.status.toUpperCase()}.`,
      `Arrival: ETA +${fmtMin(a.etaMin)} · Battery ~${Math.round(a.battArrival)}% (${a.battArrival < BINGO_PCT ? "Below Bingo!" : a.battArrival < JOKER_PCT ? "Near Joker" : "Healthy reserve"}).`,
      `Temp / Icing: ${a.tempC.toFixed(1)}°C (${a.icing.label}) · Wind: ${Math.round(a.crossKt)} kt crosswind.`,
    ];

    const remText = p.id === "START" || p.id === "END"
      ? "Required mission endpoint — cannot be removed (drag or choose another site to relocate)."
      : p.ifRemoved
        || (p.source === "detour"
          ? `Removing this bypass pulls the straight track back toward ${p.zone || "a terrain ridge / restricted zone"}.`
          : `Removing ${curId} straightens ${prevId || "prev"} → ${path[idx + 1]?.id || "next"}, saving a turn but skipping its ${p.action || "checkpoint"} check.`);

    return {
      assessment: a,
      sections: [
        { key: "leg", title: legTitle, bullets: legBullets },
        { key: "role", title: "2 · Mission Role & Action", bullets: roleBullets },
        { key: "risk", title: "3 · Risk & Safety Check", bullets: riskBullets },
        { key: "removed", title: "4 · What Happens If Removed", bullets: [remText] },
      ],
    };
  }, [assessWaypoint, weather, wLimit.kt, profMinClear, planAlt, camInfo.cam.name, path]);

  const explainWaypoint = useCallback((p, idx) => {
    const b = briefWaypoint(p, idx);
    return b.sections[0]?.bullets.join(" ") || p.why || "Mission waypoint.";
  }, [briefWaypoint]);

  const waypointBriefText = useCallback((p, idx) => {
    const b = briefWaypoint(p, idx);
    return b.sections.map((s) => `${s.title}\n${s.bullets.map((x) => `  • ${x}`).join("\n")}`).join("\n");
  }, [briefWaypoint]);

  /* ═══ MUTATIONS: WAYPOINTS, AI GENERATE, RE-PLAN ═══════════════════════════ */
  const addPoint = useCallback((ll) => {
    setUserPoints((pts) => [
      ...pts,
      {
        uid: nextUid(),
        lat: ll.lat,
        lng: ll.lng,
        alt: planAlt,
        action: defaultAction(missionTypeId),
        locked: true,
        source: "user",
        role: "Operator-pinned waypoint",
        why: "Manually added by operator on map.",
      },
    ]);
    setAddMode(false);
    showToast("Waypoint pinned", "good");
  }, [planAlt, missionTypeId, showToast]);

  const updatePoint = useCallback((uid, patch) => {
    setUserPoints((pts) => pts.map((p) => (p.uid === uid ? { ...p, ...patch, locked: patch.locked ?? true } : p)));
  }, []);

  const removePoint = useCallback((uid) => {
    setUserPoints((pts) => pts.filter((p) => p.uid !== uid));
  }, []);

  const aiGenerate = useCallback(() => {
    if (!start || !end) { showToast("Set Start and End points first", "warn"); return; }
    const res = generateSmartWaypoints({
      start,
      end,
      missionTypeId,
      altitudeM: planAlt,
      areas: scaledAreas,
      weather,
      wLimit,
      terrainReady: terrainReady && terrainBypass,
      launchElev: terrain.launchElev ?? launchElevEst,
      minClearM: profMinClear,
      elevationAt,
      radioLOS,
      gcsAntM: GCS_ANT_M,
    });
    const rawPts = Array.isArray(res) ? res : (res?.waypoints || []);
    const next = rawPts.map((p) => ({
      uid: nextUid(),
      lat: +Number(p.lat).toFixed(6),
      lng: +Number(p.lng).toFixed(6),
      alt: p.alt ?? planAlt,
      action: p.action || defaultAction(missionTypeId),
      locked: !!p.locked,
      source: p.source || "ai",
      kind: p.kind,
      role: p.role,
      why: p.why,
      ifRemoved: p.ifRemoved,
      deviationM: p.deviationM,
      deviationDir: p.deviationDir,
    }));
    setUserPoints(next);
    resetSim();
    const divertedCount = next.filter((x) => (x.deviationM || 0) >= 60 || x.source === "detour").length;
    showToast(
      `Generated ${next.length} straight-first waypoint${next.length === 1 ? "" : "s"}${divertedCount ? ` (${divertedCount} hazard deviation${divertedCount === 1 ? "" : "s"})` : " (all straight)"}`,
      "good",
    );
  }, [start, end, missionTypeId, planAlt, scaledAreas, weather, wLimit, terrainReady, terrainBypass, terrain.launchElev, launchElevEst, profMinClear, resetSim, showToast]);

  const aiReplanCommit = useCallback(() => {
    if (!start || !end) return;
    const res = optimizeRoute({
      start,
      end,
      points: userPoints,
      areas: scaledAreas,
      altitudeM: planAlt,
      missionTypeId,
      zoneScale: activeProfile.zoneScale || 1,
      terrainOpts: { enabled: terrainBypass && terrainReady, minClearM: profMinClear, launchElev: terrain.launchElev ?? launchElevEst },
    });
    setUserPoints(res.waypoints.map((p) => ({
      uid: p.uid || nextUid(),
      lat: p.lat,
      lng: p.lng,
      alt: p.alt ?? planAlt,
      action: p.action || "Waypoint",
      locked: !!p.locked,
      source: p.source || "ai",
      kind: p.kind,
      zone: p.zone,
      role: p.role,
      why: p.why,
      ifRemoved: p.ifRemoved,
      deviationM: p.deviationM,
      deviationDir: p.deviationDir,
    })));
    showToast("Route re-planned & committed", "good");
  }, [start, end, userPoints, scaledAreas, planAlt, missionTypeId, activeProfile.zoneScale, terrainBypass, terrainReady, profMinClear, terrain.launchElev, launchElevEst, showToast]);

  /* ── Save / Restore / Back to PlanPage ── */
  const snapshot = useCallback(() => ({
    id: `m_${Date.now()}`,
    name: saveName.trim() || `${missionType?.name || "Mission"} · ${start?.name || "Start"} → ${end?.name || "End"}`,
    savedAt: new Date().toISOString(),
    params: {
      missionTypeId, droneId, payloadKg, altitudeM, altRef,
      startId, endId, customStart, customEnd,
      missionDate, missionTime,
      autoReplan, terrainBypass, minClearM, routeProfile, lightMode, camMode, targetGsd, platformClass, ewMode,
    },
    userPoints: userPoints.map(({ lat, lng, alt, action, locked, source, kind, role, why, ifRemoved, deviationM, deviationDir }) => ({
      lat, lng, alt, action, locked, source, kind, role, why, ifRemoved, deviationM, deviationDir,
    })),
    checks,
  }), [saveName, missionType, start, end, missionTypeId, droneId, payloadKg, altitudeM, altRef, startId, endId, customStart, customEnd, missionDate, missionTime, autoReplan, terrainBypass, minClearM, routeProfile, lightMode, camMode, targetGsd, platformClass, ewMode, userPoints, checks]);

  const saveCurrentMission = () => {
    const snap = snapshot();
    const list = [snap, ...savedMissions].slice(0, 20);
    setSavedMissions(list);
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(list)); } catch { /* ignore */ }
    setSaveName("");
    showToast(`Saved "${snap.name}"`, "good");
  };

  const restoreMission = (snap) => {
    if (!snap?.params) return;
    const p = snap.params;
    setMissionTypeId(p.missionTypeId || defaultMission);
    setDroneId(p.droneId || defaultDrone);
    setPayloadKg(p.payloadKg ?? 1);
    setAltitudeM(p.altitudeM ?? 120);
    setAltRef(p.altRef || "AGL");
    setStartId(p.startId || defaultStart);
    setEndId(p.endId || defaultEnd);
    if (p.customStart) setCustomStart(p.customStart);
    if (p.customEnd) setCustomEnd(p.customEnd);
    if (p.missionDate) setMissionDate(p.missionDate);
    if (p.missionTime) setMissionTime(p.missionTime);
    setAutoReplan(p.autoReplan ?? true);
    setTerrainBypass(p.terrainBypass ?? true);
    setMinClearM(p.minClearM ?? 60);
    setRouteProfile(p.routeProfile || "shortest");
    setLightMode(p.lightMode || "auto");
    setCamMode(p.camMode || "auto");
    setTargetGsd(p.targetGsd ?? 4);
    if (p.platformClass) setPlatformClass(p.platformClass);
    if (p.ewMode) setEwMode(p.ewMode);
    setUserPoints((snap.userPoints || []).map((pt) => ({
      uid: nextUid(),
      lat: pt.lat,
      lng: pt.lng,
      alt: pt.alt,
      action: pt.action || "Waypoint",
      locked: !!pt.locked,
      source: pt.source || "ai",
      kind: pt.kind,
      role: pt.role,
      why: pt.why,
      ifRemoved: pt.ifRemoved,
      deviationM: pt.deviationM,
      deviationDir: pt.deviationDir,
    })));
    setChecks(snap.checks || {});
    setSavedOpen(false);
    resetSim();
    showToast(`Loaded "${snap.name}"`, "good");
  };

  const backToPlanSetup = () => {
    const draft = { ...snapshot(), fromPlanPage: true };
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* ignore */ }
    navigate(PLAN_ROUTE, { state: { planDraft: draft } });
  };

  /* ── Exports (JSON / KML / CSV) ── */
  const exportJSON = () => {
    downloadFile(`mission-${missionDate}.json`, JSON.stringify({ ...snapshot(), path, readiness, energy }, null, 2), "application/json");
    showToast("Exported JSON flight plan", "good");
  };
  const exportCSV = () => {
    const header = "Seq,ID,Type,Lat,Lng,MGRS,Alt_Rel_m,Action,Leg_m,Cum_m,Brief";
    const rows = path.map((p, i) => {
      const t = wpType(p).code;
      const mgrs = toMGRS(p.lat, p.lng, 4);
      const brief = explainWaypoint(p, i).replace(/"/g, '""');
      return `${i + 1},${p.id},${t},${p.lat.toFixed(6)},${p.lng.toFixed(6)},"${mgrs}",${p.alt ?? planAlt},"${p.action || ""}",${Math.round(legs[i]?.legM || 0)},${Math.round(legs[i]?.cumM || 0)},"${brief}"`;
    });
    downloadFile(`navlog-${missionDate}.csv`, [header, ...rows].join("\n"), "text/csv");
    showToast("Exported CSV nav log", "good");
  };
  const exportKML = () => {
    const coords = path.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)},${Math.round((terrain.launchElev ?? launchElevEst) + (p.alt ?? planAlt))}`).join(" ");
    const kml = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>DMA Mission ${missionDate}</name><Placemark><name>Route</name><LineString><altitudeMode>absolute</altitudeMode><coordinates>${coords}</coordinates></LineString></Placemark></Document></kml>`;
    downloadFile(`route-${missionDate}.kml`, kml, "application/vnd.google-earth.kml+xml");
    showToast("Exported KML route", "good");
  };

  /* ── Keyboard shortcuts ── */
  useEffect(() => {
    const onKey = (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target?.tagName)) return;
      if (e.key === "h" || e.key === "H") setLeftOpen((v) => !v);
      else if (e.key === " ") { e.preventDefault(); toggleSim(); }
      else if (e.key === "Escape") { setRoutesModalOpen(false); setCompareOpen(false); setBriefOpen(false); setSavedOpen(false); setSelectedWpId(null); setAddMode(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSim]);

  /* ── Fit map to route ── */
  const fitMap = useCallback(() => {
    if (!mapRef.current || path.length < 1) return;
    if (path.length === 1) { mapRef.current.setView([path[0].lat, path[0].lng], 13); return; }
    mapRef.current.fitBounds(L.latLngBounds(path.map((p) => [p.lat, p.lng])), { padding: [50, 50] });
  }, [path]);

  /* ── Checklist progress & Selected Waypoint Briefing ── */
  const activeChecks = isNight ? ALL_CHECKS : CHECKLIST;
  const checksDone = activeChecks.filter((c) => checks[c]).length;
  const selectedWpIdx = useMemo(() => (selectedWpId ? path.findIndex((p) => p.id === selectedWpId) : -1), [selectedWpId, path]);
  const selectedBrief = useMemo(() => (selectedWpIdx >= 0 ? briefWaypoint(path[selectedWpIdx], selectedWpIdx) : null), [selectedWpIdx, path, briefWaypoint]);

  /* ═══ COMPARE CENTER: ALL 3 ROUTES + ALL WAYPOINTS (5 DOMAINS + USER VIEW) ═ */
  const renderCompareModal = () => {
    if (!compareOpen) return null;

    const baseElev = terrain.launchElev ?? launchElevEst;
    const tallestPeakAMSL = path.reduce((m, p) => {
      const g = elevationAt(p.lat, p.lng);
      return g != null ? Math.max(m, g) : m;
    }, baseElev);

    const routeAudits = suggested.routes.map((r) => {
      const gf = geofenceCheck(r.path || [], CRITICAL_AREAS);
      const redZones = gf.filter((g) => g.severity === "bad");
      const warnZones = gf.filter((g) => g.severity === "warn");
      const nearZones = gf.filter((g) => g.severity === "near");
      const cloudClearM = Math.round((weather.cloudBaseM || 1800) - (r.maxWpAlt || r.cruiseAlt || planAlt));
      return {
        r, gf, redZones, warnZones, nearZones, cloudClearM,
        m: auditRouteDomains({
          route: r, baseElev, minClearM, weather, wLimit,
          platformClass, ewMode, camInfo, solarElev, start, areas: CRITICAL_AREAS,
          elevationAt, radioLOS, gcsAntM: GCS_ANT_M,
        }),
      };
    });

    const rows = path.map((p, i) => {
      const a = assessWaypoint(p, i);
      const m = auditWaypointDomains({
        p, prev: i > 0 ? path[i - 1] : null, next: path[i + 1] || null,
        idx: i, pathLength: path.length, legM: a.legM, brg: a.brg,
        baseElev, planAlt, minClearM: profMinClear, weather, wLimit,
        platformClass, ewMode, camInfo, solarElev, start, areas: CRITICAL_AREAS,
        elevationAt, radioLOS, gcsAntM: GCS_ANT_M, tallestPeakAMSL,
      });
      const cloudClearM = Math.round((weather.cloudBaseM || 1800) - a.agl);
      const insideRed = a.nearestZone && a.nearestZone.margin < 0 && a.nearestZone.area.kind === "red";
      const insideWarn = a.nearestZone && a.nearestZone.margin < 0 && a.nearestZone.area.kind !== "red";
      const nearZone = a.nearestZone && a.nearestZone.margin >= 0 && a.nearestZone.margin < 1000;
      const zoneTone = insideRed ? "bad" : (insideWarn || nearZone) ? "warn" : "good";
      return { p, i, a, m, cloudClearM, insideRed, insideWarn, nearZone, zoneTone };
    });

    const filtered = rows.filter(({ a, m, zoneTone }) => {
      if (compareFilter === "issues") return a.overall !== "good" || zoneTone !== "good" || m.aeroLevel !== "good" || m.weatherLevel !== "good" || m.commsLevel !== "good" || m.isrLevel !== "good" || m.threatLevel !== "good";
      if (compareFilter === "restricted") return zoneTone !== "good";
      if (compareFilter === "diverted") return a.isDiverted;
      if (compareFilter === "terrain") return a.clearStatus !== "good" || m.aeroLevel !== "good";
      if (compareFilter === "weather") return a.weatherStatus !== "good" || m.weatherLevel !== "good";
      if (compareFilter === "link") return a.los.status !== "clear" || m.commsLevel !== "good";
      return true;
    });

    const worstClear = rows.reduce((best, r) => (r.i > 0 && r.i < rows.length - 1 && (!best || r.a.agl < best.a.agl) ? r : best), null);
    const maxDA = rows.length ? Math.max(...rows.map((r) => r.m.densityAltM)) : baseElev;
    const safeRthRel = rows[0]?.m?.safeRthRelM ?? 150;
    const safeRthAMSL = rows[0]?.m?.safeRthAMSL ?? Math.round(tallestPeakAMSL + 100);
    const restrictedCount = rows.filter((r) => r.zoneTone !== "good").length;
    const redCount = rows.filter((r) => r.insideRed).length;
    const divertedCount = rows.filter((r) => r.a.isDiverted).length;
    const issueCount = rows.filter(({ a, m, zoneTone }) => a.overall !== "good" || zoneTone !== "good" || m.threatLevel === "bad" || m.weatherLevel === "bad" || m.commsLevel === "bad").length;

    const badge = (lvl, txt) => (
      <span className="inline-block text-[10px] font-bold px-1.5 py-0.5 rounded border" style={{
        color: STATUS_COLOR[lvl] || "#94a3b8",
        borderColor: `${STATUS_COLOR[lvl] || "#94a3b8"}66`,
        background: `${STATUS_COLOR[lvl] || "#94a3b8"}20`,
      }}>
        {txt}
      </span>
    );

    const routeMatrixRows = [
      {
        label: "Overall Verdict",
        sub: "GO / CAUTION / NO-GO",
        render: ({ r }) => (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="px-2.5 py-1 rounded-md font-black text-[11px]" style={{ background: `${READY_COLOR[r.verdict]}25`, color: READY_COLOR[r.verdict], border: `1px solid ${READY_COLOR[r.verdict]}77` }}>
              {r.verdict} · Risk {r.risk}/100
            </span>
            {r.id === suggested.recommendedId && <span className="text-[9.5px] px-2 py-0.5 rounded-full bg-emerald-500/25 text-emerald-200 border border-emerald-400/50 font-black">★ RECOMMENDED</span>}
          </div>
        ),
      },
      {
        label: "⛔ Restricted & Caution Airspace",
        sub: "No-fly zones & safety buffers",
        highlight: true,
        render: ({ redZones, warnZones, nearZones }) => {
          if (redZones.length) {
            return (
              <div className="p-2 rounded-lg bg-red-500/20 border border-red-500/70 space-y-1">
                <div className="text-[10.5px] font-black text-red-300">⛔ RESTRICTED BREACH ({redZones.length})</div>
                {redZones.map((z) => (
                  <div key={z.area.name} className="text-[10px] text-red-200">
                    • <b>{z.area.name}</b> — cuts {fmtKm(z.penetrationM)} inside no-fly zone
                  </div>
                ))}
              </div>
            );
          }
          if (warnZones.length || nearZones.length) {
            return (
              <div className="p-2 rounded-lg bg-amber-500/15 border border-amber-400/60 space-y-1">
                <div className="text-[10px] font-black text-amber-300">
                  ⚠ {warnZones.length ? `CAUTION ZONE (${warnZones.length})` : `NEAR RESTRICTED (${nearZones.length})`}
                </div>
                {[...warnZones, ...nearZones].slice(0, 2).map((z) => (
                  <div key={z.area.name} className="text-[10px] text-amber-100">
                    • <b>{z.area.name}</b> ({z.penetrationM != null ? `${fmtKm(z.penetrationM)} inside` : `+${fmtKm(z.clearanceM)} clear`})
                  </div>
                ))}
              </div>
            );
          }
          return (
            <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-400/40 text-emerald-300 text-[10px] font-bold">
              ✓ ALL CLEAR — Outside all restricted &amp; caution zones
            </div>
          );
        },
      },
      {
        label: "🌧 Detailed Weather & Cloud",
        sub: "Temp at alt, snow/icing, rain, vis, cloud margin",
        render: ({ r, cloudClearM }) => (
          <div className="space-y-1 text-[10px]">
            <div className="flex items-center gap-1.5 flex-wrap">
              {badge(r.icing?.level || "good", `${r.coldestC?.toFixed(1) ?? weather.temp}°C · ${r.icing?.label || "No Icing"}`)}
              {badge(cloudClearM <= 0 ? "bad" : cloudClearM < 150 ? "warn" : "good", cloudClearM > 0 ? `☁ +${cloudClearM}m below clouds` : "⚠ IN CLOUD")}
            </div>
            <div className="text-slate-300">
              {weather.rain > 0 ? `Rain/Snow: ${weather.rain} mm/h` : "Dry (0 mm/h)"} · Visibility: <b>{weather.vis} km</b> · Cloud base ~{weather.cloudBaseM || 1800} m
            </div>
          </div>
        ),
      },
      {
        label: "💨 Detailed Wind, Rotors & Tunneling",
        sub: "Speed/gust vs limit, windward/leeward, gorge Venturi",
        render: ({ m }) => m ? (
          <div className="space-y-1 text-[10px]">
            <div className="flex items-center gap-1.5 flex-wrap">
              {badge(weather.gust > wLimit.kt ? "bad" : weather.wind > wLimit.kt * 0.7 ? "warn" : "good", `${weather.wind}/${weather.gust} kt ${compass16(weather.windDir ?? 280)} (Limit ${wLimit.kt} kt)`)}
            </div>
            <div className="text-slate-200 font-semibold">{m.weather.headline}</div>
            <div className="text-slate-400">{m.weather.detail}</div>
          </div>
        ) : "—",
      },
      {
        label: "Distance, Time & Battery",
        sub: "Flight duration & Bingo reserve",
        render: ({ r }) => (
          <div className="font-mono text-[10.5px]">
            <div className="text-white font-bold">{fmtKm(r.distanceM)} · {fmtMin(r.flightMin)}</div>
            <div style={{ color: r.battRemainPct < 10 ? "#ef4444" : r.battRemainPct < BINGO_PCT ? "#f59e0b" : "#22c55e" }}>
              Finish Battery: <b>{Math.round(r.battRemainPct)}%</b> {r.extraM > 50 ? `(+${fmtKm(r.extraM)} detour)` : "(Straight track)"}
            </div>
          </div>
        ),
      },
      {
        label: "Altitude & Why It Changes",
        sub: "Climb / descent reasoning & camera detail",
        render: ({ r }) => (
          <div className="space-y-1 text-[10px]">
            <div className="font-mono text-sky-200 font-bold">{r.minWpAlt === r.maxWpAlt ? `${r.cruiseAlt} m rel` : `${r.minWpAlt}–${r.maxWpAlt} m rel`} · Camera {r.gsdCm.toFixed(1)} cm/px</div>
            <div className="text-slate-300 leading-snug">{r.reasons.altitude}</div>
          </div>
        ),
      },
      {
        label: "1 · Aerodynamics & High-Alt",
        sub: "Density alt, ceiling, step-climb",
        render: ({ m }) => m ? (<div className="space-y-1">{badge(m.aero.level, m.aero.headline)}<div className="text-[10px] text-slate-300">{m.aero.detail}</div></div>) : "—",
      },
      {
        label: "3 · Comms, Relay & EW/GPS",
        sub: "RF masking, relay UAS, multipath/INS",
        render: ({ m }) => m ? (<div className="space-y-1">{badge(m.comms.level, m.comms.headline)}<div className="text-[10px] text-slate-300">{m.comms.detail}</div></div>) : "—",
      },
      {
        label: "4 · ISR Sensor Geometry",
        sub: "Grazing angle, glare/shadow, standoff",
        render: ({ m }) => m ? (<div className="space-y-1">{badge(m.isr.level, m.isr.headline)}<div className="text-[10px] text-slate-300">{m.isr.detail}</div></div>) : "—",
      },
      {
        label: "5 · Threat, Safe RTH & Ditching",
        sub: "Ridge AD, RTH > peak, recovery zones",
        render: ({ m }) => m ? (<div className="space-y-1">{badge(m.threat.level, m.threat.headline)}<div className="text-[10px] text-slate-300">{m.threat.detail}</div></div>) : "—",
      },
    ];

    return (
      <div className="fixed inset-0 z-[1200] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setCompareOpen(false)}>
        <div className="w-full max-w-[1320px] max-h-[91vh] bg-[#070f1c] border border-sky-400/35 rounded-2xl shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
          <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3 flex-wrap">
              <div>
                <div className="text-[13px] font-black text-sky-300 tracking-wide">MISSION COMPARISON MATRIX · 3 ROUTES &amp; ALL WAYPOINTS</div>
                <div className="text-[10.5px] text-slate-400">
                  Restricted Zones · Detailed Weather &amp; Cloud · Wind/Rotors/Venturi · Density Alt · Comms/EW · ISR · Threat &amp; Safe RTH
                </div>
              </div>
              <div className="flex rounded-lg border border-sky-400/40 overflow-hidden text-[11px] font-black">
                <button onClick={() => setCompareTab("routes")}
                  className={`px-3 py-1.5 transition ${compareTab === "routes" ? "bg-sky-500/30 text-white" : "text-slate-400 hover:text-white"}`}>
                  🧭 Compare All 3 Routes
                </button>
                <button onClick={() => setCompareTab("waypoints")}
                  className={`px-3 py-1.5 transition ${compareTab === "waypoints" ? "bg-sky-500/30 text-white" : "text-slate-400 hover:text-white"}`}>
                  📍 Compare All Waypoints ({path.length})
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <select value={platformClass} onChange={(e) => setPlatformClass(e.target.value)}
                className="bg-[#0c172a] border border-white/15 rounded-lg px-2.5 py-1 text-[11px] text-sky-200 font-bold" title="UAS Platform Class">
                {Object.values(PLATFORM_CLASSES).map((pc) => <option key={pc.id} value={pc.id}>{pc.label}</option>)}
              </select>
              <select value={ewMode} onChange={(e) => setEwMode(e.target.value)}
                className="bg-[#0c172a] border border-white/15 rounded-lg px-2.5 py-1 text-[11px] text-amber-200 font-bold" title="RF / GPS Contest Environment">
                {Object.values(EW_MODES).map((ew) => <option key={ew.id} value={ew.id}>{ew.label}</option>)}
              </select>
              <button onClick={() => setCompareOpen(false)} className="px-2.5 py-1 rounded-lg border border-white/10 text-slate-300 hover:text-white text-xs">✕ Close</button>
            </div>
          </div>

          <div className="px-5 py-2.5 grid grid-cols-2 md:grid-cols-6 gap-2 border-b border-white/10 bg-white/[0.02]">
            <MiniStat
              k="⛔ Restricted Zones"
              v={redCount ? `${redCount} NO-FLY BREACH` : restrictedCount ? `${restrictedCount} Caution/Near` : "ALL CLEAR"}
              c={redCount ? "#ef4444" : restrictedCount ? "#f59e0b" : "#22c55e"}
            />
            <MiniStat
              k="💨 Wind / Gust"
              v={`${weather.wind}/${weather.gust} kt ${compass16(weather.windDir ?? 280)}`}
              c={weather.gust > wLimit.kt ? "#ef4444" : weather.wind > wLimit.kt * 0.7 ? "#f59e0b" : "#38bdf8"}
            />
            <MiniStat
              k="🌧 Weather / Cloud"
              v={`${weather.rain > 0 ? `${weather.rain}mm` : "Dry"} · ☁ ${weather.cloudBaseM || 1800}m`}
              c={weather.rain >= 3 ? "#ef4444" : weather.rain > 0 ? "#f59e0b" : "#22c55e"}
            />
            <MiniStat k="Max Density Alt" v={`${maxDA} m (${PLATFORM_CLASSES[platformClass]?.short})`} c={maxDA > 3500 ? "#f59e0b" : "#38bdf8"} />
            <MiniStat k="Lowest Terrain Clr" v={worstClear ? `${Math.round(worstClear.a.agl)} m (${worstClear.p.id})` : "—"} c={worstClear ? STATUS_COLOR[worstClear.a.clearStatus] : "#94a3b8"} />
            <MiniStat k="Safe Lost-Link RTH" v={`≥ ${safeRthRel}m rel (${safeRthAMSL}m)`} c="#38bdf8" />
          </div>

          {compareTab === "routes" ? (
            <div className="flex-1 overflow-auto p-4 space-y-3">
              <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-400/30 rounded-lg px-3 py-2">
                <b>Advisor Recommendation:</b> {suggested.recommendWhy} · <b>Ditching ({PLATFORM_CLASSES[platformClass]?.short}):</b> {PLATFORM_CLASSES[platformClass]?.ditchNote}.
              </div>

              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="sticky top-0 bg-[#070f1c] border-b border-white/10 z-10">
                  <tr>
                    <th className="py-2.5 px-3 w-[225px] text-[10px] uppercase tracking-wider text-slate-400">Comparison Factor</th>
                    {routeAudits.map(({ r }) => {
                      const isAct = r.id === routeProfile;
                      return (
                        <th key={r.id} className="py-2.5 px-3 align-top">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-black" style={{ color: r.color }}>{r.icon} {r.label}</span>
                            {isAct && <span className="text-[9px] px-1.5 py-0.5 rounded bg-sky-500/25 text-sky-200 border border-sky-400/50">ACTIVE</span>}
                          </div>
                          <div className="text-[10px] font-normal text-slate-400 mt-0.5">{r.tagline}</div>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {routeMatrixRows.map((row) => (
                    <tr key={row.label} className={`${row.highlight ? "bg-red-500/[0.04]" : "hover:bg-white/[0.02]"} align-top`}>
                      <td className="py-3 px-3 bg-white/[0.015]">
                        <div className={`font-black ${row.highlight ? "text-red-300" : "text-slate-200"}`}>{row.label}</div>
                        {row.sub && <div className="text-[9.5px] text-slate-400 mt-0.5">{row.sub}</div>}
                      </td>
                      {routeAudits.map((ra) => (
                        <td key={ra.r.id} className="py-3 px-3 border-l border-white/5">{row.render(ra)}</td>
                      ))}
                    </tr>
                  ))}
                  <tr className="bg-white/[0.02]">
                    <td className="py-3 px-3 font-black text-slate-400 uppercase text-[10px]">Select Route</td>
                    {routeAudits.map(({ r }) => {
                      const isAct = r.id === routeProfile;
                      return (
                        <td key={r.id} className="py-3 px-3 border-l border-white/5">
                          <button
                            onClick={() => { applySuggestedRoute(r); setCompareOpen(false); }}
                            className="w-full py-2 rounded-lg text-[11px] font-black border transition"
                            style={{ background: isAct ? `${r.color}30` : `${r.color}18`, borderColor: `${r.color}88`, color: "#fff" }}
                          >
                            {isAct ? "✓ Active — Re-apply Route" : `Select ${r.shortLabel} Route`}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </div>
          ) : (
            <>
              <div className="px-5 py-2 border-b border-white/10 flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1 flex-wrap">
                  {[
                    ["overview", "User View"],
                    ["aero", "1 · Aero & DA"],
                    ["weather", "2 · Weather & Wind"],
                    ["comms", "3 · Comms & EW"],
                    ["isr", "4 · ISR Optics"],
                    ["threat", "5 · Threat & RTH"],
                    ["technical", "Technical"],
                  ].map(([k, lbl]) => (
                    <button key={k} onClick={() => setCompareDomain(k)}
                      className={`text-[10px] font-bold px-2.5 py-1 rounded-md border transition ${compareDomain === k ? "bg-sky-500/25 border-sky-400/60 text-sky-200" : "border-white/10 text-slate-400 hover:text-white"}`}>{lbl}</button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {[
                    ["all", `All (${rows.length})`],
                    ["restricted", `⛔ Restricted (${restrictedCount})`],
                    ["issues", `Flags (${issueCount})`],
                    ["diverted", `Diverted (${divertedCount})`],
                    ["weather", "Weather/Wind"],
                    ["link", "Link/EW"],
                  ].map(([k, lbl]) => (
                    <button key={k} onClick={() => setCompareFilter(k)}
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full border transition ${
                        compareFilter === k
                          ? (k === "restricted" ? "bg-red-500/25 border-red-400 text-red-200" : "bg-emerald-500/20 border-emerald-400/60 text-emerald-200")
                          : "border-white/10 text-slate-400 hover:text-white"
                      }`}>{lbl}</button>
                  ))}
                  <button onClick={() => { setAltitudeM((a) => Math.min(drone.maxAlt || 500, Number(a) + 50)); showToast("Raised cruise altitude +50 m", "good"); }}
                    className="text-[10px] font-bold px-2 py-0.5 rounded-md border border-sky-400/40 bg-sky-500/10 text-sky-200">+50m Alt</button>
                  <button onClick={aiReplanCommit}
                    className="text-[10px] font-bold px-2 py-0.5 rounded-md border border-emerald-400/40 bg-emerald-500/10 text-emerald-200">⚡ Re-plan</button>
                </div>
              </div>

              <div className="flex-1 overflow-auto p-4">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="sticky top-0 bg-[#070f1c] text-[10px] uppercase tracking-wider text-slate-400 border-b border-white/10 z-10">
                    {compareDomain === "overview" && (
                      <tr>
                        <th className="py-2 px-2">Waypoint</th>
                        <th className="py-2 px-2">Path &amp; Altitude</th>
                        <th className="py-2 px-2 text-red-300">⛔ Restricted / Airspace</th>
                        <th className="py-2 px-2">🌧 Weather &amp; Cloud</th>
                        <th className="py-2 px-2">💨 Wind &amp; Rotors</th>
                        <th className="py-2 px-2">Link · Batt · RTH</th>
                        <th className="py-2 px-2">Quick Actions</th>
                      </tr>
                    )}
                    {compareDomain === "aero" && (
                      <tr>
                        <th className="py-2 px-2">Point</th><th className="py-2 px-2">AGL / AMSL</th><th className="py-2 px-2">Density Altitude</th>
                        <th className="py-2 px-2">Burn &amp; Climb Penalty</th><th className="py-2 px-2">Turn Radius</th>
                        <th className="py-2 px-2">Ceiling Margin</th><th className="py-2 px-2">Step-Climb Ingress</th>
                      </tr>
                    )}
                    {compareDomain === "weather" && (
                      <tr>
                        <th className="py-2 px-2">Point</th><th className="py-2 px-2">Wind (Head / Cross / Gust)</th><th className="py-2 px-2">Mountain Waves / Rotors</th>
                        <th className="py-2 px-2">Valley Wind Tunneling</th><th className="py-2 px-2">Temp · Snow/Icing · Rain</th><th className="py-2 px-2">Cloud Clearance &amp; Abort</th>
                      </tr>
                    )}
                    {compareDomain === "comms" && (
                      <tr>
                        <th className="py-2 px-2">Point</th><th className="py-2 px-2">RF Terrain Masking</th><th className="py-2 px-2">Airborne Relay Position</th>
                        <th className="py-2 px-2">GPS Multipath / Canyon</th><th className="py-2 px-2">Required Navigation Mode</th>
                      </tr>
                    )}
                    {compareDomain === "isr" && (
                      <tr>
                        <th className="py-2 px-2">Point</th><th className="py-2 px-2">GSD &amp; Swath</th><th className="py-2 px-2">Look / Grazing Angle</th>
                        <th className="py-2 px-2">Shadow &amp; Snow Glare</th><th className="py-2 px-2">Standoff Orbit Guidance</th>
                      </tr>
                    )}
                    {compareDomain === "threat" && (
                      <tr>
                        <th className="py-2 px-2">Point</th><th className="py-2 px-2">Ridge-Line AD / MANPADS</th><th className="py-2 px-2">Safe Lost-Link RTH</th>
                        <th className="py-2 px-2">Emergency Ditching / Recovery</th><th className="py-2 px-2">Arrival Batt</th>
                      </tr>
                    )}
                    {compareDomain === "technical" && (
                      <tr>
                        <th className="py-2 px-2">ID / Type</th><th className="py-2 px-2">Coords / MGRS</th><th className="py-2 px-2">Leg / Brg</th>
                        <th className="py-2 px-2">AMSL / AGL</th><th className="py-2 px-2">Head / Cross</th><th className="py-2 px-2">Temp / Rain</th><th className="py-2 px-2">LOS / ETA / Batt</th>
                      </tr>
                    )}
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {filtered.map(({ p, i, a, m, cloudClearM, insideRed, insideWarn, nearZone }) => {
                      const wpt = wpType(p);
                      const isEditable = p.id !== "START" && p.id !== "END" && p.uid;
                      const rowHighlight = insideRed
                        ? "bg-red-500/15 border-l-4 border-l-red-500"
                        : (insideWarn || nearZone)
                          ? "bg-amber-500/10 border-l-4 border-l-amber-400"
                          : "hover:bg-white/[0.03]";

                      const ptCell = (
                        <td className="py-2.5 px-2 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: insideRed ? "#ef4444" : STATUS_COLOR[a.overall] }} />
                            <span className="font-black text-white">{p.id === "START" ? "LP" : p.id === "END" ? "LZ" : p.id}</span>
                            <span className="text-[9px] px-1 py-0.5 rounded bg-white/10 text-slate-300 font-mono">{wpt.code}</span>
                          </div>
                          <div className="text-[10px] text-slate-400 mt-0.5">{p.action || wpt.name}</div>
                        </td>
                      );

                      if (compareDomain === "aero") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top`}>
                            {ptCell}
                            <td className="py-2.5 px-2 font-mono">{Math.round(a.agl)} m / {Math.round(a.flightAMSL)} m</td>
                            <td className="py-2.5 px-2 font-mono">{badge(m.aeroLevel, `${m.densityAltM} m DA`)}</td>
                            <td className="py-2.5 px-2 font-mono text-slate-200">+{m.burnPenaltyPct}% burn · −{m.climbRatePenaltyPct}% climb</td>
                            <td className="py-2.5 px-2 font-mono text-slate-300">{m.turnRadiusM} m radius</td>
                            <td className="py-2.5 px-2 font-mono" style={{ color: m.ceilingMarginM < 250 ? "#ef4444" : "#22c55e" }}>+{m.ceilingMarginM} m</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-200">{m.stepClimbNeeded ? "⚠ Spiraling valley step-climb needed" : "Direct climb OK"}</td>
                          </tr>
                        );
                      }
                      if (compareDomain === "weather") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top`}>
                            {ptCell}
                            <td className="py-2.5 px-2 font-mono text-[10px]">
                              <div className="text-white font-bold">{weather.wind}/{weather.gust} kt ({compass16(weather.windDir ?? 280)})</div>
                              <div className="text-slate-300">{a.headKt >= 0 ? "Headwind" : "Tailwind"} {Math.round(Math.abs(a.headKt))} kt · Crosswind {Math.round(a.crossKt)} kt</div>
                            </td>
                            <td className="py-2.5 px-2">{badge(m.waveRotor, m.waveLabel)}</td>
                            <td className="py-2.5 px-2">{badge(m.tunneling, m.tunnelLabel)}</td>
                            <td className="py-2.5 px-2 space-y-1">
                              <div>{badge(a.icing.level, `${a.tempC.toFixed(1)}°C · ${a.icing.label}`)}</div>
                              <div className="text-[10px] text-slate-300">{weather.rain > 0 ? `🌧 Rain ${weather.rain} mm/h` : "Dry"} · Vis {weather.vis} km</div>
                            </td>
                            <td className="py-2.5 px-2 text-[10px]">
                              {badge(cloudClearM <= 0 ? "bad" : cloudClearM < 150 ? "warn" : "good", cloudClearM > 0 ? `+${cloudClearM}m below cloud` : "⚠ IN CLOUD")}
                              <div className="text-slate-400 mt-1">Lower-alt abort ≤ {Math.round(m.abortAltRel)} m rel</div>
                            </td>
                          </tr>
                        );
                      }
                      if (compareDomain === "comms") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top`}>
                            {ptCell}
                            <td className="py-2.5 px-2">{badge(m.los.status === "blocked" ? "bad" : m.los.status === "marginal" ? "warn" : "good", `${m.los.status.toUpperCase()}${m.los.margin != null && m.los.margin < 500 ? ` (${Math.round(m.los.margin)}m)` : ""}`)}</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-200">{m.needsRelay ? `Orbit Relay UAS / Aerostat ≥ ${Math.round(m.relayElevNeeded)} m AMSL` : "Direct GCS link sufficient"}</td>
                            <td className="py-2.5 px-2">{badge(m.multipathLevel, m.multipathLevel === "bad" ? "High Canyon/EW" : m.multipathLevel === "warn" ? "Moderate" : "Low")}</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-200">{m.navMode}</td>
                          </tr>
                        );
                      }
                      if (compareDomain === "isr") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top`}>
                            {ptCell}
                            <td className="py-2.5 px-2 font-mono">{a.gsdCm.toFixed(1)} cm/px · {fmtKm(a.swathM)}</td>
                            <td className="py-2.5 px-2">{badge(m.valleyMasked ? "bad" : m.grazingDeg < 20 ? "warn" : "good", `${m.grazingDeg}° ${m.valleyMasked ? "(Ridge Masked)" : "Clear"}`)}</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-200">{m.glareLabel}</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-300">{m.standoffRec}</td>
                          </tr>
                        );
                      }
                      if (compareDomain === "threat") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top`}>
                            {ptCell}
                            <td className="py-2.5 px-2">{badge(m.threatLevel, m.threatLabel)}</td>
                            <td className="py-2.5 px-2 font-mono text-sky-200">≥ {m.safeRthRelM} m rel ({m.safeRthAMSL} m AMSL)</td>
                            <td className="py-2.5 px-2 text-[10px] text-slate-200">{m.ditchQuality}</td>
                            <td className="py-2.5 px-2 font-mono" style={{ color: STATUS_COLOR[a.battStatus] }}>🔋 {Math.round(a.battArrival)}%</td>
                          </tr>
                        );
                      }
                      if (compareDomain === "technical") {
                        return (
                          <tr key={`${p.id}_${i}`} className={`${rowHighlight} font-mono text-[10px]`}>
                            <td className="py-2 px-2 text-white font-bold">{p.id} <span className="text-slate-400">({wpt.code})</span></td>
                            <td className="py-2 px-2 text-slate-300"><div>{p.lat.toFixed(5)}, {p.lng.toFixed(5)}</div><div className="text-slate-500">{toMGRS(p.lat, p.lng, 4)}</div></td>
                            <td className="py-2 px-2 text-slate-300">{fmtKm(a.legM)} · {String(Math.round(a.brg)).padStart(3, "0")}°</td>
                            <td className="py-2 px-2" style={{ color: STATUS_COLOR[a.clearStatus] }}>{Math.round(a.flightAMSL)} m / {Math.round(a.agl)} m</td>
                            <td className="py-2 px-2 text-slate-300">{a.headKt >= 0 ? "+" : ""}{a.headKt.toFixed(1)} / {a.crossKt.toFixed(1)} kt</td>
                            <td className="py-2 px-2" style={{ color: STATUS_COLOR[a.icing.level] }}>{a.tempC.toFixed(1)}°C · {weather.rain} mm/h</td>
                            <td className="py-2 px-2 text-slate-300">{a.los.status.toUpperCase()} · +{fmtMin(a.etaMin)} · {Math.round(a.battArrival)}%</td>
                          </tr>
                        );
                      }

                      // Default: User View with highlighted Restricted Areas, Weather & Wind
                      return (
                        <tr key={`${p.id}_${i}`} className={`${rowHighlight} align-top text-[10px]`}>
                          {ptCell}
                          <td className="py-2.5 px-2 whitespace-nowrap">
                            <div>{i === 0 ? badge("info", "Launch Origin") : a.isDiverted ? badge("warn", `Diverted ${fmtKm(a.devM)}`) : badge("good", `Straight · ${fmtKm(a.legM)}`)}</div>
                            <div className="font-mono mt-1 font-bold" style={{ color: STATUS_COLOR[a.clearStatus] }}>
                              {Math.round(a.agl)} m AGL <span className="text-slate-400 font-normal">({Math.round(a.flightAMSL)} m AMSL)</span>
                            </div>
                            <div className="text-slate-400 text-[9.5px]">DA {m.densityAltM} m (+{m.burnPenaltyPct}% burn)</div>
                          </td>

                          <td className="py-2.5 px-2 min-w-[170px]">
                            {insideRed ? (
                              <div className="p-1.5 rounded bg-red-500/25 border border-red-500/80 text-red-200">
                                <div className="font-black text-red-300">⛔ NO-FLY BREACH</div>
                                <div>{a.nearestZone.area.name} ({fmtKm(-a.nearestZone.margin)} inside)</div>
                              </div>
                            ) : insideWarn ? (
                              <div className="p-1.5 rounded bg-amber-500/20 border border-amber-400/70 text-amber-100">
                                <div className="font-black text-amber-300">⚠ INSIDE CAUTION ZONE</div>
                                <div>{a.nearestZone.area.name} ({fmtKm(-a.nearestZone.margin)} inside)</div>
                              </div>
                            ) : nearZone ? (
                              <div className="p-1.5 rounded bg-amber-500/15 border border-amber-400/50 text-amber-200">
                                <div className="font-bold text-amber-300">Near {a.nearestZone.area.name}</div>
                                <div>+{fmtKm(a.nearestZone.margin)} clear</div>
                              </div>
                            ) : (
                              <div className="text-emerald-300 font-semibold">
                                ✓ Clear of Restricted Zones
                                {a.nearestZone && <div className="text-[9.5px] text-slate-400 font-normal">Nearest: {a.nearestZone.area.name} (+{fmtKm(a.nearestZone.margin)})</div>}
                              </div>
                            )}
                          </td>

                          <td className="py-2.5 px-2 min-w-[165px]">
                            <div className="flex items-center gap-1 flex-wrap">
                              {badge(a.icing.level, `${a.tempC.toFixed(1)}°C · ${a.icing.label}`)}
                            </div>
                            <div className="mt-1 text-slate-200">
                              {weather.rain > 0 ? `🌧 Rain ${weather.rain} mm/h` : "Dry (0 mm/h)"} · Vis {weather.vis} km
                            </div>
                            <div className="mt-0.5 font-semibold" style={{ color: STATUS_COLOR[cloudClearM <= 0 ? "bad" : cloudClearM < 150 ? "warn" : "good"] }}>
                              ☁ {cloudClearM > 0 ? `+${cloudClearM} m below clouds` : `⚠ IN CLOUD (${cloudClearM} m)`}
                            </div>
                          </td>

                          <td className="py-2.5 px-2 min-w-[175px]">
                            <div className="font-mono font-bold" style={{ color: weather.gust > wLimit.kt ? "#ef4444" : "#e2e8f0" }}>
                              {weather.wind}/{weather.gust} kt from {compass16(weather.windDir ?? 280)}
                            </div>
                            <div className="text-slate-300 mt-0.5">
                              {i > 0 ? `${a.headKt >= 0 ? "Headwind" : "Tailwind"} ${Math.round(Math.abs(a.headKt))} kt · Cross ${Math.round(a.crossKt)} kt` : "Launch surface wind"}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1 flex-wrap">
                              {m.waveRotor !== "good" && badge(m.waveRotor, m.waveLabel)}
                              {m.tunneling !== "good" && badge(m.tunneling, m.tunnelLabel)}
                              {m.waveRotor === "good" && m.tunneling === "good" && <span className="text-emerald-400/90 text-[9.5px]">{m.waveLabel}</span>}
                            </div>
                          </td>

                          <td className="py-2.5 px-2 whitespace-nowrap font-mono">
                            <div style={{ color: a.los.status === "blocked" ? "#ef4444" : a.los.status === "marginal" ? "#f59e0b" : "#22c55e" }}>
                              {m.needsRelay ? `Relay ≥${Math.round(m.relayElevNeeded)}m` : `RF ${a.los.status.toUpperCase()}`}
                            </div>
                            <div style={{ color: STATUS_COLOR[a.battStatus] }}>🔋 {Math.round(a.battArrival)}% · {a.gsdCm.toFixed(1)}cm/px</div>
                            <div className="text-[9.5px] text-sky-300">RTH ≥ {m.safeRthRelM}m rel</div>
                          </td>

                          <td className="py-2.5 px-2 whitespace-nowrap">
                            <div className="flex flex-col gap-1">
                              <button onClick={() => { setSelectedWpId(p.id); setCompareOpen(false); }}
                                className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-400/40 text-sky-200 hover:bg-sky-500/25 font-bold">Why?</button>
                              {isEditable && (a.clearStatus !== "good" || cloudClearM <= 0) && (
                                <button onClick={() => updatePoint(p.uid, { alt: Math.min(drone.maxAlt || 500, (p.alt ?? planAlt) + Math.max(40, Math.ceil((profMinClear - a.agl) / 10) * 10)) })}
                                  className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200">Raise Alt</button>
                              )}
                              {isEditable && (
                                <button onClick={() => removePoint(p.uid)}
                                  className="px-2 py-0.5 rounded bg-red-500/15 border border-red-400/40 text-red-300">Remove</button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {!filtered.length && (
                      <tr><td colSpan={7} className="py-8 text-center text-slate-400">No waypoints match this filter.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    );
  };

  /* ═══ ELEVATION PROFILE SVG ════════════════════════════════════════════════ */
  const renderElevationProfile = () => {
    if (!showProfileChart || !terrain.available || !terrain.samples?.length) return null;
    const S = terrain.samples;
    const W = 760, H = 96, padX = 28, padY = 10;
    const maxD = Math.max(1, S[S.length - 1].distM || distanceM || 1);
    let minE = Infinity, maxE = -Infinity;
    for (const s of S) {
      if (s.ground != null) { minE = Math.min(minE, s.ground); maxE = Math.max(maxE, s.ground); }
      if (s.flight != null) { minE = Math.min(minE, s.flight); maxE = Math.max(maxE, s.flight); }
    }
    if (!isFinite(minE) || !isFinite(maxE)) return null;
    minE = Math.floor((minE - 30) / 50) * 50;
    maxE = Math.ceil((maxE + 40) / 50) * 50;
    const spanE = Math.max(50, maxE - minE);
    const sx = (d) => padX + (d / maxD) * (W - padX * 2);
    const sy = (e) => H - padY - ((e - minE) / spanE) * (H - padY * 2);

    const gndPts = S.filter((s) => s.ground != null).map((s) => `${sx(s.distM).toFixed(1)},${sy(s.ground).toFixed(1)}`).join(" ");
    const fltPts = S.filter((s) => s.flight != null).map((s) => `${sx(s.distM).toFixed(1)},${sy(s.flight).toFixed(1)}`).join(" ");
    const gndPoly = `${sx(0)},${H - padY} ${gndPts} ${sx(maxD)},${H - padY}`;
    const droneX = sx(simFrac * maxD);
    const droneY = simProfile?.flight != null ? sy(simProfile.flight) : sy(minE + spanE * 0.6);

    return (
      <div className="bg-[#060d19]/95 border-t border-white/10 px-3 py-1.5 flex items-center gap-3 dma-noprint">
        <div className="text-[10px] font-mono text-slate-400 w-[125px] flex-shrink-0 leading-tight">
          <div className="text-sky-300 font-black">TERRAIN PROFILE</div>
          <div>Min clr: <span style={{ color: terrain.strike ? "#ef4444" : terrain.minClearM < profMinClear ? "#f59e0b" : "#22c55e" }}>
            {terrain.strike ? "IMPACT" : `${Math.round(terrain.minClearM ?? 0)} m`}
          </span></div>
          <div>Peak: {Math.round(maxE - 40)} m</div>
        </div>
        <svg viewBox={`0 0 ${W} ${H}`} className="flex-1 h-[74px] w-full overflow-visible">
          <polygon points={gndPoly} fill="rgba(56,189,248,0.14)" />
          <polyline points={gndPts} fill="none" stroke="#64748b" strokeWidth="1.6" />
          <polyline points={fltPts} fill="none" stroke={terrain.strike ? "#ef4444" : "#22c55e"} strokeWidth="2" strokeDasharray="4 3" />
          {terrain.strike && (
            <circle cx={sx(terrain.strike.distM || 0)} cy={sy(terrain.strike.elev || terrain.strike.ground || minE)} r="4.5" fill="#ef4444" stroke="#fff" strokeWidth="1" />
          )}
          {simActive && <circle cx={droneX} cy={droneY} r="4" fill="#38bdf8" stroke="#fff" strokeWidth="1.2" />}
        </svg>
        <button onClick={() => setShowProfileChart(false)} className="text-slate-500 hover:text-white text-xs px-1" title="Hide profile">✕</button>
      </div>
    );
  };

  /* ═══ RENDER ═══════════════════════════════════════════════════════════════ */
  const layer = MAP_LAYERS[mapLayer] || MAP_LAYERS.sat;
  const readyColor = READY_COLOR[readiness.verdict] || "#22c55e";

  return (
    <div className="h-[calc(100vh-56px)] w-full flex flex-col bg-[#040912] text-slate-100 overflow-hidden select-none">
      <style>{`
        .dma-dot{background:none;border:none}
        .dma-hit{width:40px;height:40px;display:grid;place-items:center;cursor:grab}
        .dma-hit.fixed{cursor:pointer}
        .dma-site{width:24px;height:24px;border-radius:9999px;background:var(--c);color:#04101c;font-weight:900;font-size:11px;display:grid;place-items:center;border:2px solid #fff;box-shadow:0 0 12px var(--c)}
        .dma-wp{width:22px;height:22px;border-radius:9999px;background:#081222;color:var(--c);border:2px solid var(--c);font-weight:900;font-size:10px;display:grid;place-items:center;box-shadow:0 0 10px rgba(0,0,0,.7)}
        .dma-wp.locked{background:var(--c);color:#04101c}
        .dma-drone{width:36px;height:36px;display:grid;place-items:center;position:relative}
        .dma-drone span{position:absolute;inset:4px;border-radius:9999px;border:2px solid #38bdf8;animation:dma-p 1.4s infinite}
        .dma-drone b{color:#38bdf8;font-size:16px;text-shadow:0 0 8px #38bdf8}
        .dma-strike{width:34px;height:34px;display:grid;place-items:center;position:relative}
        .dma-strike span{position:absolute;inset:3px;border-radius:9999px;border:2px solid #ef4444;background:rgba(239,68,68,.25);animation:dma-p 1s infinite}
        .dma-strike b{color:#fff;font-size:13px;position:relative}
        @keyframes dma-p{0%{transform:scale(.85);opacity:1}100%{transform:scale(1.45);opacity:0}}
        @media print{.dma-noprint{display:none!important}}
      `}</style>

      {/* ── TOP COMMAND BAR ── */}
      <header className="h-12 px-3 bg-[#07101f] border-b border-white/10 flex items-center justify-between gap-2 flex-shrink-0 dma-noprint">
        <div className="flex items-center gap-2 min-w-0">
          <button onClick={() => setLeftOpen((v) => !v)}
            className="px-2.5 py-1 rounded-lg border border-white/15 text-[11px] font-bold text-slate-200 hover:border-sky-400/60 hover:text-sky-200 transition"
            title="Toggle planning panel (H)">
            {leftOpen ? "◂ Panel" : "▸ Panel"}
          </button>
          <button onClick={backToPlanSetup}
            className="px-2.5 py-1 rounded-lg border border-white/15 text-[11px] font-bold text-slate-300 hover:text-white hover:border-sky-400/50 transition">
            ← Plan Setup
          </button>
          <div className="hidden md:flex items-center gap-2 pl-2 border-l border-white/10 text-[11px] truncate">
            <span className="px-2 py-0.5 rounded font-black text-[10px]" style={{ background: `${readyColor}25`, color: readyColor, border: `1px solid ${readyColor}66` }}>
              {readiness.verdict}
            </span>
            <span className="font-bold text-white truncate">{missionType?.name}</span>
            <span className="text-slate-500">·</span>
            <span className="text-sky-300 font-semibold truncate">{drone?.name}</span>
            <span className="text-slate-500">·</span>
            <span className="font-mono text-slate-300">{fmtKm(distanceM)} · {fmtMin(energy.flightMin)} · 🔋 {Math.round(energy.battRemainPct)}%</span>
          </div>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          <div className="flex rounded-lg border border-white/15 overflow-hidden">
            {[["2d", "2D Map"], ["3d", "3D Terrain"]].map(([k, lbl]) => (
              <button key={k} onClick={() => setView(k)}
                className={`px-2.5 py-1 font-bold transition ${view === k ? "bg-sky-500/25 text-sky-200" : "text-slate-300 hover:text-white"}`}>{lbl}</button>
            ))}
          </div>
          {view === "3d" && (
            <button onClick={() => setCamFeedOpen((v) => !v)}
              className={`px-2.5 py-1 rounded-lg border font-bold transition ${camFeedOpen ? "border-sky-400/60 text-sky-200 bg-sky-500/15" : "border-white/15 text-slate-300 hover:text-white"}`}>
              🎥 Drone cam
            </button>
          )}
          <button onClick={() => setRoutesModalOpen(true)}
            className="px-2.5 py-1 rounded-lg border border-emerald-400/50 bg-emerald-500/15 text-emerald-200 font-bold hover:bg-emerald-500/25 transition">
            🧭 3 Routes
          </button>
          <button onClick={() => setCompareOpen(true)}
            className="px-2.5 py-1 rounded-lg border border-sky-400/40 bg-sky-500/10 text-sky-200 font-bold hover:bg-sky-500/20 transition">
            📊 Compare ({path.length})
          </button>
          <button onClick={() => setBriefOpen(true)}
            className="px-2.5 py-1 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50 transition">
            📋 Brief
          </button>
          <button onClick={() => setSavedOpen(true)}
            className="px-2.5 py-1 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50 transition">
            💾
          </button>
        </div>
      </header>

      {/* ── MAIN WORKSPACE ── */}
      <div className="flex-1 flex min-h-0 relative">
        {leftOpen && (
          <aside className="w-[335px] flex-shrink-0 h-full bg-[#060d19] border-r border-white/10 overflow-y-auto p-3 space-y-3 dma-noprint">
            <Section title="01 · Mission & Platform">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Lbl>Mission Type</Lbl>
                  <select value={missionTypeId} onChange={(e) => setMissionTypeId(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[11px] text-white">
                    {MISSION_TYPES.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </div>
                <div>
                  <Lbl>Platform</Lbl>
                  <select value={droneId} onChange={(e) => setDroneId(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[11px] text-white">
                    {ALL_PLATFORMS.map((p) => <option key={p.id} value={p.id}>{p.isDJI ? `DJI · ${p.name}` : p.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 mt-2">
                <div>
                  <Lbl>UAS Class</Lbl>
                  <select value={platformClass} onChange={(e) => setPlatformClass(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[10px] text-sky-200 font-semibold">
                    {Object.values(PLATFORM_CLASSES).map((pc) => <option key={pc.id} value={pc.id}>{pc.short}</option>)}
                  </select>
                </div>
                <div>
                  <Lbl>RF / GPS Airspace</Lbl>
                  <select value={ewMode} onChange={(e) => setEwMode(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[10px] text-amber-200 font-semibold">
                    {Object.values(EW_MODES).map((ew) => <option key={ew.id} value={ew.id}>{ew.short}</option>)}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 mt-2">
                {!drone?.isDJI && (
                  <div>
                    <Lbl>Payload ({payloadKg} kg)</Lbl>
                    <input type="range" min="0" max={drone?.payload || 5} step="0.5" value={payloadKg} onChange={(e) => setPayloadKg(Number(e.target.value))} className="w-full accent-sky-400" />
                  </div>
                )}
                <div className={drone?.isDJI ? "col-span-2" : ""}>
                  <Lbl>Cruise Alt ({planAlt} m {altRef})</Lbl>
                  <input type="range" min="30" max={drone?.maxAlt || 500} step="10" value={altitudeM} onChange={(e) => setAltitudeM(Number(e.target.value))} className="w-full accent-sky-400" />
                </div>
              </div>
            </Section>

            <Section title="02 · Route & Sites">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Lbl>Launch (Start)</Lbl>
                  <select value={startId} onChange={(e) => setStartId(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[11px] text-white">
                    {launchSites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    <option value="CUSTOM">Custom Lat/Lng</option>
                  </select>
                </div>
                <div>
                  <Lbl>Landing (End)</Lbl>
                  <select value={endId} onChange={(e) => setEndId(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded-lg px-2 py-1.5 text-[11px] text-white">
                    {launchSites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    <option value="CUSTOM">Custom Lat/Lng</option>
                  </select>
                </div>
              </div>
              {startId === "CUSTOM" && (
                <div className="grid grid-cols-2 gap-1.5 mt-1.5">
                  <input type="number" step="0.001" value={customStart.lat} onChange={(e) => setCustomStart((c) => ({ ...c, lat: Number(e.target.value) }))} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono" placeholder="Start Lat" />
                  <input type="number" step="0.001" value={customStart.lng} onChange={(e) => setCustomStart((c) => ({ ...c, lng: Number(e.target.value) }))} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono" placeholder="Start Lng" />
                </div>
              )}
              {endId === "CUSTOM" && (
                <div className="grid grid-cols-2 gap-1.5 mt-1.5">
                  <input type="number" step="0.001" value={customEnd.lat} onChange={(e) => setCustomEnd((c) => ({ ...c, lat: Number(e.target.value) }))} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono" placeholder="End Lat" />
                  <input type="number" step="0.001" value={customEnd.lng} onChange={(e) => setCustomEnd((c) => ({ ...c, lng: Number(e.target.value) }))} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono" placeholder="End Lng" />
                </div>
              )}
              <div className="grid grid-cols-3 gap-1.5 mt-2">
                {Object.entries(PROFILES).map(([k, pr]) => (
                  <button key={k} onClick={() => setRouteProfile(k)}
                    className={`px-2 py-1.5 rounded-lg border text-[10px] font-bold transition ${routeProfile === k ? "bg-sky-500/20 border-sky-400/60 text-sky-200" : "border-white/10 text-slate-400 hover:text-white"}`}>
                    {pr.icon} {pr.label}
                  </button>
                ))}
              </div>
              <button onClick={() => { setCompareTab("routes"); setCompareOpen(true); }}
                className="w-full mt-2 py-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/10 text-emerald-200 text-[10px] font-bold hover:bg-emerald-500/20 transition">
                🧭 Compare 3 Routes &amp; Restricted Zones
              </button>
            </Section>

            <Section title={`03 · Waypoints (${optimized.waypoints.length})`}>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button onClick={aiGenerate}
                  className="flex-1 px-2.5 py-1.5 rounded-lg bg-sky-500/20 border border-sky-400/60 text-sky-200 text-[11px] font-black hover:bg-sky-500/30 transition">
                  ✦ AI Generate
                </button>
                <button onClick={() => setAddMode((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition ${addMode ? "bg-emerald-500/25 border-emerald-400 text-emerald-200" : "border-white/15 text-slate-300"}`}>
                  {addMode ? "Click Map…" : "+ Pin"}
                </button>
                {userPoints.length > 0 && (
                  <button onClick={() => setUserPoints([])}
                    className="px-2 py-1.5 rounded-lg border border-white/10 text-[11px] text-slate-400 hover:text-red-300">Clear</button>
                )}
              </div>
              <div className="flex items-center justify-between gap-2 mt-2 text-[10px]">
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
                  <input type="checkbox" checked={autoReplan} onChange={(e) => setAutoReplan(e.target.checked)} className="accent-sky-400" /> Auto re-plan
                </label>
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
                  <input type="checkbox" checked={terrainBypass} onChange={(e) => setTerrainBypass(e.target.checked)} className="accent-sky-400" /> Terrain bypass
                </label>
              </div>
              <div className="mt-1.5">
                <Lbl>Min Terrain Clearance ({profMinClear} m)</Lbl>
                <input type="range" min="30" max="150" step="10" value={minClearM} onChange={(e) => setMinClearM(Number(e.target.value))} className="w-full accent-sky-400" />
              </div>

              <div className="mt-2 space-y-1.5 max-h-[210px] overflow-y-auto pr-0.5">
                {optimized.waypoints.map((wp, wi) => {
                  const pathIdx = path.findIndex((x) => x.id === wp.id);
                  const a = pathIdx >= 0 ? assessWaypoint(wp, pathIdx) : null;
                  return (
                    <div key={wp.uid || `${wp.id}_${wi}`} className="p-2 rounded-lg bg-[#0b1628] border border-white/10 text-[10px]">
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: a ? STATUS_COLOR[a.overall] : "#22c55e" }} />
                          <span className="font-black text-white">{wp.id}</span>
                          <span className={`text-[9px] px-1.5 py-0.5 rounded ${a?.isDiverted ? "bg-amber-500/20 text-amber-300" : "bg-emerald-500/15 text-emerald-300"}`}>
                            {a?.isDiverted ? `Diverted ${fmtKm(a.devM)}` : "Straight"}
                          </span>
                        </div>
                        <div className="flex items-center gap-1">
                          <button onClick={() => setSelectedWpId(wp.id)} className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 font-bold">Why?</button>
                          {wp.uid && (
                            <>
                              <button onClick={() => updatePoint(wp.uid, { locked: !wp.locked })} className="px-1 text-slate-400 hover:text-white" title="Lock/unlock">{wp.locked ? "🔒" : "🔓"}</button>
                              <button onClick={() => removePoint(wp.uid)} className="px-1 text-slate-400 hover:text-red-400" title="Remove">✕</button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 mt-1.5">
                        {wp.uid ? (
                          <>
                            <select value={wp.action || "Waypoint"} onChange={(e) => updatePoint(wp.uid, { action: e.target.value })}
                              className="flex-1 bg-[#07101f] border border-white/10 rounded px-1.5 py-0.5 text-[10px] text-slate-200">
                              {ACTIONS.map((ac) => <option key={ac} value={ac}>{ac}</option>)}
                            </select>
                            <input type="number" value={wp.alt ?? planAlt} step="10" min="20" max={drone?.maxAlt || 500}
                              onChange={(e) => updatePoint(wp.uid, { alt: Number(e.target.value) })}
                              className="w-16 bg-[#07101f] border border-white/10 rounded px-1.5 py-0.5 text-[10px] font-mono text-right" />
                            <span className="text-slate-500">m</span>
                          </>
                        ) : (
                          <span className="text-slate-400 truncate">{wp.action} · {wp.alt ?? planAlt} m</span>
                        )}
                      </div>
                    </div>
                  );
                })}
                {!optimized.waypoints.length && (
                  <div className="text-[10px] text-slate-500 text-center py-3 border border-dashed border-white/10 rounded-lg">
                    Direct straight flight · Click <b>AI Generate</b> or <b>+ Pin</b> to add waypoints
                  </div>
                )}
              </div>

              {optimized.log?.length > 0 && (
                <div className="mt-2 space-y-1">
                  {optimized.log.map((l, i) => (
                    <div key={i} className="text-[10px] flex items-start gap-1.5 text-slate-300">
                      <span className="w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0" style={{ background: STATUS_COLOR[l.level] || "#38bdf8" }} />
                      <span>{l.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </Section>

            <Section title="04 · Time, Weather & Camera">
              <div className="grid grid-cols-2 gap-1.5">
                <input type="date" value={missionDate} onChange={(e) => setMissionDate(e.target.value)} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono text-white" />
                <input type="time" value={missionTime} onChange={(e) => setMissionTime(e.target.value)} className="bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] font-mono text-white" />
              </div>
              <div className="flex items-center gap-1.5 mt-2">
                <select value={weatherPresetId} onChange={(e) => {
                  const id = e.target.value;
                  setWeatherPresetId(id);
                  const w = WEATHER_PRESETS.find((x) => x.id === id);
                  if (w) { setWeather(w); setWeatherSrc("Preset"); }
                }} className="flex-1 bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] text-white">
                  {WEATHER_PRESETS.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
                <button onClick={fetchLiveWeather} className="px-2 py-1 rounded border border-sky-400/40 bg-sky-500/10 text-sky-200 text-[10px] font-bold hover:bg-sky-500/20">↻ Live</button>
              </div>
              <div className="grid grid-cols-3 gap-1 mt-1.5 text-[10px] font-mono">
                <MiniStat k="Temp" v={`${weather.temp}°C`} />
                <MiniStat k="Wind" v={`${weather.wind}/${weather.gust} kt`} c={weather.gust > wLimit.kt ? "#ef4444" : "#38bdf8"} />
                <MiniStat k="Rain/Vis" v={`${weather.rain}mm · ${weather.vis}k`} c={weather.rain >= 3 ? "#ef4444" : weather.rain > 0 ? "#f59e0b" : "#22c55e"} />
              </div>
              <div className="text-[9px] text-slate-500 mt-1">Source: {weatherSrc} · Solar elev {solarElev.toFixed(1)}° ({isNight ? "Night" : "Day"})</div>

              {hourly24.length > 0 && (
                <div className="mt-2">
                  <Lbl>24h Flyability Window</Lbl>
                  <div className="grid grid-cols-12 gap-0.5 mt-1">
                    {hourly24.slice(0, 12).map((h, i) => (
                      <div key={i} title={`${h.time} · ${h.wind} kt · ${h.rain} mm`} className="text-center">
                        <div className="h-3 rounded-sm" style={{ background: STATUS_COLOR[h.score] }} />
                        <div className="text-[8px] text-slate-500 font-mono">{h.hour}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-1.5 mt-2">
                <div>
                  <Lbl>Light Mode</Lbl>
                  <select value={lightMode} onChange={(e) => setLightMode(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] text-white">
                    <option value="auto">Auto ({isNight ? "Night" : "Day"})</option>
                    <option value="day">Daylight</option>
                    <option value="night">Night</option>
                  </select>
                </div>
                <div>
                  <Lbl>Camera</Lbl>
                  <select value={camMode} onChange={(e) => setCamMode(e.target.value)} className="w-full bg-[#0c172a] border border-white/10 rounded px-2 py-1 text-[10px] text-white">
                    <option value="auto">Auto ({camInfo.camKey})</option>
                    <option value="day">EO Wide (Normal)</option>
                    <option value="zoom">EO Zoom</option>
                    <option value="thermal">IR Thermal</option>
                  </select>
                </div>
              </div>
              {activeProfile.camera && (
                <div className="mt-1.5">
                  <Lbl>Target GSD ({targetGsd.toFixed(1)} cm/px)</Lbl>
                  <input type="range" min="1" max="15" step="0.5" value={targetGsd} onChange={(e) => setTargetGsd(Number(e.target.value))} className="w-full accent-purple-400" />
                </div>
              )}
            </Section>

            <Section title={`05 · Readiness & Checklist (${checksDone}/${activeChecks.length})`}>
              <div className="space-y-1 mb-2">
                {readiness.reasons.map((r, i) => (
                  <div key={i} className="text-[10px] flex items-start gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full mt-1.5 flex-shrink-0" style={{ background: STATUS_COLOR[r.level] }} />
                    <span className="text-slate-200">{r.text}</span>
                  </div>
                ))}
              </div>
              <div className="space-y-1 max-h-[150px] overflow-y-auto">
                {activeChecks.map((item) => (
                  <label key={item} className="flex items-start gap-1.5 text-[10px] text-slate-300 cursor-pointer">
                    <input type="checkbox" checked={!!checks[item]} onChange={(e) => setChecks((c) => ({ ...c, [item]: e.target.checked }))} className="mt-0.5 accent-emerald-400" />
                    <span className={checks[item] ? "line-through text-slate-500" : ""}>{item}</span>
                  </label>
                ))}
              </div>
            </Section>
          </aside>
        )}

        {/* RIGHT STAGE: 2D MAP OR 3D TERRAIN + DOCKED DRONE CAM */}
        <main className="flex-1 flex flex-col min-w-0 relative">
          <div className="flex-1 relative min-h-0">
            {view === "2d" ? (
              <>
                <MapContainer
                  center={[start?.lat ?? 32.73, start?.lng ?? 74.86]}
                  zoom={11}
                  className="h-full w-full bg-[#060d18]"
                  zoomControl={false}
                >
                  <TileLayer url={layer.url} attribution={layer.attr} maxNativeZoom={layer.maxNativeZoom} maxZoom={20} />
                  <MapBridge mapRef={mapRef} addMode={addMode} onAdd={addPoint} />

                  {terrainBounds && (
                    <Rectangle
                      bounds={[[terrainBounds.south, terrainBounds.west], [terrainBounds.north, terrainBounds.east]]}
                      pathOptions={{ color: "#22d3ee", weight: 1.5, dashArray: "6 6", fillOpacity: 0.02 }}
                    />
                  )}

                  {CRITICAL_AREAS.map((a) => (
                    <Circle
                      key={a.id || a.name}
                      center={[a.lat, a.lng]}
                      radius={a.radiusM}
                      pathOptions={{
                        color: a.kind === "red" ? "#ef4444" : a.kind === "yellow" ? "#f59e0b" : "#38bdf8",
                        weight: 1.5,
                        fillOpacity: a.kind === "red" ? 0.18 : 0.1,
                      }}
                    >
                      <Popup>
                        <div className="text-xs">
                          <div className="font-bold">{a.name}</div>
                          <div>{zoneKindLabel(a.kind)} · Radius {fmtKm(a.radiusM)}</div>
                        </div>
                      </Popup>
                    </Circle>
                  ))}

                  {start && end && (
                    <Polyline positions={[[start.lat, start.lng], [end.lat, end.lng]]} pathOptions={{ color: "#94a3b8", weight: 1, opacity: 0.35, dashArray: "4 6" }} />
                  )}

                  {/* Alternative suggested routes (click any dashed track to switch) */}
                  {suggested.routes.filter((r) => r.id !== routeProfile && r.path.length > 1).map((r) => (
                    <Polyline
                      key={`alt_${r.id}`}
                      positions={r.path.map((p) => [p.lat, p.lng])}
                      pathOptions={{ color: r.color, weight: 2.5, opacity: 0.45, dashArray: "6 8" }}
                      eventHandlers={{ click: () => applySuggestedRoute(r) }}
                    >
                      <Popup>
                        <div className="text-xs max-w-[240px]">
                          <div className="font-bold">{r.label} ({r.verdict})</div>
                          <div>{fmtKm(r.distanceM)} · {fmtMin(r.flightMin)} · 🔋 {Math.round(r.battRemainPct)}%</div>
                          <div className="mt-1 text-slate-600">{r.reasons.altitude}</div>
                        </div>
                      </Popup>
                    </Polyline>
                  ))}

                  {/* Active Route Polyline */}
                  {path.length > 1 && (
                    <Polyline
                      positions={path.map((p) => [p.lat, p.lng])}
                      pathOptions={{ color: terrain.strike ? "#ef4444" : activeProfile.color, weight: 3.5, opacity: 0.92 }}
                    />
                  )}

                  {start && (
                    <Marker position={[start.lat, start.lng]} icon={startIcon} draggable
                      eventHandlers={{ dragend: (e) => { const ll = e.target.getLatLng(); setStartId("CUSTOM"); setCustomStart({ lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6), name: "Custom Start" }); } }}>
                      <Popup><b>Launch (LP)</b><br />{start.name}</Popup>
                    </Marker>
                  )}
                  {end && (
                    <Marker position={[end.lat, end.lng]} icon={endIcon} draggable
                      eventHandlers={{ dragend: (e) => { const ll = e.target.getLatLng(); setEndId("CUSTOM"); setCustomEnd({ lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6), name: "Custom End" }); } }}>
                      <Popup><b>Landing (LZ)</b><br />{end.name}</Popup>
                    </Marker>
                  )}

                  {optimized.waypoints.map((wp, idx) => {
                    const kind = wp.source === "detour" ? "detour" : wp.locked ? "locked" : "ai";
                    const pIdx = path.findIndex((x) => x.id === wp.id);
                    return (
                      <Marker
                        key={wp.uid || `${wp.id}_${idx}`}
                        position={[wp.lat, wp.lng]}
                        icon={wpIcon(wp.label || String(idx + 1), kind)}
                        draggable={!!wp.uid}
                        eventHandlers={{
                          click: () => setSelectedWpId(wp.id),
                          dragend: (e) => {
                            if (!wp.uid) return;
                            const ll = e.target.getLatLng();
                            updatePoint(wp.uid, { lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) });
                          },
                        }}
                      >
                        <Popup>
                          <div className="text-xs max-w-[230px]">
                            <div className="font-bold">{wp.id} · {wp.action} ({wp.alt ?? planAlt} m)</div>
                            <div className="mt-1 text-slate-600">{pIdx >= 0 ? explainWaypoint(wp, pIdx) : wp.why}</div>
                          </div>
                        </Popup>
                      </Marker>
                    );
                  })}

                  {terrain.strike?.lat != null && (
                    <Marker position={[terrain.strike.lat, terrain.strike.lng]} icon={strikeIcon}>
                      <Popup><b>Terrain Impact Risk</b><br />Raise cruise altitude or enable terrain bypass.</Popup>
                    </Marker>
                  )}

                  {simPos && <Marker position={[simPos.lat, simPos.lng]} icon={droneIcon} />}
                </MapContainer>

                <div className="absolute top-3 left-3 z-[500] flex items-center gap-1.5 dma-noprint">
                  <div className="flex rounded-lg bg-[#07101f]/90 border border-white/15 overflow-hidden text-[10px] font-bold">
                    {Object.entries(MAP_LAYERS).map(([k, m]) => (
                      <button key={k} onClick={() => setMapLayer(k)}
                        className={`px-2.5 py-1 transition ${mapLayer === k ? "bg-sky-500/25 text-sky-200" : "text-slate-300 hover:text-white"}`}>{m.label}</button>
                    ))}
                  </div>
                  <button onClick={fitMap} className="px-2.5 py-1 rounded-lg bg-[#07101f]/90 border border-white/15 text-[10px] font-bold text-slate-200 hover:text-white">⌖ Fit</button>
                  {!showProfileChart && terrain.available && (
                    <button onClick={() => setShowProfileChart(true)} className="px-2.5 py-1 rounded-lg bg-[#07101f]/90 border border-white/15 text-[10px] font-bold text-sky-300">⛰ Profile</button>
                  )}
                </div>
              </>
            ) : (
              <Suspense fallback={<div className="h-full grid place-items-center text-[12px] text-slate-400">Loading 3D engine…</div>}>
                <div className="absolute inset-0 flex">
                  <div className="relative flex-1 min-w-0 h-full">
                    <MissionTerrain3D
                      path={path}
                      allRoutes={suggested.routes}
                      activeRouteId={routeProfile}
                      analysis={terrain}
                      simFrac={simFrac}
                      playing={playing}
                      crashed={crashed}
                      altitudeM={planAlt}
                      night={isNight}
                      onMovePoint={(uid, ll) => updatePoint(uid, ll)}
                      onMoveStart={(ll) => { setStartId("CUSTOM"); setCustomStart(ll); }}
                      onMoveEnd={(ll) => { setEndId("CUSTOM"); setCustomEnd(ll); }}
                      onAddPoint={(ll) => addPoint(ll)}
                      onSelectRoute={applySuggestedRoute}
                    />
                  </div>
                  {camFeedOpen && feedPos && (
                    <DroneCamFeed
                      pos={feedPos}
                      heading={feedHeading}
                      aglM={feedAgl}
                      altM={simPos ? simPos.alt : 0}
                      footprintM={footprintM(camInfo.cam, feedAgl)}
                      gsdCm={gsdCmOf(camInfo.cam, feedAgl)}
                      camName={camInfo.cam.name}
                      camKey={camInfo.camKey}
                      night={isNight}
                      playing={playing}
                      active={simActive}
                      crashed={crashed}
                      batteryDead={batteryDead}
                      battPct={simBatteryPct}
                      linkStatus={feedLink}
                      groundKmh={energy.groundKmh}
                      clockMs={missionWhen.getTime() + simElapsedMin * 6e4}
                      path={path}
                      nextId={simPos?.nextId ?? path[1]?.id ?? "—"}
                      onClose={() => setCamFeedOpen(false)}
                      onCamMode={setCamMode}
                      onLightMode={setLightMode}
                      onTogglePlay={toggleSim}
                      onResetSim={resetSim}
                      simSpeed={simSpeed}
                      onSimSpeed={setSimSpeed}
                    />
                  )}
                </div>
              </Suspense>
            )}

            {/* ── LIVE IN-FLIGHT TELEMETRY HUD (Compass · Weather · Wind · Cloud Clearance · Altitude · Lat/Lng) ── */}
            {!hudExpanded ? (
              <button
                onClick={() => setHudExpanded(true)}
                className={`absolute top-3 ${hudRight} z-[500] glass rounded-full px-3 py-1.5 border border-sky-400/40 font-mono text-[10px] flex items-center gap-2 dma-noprint bg-[#06101f]/92`}
              >
                <span className="w-2 h-2 rounded-full" style={{ background: crashed ? "#ef4444" : simActive ? "#38bdf8" : readyColor }} />
                <span>{String(flightHud.hdgDeg).padStart(3, "0")}° {flightHud.hdgCard}</span>
                <span>·</span>
                <span>{flightHud.aglM}m AGL</span>
                <span>·</span>
                <span>☁ {flightHud.cloudClearM > 0 ? `+${flightHud.cloudClearM}m` : "IN CLOUD"}</span>
                <span>·</span>
                <span>🔋 {Math.round(simBatteryPct)}%</span>
                <span>▾</span>
              </button>
            ) : (
              <div className={`absolute top-3 ${hudRight} z-[500] glass rounded-xl px-3 py-2.5 border ${simActive ? "border-sky-400/60 shadow-lg shadow-sky-500/15" : "border-sky-400/30"} font-mono text-[10px] w-[262px] bg-[#06101f]/92 backdrop-blur-md dma-noprint`}>
                <div className="flex items-center justify-between pb-1.5 mb-2 border-b border-white/10">
                  <div className="flex items-center gap-1.5">
                    <span className={`w-2 h-2 rounded-full ${playing ? "animate-pulse" : ""}`} style={{ background: crashed ? "#ef4444" : simActive ? "#22c55e" : "#38bdf8" }} />
                    <span className="text-sky-300 font-black tracking-wider">
                      {crashed ? "IMPACT · HUD" : playing ? "IN-FLIGHT HUD" : simActive ? "PAUSED · HUD" : "STANDBY · HUD"}
                    </span>
                  </div>
                  <button onClick={() => setHudExpanded(false)} className="text-slate-400 hover:text-white px-1" title="Minimize HUD">▴</button>
                </div>

                {/* Compass Dial + Altitude */}
                <div className="flex items-center gap-2.5 pb-2 mb-2 border-b border-white/10">
                  <div className="flex-shrink-0 relative" title={`Heading ${flightHud.hdgDeg}° · Wind from ${flightHud.windDir}° (${flightHud.windCard})`}>
                    <svg width="56" height="56" viewBox="0 0 56 56">
                      <circle cx="28" cy="28" r="25" fill="rgba(15,23,42,0.85)" stroke="rgba(56,189,248,0.45)" strokeWidth="1.2" />
                      <g transform={`rotate(${-flightHud.hdgDeg} 28 28)`}>
                        <text x="28" y="10" textAnchor="middle" fontSize="7.5" fontWeight="900" fill="#f87171">N</text>
                        <text x="47" y="30.5" textAnchor="middle" fontSize="6.5" fill="#94a3b8">E</text>
                        <text x="28" y="51" textAnchor="middle" fontSize="6.5" fill="#94a3b8">S</text>
                        <text x="9" y="30.5" textAnchor="middle" fontSize="6.5" fill="#94a3b8">W</text>
                        <g transform={`rotate(${flightHud.windDir} 28 28)`}>
                          <polygon points="28,3 25.5,9 30.5,9" fill="#38bdf8" />
                        </g>
                      </g>
                      <polygon points="28,15 24,33 28,29 32,33" fill="#22c55e" />
                      <circle cx="28" cy="28" r="2" fill="#fff" />
                    </svg>
                  </div>
                  <div className="flex-1 min-w-0 space-y-0.5">
                    <div className="flex items-baseline justify-between">
                      <span className="text-slate-400 text-[9px]">COMPASS</span>
                      <span className="text-white font-black text-[12px]">{String(flightHud.hdgDeg).padStart(3, "0")}° {flightHud.hdgCard}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">AGL</span>
                      <span className="font-bold" style={{ color: flightHud.aglM < profMinClear ? "#f59e0b" : "#22c55e" }}>{flightHud.aglM} m</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">AMSL / Rel</span>
                      <span className="text-white">{flightHud.amslM} / {flightHud.relM} m</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Ground</span>
                      <span className="text-slate-300">{flightHud.gndM} m</span>
                    </div>
                  </div>
                </div>

                {/* Weather & Wind */}
                <div className="grid grid-cols-2 gap-1.5 pb-2 mb-2 border-b border-white/10">
                  <div className="rounded-lg bg-white/[0.04] border border-white/5 p-1.5">
                    <div className="text-[8.5px] uppercase text-sky-300 font-black">WEATHER</div>
                    <div className="font-bold mt-0.5" style={{ color: STATUS_COLOR[flightHud.icing.level] }}>
                      {flightHud.tempC.toFixed(1)}°C · {flightHud.icing.label}
                    </div>
                    <div className="text-[9px] text-slate-300">
                      {flightHud.rain > 0 ? `🌧 ${flightHud.rain} mm/h` : "Dry"} · Vis {flightHud.vis} km
                    </div>
                  </div>
                  <div className="rounded-lg bg-white/[0.04] border border-white/5 p-1.5">
                    <div className="text-[8.5px] uppercase text-sky-300 font-black">WIND ({flightHud.windCard})</div>
                    <div className="font-bold mt-0.5" style={{ color: flightHud.gustKt > wLimit.kt ? "#ef4444" : "#e2e8f0" }}>
                      {flightHud.windKt}/{flightHud.gustKt} kt
                    </div>
                    <div className="text-[9px] text-slate-300">
                      {flightHud.headKt >= 0 ? "HW" : "TW"} {Math.abs(flightHud.headKt)} · XW {flightHud.crossKt} kt
                    </div>
                  </div>
                </div>

                {/* Cloud Clearance */}
                <div className="rounded-lg bg-white/[0.04] border border-white/5 p-1.5 mb-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[8.5px] uppercase text-sky-300 font-black">☁ CLOUD CLEARANCE</span>
                    <span className="font-black text-[10px]" style={{ color: STATUS_COLOR[flightHud.cloudStatus] }}>
                      {flightHud.cloudClearM > 0 ? `+${flightHud.cloudClearM} m BELOW` : `⚠ IN CLOUD (${flightHud.cloudClearM} m)`}
                    </span>
                  </div>
                  <div className="flex justify-between text-[9px] text-slate-400 mt-0.5">
                    <span>Drone {flightHud.aglM} m AGL</span>
                    <span>Cloud Base ~{flightHud.cloudBaseM} m</span>
                  </div>
                </div>

                {/* Position (Lat/Lng + MGRS) */}
                <div className="rounded-lg bg-white/[0.04] border border-white/5 p-1.5 mb-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[8.5px] uppercase text-sky-300 font-black">POSITION (LAT / LNG)</span>
                    <span className="text-[9px] text-slate-400">Next: <b className="text-white">{simPos?.nextId || path[1]?.id || "—"}</b></span>
                  </div>
                  <div className="text-white font-bold text-[10.5px] mt-0.5">
                    {flightHud.lat != null ? `${flightHud.lat.toFixed(5)}°N, ${flightHud.lng.toFixed(5)}°E` : "—"}
                  </div>
                  <div className="text-[9px] text-slate-400">MGRS {flightHud.mgrs}</div>
                </div>

                {/* Speed, Battery, Link & Detail */}
                <div className="flex items-center justify-between text-[9.5px] pt-0.5 text-slate-300">
                  <span>GS <b className="text-white">{Math.round(energy.groundKmh)}</b> km/h</span>
                  <span style={{ color: simBatteryPct <= 15 ? "#ef4444" : simBatteryPct <= 25 ? "#f59e0b" : "#22c55e" }}>
                    🔋 <b>{Math.round(simBatteryPct)}%</b>
                  </span>
                  <span style={{ color: feedLink === "blocked" ? "#ef4444" : feedLink === "marginal" ? "#f59e0b" : "#22c55e" }}>
                    {feedLink.toUpperCase()}
                  </span>
                  <span>{gsdCmOf(camInfo.cam, feedAgl).toFixed(1)} cm</span>
                </div>
              </div>
            )}

            {/* ── SELECTED WAYPOINT 4-PART "WHY?" DRAWER ── */}
            {selectedBrief && selectedWpIdx >= 0 && (
              <div className="absolute bottom-16 left-3 z-[550] w-[390px] max-w-[calc(100%-24px)] bg-[#071121]/95 backdrop-blur-md border border-sky-400/40 rounded-xl shadow-2xl p-3.5 dma-noprint">
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <div className="text-[11px] font-black text-sky-300">
                      WAYPOINT BRIEFING · {path[selectedWpIdx].id} ({wpType(path[selectedWpIdx]).name})
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono">
                      {path[selectedWpIdx].lat.toFixed(5)}, {path[selectedWpIdx].lng.toFixed(5)} · {toMGRS(path[selectedWpIdx].lat, path[selectedWpIdx].lng, 4)}
                    </div>
                  </div>
                  <button onClick={() => setSelectedWpId(null)} className="text-slate-400 hover:text-white text-sm px-1">✕</button>
                </div>
                <div className="space-y-2 max-h-[270px] overflow-y-auto pr-1">
                  {selectedBrief.sections.map((sec) => (
                    <div key={sec.key} className="p-2 rounded-lg bg-white/[0.03] border border-white/10">
                      <div className="text-[10px] font-black uppercase tracking-wider text-sky-200 mb-1">{sec.title}</div>
                      <ul className="space-y-1 text-[10.5px] text-slate-200 leading-relaxed">
                        {sec.bullets.map((b, bi) => <li key={bi}>• {b}</li>)}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── SIMULATION PLAYBACK BAR (4×–60×) ── */}
            <div
              className="absolute bottom-3 z-[500] -translate-x-1/2 bg-[#06101f]/92 backdrop-blur-md border border-sky-400/30 rounded-full px-3 py-1.5 flex items-center gap-2.5 shadow-xl dma-noprint"
              style={{ left: view === "3d" && camFeedOpen ? "calc(50% - 160px)" : "50%" }}
            >
              <button onClick={toggleSim}
                className="px-3 py-1 rounded-full bg-sky-500/25 border border-sky-400/60 text-sky-100 text-[11px] font-black hover:bg-sky-500/35 transition">
                {playing ? "⏸ Pause" : crashed ? "↻ Retry" : simFrac > 0 ? "▶ Resume" : "▶ Fly"}
              </button>
              <button onClick={resetSim} className="text-[11px] text-slate-300 hover:text-white px-1" title="Reset simulation">⏮</button>
              <input
                type="range" min="0" max="1" step="0.002" value={simFrac}
                onChange={(e) => { setPlaying(false); setSimFrac(Number(e.target.value)); }}
                className="w-32 md:w-44 accent-sky-400"
              />
              <span className="text-[10px] font-mono text-slate-300 w-16 text-right">{fmtMin(simElapsedMin)}</span>
              <div className="flex items-center gap-0.5 border-l border-white/10 pl-2">
                {SIM_SPEEDS.map((sp) => (
                  <button key={sp} onClick={() => setSimSpeed(sp)}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold transition ${simSpeed === sp ? "bg-sky-500/30 text-sky-200 border border-sky-400/60" : "text-slate-400 hover:text-white"}`}>
                    {sp}×
                  </button>
                ))}
              </div>
              {(crashed || batteryDead) && (
                <span className="text-[10px] font-black text-red-400 pl-1">
                  {crashed ? "⚠ TERRAIN IMPACT" : "⚠ BATTERY EMPTY"}
                </span>
              )}
            </div>
          </div>

          {renderElevationProfile()}
        </main>
      </div>

      {/* ── MODALS ── */}
      {renderCompareModal()}

      {routesModalOpen && (
        <div className="fixed inset-0 z-[1200] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setRoutesModalOpen(false)}>
          <div className="w-full max-w-[1160px] max-h-[88vh] bg-[#070f1c] border border-emerald-400/30 rounded-2xl shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-3.5 border-b border-white/10 flex items-center justify-between gap-2">
              <div>
                <div className="text-[13px] font-black text-emerald-300 tracking-wide">3 SUGGESTED ROUTES · PATH, ALTITUDE &amp; WEATHER REASONS</div>
                <div className="text-[11px] text-slate-300 mt-0.5">{suggested.recommendWhy}</div>
              </div>
              <button onClick={() => setRoutesModalOpen(false)} className="px-2.5 py-1 rounded-lg border border-white/10 text-slate-300 hover:text-white text-xs">✕ Close</button>
            </div>

            <div className="p-4 grid md:grid-cols-3 gap-3 overflow-y-auto">
              {suggested.routes.map((r) => {
                const isRec = r.id === suggested.recommendedId;
                const isActive = r.id === routeProfile;
                const vc = READY_COLOR[r.verdict] || "#22c55e";
                return (
                  <div key={r.id} className={`rounded-xl border p-3.5 flex flex-col gap-2.5 bg-[#0a1527] ${isRec ? "border-emerald-400/60 shadow-lg shadow-emerald-500/10" : "border-white/10"}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-black" style={{ color: r.color }}>{r.icon} {r.label}</span>
                          {isRec && <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/25 text-emerald-200 border border-emerald-400/50 font-black">RECOMMENDED</span>}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">{r.tagline}</div>
                      </div>
                      <span className="text-[10px] font-black px-2 py-0.5 rounded flex-shrink-0" style={{ background: `${vc}22`, color: vc, border: `1px solid ${vc}55` }}>
                        {r.verdict} · {r.risk}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-1.5">
                      <MiniStat k="Distance" v={fmtKm(r.distanceM)} />
                      <MiniStat k="Time" v={fmtMin(r.flightMin)} />
                      <MiniStat k="Finish Batt" v={`${Math.round(r.battRemainPct)}%`} c={r.battRemainPct < 10 ? "#ef4444" : r.battRemainPct < BINGO_PCT ? "#f59e0b" : "#22c55e"} />
                      <MiniStat k="Alt Range" v={r.minWpAlt === r.maxWpAlt ? `${r.cruiseAlt} m` : `${r.minWpAlt}–${r.maxWpAlt} m`} />
                      <MiniStat k="Detail" v={`${r.gsdCm.toFixed(1)} cm/px`} />
                      <MiniStat k="Radio LOS" v={r.worstLos.toUpperCase()} c={r.worstLos === "blocked" ? "#ef4444" : r.worstLos === "marginal" ? "#f59e0b" : "#22c55e"} />
                    </div>

                    <div className="space-y-1.5 text-[10.5px] leading-relaxed text-slate-200 flex-1">
                      <div className="p-2 rounded-lg bg-white/[0.03] border border-white/5">
                        <div className="text-[9px] font-black uppercase text-sky-300 mb-0.5">Path Reason (Straight vs Diverted)</div>
                        {r.reasons.path}
                      </div>
                      <div className="p-2 rounded-lg bg-white/[0.03] border border-white/5">
                        <div className="text-[9px] font-black uppercase text-amber-300 mb-0.5">Altitude Reason (Why Up / Down)</div>
                        {r.reasons.altitude}
                      </div>
                      <div className="p-2 rounded-lg bg-white/[0.03] border border-white/5">
                        <div className="text-[9px] font-black uppercase text-cyan-300 mb-0.5">Wind · Rain · Snow/Icing · LOS</div>
                        {r.reasons.weather}
                      </div>
                      <div className="text-[10px] text-slate-400">{r.reasons.tradeOff}</div>
                    </div>

                    <button
                      onClick={() => applySuggestedRoute(r)}
                      className="w-full py-2 rounded-lg text-[11px] font-black border transition"
                      style={{
                        background: isActive ? `${r.color}30` : `${r.color}18`,
                        borderColor: `${r.color}88`,
                        color: "#fff",
                      }}
                    >
                      {isActive ? "✓ Active — Re-apply Route" : `Select ${r.shortLabel} Route`}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {briefOpen && (
        <div className="fixed inset-0 z-[1200] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setBriefOpen(false)}>
          <div className="w-full max-w-[920px] max-h-[86vh] bg-[#070f1c] border border-sky-400/30 rounded-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-3.5 border-b border-white/10 flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-black text-sky-300">MISSION BRIEFING &amp; NAVIGATION LOG</div>
                <div className="text-[11px] text-slate-400">{missionType?.name} · {drone?.name} ({PLATFORM_CLASSES[platformClass]?.short}) · {EW_MODES[ewMode]?.short} · Verdict: <b style={{ color: readyColor }}>{readiness.verdict}</b></div>
              </div>
              <div className="flex items-center gap-1.5 dma-noprint">
                <button onClick={exportJSON} className="px-2.5 py-1 rounded border border-white/15 text-[11px] font-bold hover:border-sky-400/50">JSON</button>
                <button onClick={exportCSV} className="px-2.5 py-1 rounded border border-white/15 text-[11px] font-bold hover:border-sky-400/50">CSV</button>
                <button onClick={exportKML} className="px-2.5 py-1 rounded border border-white/15 text-[11px] font-bold hover:border-sky-400/50">KML</button>
                <button onClick={() => window.print()} className="px-2.5 py-1 rounded bg-sky-500/20 border border-sky-400/50 text-sky-200 text-[11px] font-bold">🖨 Print</button>
                <button onClick={() => setBriefOpen(false)} className="px-2 py-1 text-slate-400 hover:text-white">✕</button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-5 space-y-4 text-[11px]">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                <MiniStat k="Distance" v={fmtKm(distanceM)} />
                <MiniStat k="Flight Time" v={fmtMin(energy.flightMin)} />
                <MiniStat k="Battery Finish" v={`${Math.round(energy.battRemainPct)}% (Bingo ${BINGO_PCT}%)`} c={energy.battRemainPct < BINGO_PCT ? "#f59e0b" : "#22c55e"} />
                <MiniStat k="Corridor / Link" v={`±${CORRIDOR_M} m · ${LINK_FREQ_GHZ} GHz`} />
              </div>
              <div className="space-y-2">
                {path.map((p, i) => (
                  <div key={`${p.id}_${i}`} className="p-3 rounded-lg bg-white/[0.03] border border-white/10">
                    <div className="flex items-center justify-between font-mono text-[10px] text-sky-300 mb-1">
                      <span className="font-black">{i + 1}. {p.id} ({wpType(p).code}) — {p.action}</span>
                      <span>{p.lat.toFixed(5)}, {p.lng.toFixed(5)} · {toMGRS(p.lat, p.lng, 4)}</span>
                    </div>
                    <pre className="whitespace-pre-wrap font-sans text-[10.5px] text-slate-200 leading-relaxed">{waypointBriefText(p, i)}</pre>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {savedOpen && (
        <div className="fixed inset-0 z-[1200] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setSavedOpen(false)}>
          <div className="w-full max-w-[480px] bg-[#070f1c] border border-sky-400/30 rounded-2xl p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="text-xs font-black text-sky-300">SAVED MISSIONS</div>
              <button onClick={() => setSavedOpen(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <div className="flex gap-2">
              <input value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="Mission name (optional)"
                className="flex-1 bg-[#0c172a] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white" />
              <button onClick={saveCurrentMission} className="px-3 py-1.5 rounded-lg bg-sky-500/25 border border-sky-400/60 text-sky-200 text-xs font-bold">Save</button>
            </div>
            <div className="space-y-1.5 max-h-[280px] overflow-y-auto">
              {savedMissions.map((m) => (
                <div key={m.id} className="p-2.5 rounded-lg bg-white/[0.03] border border-white/10 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white truncate">{m.name}</div>
                    <div className="text-[10px] text-slate-400">{new Date(m.savedAt).toLocaleString()} · {m.userPoints?.length || 0} WPs</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button onClick={() => restoreMission(m)} className="px-2 py-1 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-bold">Load</button>
                    <button onClick={() => {
                      const next = savedMissions.filter((x) => x.id !== m.id);
                      setSavedMissions(next);
                      try { localStorage.setItem(SAVE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
                    }} className="px-2 py-1 rounded border border-white/10 text-slate-400 hover:text-red-400 text-[10px]">✕</button>
                  </div>
                </div>
              ))}
              {!savedMissions.length && <div className="text-xs text-slate-500 text-center py-6">No saved missions yet.</div>}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-16 right-4 z-[1300] px-3 py-2 rounded-lg bg-[#081529] border text-xs font-bold shadow-xl dma-noprint"
          style={{ borderColor: STATUS_COLOR[toast.tone] || "#38bdf8", color: STATUS_COLOR[toast.tone] || "#38bdf8" }}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}

/* ── Small UI building blocks ── */
function Section({ title, children }) {
  return (
    <div className="rounded-xl bg-[#081224] border border-white/10 p-3">
      <div className="text-[10px] font-black uppercase tracking-widest text-sky-300 mb-2">{title}</div>
      {children}
    </div>
  );
}
function Lbl({ children }) {
  return <div className="text-[9px] uppercase tracking-wider text-slate-400 font-bold mb-0.5">{children}</div>;
}
function MiniStat({ k, v, c }) {
  return (
    <div className="rounded-lg bg-white/[0.04] border border-white/10 px-2 py-1.5">
      <div className="text-[9px] uppercase text-slate-400">{k}</div>
      <div className="text-[11px] font-bold font-mono truncate" style={{ color: c || "#fff" }}>{v}</div>
    </div>
  );
}