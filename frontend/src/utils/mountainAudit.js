import { tempAtElevation, snowIcingStatus } from "./smartWaypoints";

/* ═══════════════════════════════════════════════════════════════════════════
   MOUNTAIN UAV TACTICAL AUDIT ENGINE (5 OPERATIONAL DOMAINS)
   Evaluates both individual waypoints AND complete routes across:
     1. Aerodynamics & High-Altitude Performance (Density Alt, Ceiling, Step-Climb)
     2. Micro-Weather & Wind Hazards (Mountain Waves/Rotors, Valley Tunneling, Icing)
     3. Communications & Relay Architecture (RF Masking, Relay Orbit, GPS/EW)
     4. ISR Sensor Geometry & Masking (Grazing Angle, Shadow/Snow Glare, Standoff)
     5. Threat & Emergency Contingencies (Ridge MANPADS/Radar, Safe RTH > Peak, Ditching)
   ═══════════════════════════════════════════════════════════════════════════ */

export const PLATFORM_CLASSES = {
  quad: {
    id: "quad",
    label: "Hand-Launched Quadcopter",
    short: "Quadcopter",
    ceilingAMSL: 4500,
    bankDeg: 25,
    cruiseMs: 12,
    needsStepClimb: false,
    acousticSig: "Low–Moderate",
    ditchNote: "Vertical spot landing possible on small clearings (≥10 m)",
  },
  fixed: {
    id: "fixed",
    label: "Tactical Fixed-Wing",
    short: "Tactical Fixed-Wing",
    ceilingAMSL: 5500,
    bankDeg: 28,
    cruiseMs: 22,
    needsStepClimb: true,
    acousticSig: "Moderate",
    ditchNote: "Requires ≥120 m valley strip, belly-land meadow, or parachute recovery",
  },
  male: {
    id: "male",
    label: "MALE Drone",
    short: "MALE",
    ceilingAMSL: 9500,
    bankDeg: 22,
    cruiseMs: 42,
    needsStepClimb: true,
    acousticSig: "High at low AGL (standoff preferred)",
    ditchNote: "Divert to prepared runway / pre-mapped emergency recovery strip",
  },
};

export const EW_MODES = {
  permissive:    { id: "permissive",    label: "Permissive (Clean RF/GPS)",         short: "Permissive",    jamRisk: 0, gpsDegrade: 0 },
  gps_contested: { id: "gps_contested", label: "GPS-Contested (Jamming/Spoofing)",  short: "GPS-Contested", jamRisk: 1, gpsDegrade: 1 },
  ew_heavy:      { id: "ew_heavy",      label: "EW-Heavy (RF + GPS + Ridge AD)",    short: "EW-Heavy",      jamRisk: 2, gpsDegrade: 2 },
};

const toRad = (d) => (d * Math.PI) / 180;

