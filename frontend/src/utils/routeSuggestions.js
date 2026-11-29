import { generateSmartWaypoints, tempAtElevation, snowIcingStatus } from "./smartWaypoints";

/* ═══════════════════════════════════════════════════════════════════════════
   3-ROUTE SUGGESTION ENGINE
   Builds 3 distinct, flyable candidate routes for the current mission:
     1. shortest — Direct / Fast (min distance & battery, straight-line-first)
     2. safest   — Weather, Terrain & Radio-LOS Protected (padded zones, 2× clear,
                   smart climb for LOS/terrain OR ceiling cap to avoid snow/icing/clouds)
     3. camera   — Best Camera / Low-Level Tactical (lowers alt for target GSD,
                   stays under cloud base & freezing level, terrain-follows over hills)
   ═══════════════════════════════════════════════════════════════════════════ */

const R_EARTH = 6371000;
const toRad = (d) => (d * Math.PI) / 180;
const fmtKm = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);

function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}

function normIcing(raw, tempC, weather) {
  if (raw && typeof raw === "object") {
    const level = raw.level || (raw.severity === "high" || raw.icing ? "bad" : raw.severity === "moderate" ? "warn" : "good");
    const label = raw.label || raw.status || raw.text || (level === "bad" ? "Snow / Icing" : level === "warn" ? "Near-freezing" : "No icing");
    return { level, label };
  }
  const wet = (weather?.rain ?? 0) > 0 || (weather?.cloud ?? 0) > 75 || (weather?.vis ?? 10) < 4;
  if (tempC <= 0 && wet) return { level: "bad", label: "Snow / Icing risk" };
  if (tempC <= 2) return { level: "warn", label: "Near-freezing" };
  return { level: "good", label: "No icing" };
}

