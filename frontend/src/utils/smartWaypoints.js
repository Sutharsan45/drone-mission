/* ═══════════════════════════════════════════════════════════════════════════
   STRAIGHT-LINE-FIRST AI WAYPOINT GENERATOR
   • Keeps the route on the direct straight line whenever it is safe.
   • Moves a waypoint off the straight line ONLY for a measurable hazard:
     terrain ridge, airspace zone, snow/icing altitude, heavy rain/cloud base,
     severe wind/landing crosswind, or blocked radio line of sight.
   • Concludes every leg (e.g. WP1 → WP2) across Terrain, Airspace, Wind,
     Rain, Snow/Icing, Cloud/Visibility, and Radio Link.
   ═══════════════════════════════════════════════════════════════════════════ */

const R_EARTH = 6371000;
const M_PER_DEG = 111320;
const toRad = (d) => (d * Math.PI) / 180;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const ceil10 = (v) => Math.ceil(v / 10) * 10;
const floor10 = (v) => Math.floor(v / 10) * 10;
const fmtKm = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}
const toLocal = (c, p) => ({ x: (p.lng - c.lng) * Math.cos(toRad(c.lat)) * M_PER_DEG, y: (p.lat - c.lat) * M_PER_DEG });
const fromLocal = (c, v) => ({
  lat: round6(c.lat + v.y / M_PER_DEG),
  lng: round6(c.lng + v.x / (Math.cos(toRad(c.lat)) * M_PER_DEG)),
});
function bearingDeg(a, b) {
  const p1 = toRad(a.lat), p2 = toRad(b.lat), dl = toRad(b.lng - a.lng);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
const compass8 = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((deg % 360) + 360) % 360) / 45) % 8];

function footprintM(cam, agl) {
  return 2 * Math.max(1, agl) * Math.tan((cam.hfov * Math.PI) / 360);
}
function gsdCmOf(cam, agl) {
  return (footprintM(cam, agl) / cam.px) * 100;
}
function altForGsd(cam, gsdCm) {
  return ((gsdCm / 100) * cam.px) / (2 * Math.tan((cam.hfov * Math.PI) / 360));
}

function classifyMission(missionTypeId = "", missionName = "") {
  const s = `${missionTypeId} ${missionName}`.toLowerCase();
  if (/surv|map|scan|grid/.test(s)) return "SURV";
  if (/recon|isr|obs|intel|scout/.test(s)) return "RECON";
  if (/sar|search|rescue|patrol|sec/.test(s)) return "SAR";
  if (/deliv|log|trans|cargo|supply|drop/.test(s)) return "DELIV";
  if (/atk|strike|target|interdict/.test(s)) return "ATK";
  return "GENERAL";
}

/** Estimate air temperature at elevation using standard −6.5°C / 1,000 m lapse rate */
export function tempAtElevation(surfaceTempC, elevM, baseElevM = 350) {
  if (elevM == null || baseElevM == null) return surfaceTempC;
  const gainM = Math.max(0, elevM - baseElevM);
  return Math.round((surfaceTempC - (gainM / 1000) * 6.5) * 10) / 10;
}

/** Snow / icing classification from altitude-adjusted temperature + moisture */
export function snowIcingStatus(tempC, weather) {
  const wet = (weather?.rain || 0) > 0.1 || (weather?.cloud || 0) >= 60;
  if (tempC <= 0 && wet) return { level: "bad", label: "Snow / heavy icing", text: `${tempC}°C with moisture/cloud — active snow & prop icing hazard` };
  if (tempC <= 0) return { level: "bad", label: "Freezing / icing", text: `${tempC}°C at flight altitude — freezing air & icing risk` };
  if (tempC <= 3 && wet) return { level: "warn", label: "Sleet / wet snow risk", text: `${tempC}°C with rain/cloud — possible wet snow & light icing` };
  if (tempC <= 4) return { level: "warn", label: "Cold / frost", text: `${tempC}°C — cold air reduces battery output` };
  return { level: "good", label: "Clear", text: `${tempC}°C — no snow or icing risk` };
}