function safeElev(elevationAt, lat, lng, fallback = null) {
  if (typeof elevationAt !== "function") return fallback;
  try {
    const v = elevationAt(lat, lng);
    return v != null && isFinite(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function offsetLatLng(p, northM, eastM) {
  return {
    lat: p.lat + northM / 111320,
    lng: p.lng + eastM / (111320 * Math.cos(toRad(p.lat)) || 1),
  };
}

function normIcing(raw, tempC, weather) {
  if (raw && typeof raw === "object") {
    const level = raw.level || (raw.severity === "high" || raw.icing ? "bad" : raw.severity === "moderate" ? "warn" : "good");
    const label = raw.label || raw.status || raw.text || (level === "bad" ? "Snow / Icing" : level === "warn" ? "Near-Freezing" : "Clear");
    return { level, label };
  }
  const wet = (weather?.rain ?? 0) > 0 || (weather?.cloud ?? 0) >= 75 || (weather?.vis ?? 10) < 4.5;
  if (tempC <= 0 && wet) return { level: "bad", label: "Rapid Icing / Snow" };
  if (tempC <= 2) return { level: "warn", label: "Near-Freezing" };
  return { level: "good", label: "No Icing" };
}

/**
 * Audit a single waypoint across all 5 Mountain UAV Operational Domains.
 */
export function auditWaypointDomains({
  p,
  prev,
  idx,
  pathLength,
  legM = 0,
  brg = 0,
  baseElev = 350,
  planAlt = 120,
  weather,
  wLimit,
  platformClass = "quad",
  ewMode = "permissive",
  camInfo,
  solarElev = 35,
  start,
  areas = [],
  elevationAt,
  radioLOS,
  gcsAntM = 2,
  tallestPeakAMSL = null,
}) {
  const pc = PLATFORM_CLASSES[platformClass] || PLATFORM_CLASSES.quad;
  const ew = EW_MODES[ewMode] || EW_MODES.permissive;

  const gnd = safeElev(elevationAt, p.lat, p.lng, baseElev);
  const flightAMSL = baseElev + (p.alt ?? planAlt);
  const agl = Math.max(0, flightAMSL - gnd);
  const tempC = tempAtElevation(weather?.temp ?? 15, flightAMSL, baseElev);
  const icing = normIcing(snowIcingStatus(tempC, weather), tempC, weather);

  // Probe surrounding terrain upwind/downwind & left/right to detect leeward ridges and narrow valleys
  const windDirRad = toRad(weather?.windDir ?? 280);
  const upPt = offsetLatLng(p, Math.cos(windDirRad) * 650, Math.sin(windDirRad) * 650);
  const dnPt = offsetLatLng(p, -Math.cos(windDirRad) * 650, -Math.sin(windDirRad) * 650);
  const lPt = offsetLatLng(p, Math.cos(toRad(brg - 90)) * 500, Math.sin(toRad(brg - 90)) * 500);
  const rPt = offsetLatLng(p, Math.cos(toRad(brg + 90)) * 500, Math.sin(toRad(brg + 90)) * 500);

  const gUp = safeElev(elevationAt, upPt.lat, upPt.lng, gnd);
  const gDn = safeElev(elevationAt, dnPt.lat, dnPt.lng, gnd);
  const gLeft = safeElev(elevationAt, lPt.lat, lPt.lng, gnd);
  const gRight = safeElev(elevationAt, rPt.lat, rPt.lng, gnd);

  const nearbyPeak = Math.max(gnd, gUp, gDn, gLeft, gRight);
  const wallHeight = Math.max(0, Math.min(gLeft, gRight) - gnd);
  const maxSideWall = Math.max(0, Math.max(gLeft, gRight) - gnd);

  /* ── 1. AERODYNAMICS & HIGH-ALTITUDE PERFORMANCE ── */
  const isaTemp = 15 - 0.0065 * flightAMSL;
  const densityAltM = Math.round(flightAMSL + 36 * (tempC - isaTemp));
  const rhoRatio = Math.max(0.45, Math.min(1.08, Math.exp(-Math.max(0, densityAltM) / 8500)));
  const burnPenaltyPct = Math.max(0, Math.round((1 / rhoRatio - 1) * 62));
  const climbRatePenaltyPct = Math.max(0, Math.round((1 - rhoRatio) * 100));
  const turnRadiusM = Math.round((pc.cruiseMs * pc.cruiseMs) / (9.81 * Math.tan(toRad(pc.bankDeg)) * rhoRatio));
  const ceilingMarginM = Math.round(pc.ceilingAMSL - Math.max(flightAMSL, nearbyPeak));
  const prevAMSL = prev ? baseElev + (prev.alt ?? planAlt) : baseElev;
  const climbDelta = Math.max(0, flightAMSL - prevAMSL);
  const climbGradPct = legM > 50 ? (climbDelta / legM) * 100 : 0;
  const stepClimbNeeded = pc.needsStepClimb && (climbGradPct > 8 || (climbDelta > 220 && legM < 2800));

  const aeroLevel = ceilingMarginM < 150 || burnPenaltyPct > 35 ? "bad"
    : ceilingMarginM < 400 || burnPenaltyPct > 18 || stepClimbNeeded ? "warn" : "good";

  /* ── 2. MICRO-WEATHER & WIND HAZARDS ── */
  const windKt = weather?.wind ?? 8;
  const gustKt = weather?.gust ?? 12;
  const leewardDrop = gUp - gnd;
  const windwardRise = gDn - gnd;
  const waveRotor = leewardDrop > 90 && windKt >= 12 ? "bad" : leewardDrop > 45 && windKt >= 10 ? "warn" : "good";
  const waveLabel = waveRotor === "bad"
    ? `Leeward rotor/downdraft (${Math.round(leewardDrop)} m ridge upwind)`
    : waveRotor === "warn"
      ? "Moderate lee turbulence"
      : windwardRise > 60 && windKt >= 8
        ? "Windward side (updraft lift)"
        : "Smooth flow";

  const venturiMul = wallHeight > 140 ? 1.38 : wallHeight > 70 ? 1.22 : 1.0;
  const effWindKt = Math.round(windKt * venturiMul);
  const tunneling = venturiMul > 1.25 && effWindKt > (wLimit?.kt || 23) * 0.7 ? "bad"
    : venturiMul > 1.15 && windKt >= 10 ? "warn" : "good";
  const tunnelLabel = venturiMul > 1.1 ? `Gorge Venturi ×${venturiMul.toFixed(2)} (~${effWindKt} kt)` : "Open terrain";

  const cloudBaseM = weather?.cloudBaseM || 1800;
  const inCloud = idx > 0 && idx < pathLength - 1 && agl >= cloudBaseM;
  const abortAltRel = Math.max(40, Math.min((p.alt ?? planAlt) - 40, cloudBaseM - 60));
  const weatherLevel = icing.level === "bad" || inCloud || waveRotor === "bad" || tunneling === "bad" || gustKt > (wLimit?.kt || 24)
    ? "bad"
    : icing.level === "warn" || waveRotor === "warn" || tunneling === "warn" || (weather?.rain || 0) > 0
      ? "warn" : "good";

  /* ── 3. COMMUNICATIONS & RELAY ARCHITECTURE ── */
  const los = start && idx > 0 && typeof radioLOS === "function"
    ? radioLOS(start, baseElev + gcsAntM, p, flightAMSL)
    : { status: "clear", margin: 999 };
  const needsRelay = los.status === "blocked" || (ew.jamRisk >= 2 && los.status === "marginal");
  const relayElevNeeded = needsRelay ? Math.max(nearbyPeak, los.obsElev || nearbyPeak) + 250 : null;
  const multipathLevel = wallHeight > 130 || ew.gpsDegrade >= 2 ? "bad"
    : maxSideWall > 90 || ew.gpsDegrade === 1 ? "warn" : "good";
  const navMode = ew.gpsDegrade >= 2
    ? "INS + TERCOM / Visual-Inertial (GNSS denied)"
    : ew.gpsDegrade === 1 || wallHeight > 120
      ? "GPS + INS / Optical-Flow fusion (multipath guard)"
      : "Dual-band GNSS + Baro";
  const commsLevel = los.status === "blocked" || ew.jamRisk >= 2 ? "bad"
    : los.status === "marginal" || multipathLevel !== "good" ? "warn" : "good";

  /* ── 4. ISR SENSOR GEOMETRY & MASKING ── */
  const camKey = camInfo?.camKey || "day";
  const standoffM = camKey === "zoom" ? Math.max(350, agl * 2.2) : Math.max(120, agl * 0.9);
  const grazingDeg = Math.round((Math.atan2(Math.max(15, agl), standoffM) * 180) / Math.PI);
  const valleyMasked = maxSideWall > agl * 1.15 && grazingDeg < 22;
  const snowGlare = solarElev > 30 && (gnd > 1800 || tempC <= 2) && camKey !== "thermal";
  const canyonShadow = solarElev > 0 && solarElev < 18 && maxSideWall > 80 && camKey !== "thermal";
  const isDarkEO = solarElev < 3 && camKey !== "thermal";
  const glareLabel = isDarkEO ? "Dark — EO unusable (switch Thermal)"
    : snowGlare ? "High Snow Glare (use IR / cross-sun)"
    : canyonShadow ? "Deep Canyon Shadow (low sun)"
    : camKey === "thermal" ? "Thermal IR — shadow & glare immune"
    : `Clear optics (sun ${Math.round(solarElev)}°)`;
  const standoffRec = camKey === "zoom" || pc.id === "male"
    ? `Racetrack standoff ~${Math.round(standoffM)} m across valley`
    : "Nadir / oblique pass";
  const isrLevel = isDarkEO || valleyMasked ? "bad" : snowGlare || canyonShadow || grazingDeg < 18 ? "warn" : "good";

  /* ── 5. THREAT & EMERGENCY CONTINGENCIES ── */
  const nearRed = areas.some((a) => a.kind === "red" && Math.hypot((p.lat - a.lat) * 111320, (p.lng - a.lng) * 93000) < a.radiusM * 1.6);
  const skylineExposed = flightAMSL > nearbyPeak + 90 && agl > 160;
  const threatLevel = (nearRed && skylineExposed) || (ew.jamRisk >= 2 && skylineExposed) ? "bad"
    : nearRed || (ew.jamRisk >= 1 && skylineExposed) ? "warn" : "good";
  const threatLabel = threatLevel === "bad"
    ? "High ridge-AD / MANPADS skyline exposure — hug valley + pop-up"
    : threatLevel === "warn"
      ? "Moderate ridge exposure — minimize loiter above crest"
      : "Terrain-masked / low threat profile";

  const peakForRth = tallestPeakAMSL != null ? tallestPeakAMSL : nearbyPeak;
  const safeRthAMSL = Math.ceil((peakForRth + 100) / 10) * 10;
  const safeRthRelM = Math.max(120, Math.round(safeRthAMSL - baseElev));
  const slopeSpread = Math.max(Math.abs(gLeft - gnd), Math.abs(gRight - gnd), Math.abs(gUp - gnd), Math.abs(gDn - gnd));
  const ditchQuality = slopeSpread < 35 ? "Flat recovery zone nearby" : slopeSpread < 90 ? "Sloped meadow — cautious ditch" : "Steep gorge — divert to LZ/LP for ditch";

  return {
    densityAltM, burnPenaltyPct, climbRatePenaltyPct, turnRadiusM, ceilingMarginM, stepClimbNeeded, aeroLevel,
    waveRotor, waveLabel, tunneling, tunnelLabel, effWindKt, inCloud, abortAltRel, weatherLevel,
    los, needsRelay, relayElevNeeded, multipathLevel, navMode, commsLevel,
    grazingDeg, valleyMasked, snowGlare, canyonShadow, glareLabel, standoffRec, isrLevel,
    threatLevel, threatLabel, safeRthAMSL, safeRthRelM, ditchQuality,
  };
}

/**
 * Roll up all 5 domains across a full candidate route (for the 3-Route Comparison Table).
 */
export function auditRouteDomains({
  route,
  baseElev = 350,
  weather,
  wLimit,
  platformClass = "quad",
  ewMode = "permissive",
  camInfo,
  solarElev = 35,
  start,
  areas = [],
  elevationAt,
  radioLOS,
  gcsAntM = 2,
}) {
  const path = route?.path || [];
  if (!path.length) return null;

  const peakTerrainAMSL = path.reduce((m, p) => Math.max(m, safeElev(elevationAt, p.lat, p.lng, baseElev)), baseElev);
  const wpAudits = path.map((p, idx) => {
    const prev = idx > 0 ? path[idx - 1] : null;
    const legM = prev ? Math.hypot((p.lat - prev.lat) * 111320, (p.lng - prev.lng) * 93000) : 0;
    const brg = prev ? ((Math.atan2((p.lng - prev.lng) * 93000, (p.lat - prev.lat) * 111320) * 180) / Math.PI + 360) % 360 : 0;
    return auditWaypointDomains({
      p, prev, idx, pathLength: path.length, legM, brg,
      baseElev, planAlt: route.cruiseAlt || 120, weather, wLimit,
      platformClass, ewMode, camInfo, solarElev, start, areas,
      elevationAt, radioLOS, gcsAntM, tallestPeakAMSL: peakTerrainAMSL,
    });
  });

  const worst = (arr) => (arr.includes("bad") ? "bad" : arr.includes("warn") ? "warn" : "good");
  const maxDA = Math.max(...wpAudits.map((a) => a.densityAltM));
  const maxBurn = Math.max(...wpAudits.map((a) => a.burnPenaltyPct));
  const minCeilMargin = Math.min(...wpAudits.map((a) => a.ceilingMarginM));
  const anyStepClimb = wpAudits.some((a) => a.stepClimbNeeded);

  const rotorHits = wpAudits.filter((a) => a.waveRotor !== "good").length;
  const tunnelHits = wpAudits.filter((a) => a.tunneling !== "good").length;
  const maxEffWind = Math.max(...wpAudits.map((a) => a.effWindKt));

  const relayWps = wpAudits.filter((a) => a.needsRelay);
  const relayPeakAMSL = relayWps.length ? Math.max(...relayWps.map((a) => a.relayElevNeeded || 0)) : null;
  const worstMultipath = worst(wpAudits.map((a) => a.multipathLevel));

  const minGrazing = Math.min(...wpAudits.slice(1, -1).map((a) => a.grazingDeg), 45);
  const maskedCount = wpAudits.filter((a) => a.valleyMasked).length;
  const glareCount = wpAudits.filter((a) => a.snowGlare || a.canyonShadow).length;

  const safeRthRelM = wpAudits[0]?.safeRthRelM || 150;
  const safeRthAMSL = wpAudits[0]?.safeRthAMSL || peakTerrainAMSL + 100;
  const highThreatCount = wpAudits.filter((a) => a.threatLevel === "bad").length;
  const steepGorgeCount = wpAudits.filter((a) => /Steep gorge/i.test(a.ditchQuality)).length;

  return {
    peakTerrainAMSL: Math.round(peakTerrainAMSL),
    aero: {
      level: worst(wpAudits.map((a) => a.aeroLevel)),
      headline: `Max DA ${maxDA} m (+${maxBurn}% burn)`,
      detail: `Ceiling margin +${minCeilMargin} m${anyStepClimb ? " · Step-climb spiral needed" : " · Direct climb OK"}`,
    },
    weather: {
      level: worst(wpAudits.map((a) => a.weatherLevel)),
      headline: `${rotorHits ? `${rotorHits} lee rotor` : "Windward/smooth"} · ${tunnelHits ? `Venturi ${maxEffWind}kt` : "No gorge stall"}`,
      detail: `${route.coldestC != null ? `${route.coldestC.toFixed(1)}°C (${route.icing?.label || "Clear"})` : "Nominal"} · Abort ≤${Math.round(Math.min(...wpAudits.map((a) => a.abortAltRel)))}m`,
    },
    comms: {
      level: worst(wpAudits.map((a) => a.commsLevel)),
      headline: relayWps.length ? `Relay UAS needed (${relayWps.length} pts @ ${Math.round(relayPeakAMSL)}m)` : `Direct RF ${route.worstLos?.toUpperCase() || "CLEAR"}`,
      detail: `${wpAudits[1]?.navMode || "GNSS"} · Multipath ${worstMultipath.toUpperCase()}`,
    },
    isr: {
      level: worst(wpAudits.map((a) => a.isrLevel)),
      headline: `Min look ${minGrazing}°${maskedCount ? ` (${maskedCount} masked)` : " (clear view)"}`,
      detail: `${glareCount ? "Glare/shadow caution" : "Good sun geometry"} · ${route.gsdCm?.toFixed(1) || "—"} cm/px`,
    },
    threat: {
      level: worst(wpAudits.map((a) => a.threatLevel)),
      headline: highThreatCount ? `${highThreatCount} high ridge-AD exposure` : "Terrain-masked / low AD",
      detail: `Safe RTH ≥${safeRthRelM}m rel (${safeRthAMSL}m AMSL) · ${steepGorgeCount ? `${steepGorgeCount} gorge segs` : "Recovery zones OK"}`,
    },
  };
}