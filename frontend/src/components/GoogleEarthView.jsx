import React, { useRef, useEffect, useState, useMemo, useCallback } from "react";
import { elevationAt } from "../data/terrainData";

/* ═══════════════════════════════════════════════════════════════════════════
   GOOGLE EARTH 3D & 2D ENGINE (Official Google Maps JavaScript API v=beta)
   • Google Earth 3D: Map3DElement + Polyline3DElement + Marker3DElement
     (Photorealistic 3D terrain & imagery, HYBRID / SATELLITE / ROADMAP,
      Orbit / Chase / FPV / Top-Down camera modes synced to drone flight)
   • Google Earth 2D: google.maps.Map
     (HYBRID / SATELLITE / TERRAIN / ROADMAP, draggable S / E / Waypoints,
      click-to-switch 3 colored routes, animated drone heading marker)
   Zero extra npm packages required — dynamically loads Google Maps JS API
   using VITE_GOOGLE_MAPS_API_KEY (or an in-app test key saved in localStorage).
   ═══════════════════════════════════════════════════════════════════════════ */

const ENV = (typeof import.meta !== "undefined" && import.meta.env) || {};
const ENV_GMAPS_KEY = (ENV.VITE_GOOGLE_MAPS_API_KEY || "").trim();
const GMAPS_KEY_STORAGE = "dma.googleMapsApiKey";

export const ROUTE_COLORS = {
  shortest: "#38bdf8", // Sky Blue — Route 1 · Direct / Fast
  safest: "#22c55e",   // Emerald  — Route 2 · Safest / Protected
  camera: "#d946ef",   // Magenta  — Route 3 · Best Camera / Low-Level
};

export function getStoredGoogleKey() {
  if (ENV_GMAPS_KEY) return ENV_GMAPS_KEY;
  try { return (localStorage.getItem(GMAPS_KEY_STORAGE) || "").trim(); } catch { return ""; }
}

const toRad = (d) => (d * Math.PI) / 180;
function haversineM(a, b) {
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function bearingDeg(a, b) {
  const p1 = toRad(a.lat), p2 = toRad(b.lat), dl = toRad(b.lng - a.lng);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function pointAltAMSL(p, baseElev, fallbackAltM) {
  const rel = p.id === "START" || p.id === "END" ? 6 : (p.alt ?? fallbackAltM ?? 120);
  const gnd = elevationAt(p.lat, p.lng);
  if (baseElev != null) return Math.max((gnd ?? baseElev) + 4, baseElev + rel);
  return (gnd ?? 350) + rel;
}

function sampleFlightGeo(path, simFrac, baseElev, fallbackAltM) {
  if (!path || !path.length) return null;
  if (path.length === 1) {
    const p = path[0];
    return { lat: p.lat, lng: p.lng, altAMSL: pointAltAMSL(p, baseElev, fallbackAltM), altRel: p.alt ?? 0, heading: 0 };
  }
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + haversineM(path[i - 1], path[i]));
  const total = cum[cum.length - 1] || 1;
  const target = Math.max(0, Math.min(1, simFrac)) * total;
  for (let i = 1; i < path.length; i++) {
    if (cum[i] >= target || i === path.length - 1) {
      const t = Math.max(0, Math.min(1, (target - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1])));
      const a = path[i - 1], b = path[i];
      const altA = pointAltAMSL(a, baseElev, fallbackAltM);
      const altB = pointAltAMSL(b, baseElev, fallbackAltM);
      const relA = a.id === "START" ? 0 : (a.alt ?? fallbackAltM);
      const relB = b.id === "END" ? 0 : (b.alt ?? fallbackAltM);
      return {
        lat: a.lat + (b.lat - a.lat) * t,
        lng: a.lng + (b.lng - a.lng) * t,
        altAMSL: altA + (altB - altA) * t,
        altRel: relA + (relB - relA) * t,
        heading: bearingDeg(a, b),
      };
    }
  }
  const last = path[path.length - 1];
  return { lat: last.lat, lng: last.lng, altAMSL: pointAltAMSL(last, baseElev, fallbackAltM), altRel: 0, heading: 0 };
}