export function generateSmartWaypoints({
  start,
  end,
  mission,
  missionTypeId,
  drone,
  altitudeM,
  altRef = "takeoff",
  minClearM = 60,
  weather = { temp: 20, wind: 10, gust: 16, windDir: 270, rain: 0, visibility: 10, cloud: 20, icingRisk: "LOW" },
  wLimit = { kt: 23 },
  sun,
  isNight = false,
  cam,
  targetGsd = 5,
  cloudBase = null,
  energy,
  areas = [],
  elevationAt = null,
  terrainAvailable = false,
  launchElev = null,
  radioLOS = null,
  gcsAntM = 2,
}) {
  if (!start || !end) return { waypoints: [], summary: "Set valid start and end first." };

  const kind = classifyMission(missionTypeId, mission?.name);
  const dist = haversine(start, end);
  const maxAlt = drone?.maxAlt || 500;
  const baseElev = launchElev ?? 350;
  const gcsAMSL = terrainAvailable && launchElev != null ? launchElev + gcsAntM : null;

  // Imaging altitude (meets GSD & stays beneath clouds)
  const rawImgAlt = cam ? floor10(altForGsd(cam, targetGsd)) : altitudeM;
  let imgAlt = clamp(rawImgAlt, 60, Math.min(altitudeM, maxAlt));
  if (cloudBase != null) imgAlt = Math.min(imgAlt, Math.max(60, cloudBase - 60));
  imgAlt = Math.max(50, Math.round(imgAlt / 10) * 10);

  // Battery task budget
  const usableMin = Math.max(2, (energy?.availableMin || 30) - (energy?.reserveMin || 6));
  const groundKmh = Math.max(10, energy?.groundKmh || 40);
  const transitMin = (dist / 1000 / groundKmh) * 60;
  const climbMin = energy?.climbMin || 2;
  const remForTasks = Math.max(0, usableMin - transitMin - climbMin);
  const maxTaskStops = Math.max(1, Math.min(4, Math.floor(remForTasks * 0.75)));

  const safeAltAt = (ll, desiredAlt) => {
    const g = terrainAvailable && elevationAt ? elevationAt(ll.lat, ll.lng) : null;
    if (g == null || altRef !== "takeoff" || launchElev == null) {
      const flightAMSL = g != null ? g + desiredAlt : baseElev + desiredAlt;
      const tempC = tempAtElevation(weather.temp, flightAMSL, baseElev);
      return { alt: clamp(desiredAlt, 50, maxAlt), ground: g, agl: desiredAlt, flightAMSL, tempC, raisedForTerrain: false, overCeiling: false };
    }
    const minNeeded = ceil10(g + minClearM + 15 - launchElev);
    const overCeiling = minNeeded > maxAlt;
    const alt = clamp(Math.max(desiredAlt, minNeeded), 50, maxAlt);
    const flightAMSL = launchElev + alt;
    const agl = flightAMSL - g;
    const tempC = tempAtElevation(weather.temp, flightAMSL, baseElev);
    return { alt, ground: g, agl, flightAMSL, tempC, raisedForTerrain: alt > desiredAlt + 5, overCeiling };
  };

  // Audit a straight segment from A -> B across ALL real factors
  const auditSegment = (a, b, desiredAlt) => {
    const segDist = haversine(a, b);
    const brg = segDist > 5 ? bearingDeg(a, b) : 0;
    const relWind = toRad(brg - (weather.windDir ?? 270));
    const headKt = Math.round((weather.wind ?? 0) * Math.cos(relWind));
    const crossKt = Math.round(Math.abs((weather.wind ?? 0) * Math.sin(relWind)));

    let maxGround = null, minClear = Infinity, worstZone = null, coldestTemp = weather.temp, losStatus = "clear", losObs = null;
    const steps = Math.max(6, Math.min(18, Math.ceil(segDist / 350)));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const p = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };

      // Airspace check
      for (const z of areas) {
        if (z.kind !== "red" && z.kind !== "yellow") continue;
        const d = haversine(z, p) - z.radiusM;
        if (d < 150 && (!worstZone || d < worstZone.d)) worstZone = { z, d };
      }

      // Terrain + Snow/Icing temp check
      const g = terrainAvailable && elevationAt ? elevationAt(p.lat, p.lng) : null;
      const flightAMSL = altRef === "takeoff" && launchElev != null ? launchElev + desiredAlt : (g != null ? g + desiredAlt : baseElev + desiredAlt);
      if (g != null) {
        maxGround = Math.max(maxGround ?? -Infinity, g);
        minClear = Math.min(minClear, flightAMSL - g);
      }
      const tc = tempAtElevation(weather.temp, flightAMSL, baseElev);
      coldestTemp = Math.min(coldestTemp, tc);

      // Radio LOS check
      if (radioLOS && gcsAMSL != null && g != null) {
        const lk = radioLOS(start, gcsAMSL, p, flightAMSL);
        if (lk.status === "blocked") { losStatus = "blocked"; losObs = lk.obsElev; }
        else if (lk.status === "marginal" && losStatus === "clear") losStatus = "marginal";
      }
    }

    const terrainHit = minClear < minClearM;
    const snowIce = snowIcingStatus(coldestTemp, weather);
    const cloudIssue = cloudBase != null && desiredAlt > cloudBase - 40;
    const rainIssue = (weather.rain || 0) > 1.5;
    const windSevere = (weather.gust || 0) > (wLimit?.kt || 23) * 0.85 || headKt >= 14 || crossKt >= 14;

    const reasons = [];
    if (worstZone) reasons.push(`Airspace: enters ${worstZone.z.name} (${worstZone.z.kind === "red" ? "no-fly" : "caution"} zone)`);
    if (terrainHit) reasons.push(`Terrain: ridge ${Math.round(maxGround)} m leaves ${Math.round(minClear)} m clearance (< ${minClearM} m safe min)`);
    if (snowIce.level === "bad") reasons.push(`Snow/Icing: ${snowIce.text}`);
    if (losStatus === "blocked") reasons.push(`Radio Link: blocked by ${Math.round(losObs || maxGround || 0)} m terrain`);
    if (cloudIssue) reasons.push(`Cloud/Fog: ${desiredAlt} m climbs into ~${cloudBase} m cloud base`);
    if (rainIssue) reasons.push(`Rain: ${weather.rain} mm/h reduces visibility & sensor clarity`);
    if (windSevere) reasons.push(`Wind: ${headKt > 0 ? `${headKt} kt headwind` : `${-headKt} kt tailwind`}, ${crossKt} kt crosswind, gusts ${weather.gust} kt`);

    // Must deviate off straight line ONLY if there's an actual blocking hazard!
    const mustDeviate = !!worstZone || terrainHit || snowIce.level === "bad" || losStatus === "blocked";

    return {
      mustDeviate, reasons, worstZone, maxGround,
      minClear: Number.isFinite(minClear) ? minClear : null,
      coldestTemp, snowIce, losStatus, cloudIssue, rainIssue, windSevere, headKt, crossKt,
    };
  };

  // Scout the smallest lateral shift ONLY when straight line is blocked
  const pickPointWithReason = ({ prevPt, baseLL, perpVec, desiredAlt, preferredSide = 1 }) => {
    const straightAudit = auditSegment(prevPt, baseLL, desiredAlt);
    const straightElev = safeAltAt(baseLL, desiredAlt);

    // If straight line has NO blocking hazards, STAY STRICTLY ON THE STRAIGHT LINE (0 m deviation)!
    if (!straightAudit.mustDeviate && !straightElev.overCeiling) {
      return {
        ll: { lat: round6(baseLL.lat), lng: round6(baseLL.lng) },
        elev: straightElev,
        deviationM: 0,
        deviationSide: 0,
        straightAudit,
        diverted: false,
      };
    }

    // Otherwise search smallest offsets (biased to preferredSide to prevent unnecessary S-zig-zagging)
    const s = preferredSide >= 0 ? 1 : -1;
    const offsets = [350 * s, -350 * s, 700 * s, -700 * s, 1150 * s, -1150 * s, 1650 * s, -1650 * s, 2200 * s, -2200 * s];
    let best = {
      ll: { lat: round6(baseLL.lat), lng: round6(baseLL.lng) },
      elev: straightElev,
      deviationM: 0,
      deviationSide: 0,
      audit: straightAudit,
      score: -9999,
    };

    for (const off of offsets) {
      const cand = fromLocal(baseLL, { x: perpVec.x * off, y: perpVec.y * off });
      const elev = safeAltAt(cand, desiredAlt);
      const seg = auditSegment(prevPt, cand, elev.alt);
      let score = 100 - Math.abs(off) / 140;
      if (seg.worstZone) score -= seg.worstZone.z.kind === "red" ? 1000 : 450;
      if (elev.overCeiling) score -= 700;
      if (seg.minClear != null && seg.minClear < minClearM) score -= 500;
      if (seg.snowIce.level === "bad") score -= 220;
      if (seg.losStatus === "blocked") score -= 140;
      else if (seg.losStatus === "marginal") score -= 40;
      if (elev.raisedForTerrain) score -= Math.min(60, (elev.alt - desiredAlt) * 0.15);

      if (score > best.score) {
        best = { ll: cand, elev, deviationM: Math.abs(off), deviationSide: Math.sign(off), audit: seg, score };
      }
    }

    return {
      ll: best.ll,
      elev: best.elev,
      deviationM: best.deviationM,
      deviationSide: best.deviationSide,
      straightAudit,
      diverted: best.deviationM > 50,
    };
  };

  const buildLegConclusion = ({ prevLabel, curLabel, role, diverted, deviationM, deviationDir, straightAudit, elev, camUsed, action }) => {
    const weatherLine = [
      `Wind: ${straightAudit.headKt >= 0 ? `${straightAudit.headKt} kt head` : `${-straightAudit.headKt} kt tail`}, ${straightAudit.crossKt} kt cross (gusts ${weather.gust}/${wLimit.kt} kt)`,
      `Rain: ${weather.rain > 0 ? `${weather.rain} mm/h` : "none"}`,
      `Snow/Ice: ${elev.tempC}°C (${snowIcingStatus(elev.tempC, weather).label})`,
      cloudBase != null ? `Cloud base ~${cloudBase} m` : "Sky clear",
    ].join(" · ");

    if (diverted) {
      const whyNotStraight = straightAudit.reasons.length
        ? straightAudit.reasons.join("; ")
        : "obstacle or terrain clearance on centerline";
      const extra = elev.raisedForTerrain ? ` Altitude adjusted to ${elev.alt} m to clear terrain.` : "";
      const camTxt = camUsed && /survey|observe|photo|orbit/i.test(action)
        ? ` Imaging: ${gsdCmOf(camUsed, Math.max(10, elev.agl)).toFixed(1)} cm/px.` : "";
      return `Why ${prevLabel} → ${curLabel} cannot fly straight: ${whyNotStraight}. Shifted ${fmtKm(deviationM)} ${deviationDir} onto safer ground/airspace.${extra}${camTxt} [${weatherLine}]`;
    }

    const extras = [];
    if (elev.raisedForTerrain) extras.push(`altitude raised to ${elev.alt} m for terrain clearance`);
    if (straightAudit.rainIssue) extras.push(`caution: ${weather.rain} mm/h rain on leg`);
    if (straightAudit.cloudIssue) extras.push(`watch ~${cloudBase} m cloud base`);
    if (straightAudit.windSevere) extras.push(`strong wind (${weather.gust} kt gusts)`);
    if (camUsed && /survey|observe|photo|orbit/i.test(action)) {
      extras.push(`detail ${gsdCmOf(camUsed, Math.max(10, elev.agl)).toFixed(1)} cm/px`);
    }
    return `Direct straight leg (${prevLabel} → ${curLabel}): terrain, airspace, snow/icing, and radio link are clear on centerline — no zig-zag needed (${role}).${extras.length ? ` Notes: ${extras.join("; ")}.` : ""} [${weatherLine}]`;
  };

  /* ── CASE 1: LOOP MISSION (Start ≈ End) ─────────────────────────────────── */
  if (dist < 200) {
    const R = Math.round(clamp((usableMin * (groundKmh / 60) * 1000) / 8, 350, 1200) / 50) * 50;
    const loopPts = [];
    let prev = start;
    const dirs = [
      { ang: 0, role: "North Perimeter", act: kind === "DELIV" ? "Waypoint" : "Observe" },
      { ang: 90, role: "East Perimeter", act: kind === "SURV" || kind === "SAR" ? "Survey" : "Photo" },
      { ang: 180, role: "South Perimeter", act: kind === "SURV" || kind === "SAR" ? "Survey" : "Observe" },
      { ang: 270, role: "West Return", act: "Waypoint" },
    ];
    dirs.forEach((d, idx) => {
      const rad = toRad(d.ang);
      const radial = { x: Math.sin(rad), y: Math.cos(rad) };
      const base = fromLocal(start, { x: radial.x * R, y: radial.y * R });
      const res = pickPointWithReason({ prevPt: prev, baseLL: base, perpVec: radial, desiredAlt: imgAlt });
      const prevLbl = idx === 0 ? "LP" : `WP${idx}`;
      const curLbl = `WP${idx + 1}`;
      loopPts.push({
        lat: res.ll.lat, lng: res.ll.lng, alt: res.elev.alt,
        action: d.act, role: d.role, source: "ai", locked: false,
        deviationM: res.deviationM,
        why: buildLegConclusion({
          prevLabel: prevLbl, curLabel: curLbl, role: d.role,
          diverted: res.diverted, deviationM: res.deviationM,
          deviationDir: compass8(d.ang), straightAudit: res.straightAudit,
          elev: res.elev, camUsed: cam, action: d.act,
        }),
        ifRemoved: `Removing shrinks coverage on the ${d.role.toLowerCase()} leg.`,
      });
      prev = res.ll;
    });
    return {
      waypoints: loopPts,
      summary: `Built clean 4-corner ${mission?.name || "area"} loop (${fmtKm(R)} radius) — zero unnecessary zig-zags.`,
    };
  }

  /* ── CASE 2: POINT-TO-POINT STRAIGHT-LINE-FIRST CORRIDOR ────────────────── */
  const B = toLocal(start, end);
  const len = Math.hypot(B.x, B.y) || 1;
  const fwd = { x: B.x / len, y: B.y / len };
  const right = { x: fwd.y, y: -fwd.x }; // +1 = right of track
  const rightBearing = (bearingDeg(start, end) + 90) % 360;
  const leftBearing = (bearingDeg(start, end) + 270) % 360;
  const ptOnLine = (t) => fromLocal(start, { x: B.x * t, y: B.y * t });

  // Build straight-line milestones (NO artificial zig-zag!)
  const planSpecs = [];
  if (dist >= 1800) {
    planSpecs.push({ t: clamp(900 / dist, 0.1, 0.16), alt: altitudeM, action: "Waypoint", role: "Ingress / Climb Gate" });
  }

  // Core straight-line mission checkpoints
  const midCount = dist < 2500 ? 1 : dist < 7000 ? Math.min(2, maxTaskStops) : Math.min(3, maxTaskStops);
  const coreAction =
    kind === "SURV" ? "Survey"
    : kind === "RECON" || kind === "ATK" ? "Observe"
    : kind === "SAR" ? "Survey"
    : "Waypoint";
  const coreRole =
    kind === "SURV" ? "Corridor Survey"
    : kind === "RECON" ? "Observation Check"
    : kind === "SAR" ? "Sector Scan"
    : kind === "DELIV" ? "Corridor Check"
    : "Mission Check";

  for (let i = 0; i < midCount; i++) {
    const t = midCount === 1 ? 0.5 : 0.3 + (i / (midCount - 1)) * 0.42;
    const isTaskAlt = coreAction !== "Waypoint" ? imgAlt : altitudeM;
    planSpecs.push({
      t,
      alt: isTaskAlt,
      action: coreAction,
      role: midCount === 1 ? coreRole : `${coreRole} ${i + 1}`,
    });
  }

  // Add PNR Decision Gate label if flight uses > 45% usable battery
  if (dist >= 2500 && transitMin + climbMin > usableMin * 0.45 && planSpecs.length >= 2) {
    const midIdx = Math.floor(planSpecs.length / 2);
    planSpecs[midIdx].role = `${planSpecs[midIdx].role} · PNR Gate`;
  }

  // Final Approach Fix (straight line unless landing wind cross/tailwind > 10 kt)
  if (dist >= 1800) {
    const appT = clamp(1 - 800 / dist, 0.84, 0.92);
    const appAlt = Math.min(altitudeM, 150);
    planSpecs.push({ t: appT, alt: appAlt, action: "Waypoint", role: "Approach Fix", isApproach: true });
  }

  const waypoints = [];
  let prevPt = start;
  let lastSide = 1;
  let divertedCount = 0;

  planSpecs.forEach((spec, idx) => {
    const prevLbl = idx === 0 ? "LP" : `WP${idx}`;
    const curLbl = `WP${idx + 1}`;
    let baseLL = ptOnLine(spec.t);
    let windApproachNote = "";

    // ONLY offset approach downwind if wind is strong (> 10 kt cross/tail)
    if (spec.isApproach) {
      const trackBrg = bearingDeg(start, end);
      const rel = toRad(trackBrg - (weather.windDir ?? 270));
      const tailKt = -(weather.wind ?? 0) * Math.cos(rel);
      const crossKt = Math.abs((weather.wind ?? 0) * Math.sin(rel));
      if (tailKt > 8 || crossKt > 10) {
        const wRad = toRad(weather.windDir ?? 270);
        const appDist = clamp(dist * 0.1, 450, 750);
        baseLL = fromLocal(end, { x: -Math.sin(wRad) * appDist, y: -Math.cos(wRad) * appDist });
        windApproachNote = `Aligned downwind so final landing approaches nose-into the ${weather.wind} kt ${compass8(weather.windDir)} wind (avoids ${Math.round(Math.max(tailKt, crossKt))} kt tail/crosswind). `;
      }
    }

    const res = pickPointWithReason({
      prevPt,
      baseLL,
      perpVec: right,
      desiredAlt: spec.alt,
      preferredSide: lastSide,
    });
    if (res.diverted) {
      divertedCount++;
      lastSide = res.deviationSide || lastSide;
    }

    const devDir = res.deviationSide >= 0 ? compass8(rightBearing) : compass8(leftBearing);
    const reasonText = windApproachNote + buildLegConclusion({
      prevLabel: prevLbl,
      curLabel: curLbl,
      role: spec.role,
      diverted: res.diverted,
      deviationM: res.deviationM,
      deviationDir: devDir,
      straightAudit: res.straightAudit,
      elev: res.elev,
      camUsed: cam,
      action: spec.action,
    });

    waypoints.push({
      lat: res.ll.lat,
      lng: res.ll.lng,
      alt: res.elev.alt,
      action: spec.action,
      role: res.diverted ? `${spec.role} (Diverted)` : spec.role,
      source: "ai",
      locked: false,
      deviationM: res.deviationM,
      deviationDir: res.diverted ? devDir : null,
      why: reasonText,
      ifRemoved: res.diverted
        ? `Do not skip: direct line hits ${res.straightAudit.reasons[0] || "a hazard"}.`
        : `Skipping removes the ${spec.role.toLowerCase()} along the straight corridor.`,
    });
    prevPt = res.ll;
  });

  const summary = divertedCount === 0
    ? `${waypoints.length}-point direct straight route — all legs clear of ridges, airspace, snow/icing & radio shadows.`
    : `${waypoints.length}-point route: straight where clear, diverted ${divertedCount} point(s) only for real terrain/weather/airspace/link hazards.`;

  return { waypoints, summary };
}