export function buildRouteSuggestions({
  start,
  end,
  missionTypeId,
  drone,
  payloadKg = 0,
  baseAltitudeM = 120,
  minClearM = 60,
  areas = [],
  weather,
  wLimit,
  camInfo,
  targetGsd = 4.0,
  terrainReady = false,
  launchElev = 300,
  elevationAt,
  radioLOS,
  gcsAntM = 2,
  optimizeRoute,
  buildPath,
  legDistances,
  analyzeTerrain,
  geofenceCheck,
  legWinds,
  computeEnergy,
  altForGsd,
  gsdCmOf,
  footprintM,
  isNight = false,
  bingoPct = 25,
}) {
  if (!start || !end) {
    return { routes: [], recommendedId: "shortest", recommendWhy: "Set launch and landing sites to compare 3 routes." };
  }

  const maxAlt = drone?.maxAlt || 500;
  const cloudCap = weather?.cloudBaseM ? Math.max(50, weather.cloudBaseM - 50) : maxAlt;
  const wetOrCloudy = (weather?.rain ?? 0) > 0 || (weather?.cloud ?? 0) >= 75 || (weather?.vis ?? 10) < 5;

  // Altitude ceiling where air stays >= +1°C when moisture/rain/cloud is present (-6.5°C / 1,000 m)
  const freezeRelCap = (() => {
    if (!wetOrCloudy) return maxAlt;
    const marginC = (weather?.temp ?? 15) - 1;
    if (marginC <= 0) return Math.max(50, minClearM + 10);
    return Math.min(maxAlt, Math.max(60, Math.round((marginC / 6.5) * 1000)));
  })();

  const idealCamAlt = Math.max(
    Math.min(maxAlt, minClearM + 15),
    Math.min(maxAlt, Math.min(cloudCap, altForGsd(camInfo.cam, targetGsd))),
  );

  // Safest climbs +50 m for clearance & radio LOS unless snow/icing or cloud base caps it lower
  const desiredSafeAlt = Math.min(maxAlt, Math.max(baseAltitudeM + 50, minClearM * 2 + 20));
  const safeAltCappedByIce = wetOrCloudy && desiredSafeAlt > freezeRelCap;
  const safeAltCappedByCloud = desiredSafeAlt > cloudCap;
  const safestAlt = Math.max(50, Math.min(desiredSafeAlt, freezeRelCap, cloudCap));

  const specs = [
    {
      id: "shortest",
      label: "Route 1 · Direct / Fast",
      shortLabel: "Shortest",
      icon: "➝",
      color: "#38bdf8",
      zoneScale: 1.0,
      clearMul: 1.0,
      cruiseAlt: Math.max(40, Math.min(maxAlt, baseAltitudeM)),
      terrainFollow: false,
      tagline: "Straight-line-first for lowest flight time and battery burn.",
    },
    {
      id: "safest",
      label: "Route 2 · Safest / Protected",
      shortLabel: "Safest",
      icon: "🛡",
      color: "#22c55e",
      zoneScale: 1.5,
      clearMul: 2.0,
      cruiseAlt: safestAlt,
      terrainFollow: false,
      tagline: "+50% airspace buffer, 2× terrain clearance, weather & radio-LOS protected.",
    },
    {
      id: "camera",
      label: "Route 3 · Best Camera / Low-Level",
      shortLabel: "Best Camera",
      icon: "📷",
      color: "#a855f7",
      zoneScale: 1.0,
      clearMul: 1.0,
      cruiseAlt: idealCamAlt,
      terrainFollow: true,
      tagline: "Lowers altitude for sharp imagery, stays under clouds & freezing air, climbs only over hills.",
    },
  ];

  const baseCruiseKmh = Math.max(18, Math.min(85, ((drone?.range_sea || 20) / ((drone?.endurance_sea || 35) / 60)) || 42));
  const directM = haversine(start, end);

  const routes = specs.map((spec) => {
    const reqClear = Math.round(minClearM * spec.clearMul);
    const scaledAreas = areas.map((a) => ({ ...a, radiusM: Math.round(a.radiusM * spec.zoneScale) }));

    const rawRes = generateSmartWaypoints({
      start,
      end,
      missionTypeId,
      altitudeM: spec.cruiseAlt,
      areas: scaledAreas,
      weather,
      wLimit,
      terrainReady,
      launchElev,
      minClearM: reqClear,
      elevationAt,
      radioLOS,
      gcsAntM,
    });
    let wps = (Array.isArray(rawRes) ? rawRes : (rawRes?.waypoints || [])).map((p) => ({
      ...p,
      alt: p.alt ?? spec.cruiseAlt,
    }));

    // Per-waypoint altitude adaptation (why the drone increases/decreases altitude)
    let altClimbs = 0;
    let altDescents = 0;
    let maxWpAlt = spec.cruiseAlt;
    let minWpAlt = spec.cruiseAlt;

    wps = wps.map((p) => {
      let targetAlt = p.alt ?? spec.cruiseAlt;
      const gnd = terrainReady && elevationAt ? elevationAt(p.lat, p.lng) : null;

      if (gnd != null) {
        const neededRel = Math.ceil((gnd + reqClear - launchElev) / 10) * 10;
        if (spec.terrainFollow) {
          // Climb over hills for safe AGL, descend back over valleys for sharp GSD
          const followRel = Math.max(40, Math.min(maxAlt, Math.round((gnd + Math.max(reqClear, spec.cruiseAlt) - launchElev) / 10) * 10));
          targetAlt = Math.min(cloudCap, Math.max(neededRel, followRel));
        } else if (neededRel > targetAlt && neededRel <= maxAlt) {
          // Climb only on rising terrain legs to keep minimum AGL clearance
          targetAlt = neededRel;
        }
      }

      // On Safest route, climb locally up to +60 m if radio LOS is blocked (staying under icing/cloud cap)
      if (spec.id === "safest" && radioLOS && terrainReady) {
        const losNow = radioLOS(start, launchElev + gcsAntM, p, launchElev + targetAlt);
        if (losNow.status === "blocked") {
          const boosted = Math.min(maxAlt, freezeRelCap, cloudCap, targetAlt + 60);
          if (boosted > targetAlt) targetAlt = boosted;
        }
      }

      targetAlt = Math.max(30, Math.min(maxAlt, Math.round(targetAlt)));
      if (targetAlt > spec.cruiseAlt + 5) altClimbs++;
      if (targetAlt < spec.cruiseAlt - 5) altDescents++;
      maxWpAlt = Math.max(maxWpAlt, targetAlt);
      minWpAlt = Math.min(minWpAlt, targetAlt);
      return { ...p, alt: targetAlt };
    });

    const opt = optimizeRoute({
      start,
      end,
      points: wps,
      areas: scaledAreas,
      altitudeM: spec.cruiseAlt,
      missionTypeId,
      zoneScale: spec.zoneScale,
      terrainOpts: { enabled: terrainReady, minClearM: reqClear, launchElev },
    });

    const path = buildPath(start, opt.waypoints, end, spec.cruiseAlt);
    const legs = legDistances(path);
    const distanceM = legs.length ? legs[legs.length - 1].cumM : 0;
    const extraM = Math.max(0, distanceM - directM);

    let terrain = { available: false, launchElev, minClearM: null, strike: null };
    if (terrainReady && path.length) {
      try {
        terrain = analyzeTerrain(path, { altitudeM: spec.cruiseAlt, altRef: "AGL", minClearM: reqClear }) || terrain;
      } catch { /* fallback */ }
    }

    const geofence = geofenceCheck(path, areas);
    const redHits = geofence.filter((g) => g.severity === "bad");
    const warnHits = geofence.filter((g) => g.severity === "warn");
    const lwList = legWinds(path, weather, baseCruiseKmh);
    const maxCrossKt = lwList.reduce((m, w) => Math.max(m, w.cross), 0);
    const maxHeadKt = lwList.reduce((m, w) => Math.max(m, w.head), 0);

    const energy = computeEnergy({
      drone,
      payloadKg: drone?.isDJI ? 0 : payloadKg,
      altitudeM: spec.cruiseAlt,
      distanceM,
      weather,
      legWindList: lwList,
      launchElevM: terrain.launchElev ?? launchElev,
    });

    const peakAMSL = (terrain.launchElev ?? launchElev) + maxWpAlt;
    const coldestC = tempAtElevation(weather.temp, peakAMSL, terrain.launchElev ?? launchElev);
    const icing = normIcing(snowIcingStatus(coldestC, weather), coldestC, weather);

    let worstLos = "clear";
    if (radioLOS && terrainReady) {
      for (let i = 1; i < path.length; i++) {
        const st = radioLOS(start, (terrain.launchElev ?? launchElev) + gcsAntM, path[i], (terrain.launchElev ?? launchElev) + (path[i].alt ?? spec.cruiseAlt)).status;
        if (st === "blocked") { worstLos = "blocked"; break; }
        if (st === "marginal") worstLos = "marginal";
      }
    }

    const estAgl = terrain.available && terrain.minClearM != null ? Math.max(10, terrain.minClearM) : spec.cruiseAlt;
    const gsdCm = gsdCmOf(camInfo.cam, Math.max(15, spec.cruiseAlt));
    const swathM = footprintM(camInfo.cam, Math.max(15, spec.cruiseAlt));
    const divertedWps = opt.waypoints.filter((p) => (p.deviationM || 0) >= 60 || p.source === "detour").length;

    let verdict = "GO";
    let risk = 10;
    const bump = (v, r) => {
      risk += r;
      if (v === "NO-GO") verdict = "NO-GO";
      else if (v === "CAUTION" && verdict === "GO") verdict = "CAUTION";
    };
    if (terrain.strike) bump("NO-GO", 45);
    else if (terrain.available && terrain.minClearM != null && terrain.minClearM < reqClear) bump("CAUTION", 18);
    if (redHits.length) bump("NO-GO", 45);
    if (warnHits.length) bump("CAUTION", 15);
    if (energy.battRemainPct < 10) bump("NO-GO", 40);
    else if (energy.battRemainPct < bingoPct) bump("CAUTION", 18);
    if (weather.gust > wLimit.kt) bump("NO-GO", 35);
    else if (maxCrossKt > wLimit.kt * 0.7 || weather.wind > wLimit.kt * 0.75) bump("CAUTION", 14);
    if (icing.level === "bad") bump("NO-GO", 35);
    else if (icing.level === "warn") bump("CAUTION", 12);
    if (weather.rain >= 3) bump("NO-GO", 30);
    else if (weather.rain > 0) bump("CAUTION", 10);
    if (weather.cloudBaseM && maxWpAlt >= weather.cloudBaseM) bump("CAUTION", 15);
    if (worstLos === "blocked") bump("CAUTION", 18);
    else if (worstLos === "marginal") bump("CAUTION", 8);
    if (isNight && camInfo.camKey !== "thermal") bump("CAUTION", 10);
    risk = Math.min(100, Math.round(risk));

    // Plain-English operational reasons
    const pathReason = divertedWps === 0
      ? `Flies straight (${fmtKm(distanceM)}) with zero detours — direct corridor clears airspace${terrainReady ? " and terrain" : ""}.`
      : `Deviates at ${divertedWps} point${divertedWps > 1 ? "s" : ""} (+${fmtKm(extraM)} vs straight line) to clear ${spec.zoneScale > 1 ? "50%-padded " : ""}airspace zones${terrainReady ? " and mountain ridges" : ""}.`;

    let altitudeReason = "";
    if (spec.id === "shortest") {
      altitudeReason = altClimbs > 0
        ? `Cruises at ${spec.cruiseAlt} m rel and climbs up to ${maxWpAlt} m only on ${altClimbs} rising-terrain leg(s) to clear ridges by ≥${reqClear} m, minimizing climb battery drain.`
        : `Holds a flat ${spec.cruiseAlt} m rel (${Math.round(peakAMSL)} m AMSL) cruise — avoids unnecessary climbs to save battery and time.`;
    } else if (spec.id === "safest") {
      if (safeAltCappedByIce) {
        altitudeReason = `Capped at ${spec.cruiseAlt} m rel (${coldestC.toFixed(1)}°C) instead of climbing higher so the drone stays below the snow/icing layer, routing around ridges laterally instead.`;
      } else if (safeAltCappedByCloud) {
        altitudeReason = `Capped at ${spec.cruiseAlt} m rel to stay safely underneath the ~${weather.cloudBaseM} m cloud base while keeping ${reqClear} m terrain clearance.`;
      } else {
        altitudeReason = `Increases cruise to ${spec.cruiseAlt} m rel${maxWpAlt > spec.cruiseAlt ? ` (peaks ${maxWpAlt} m)` : ""} for ${reqClear} m (2×) ground clearance, smoother air above valley turbulence, and clear radio LOS.`;
      }
    } else {
      altitudeReason = `Decreases cruise to ${spec.cruiseAlt} m rel for ${gsdCm.toFixed(1)} cm/px detail (${fmtKm(swathM)} swath), staying below clouds and warmer than high cruise; ${altClimbs > 0 || altDescents > 0 ? `terrain-follows between ${minWpAlt}–${maxWpAlt} m over hills and valleys.` : "holds steady AGL over level ground."}`;
    }

    const weatherReason = `Temp ${coldestC.toFixed(1)}°C at peak (${icing.label}) · Max wind ${Math.round(maxHeadKt)} kt head / ${Math.round(maxCrossKt)} kt cross (limit ${wLimit.kt} kt) · ${weather.rain > 0 ? `Rain ${weather.rain} mm/h` : "Dry"} · Vis ${weather.vis} km · Radio LOS ${worstLos.toUpperCase()}.`;

    const tradeOff = spec.id === "shortest"
      ? `Best for: tight battery (${Math.round(energy.battRemainPct)}% finish) & fast transit. Watch out: tighter ${reqClear} m clearance.`
      : spec.id === "safest"
        ? `Best for: mountains, gusts, rain/icing margins & BVLOS radio link. Watch out: +${fmtKm(extraM)} extra distance (${Math.round(energy.battRemainPct)}% finish battery).`
        : `Best for: sharp optical/thermal identification (${gsdCm.toFixed(1)} cm/px) & low cloud ceilings. Watch out: lower ground buffer (${Math.round(estAgl)} m min AGL) and hills may block LOS.`;

    return {
      ...spec,
      reqClear,
      waypoints: opt.waypoints,
      path,
      distanceM,
      extraM,
      flightMin: energy.flightMin,
      battRemainPct: energy.battRemainPct,
      minClearM: terrain.available ? terrain.minClearM : null,
      strike: !!terrain.strike,
      redHits: redHits.length,
      warnHits: warnHits.length,
      worstLos,
      coldestC,
      icing,
      gsdCm,
      swathM,
      minWpAlt,
      maxWpAlt,
      divertedWps,
      verdict,
      risk,
      reasons: { path: pathReason, altitude: altitudeReason, weather: weatherReason, tradeOff },
    };
  });

  const rankOrder = { GO: 0, CAUTION: 1, "NO-GO": 2 };
  const harshWeather = weather.gust > wLimit.kt * 0.7 || weather.rain > 0.5 || weather.temp <= 4 || weather.vis < 5;
  const imagingMission = /SURV|RECON|INSP|SAR/i.test(missionTypeId || "");

  const sorted = routes.slice().sort((a, b) => {
    if (rankOrder[a.verdict] !== rankOrder[b.verdict]) return rankOrder[a.verdict] - rankOrder[b.verdict];
    if (harshWeather) {
      if (a.id === "safest") return -1;
      if (b.id === "safest") return 1;
    }
    if (imagingMission && !harshWeather) {
      if (a.id === "camera" && a.battRemainPct >= bingoPct) return -1;
      if (b.id === "camera" && b.battRemainPct >= bingoPct) return 1;
    }
    return a.risk - b.risk || b.battRemainPct - a.battRemainPct;
  });

  const best = sorted[0];
  const recommendWhy = harshWeather
    ? `Recommended because current weather (${weather.wind}/${weather.gust} kt, ${weather.rain} mm/h, ${weather.temp}°C) favors extra safety margin.`
    : imagingMission && best.id === "camera"
      ? `Recommended for ${missionTypeId} mission: delivers ${best.gsdCm.toFixed(1)} cm/px clarity with ${Math.round(best.battRemainPct)}% battery reserve.`
      : `Recommended as the cleanest ${best.verdict} balance of risk (${best.risk}/100), battery (${Math.round(best.battRemainPct)}% left) and terrain clearance.`;

  return { routes, recommendedId: best?.id || "shortest", recommendWhy };
}