/* ── Singleton Google Maps JS API Loader ── */
let gmapsPromise = null;
let gmapsLoadedKey = null;

function loadGoogleMaps(apiKey) {
  if (!apiKey) return Promise.reject(new Error("Missing Google Maps API key"));
  if (window.google?.maps?.importLibrary && gmapsLoadedKey === apiKey) return Promise.resolve(window.google);
  if (gmapsPromise && gmapsLoadedKey === apiKey) return gmapsPromise;

  gmapsLoadedKey = apiKey;
  gmapsPromise = new Promise((resolve, reject) => {
    const prevFail = window.gm_authFailure;
    window.gm_authFailure = () => {
      gmapsPromise = null;
      if (typeof prevFail === "function") prevFail();
      reject(new Error("Google Maps authentication failed — verify API key, billing, and Maps JavaScript API."));
    };
    const old = document.getElementById("dma-google-maps-sdk");
    if (old) old.remove();

    const cb = "__dmaGmapsReady";
    window[cb] = () => {
      delete window[cb];
      if (window.google?.maps?.importLibrary) resolve(window.google);
      else reject(new Error("Google Maps loaded without importLibrary support."));
    };

    const s = document.createElement("script");
    s.id = "dma-google-maps-sdk";
    s.async = true;
    s.defer = true;
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=beta&loading=async&callback=${cb}`;
    s.onerror = () => { gmapsPromise = null; reject(new Error("Failed to load Google Maps JS API script.")); };
    document.head.appendChild(s);
  });
  return gmapsPromise;
}

/* ── Google Earth 3D Viewport (Map3DElement) ── */
function GoogleEarth3DCanvas({
  apiKey, path, allRoutes, activeRouteId, analysis, simFrac, crashed,
  altitudeM, cameraMode, mapMode, showLabels, showAllRoutes, addMode, onAddPoint,
}) {
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const libsRef = useRef(null);
  const overlaysRef = useRef([]);
  const droneRef = useRef(null);
  const framedRef = useRef(false);
  const addRef = useRef({ addMode, onAddPoint });
  const [status, setStatus] = useState("loading");
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => { addRef.current = { addMode, onAddPoint }; }, [addMode, onAddPoint]);

  const baseElev = useMemo(() => {
    if (analysis?.launchElev != null) return analysis.launchElev;
    if (path?.[0]) return elevationAt(path[0].lat, path[0].lng) ?? 320;
    return 320;
  }, [analysis, path]);

  const centerInfo = useMemo(() => {
    if (!path?.length) return { lat: 32.7266, lng: 74.8570, alt: 400, spanM: 12000 };
    let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
    path.forEach((p) => {
      minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat);
      minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng);
    });
    const spanM = Math.max(800, haversineM({ lat: minLat, lng: minLng }, { lat: maxLat, lng: maxLng }));
    return { lat: (minLat + maxLat) / 2, lng: (minLng + maxLng) / 2, alt: baseElev + (altitudeM || 120), spanM };
  }, [path, baseElev, altitudeM]);

  // Mount Map3DElement
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setErrMsg("");
    (async () => {
      try {
        await loadGoogleMaps(apiKey);
        const maps3d = await window.google.maps.importLibrary("maps3d");
        const markerLib = await window.google.maps.importLibrary("marker");
        if (cancelled || !hostRef.current) return;
        libsRef.current = { maps3d, markerLib };

        const { Map3DElement, MapMode } = maps3d;
        const map3d = new Map3DElement({
          mode: MapMode?.[mapMode] || mapMode || "HYBRID",
          center: { lat: centerInfo.lat, lng: centerInfo.lng, altitude: centerInfo.alt },
          range: Math.max(1800, centerInfo.spanM * 1.9),
          tilt: 58,
          heading: 0,
        });
        map3d.style.cssText = "width:100%;height:100%;display:block;";
        map3d.addEventListener("gmp-click", (ev) => {
          if (!addRef.current.addMode || !ev?.position) return;
          const pos = ev.position;
          const lat = typeof pos.lat === "function" ? pos.lat() : pos.lat;
          const lng = typeof pos.lng === "function" ? pos.lng() : pos.lng;
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            addRef.current.onAddPoint?.({ lat: +lat.toFixed(6), lng: +lng.toFixed(6) });
          }
        });

        hostRef.current.innerHTML = "";
        hostRef.current.appendChild(map3d);
        mapRef.current = map3d;
        framedRef.current = false;
        setStatus("ready");
      } catch (e) {
        if (!cancelled) { setErrMsg(e?.message || String(e)); setStatus("error"); }
      }
    })();

    return () => {
      cancelled = true;
      if (hostRef.current) hostRef.current.innerHTML = "";
      mapRef.current = null;
      overlaysRef.current = [];
      droneRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiKey]);

  // Sync HYBRID / SATELLITE / ROADMAP
  useEffect(() => {
    const map3d = mapRef.current;
    const MapMode = libsRef.current?.maps3d?.MapMode;
    if (!map3d) return;
    try { map3d.mode = MapMode?.[mapMode] || mapMode || "HYBRID"; } catch { /* ignore */ }
  }, [mapMode, status]);

  // Render 3D routes, ground shadow, waypoints & impact marker
  useEffect(() => {
    const map3d = mapRef.current, libs = libsRef.current;
    if (status !== "ready" || !map3d || !libs) return;

    const { Polyline3DElement, Marker3DElement, AltitudeMode } = libs.maps3d;
    const { PinElement } = libs.markerLib || {};
    const absMode = AltitudeMode?.ABSOLUTE || "ABSOLUTE";
    const clampMode = AltitudeMode?.CLAMP_TO_GROUND || "CLAMP_TO_GROUND";
    const activeColor = ROUTE_COLORS[activeRouteId] || "#38bdf8";

    overlaysRef.current.forEach((el) => { try { el.remove(); } catch { /* ignore */ } });
    overlaysRef.current = [];
    const addEl = (el) => { map3d.appendChild(el); overlaysRef.current.push(el); };

    // Alternative candidate routes in their distinct colors (Blue / Green / Magenta)
    if (showAllRoutes && Array.isArray(allRoutes)) {
      allRoutes.forEach((r) => {
        if (!r || r.id === activeRouteId || !r.path || r.path.length < 2) return;
        addEl(new Polyline3DElement({
          altitudeMode: absMode,
          strokeColor: ROUTE_COLORS[r.id] || r.color || "#94a3b8",
          strokeWidth: 4,
          outerColor: "#020617",
          outerWidth: 0.35,
          drawsOccludedSegments: true,
          coordinates: r.path.map((p) => ({ lat: p.lat, lng: p.lng, altitude: pointAltAMSL(p, baseElev, r.cruiseAlt || altitudeM) })),
        }));
      });
    }

    // Active route ground shadow + bold 3D flight path
    if (path.length >= 2) {
      addEl(new Polyline3DElement({
        altitudeMode: clampMode,
        strokeColor: "#94a3b8",
        strokeWidth: 2,
        coordinates: path.map((p) => ({ lat: p.lat, lng: p.lng, altitude: 0 })),
      }));
      addEl(new Polyline3DElement({
        altitudeMode: absMode,
        strokeColor: analysis?.strike ? "#ef4444" : activeColor,
        strokeWidth: 7,
        outerColor: "#020617",
        outerWidth: 0.35,
        drawsOccludedSegments: true,
        coordinates: path.map((p) => ({ lat: p.lat, lng: p.lng, altitude: pointAltAMSL(p, baseElev, altitudeM) })),
      }));
    }

    // Extruded 3D Waypoints, Start & End
    path.forEach((p, idx) => {
      const isStart = p.id === "START", isEnd = p.id === "END";
      const bg = isStart ? "#22c55e" : isEnd ? "#38bdf8" : (p.source === "detour" && p.uid == null) ? "#f59e0b" : activeColor;
      const m = new Marker3DElement({
        position: { lat: p.lat, lng: p.lng, altitude: isStart || isEnd ? 0 : pointAltAMSL(p, baseElev, altitudeM) },
        altitudeMode: isStart || isEnd ? clampMode : absMode,
        extruded: !(isStart || isEnd),
        label: showLabels ? (isStart ? "LAUNCH (S)" : isEnd ? "LAND (E)" : `${p.id} · ${Math.round(p.alt ?? altitudeM)}m`) : "",
      });
      if (PinElement) {
        try {
          m.appendChild(new PinElement({
            background: bg, borderColor: "#ffffff", glyphColor: "#020617",
            glyphText: isStart ? "S" : isEnd ? "E" : String(idx), scale: isStart || isEnd ? 1.1 : 0.85,
          }));
        } catch { /* fallback default pin */ }
      }
      addEl(m);
    });

    // Terrain Impact Strike Pin
    if (analysis?.strike?.lat != null) {
      const s = analysis.strike;
      const sm = new Marker3DElement({
        position: { lat: s.lat, lng: s.lng, altitude: s.flight ?? baseElev + altitudeM },
        altitudeMode: absMode,
        extruded: true,
        label: `⚠ IMPACT ${s.from}→${s.to}`,
      });
      if (PinElement) {
        try { sm.appendChild(new PinElement({ background: "#ef4444", borderColor: "#fecaca", glyphColor: "#fff", glyphText: "✕", scale: 1.15 })); } catch { /* ignore */ }
      }
      addEl(sm);
    }

    if (!framedRef.current && path.length >= 2) {
      framedRef.current = true;
      map3d.center = { lat: centerInfo.lat, lng: centerInfo.lng, altitude: centerInfo.alt };
      map3d.range = Math.max(1600, centerInfo.spanM * 1.85);
      map3d.tilt = 58;
    }
  }, [status, path, allRoutes, activeRouteId, analysis, baseElev, altitudeM, showLabels, showAllRoutes, centerInfo]);

  // Live animated Drone Marker + Chase / FPV / Top Camera tracking
  useEffect(() => {
    const map3d = mapRef.current, libs = libsRef.current;
    if (status !== "ready" || !map3d || !libs || path.length < 2) return;

    const { Marker3DElement, AltitudeMode } = libs.maps3d;
    const { PinElement } = libs.markerLib || {};
    const geo = crashed && analysis?.strike?.lat != null
      ? { lat: analysis.strike.lat, lng: analysis.strike.lng, altAMSL: analysis.strike.flight ?? baseElev + 30, altRel: 0, heading: 0 }
      : sampleFlightGeo(path, simFrac, baseElev, altitudeM);
    if (!geo) return;

    if (!droneRef.current) {
      const dm = new Marker3DElement({
        position: { lat: geo.lat, lng: geo.lng, altitude: geo.altAMSL },
        altitudeMode: AltitudeMode?.ABSOLUTE || "ABSOLUTE",
        extruded: true,
        label: crashed ? "💥 IMPACT" : "✦ DRONE",
      });
      if (PinElement) {
        try { dm.appendChild(new PinElement({ background: crashed ? "#ef4444" : "#38bdf8", borderColor: "#fff", glyphColor: "#020617", glyphText: "✦", scale: 1.25 })); } catch { /* ignore */ }
      }
      map3d.appendChild(dm);
      droneRef.current = dm;
    } else {
      droneRef.current.position = { lat: geo.lat, lng: geo.lng, altitude: geo.altAMSL };
      droneRef.current.label = crashed ? "💥 IMPACT" : `✦ ${Math.round(geo.altRel || altitudeM)}m`;
    }

    if (cameraMode === "chase") {
      map3d.center = { lat: geo.lat, lng: geo.lng, altitude: geo.altAMSL };
      map3d.heading = geo.heading;
      map3d.tilt = 68;
      map3d.range = 420;
    } else if (cameraMode === "fpv") {
      map3d.center = { lat: geo.lat, lng: geo.lng, altitude: geo.altAMSL };
      map3d.heading = geo.heading;
      map3d.tilt = 82;
      map3d.range = 75;
    } else if (cameraMode === "top") {
      map3d.center = { lat: centerInfo.lat, lng: centerInfo.lng, altitude: centerInfo.alt };
      map3d.tilt = 0;
      map3d.heading = 0;
      map3d.range = Math.max(1800, centerInfo.spanM * 2.1);
    }
  }, [status, path, simFrac, crashed, analysis, baseElev, altitudeM, cameraMode, centerInfo]);

  return (
    <div className="w-full h-full relative">
      <div ref={hostRef} className="w-full h-full" />
      {status === "loading" && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[#081222]/85 text-xs text-sky-300 font-mono">
          Loading Google Earth 3D Photorealistic Globe…
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[#081222]/92 p-6 text-center">
          <div className="max-w-md space-y-2">
            <div className="text-red-400 font-black text-sm">Google Earth 3D Error</div>
            <div className="text-[11px] text-slate-300 font-mono">{errMsg}</div>
            <div className="text-[10px] text-slate-400">Enable <b>Maps JavaScript API</b> &amp; billing on your Google Cloud project.</div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Google Earth 2D Viewport (google.maps.Map) ── */
function GoogleEarth2DCanvas({
  apiKey, path, allRoutes, activeRouteId, analysis, simFrac, crashed, altitudeM,
  mapType2D, showAllRoutes, addMode, onMovePoint, onMoveStart, onMoveEnd, onAddPoint, onSelectRoute, onCursor,
}) {
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const overlaysRef = useRef([]);
  const droneRef = useRef(null);
  const framedRef = useRef(false);
  const addRef = useRef({ addMode, onAddPoint });
  const [status, setStatus] = useState("loading");
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => { addRef.current = { addMode, onAddPoint }; }, [addMode, onAddPoint]);

  const baseElev = useMemo(() => analysis?.launchElev ?? (path?.[0] ? elevationAt(path[0].lat, path[0].lng) : 320) ?? 320, [analysis, path]);

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setErrMsg("");
    (async () => {
      try {
        await loadGoogleMaps(apiKey);
        const { Map } = await window.google.maps.importLibrary("maps");
        if (cancelled || !hostRef.current) return;
        const first = path?.[0] || { lat: 32.7266, lng: 74.8570 };
        const map = new Map(hostRef.current, {
          center: { lat: first.lat, lng: first.lng },
          zoom: 12,
          mapTypeId: mapType2D || "hybrid",
          tilt: 0,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
        });
        map.addListener("click", (e) => {
          if (!addRef.current.addMode || !e?.latLng) return;
          addRef.current.onAddPoint?.({ lat: +e.latLng.lat().toFixed(6), lng: +e.latLng.lng().toFixed(6) });
        });
        map.addListener("mousemove", (e) => {
          if (!e?.latLng) return;
          const lat = e.latLng.lat(), lng = e.latLng.lng();
          onCursor?.({ lat, lng, alt: elevationAt(lat, lng) });
        });
        map.addListener("mouseout", () => onCursor?.(null));

        mapRef.current = map;
        framedRef.current = false;
        setStatus("ready");
      } catch (e) {
        if (!cancelled) { setErrMsg(e?.message || String(e)); setStatus("error"); }
      }
    })();
    return () => {
      cancelled = true;
      overlaysRef.current.forEach((o) => { try { o.setMap(null); } catch { /* ignore */ } });
      overlaysRef.current = [];
      if (droneRef.current) { try { droneRef.current.setMap(null); } catch { /* ignore */ } droneRef.current = null; }
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiKey]);

  useEffect(() => {
    if (mapRef.current && mapType2D) mapRef.current.setMapTypeId(mapType2D);
  }, [mapType2D, status]);

  useEffect(() => {
    const map = mapRef.current, gm = window.google?.maps;
    if (status !== "ready" || !map || !gm) return;

    overlaysRef.current.forEach((o) => { try { o.setMap(null); } catch { /* ignore */ } });
    overlaysRef.current = [];
    const add = (o) => { overlaysRef.current.push(o); return o; };
    const activeColor = ROUTE_COLORS[activeRouteId] || "#38bdf8";

    // Alternative routes in distinct colors (clickable to switch)
    if (showAllRoutes && Array.isArray(allRoutes)) {
      allRoutes.forEach((r) => {
        if (!r || r.id === activeRouteId || !r.path || r.path.length < 2) return;
        const col = ROUTE_COLORS[r.id] || r.color || "#94a3b8";
        const coords = r.path.map((p) => ({ lat: p.lat, lng: p.lng }));
        add(new gm.Polyline({ map, path: coords, strokeColor: "#020617", strokeOpacity: 0.65, strokeWeight: 6, clickable: false, zIndex: 1 }));
        const line = add(new gm.Polyline({
          map, path: coords, strokeColor: col, strokeOpacity: 0, strokeWeight: 3.5, zIndex: 2,
          icons: [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 0.92, scale: 3.5, strokeColor: col }, offset: "0", repeat: "16px" }],
        }));
        if (onSelectRoute) line.addListener("click", () => onSelectRoute(r));
      });
    }

    // Active route (dark halo + bold solid color)
    if (path.length >= 2) {
      const coords = path.map((p) => ({ lat: p.lat, lng: p.lng }));
      add(new gm.Polyline({ map, path: coords, strokeColor: "#020617", strokeOpacity: 0.8, strokeWeight: 8, clickable: false, zIndex: 4 }));
      add(new gm.Polyline({ map, path: coords, strokeColor: activeColor, strokeOpacity: 1, strokeWeight: 4.5, zIndex: 5 }));
      if (analysis?.strike) {
        add(new gm.Polyline({
          map, path: coords, strokeColor: "#ef4444", strokeOpacity: 0, strokeWeight: 3, zIndex: 6,
          icons: [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 0.95, scale: 3, strokeColor: "#ef4444" }, offset: "0", repeat: "14px" }],
        }));
      }
    }

    // Draggable S / E / Waypoints
    path.forEach((p, idx) => {
      const isStart = p.id === "START", isEnd = p.id === "END";
      const fill = isStart ? "#22c55e" : isEnd ? "#38bdf8" : (p.source === "detour" && p.uid == null) ? "#f59e0b" : activeColor;
      const draggable = isStart ? !!onMoveStart : isEnd ? !!onMoveEnd : p.uid != null && !!onMovePoint;
      const m = add(new gm.Marker({
        map,
        position: { lat: p.lat, lng: p.lng },
        draggable,
        title: `${p.id} · ${p.action || "Waypoint"} (${Math.round(p.alt ?? altitudeM)} m)`,
        label: { text: isStart ? "S" : isEnd ? "E" : String(idx), color: "#020617", fontWeight: "900", fontSize: "11px" },
        icon: { path: gm.SymbolPath.CIRCLE, scale: isStart || isEnd ? 11 : 9, fillColor: fill, fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
        zIndex: isStart || isEnd ? 15 : 12,
      }));
      if (draggable) {
        m.addListener("dragend", (ev) => {
          const ll = { lat: +ev.latLng.lat().toFixed(6), lng: +ev.latLng.lng().toFixed(6) };
          if (isStart) onMoveStart?.(ll);
          else if (isEnd) onMoveEnd?.(ll);
          else onMovePoint?.(p.uid, ll);
        });
      }
    });

    if (analysis?.strike?.lat != null) {
      add(new gm.Marker({
        map,
        position: { lat: analysis.strike.lat, lng: analysis.strike.lng },
        title: "⚠ Terrain Impact Risk",
        label: { text: "✕", color: "#fff", fontWeight: "900", fontSize: "11px" },
        icon: { path: gm.SymbolPath.CIRCLE, scale: 11, fillColor: "#ef4444", fillOpacity: 1, strokeColor: "#fecaca", strokeWeight: 2 },
        zIndex: 20,
      }));
    }

    if (!framedRef.current && path.length >= 2) {
      framedRef.current = true;
      const b = new gm.LatLngBounds();
      path.forEach((p) => b.extend({ lat: p.lat, lng: p.lng }));
      map.fitBounds(b, 60);
    }
  }, [status, path, allRoutes, activeRouteId, analysis, altitudeM, showAllRoutes, onMovePoint, onMoveStart, onMoveEnd, onSelectRoute]);

  // Live animated Drone Marker
  useEffect(() => {
    const map = mapRef.current, gm = window.google?.maps;
    if (status !== "ready" || !map || !gm || path.length < 2) return;
    const geo = crashed && analysis?.strike?.lat != null
      ? { lat: analysis.strike.lat, lng: analysis.strike.lng, heading: 0 }
      : sampleFlightGeo(path, simFrac, baseElev, altitudeM);
    if (!geo) return;

    const icon = {
      path: gm.SymbolPath.FORWARD_CLOSED_ARROW,
      scale: 6.5,
      rotation: geo.heading,
      fillColor: crashed ? "#ef4444" : "#38bdf8",
      fillOpacity: 1,
      strokeColor: "#ffffff",
      strokeWeight: 2,
    };
    if (!droneRef.current) {
      droneRef.current = new gm.Marker({ map, position: { lat: geo.lat, lng: geo.lng }, icon, zIndex: 30, title: "Drone" });
    } else {
      droneRef.current.setPosition({ lat: geo.lat, lng: geo.lng });
      droneRef.current.setIcon(icon);
    }
  }, [status, path, simFrac, crashed, analysis, baseElev, altitudeM]);

  return (
    <div className="w-full h-full relative">
      <div ref={hostRef} className="w-full h-full" />
      {status === "loading" && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[#081222]/85 text-xs text-sky-300 font-mono">
          Loading Google Earth 2D Satellite Map…
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 z-10 grid place-items-center bg-[#081222]/92 p-6 text-center">
          <div className="max-w-md space-y-2">
            <div className="text-red-400 font-black text-sm">Google Earth 2D Error</div>
            <div className="text-[11px] text-slate-300 font-mono">{errMsg}</div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Main exported wrapper: handles API Key prompt + switches 3D vs 2D ── */
export default function GoogleEarthView({
  mode = "google3d", // "google3d" | "google2d"
  path = [],
  allRoutes = [],
  activeRouteId = "shortest",
  analysis = null,
  simFrac = 0,
  crashed = false,
  altitudeM = 120,
  cameraMode = "orbit",
  mapStyle3D = "HYBRID",
  mapStyle2D = "hybrid",
  showLabels = true,
  showAllRoutes = true,
  addMode = false,
  showKeyModal = false,
  onCloseKeyModal,
  onFallbackLocal,
  onMovePoint,
  onMoveStart,
  onMoveEnd,
  onAddPoint,
  onSelectRoute,
  onCursor,
}) {
  const [apiKey, setApiKey] = useState(getStoredGoogleKey);
  const [keyDraft, setKeyDraft] = useState(getStoredGoogleKey);

  const saveKey = useCallback(() => {
    const clean = keyDraft.trim();
    if (!clean) return;
    try { localStorage.setItem(GMAPS_KEY_STORAGE, clean); } catch { /* ignore */ }
    setApiKey(clean);
    onCloseKeyModal?.();
  }, [keyDraft, onCloseKeyModal]);

  const clearKey = useCallback(() => {
    try { localStorage.removeItem(GMAPS_KEY_STORAGE); } catch { /* ignore */ }
    setApiKey(ENV_GMAPS_KEY);
    setKeyDraft(ENV_GMAPS_KEY);
  }, []);

  const needsKey = !apiKey || showKeyModal;

  return (
    <div className="w-full h-full relative">
      {apiKey && mode === "google3d" && (
        <GoogleEarth3DCanvas
          apiKey={apiKey}
          path={path}
          allRoutes={allRoutes}
          activeRouteId={activeRouteId}
          analysis={analysis}
          simFrac={simFrac}
          crashed={crashed}
          altitudeM={altitudeM}
          cameraMode={cameraMode}
          mapMode={mapStyle3D}
          showLabels={showLabels}
          showAllRoutes={showAllRoutes}
          addMode={addMode}
          onAddPoint={onAddPoint}
        />
      )}

      {apiKey && mode === "google2d" && (
        <GoogleEarth2DCanvas
          apiKey={apiKey}
          path={path}
          allRoutes={allRoutes}
          activeRouteId={activeRouteId}
          analysis={analysis}
          simFrac={simFrac}
          crashed={crashed}
          altitudeM={altitudeM}
          mapType2D={mapStyle2D}
          showAllRoutes={showAllRoutes}
          addMode={addMode}
          onMovePoint={onMovePoint}
          onMoveStart={onMoveStart}
          onMoveEnd={onMoveEnd}
          onAddPoint={onAddPoint}
          onSelectRoute={onSelectRoute}
          onCursor={onCursor}
        />
      )}

      {needsKey && (
        <div className="absolute inset-0 z-30 bg-[#06101f]/90 backdrop-blur-sm grid place-items-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-[#0a162b] border border-sky-400/40 p-5 shadow-2xl space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-black text-sky-300">🌍 Google Earth 3D &amp; 2D Setup</div>
              {apiKey && (
                <button onClick={onCloseKeyModal} className="text-slate-400 hover:text-white text-xs">✕ Close</button>
              )}
            </div>
            <p className="text-[11px] text-slate-300 leading-relaxed">
              Google Earth 3D (<code className="text-sky-300">Map3DElement</code>) and Google Earth 2D use the official <b>Google Maps JavaScript API</b>.
            </p>
            <div className="text-[10px] text-slate-400 bg-black/30 rounded-lg p-2.5 font-mono space-y-1">
              <div>1. Enable <b>Maps JavaScript API</b> in Google Cloud Console.</div>
              <div>2. Add to your project <b className="text-slate-200">.env</b> and restart Vite:</div>
              <div className="text-emerald-300">VITE_GOOGLE_MAPS_API_KEY=AIzaSy...</div>
              <div className="pt-1">Or paste a key below for immediate browser testing:</div>
            </div>
            <input
              type="password"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              placeholder="AIzaSy..."
              className="w-full bg-[#060e1c] border border-white/15 rounded-lg px-3 py-2 text-xs font-mono text-white focus:border-sky-400 outline-none"
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              {onFallbackLocal && (
                <button onClick={() => { onCloseKeyModal?.(); onFallbackLocal(); }}
                  className="px-3 py-1.5 rounded-lg border border-white/15 text-[11px] text-slate-300 hover:text-white">
                  Back to Local 3D
                </button>
              )}
              <div className="flex items-center gap-2 ml-auto">
                {apiKey && !ENV_GMAPS_KEY && (
                  <button onClick={clearKey} className="px-2.5 py-1.5 rounded-lg border border-red-400/40 text-[11px] text-red-300">Clear</button>
                )}
                <button onClick={saveKey}
                  className="px-4 py-1.5 rounded-lg bg-sky-500/30 border border-sky-400/70 text-white text-[11px] font-black hover:bg-sky-500/40">
                  Load Google Earth
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}