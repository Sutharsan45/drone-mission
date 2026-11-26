import { CRITICAL_AREAS } from "../data/criticalAreas";
import { MISSION_TYPES } from "../data/missionTypes";

const EARTH_R = 6371e3;

function haversineM(a, b) {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const dφ = φ2 - φ1;
  const dλ = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dφ / 2) ** 2 +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.sqrt(s));
}

// Distance in metres from point p to critical area centre, minus radius.
// Negative = inside the area. Positive = clearance.
function clearanceM(p, area) {
  return haversineM(p, area) - area.radiusM;
}

// Score a candidate point: higher = better (less risk, more clearance)
function scorePoint(p, missionType, avoidWeight = 1.0) {
  let score = 0;
  for (const area of CRITICAL_AREAS) {
    const c = clearanceM(p, area);
    if (c < 0) {
      // Inside a critical area — penalise hard
      const basePenalty =
        area.kind === "red" ? 1000 :
        area.kind === "yellow" ? 600 : 300;
      score -= basePenalty * area.weight * missionType.criticality[area.kind] * avoidWeight;
    } else {
      // Outside — reward clearance up to a point (don't fly endlessly far)
      const reward = Math.min(c / 500, 50);
      score += reward * missionType.criticality[area.kind] * avoidWeight;
    }
  }
  return score;
}

// Compute a risk rating for a polyline (0..100). Higher = riskier.
function polylineRisk(points, missionType) {
  if (points.length < 2) return 0;
  let riskSum = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
    let segRisk = 0;
    for (const area of CRITICAL_AREAS) {
      const c = clearanceM(mid, area);
      if (c < 0) segRisk += 30 * area.weight;
      else if (c < 2000) segRisk += (15 * area.weight * (1 - c / 2000));
    }
    riskSum += segRisk;
  }
  return Math.min(100, Math.round(riskSum / (points.length - 1)));
}

function pathDistanceM(points) {
  let d = 0;
  for (let i = 0; i < points.length - 1; i++) d += haversineM(points[i], points[i + 1]);
  return d;
}

// Interpolate a point along a line at fraction t (0..1)
function lerp(a, b, t) {
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

// Offset a point perpendicular to the line a→b by `meters` (positive = left of travel)
function offsetPerp(a, b, p, meters) {
  const dLat = b.lat - a.lat;
  const dLng = b.lng - a.lng;
  const len = Math.sqrt(dLat * dLat + dLng * dLng) || 1e-9;
  // perpendicular in lat/lng space
  const perpLat = -dLng / len;
  const perpLng = dLat / len;
  // 1 degree lat ≈ 111 km; scale lng by cos(lat)
  const mPerDegLat = 111_000;
  const mPerDegLng = 111_000 * Math.cos((p.lat * Math.PI) / 180);
  return {
    lat: p.lat + (perpLat * meters) / mPerDegLat,
    lng: p.lng + (perpLng * meters) / mPerDegLng,
  };
}

/**
 * Suggest N waypoints between `start` and `end` that avoid critical areas,
 * weighted by mission type. Returns { waypoints, risk, distanceM }.
 */
export function suggestWaypoints({
  start,
  end,
  altitudeM,
  missionTypeId,
  droneId,
  payloadKg,
  steps = 5,      // interior waypoints per side
  offsetM = 3000, // how far to push away from the straight line
}) {
  const mission = MISSION_TYPES.find((m) => m.id === missionTypeId) || MISSION_TYPES[0];

  // 1. Find the critical areas near the straight line — those are what we route around.
  const near = CRITICAL_AREAS.filter((a) => {
    // how close does the straight line come?
    let min = Infinity;
    for (let i = 0; i <= 20; i++) {
      const p = lerp(start, end, i / 20);
      const c = clearanceM(p, a);
      if (c < min) min = c;
    }
    return min < a.radiusM + 4000;
  });

  // 2. Decide which side to route on. Try both and keep the safer.
  const buildSide = (sign) => {
    const pts = [start];
    for (let i = 1; i <= steps; i++) {
      const t = i / (steps + 1);
      const base = lerp(start, end, t);
      let p = offsetPerp(start, end, base, sign * offsetM * Math.sin(Math.PI * t));
      // Nudge further away if still inside a critical area
      for (let k = 0; k < 4; k++) {
        let worst = null;
        let worstC = 0;
        for (const a of near) {
          const c = clearanceM(p, a);
          if (c < 0 && c < worstC) { worstC = c; worst = a; }
        }
        if (!worst) break;
        p = offsetPerp(start, end, p, sign * 1500);
      }
      pts.push(p);
    }
    pts.push(end);
    return pts;
  };

  const left = buildSide(+1);
  const right = buildSide(-1);

  const scoreOf = (pts) => {
    let s = 0;
    for (const p of pts) s += scorePoint(p, mission);
    // small bonus for shorter paths (scaled)
    s -= pathDistanceM(pts) / 2000;
    return s;
  };

  const chosen = scoreOf(left) >= scoreOf(right) ? left : right;

  // 3. Add loiter hint for surveillance-type missions
  const risk = polylineRisk(chosen, mission);
  const distanceM = pathDistanceM(chosen);

  return {
    waypoints: chosen.map((p, i) => ({
      id: `WP${i}`,
      lat: +p.lat.toFixed(5),
      lng: +p.lng.toFixed(5),
      alt: altitudeM,
      action:
        i === 0 ? "TAKEOFF" :
        i === chosen.length - 1 ? "LAND" :
        mission.loiter && i === Math.floor(chosen.length / 2) ? "LOITER 90s" :
        "CRUISE",
    })),
    risk,
    distanceM,
    mission,
  };
}