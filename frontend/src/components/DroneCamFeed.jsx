import React, { useEffect, useRef, useState } from "react";
import { MapContainer, TileLayer, Polyline, useMap } from "react-leaflet";

/* Same tile setup as the standalone Esri satellite map */
const ESRI_SAT = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const ESRI_LABELS = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";
const MAX_ZOOM = 22;          // how far the feed may zoom in (tiles upscaled beyond native)
const ESRI_NATIVE_ZOOM = 19;  // deepest level with real imagery
const SPEED_OPTIONS = [4, 8, 15, 25, 40, 60];

const lerpAngle = (a, b, t) => {
  let d = b - a;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return a + d * t;
};
const compass8 = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((deg % 360) + 360) % 360) / 45) % 8];
const clock = (ms) => new Date(ms).toLocaleTimeString("en-IN", { hour12: false });

/* zoom level at which the image width on screen equals the camera footprint on the ground */
function zoomFor(lat, footprintM, widthPx) {
  const mpp = Math.max(0.01, footprintM / Math.max(1, widthPx));
  const z = Math.log2((156543.03392 * Math.cos((lat * Math.PI) / 180)) / mpp);
  return Math.max(8, Math.min(MAX_ZOOM, z));
}

function Follow({ lat, lng, zoom, diag, expanded }) {
  const map = useMap();
  useEffect(() => {
    map.invalidateSize(false);
    const id = setTimeout(() => map.invalidateSize(false), 80);
    return () => clearTimeout(id);
  }, [map, diag, expanded]);

  useEffect(() => {
    map.setView([lat, lng], zoom, { animate: false });
  }, [map, lat, lng, zoom]);
  return null;
}

const NOISE =
  "url(\"data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")";

function Cell({ k, v, c }) {
  return (
    <div className="bg-white/5 rounded border border-white/5 px-1.5 py-1">
      <div className="text-[8px] uppercase text-slate-500">{k}</div>
      <div className="text-[10px] font-bold font-mono truncate" style={{ color: c || "#fff" }}>{v}</div>
    </div>
  );
}

export default function DroneCamFeed({
  pos, heading = 0, aglM = 100, altM = 0, footprintM = 200, gsdCm = 5, camName = "Camera", camKey = "day",
  night = false, playing = false, active = false, crashed = false, batteryDead = false, battPct = 100,
  linkStatus = "clear", groundKmh = 0, clockMs = Date.now(), path = [], nextId = "—", onClose,
  onCamMode, onLightMode, onTogglePlay, onResetSim, simSpeed = 15, onSimSpeed,
}) {
  const boxRef = useRef(null);
  const [size, setSize] = useState({ w: 320, h: 180 });
  const [hdg, setHdg] = useState(heading);
  const [labels, setLabels] = useState(false);
  const [route, setRoute] = useState(true);
  const [expanded, setExpanded] = useState(false);

  // Local view mode (always works standalone AND syncs with MissionPlanner props)
  // "normal" | "night" | "ironbow" | "whitehot"
  const [feedMode, setFeedMode] = useState(() => (camKey === "thermal" ? "ironbow" : night ? "night" : "normal"));
  useEffect(() => {
    setFeedMode((cur) => {
      if (camKey === "thermal") return cur === "whitehot" ? "whitehot" : "ironbow";
      return night ? "night" : "normal";
    });
  }, [camKey, night]);

  const selectMode = (mode) => {
    setFeedMode(mode);
    if (mode === "normal") {
      onCamMode?.("day");
      onLightMode?.("day");
    } else if (mode === "night") {
      onCamMode?.("day");
      onLightMode?.("night");
    } else {
      onCamMode?.("thermal");
    }
  };

  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded]);

  useEffect(() => { setHdg((h) => lerpAngle(h, heading, 0.25)); }, [heading, pos?.lat, pos?.lng]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); setExpanded(false); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded]);

  if (!pos) return null;
  const lost = crashed || batteryDead || linkStatus === "blocked";
  const weak = !lost && linkStatus === "marginal";
  const thermal = feedMode === "ironbow" || feedMode === "whitehot";
  const isNightView = feedMode === "night";
  const zoom = zoomFor(pos.lat, footprintM, size.w);
  const diag = Math.ceil(Math.hypot(size.w, size.h)) + 6;
  const battC = battPct <= 10 ? "#ef4444" : battPct <= 20 ? "#f59e0b" : "#22c55e";

  const modeClass =
    feedMode === "ironbow" ? (night ? "dcf-mode-ironbow-night" : "dcf-mode-ironbow")
    : feedMode === "whitehot" ? "dcf-mode-whitehot"
    : isNightView ? "dcf-mode-night-eo"
    : "dcf-mode-day-eo";

  const modeBadge =
    feedMode === "ironbow" ? "IR IRONBOW"
    : feedMode === "whitehot" ? "IR WHITE-HOT"
    : isNightView ? "NIGHT · LOW-LIGHT NVG"
    : camKey === "zoom" ? "EO ZOOM" : "NORMAL · EO";

  return (
    <>
      {expanded && (
        <div className="fixed inset-0 z-[970] bg-black/80 backdrop-blur-sm" onClick={() => setExpanded(false)} />
      )}

      <aside
        className={expanded
          ? "fixed inset-3 md:inset-6 z-[980] rounded-2xl bg-[#050a12]/98 border border-sky-400/40 shadow-[0_0_60px_rgba(56,189,248,.2)] p-3 flex flex-col gap-2.5 overflow-hidden"
          : "w-[320px] flex-shrink-0 h-full bg-[#050a12] border-l border-white/10 p-2 flex flex-col gap-2 overflow-y-auto"}
      >
        {/* SVG LUT filters (must NOT be display:none so browsers apply url(#...) to Leaflet tiles) */}
        <svg width="0" height="0" style={{ position: "absolute", pointerEvents: "none" }} aria-hidden="true">
          <defs>
            <filter id="dcf-flir-ironbow" colorInterpolationFilters="sRGB">
              <feColorMatrix type="matrix" values="
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0     0     0     1 0" />
              <feComponentTransfer>
                <feFuncR type="table" tableValues="0.02 0.08 0.28 0.58 0.86 0.97 0.99 1.00" />
                <feFuncG type="table" tableValues="0.01 0.03 0.05 0.11 0.28 0.56 0.85 1.00" />
                <feFuncB type="table" tableValues="0.10 0.30 0.44 0.38 0.14 0.03 0.18 0.92" />
              </feComponentTransfer>
            </filter>

            <filter id="dcf-flir-whitehot" colorInterpolationFilters="sRGB">
              <feColorMatrix type="matrix" values="
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0.299 0.587 0.114 0 0
                0     0     0     1 0" />
              <feComponentTransfer>
                <feFuncR type="table" tableValues="0.00 0.03 0.12 0.32 0.62 0.88 1.00" />
                <feFuncG type="table" tableValues="0.01 0.05 0.15 0.36 0.66 0.91 1.00" />
                <feFuncB type="table" tableValues="0.03 0.08 0.20 0.42 0.72 0.95 1.00" />
              </feComponentTransfer>
            </filter>

            <filter id="dcf-night-nvg" colorInterpolationFilters="sRGB">
              <feColorMatrix type="matrix" values="
                0.22 0.45 0.10 0 0
                0.22 0.45 0.10 0 0
                0.22 0.45 0.10 0 0
                0    0    0    1 0" />
              <feComponentTransfer>
                <feFuncR type="table" tableValues="0.00 0.01 0.03 0.08 0.16 0.26" />
                <feFuncG type="table" tableValues="0.01 0.06 0.16 0.34 0.56 0.78" />
                <feFuncB type="table" tableValues="0.02 0.07 0.15 0.26 0.40 0.54" />
              </feComponentTransfer>
            </filter>
          </defs>
        </svg>

        <style>{`
          @keyframes dcf-blink { 0%,100%{opacity:1} 50%{opacity:.25} }
          @keyframes dcf-noise { 0%{transform:translate(0,0)} 20%{transform:translate(-8%,5%)} 40%{transform:translate(6%,-7%)} 60%{transform:translate(-5%,-3%)} 80%{transform:translate(7%,6%)} 100%{transform:translate(0,0)} }
          @keyframes dcf-jitter { 0%,92%{transform:none} 94%{transform:translateX(4px)} 96%{transform:translateX(-5px)} 98%{transform:translateX(2px)} }
          .dcf-mode-day-eo .leaflet-tile-pane { filter: contrast(1.06) saturate(1.1); }
          .dcf-mode-night-eo .leaflet-tile-pane { filter: brightness(0.85) contrast(1.25) url(#dcf-night-nvg); }
          .dcf-mode-ironbow .leaflet-tile-pane { filter: contrast(1.35) brightness(1.05) url(#dcf-flir-ironbow); }
          .dcf-mode-ironbow-night .leaflet-tile-pane { filter: contrast(1.5) brightness(0.92) url(#dcf-flir-ironbow); }
          .dcf-mode-whitehot .leaflet-tile-pane { filter: contrast(1.45) brightness(1.02) url(#dcf-flir-whitehot); }
        `}</style>

        {/* Header */}
        <div className="flex items-center justify-between gap-2 flex-shrink-0">
          <div className="text-[10px] font-black tracking-widest text-sky-300 truncate">
            🎥 DRONE CAM · {lost ? "NO SIGNAL" : active ? (playing ? "LIVE" : "PAUSED") : "STANDBY"}
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            <button onClick={() => setExpanded((v) => !v)}
              title={expanded ? "Restore side panel [Esc]" : "Expand Drone Cam to full screen"}
              className="text-[10px] font-bold px-2 py-0.5 rounded border border-sky-400/40 text-sky-200 hover:bg-sky-500/20 transition">
              {expanded ? "⤡ Minimize" : "⛶ Expand"}
            </button>
            {onClose && !expanded && (
              <button onClick={onClose} className="text-slate-400 hover:text-white text-sm px-1" aria-label="Close drone cam">✕</button>
            )}
          </div>
        </div>

        {/* ── the "video" ── */}
        <div ref={boxRef}
          className={`relative rounded-lg overflow-hidden bg-black border border-sky-400/30 ${expanded ? "flex-1 min-h-[260px]" : "aspect-video flex-shrink-0"}`}
          style={weak ? { animation: "dcf-jitter 2.4s infinite" } : undefined}>
          <div className={modeClass}
            style={{
              position: "absolute", width: diag, height: diag,
              left: (size.w - diag) / 2, top: (size.h - diag) / 2,
              transform: `rotate(${-hdg}deg)`, transformOrigin: "50% 50%",
              opacity: lost ? 0.25 : 1,
            }}>
            <MapContainer center={[pos.lat, pos.lng]} zoom={zoom} zoomSnap={0}
              style={{ width: "100%", height: "100%", background: "#000" }}
              zoomControl={false} attributionControl={false} dragging={false} scrollWheelZoom={false}
              doubleClickZoom={false} boxZoom={false} keyboard={false} touchZoom={false}
              fadeAnimation={false} zoomAnimation={false} markerZoomAnimation={false}>
              <TileLayer url={ESRI_SAT} maxNativeZoom={ESRI_NATIVE_ZOOM} maxZoom={MAX_ZOOM} keepBuffer={4} crossOrigin="anonymous" />
              {labels && <TileLayer url={ESRI_LABELS} maxNativeZoom={ESRI_NATIVE_ZOOM} maxZoom={MAX_ZOOM} />}
              {route && path.length > 1 && (
                <Polyline positions={path.map((p) => [p.lat, p.lng])}
                  pathOptions={{ color: thermal ? "#38bdf8" : "#22c55e", weight: expanded ? 4 : 3, opacity: 0.85, dashArray: "8 6" }} />
              )}
              <Follow lat={pos.lat} lng={pos.lng} zoom={zoom} diag={diag} expanded={expanded} />
            </MapContainer>
          </div>

          {/* Night low-light grain */}
          {isNightView && !lost && (
            <div className="absolute inset-0 pointer-events-none z-10 opacity-20 mix-blend-screen"
              style={{ backgroundImage: NOISE, animation: "dcf-noise .35s steps(4) infinite" }} />
          )}

          {/* Scanlines + vignette */}
          <div className="absolute inset-0 pointer-events-none z-10" style={{
            background: isNightView
              ? "repeating-linear-gradient(0deg, rgba(0,25,18,.22) 0 1px, transparent 1px 3px), radial-gradient(ellipse at center, transparent 42%, rgba(0,8,14,.78) 100%)"
              : "repeating-linear-gradient(0deg, rgba(0,0,0,.14) 0 1px, transparent 1px 3px), radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,.6) 100%)",
          }} />

          {/* Crosshair */}
          <svg className="absolute inset-0 w-full h-full pointer-events-none z-10" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid meet" opacity=".85">
            <g stroke={thermal ? "#fef08a" : isNightView ? "#6ee7b7" : "#e2e8f0"} strokeWidth="1" fill="none">
              <line x1="160" y1="76" x2="160" y2="86" /><line x1="160" y1="94" x2="160" y2="104" />
              <line x1="146" y1="90" x2="156" y2="90" /><line x1="164" y1="90" x2="174" y2="90" />
              <circle cx="160" cy="90" r="18" strokeDasharray="3 4" />
              <path d="M10 22v-12h12 M310 22v-12h-12 M10 158v12h12 M310 158v12h-12" />
            </g>
          </svg>

          {/* Thermal color-scale bar */}
          {thermal && !lost && (
            <div className="absolute right-2 top-1/2 -translate-y-1/2 z-20 flex flex-col items-center gap-0.5 pointer-events-none">
              <span className="text-[7px] font-mono font-bold text-amber-200" style={{ textShadow: "0 0 3px #000" }}>HOT</span>
              <div className="w-2 rounded-full border border-white/30" style={{
                height: expanded ? 120 : 54,
                background: feedMode === "whitehot"
                  ? "linear-gradient(180deg, #ffffff 0%, #94a3b8 55%, #020617 100%)"
                  : "linear-gradient(180deg, #fffff0 0%, #fcd735 20%, #f78c0a 40%, #dc4b2a 58%, #9b1f62 74%, #56106e 86%, #08041c 100%)",
              }} />
              <span className="text-[7px] font-mono font-bold text-indigo-300" style={{ textShadow: "0 0 3px #000" }}>COLD</span>
            </div>
          )}

          {/* HUD text */}
          <div className={`absolute top-2 left-2.5 z-20 font-mono text-white leading-tight pointer-events-none ${expanded ? "text-[11px]" : "text-[9px]"}`} style={{ textShadow: "0 0 4px #000" }}>
            <div><span className="text-red-500" style={{ animation: active && playing ? "dcf-blink 1s infinite" : "none" }}>●</span> {active ? "REC" : "STBY"} {clock(clockMs)}</div>
            <div className={thermal ? "text-amber-300 font-bold" : isNightView ? "text-emerald-300 font-bold" : "text-sky-300"}>{modeBadge} · {camName}</div>
          </div>

          {/* Compass */}
          <div className="absolute top-1.5 right-2 z-20 pointer-events-none">
            <svg width={expanded ? 46 : 34} height={expanded ? 46 : 34} viewBox="0 0 34 34">
              <circle cx="17" cy="17" r="15" fill="rgba(0,0,0,.5)" stroke="rgba(255,255,255,.35)" />
              <g transform={`rotate(${-hdg} 17 17)`}>
                <polygon points="17,4 13.5,17 20.5,17" fill="#f87171" />
                <polygon points="17,30 13.5,17 20.5,17" fill="#94a3b8" />
                <text x="17" y="13" textAnchor="middle" fontSize="6" fill="#fff" fontWeight="900">N</text>
              </g>
            </svg>
          </div>

          <div className={`absolute bottom-2 left-2.5 z-20 font-mono text-white leading-tight pointer-events-none ${expanded ? "text-[11px]" : "text-[9px]"}`} style={{ textShadow: "0 0 4px #000" }}>
            <div>HDG {String(Math.round(((hdg % 360) + 360) % 360)).padStart(3, "0")}° {compass8(hdg)}</div>
            <div>AGL {Math.round(aglM)} m · GS {Math.round(groundKmh)} km/h</div>
          </div>

          <div className={`absolute bottom-2 right-2.5 z-20 font-mono text-right leading-tight pointer-events-none ${expanded ? "text-[11px]" : "text-[9px]"}`} style={{ textShadow: "0 0 4px #000", color: battC }}>
            <div>🔋 {Math.round(battPct)}%</div>
            <div className="text-white">{gsdCm.toFixed(1)} cm/px</div>
          </div>

          {weak && (
            <div className="absolute top-8 left-1/2 -translate-x-1/2 z-20 text-[9px] font-black text-amber-300 px-2 py-0.5 rounded bg-black/60 border border-amber-400/50" style={{ animation: "dcf-blink 1.2s infinite" }}>
              LINK WEAK
            </div>
          )}

          {/* Signal lost */}
          {lost && (
            <div className="absolute inset-0 z-30 overflow-hidden grid place-items-center bg-black/60">
              <div className="absolute -inset-[20%] opacity-60 mix-blend-screen" style={{ backgroundImage: NOISE, animation: "dcf-noise .25s steps(6) infinite" }} />
              <div className="relative text-center">
                <div className="text-red-400 font-black text-sm tracking-widest" style={{ animation: "dcf-blink 1s infinite" }}>
                  {crashed ? "SIGNAL LOST · IMPACT" : batteryDead ? "SIGNAL LOST · BATTERY EMPTY" : "SIGNAL LOST · LINK BLOCKED"}
                </div>
                <div className="text-[9px] text-slate-300 font-mono mt-0.5">last position {pos.lat.toFixed(5)}, {pos.lng.toFixed(5)}</div>
              </div>
            </div>
          )}
        </div>

        {/* 1-click Camera View Mode Switcher (ALWAYS visible) */}
        <div className={`flex flex-wrap items-center gap-1.5 flex-shrink-0 ${expanded ? "justify-between" : ""}`}>
          <div className={`grid grid-cols-4 gap-1 ${expanded ? "" : "w-full"}`}>
            {[
              ["normal", "Normal", "bg-sky-500/20 border-sky-400/70 text-sky-200"],
              ["night", "☾ Night", "bg-emerald-500/20 border-emerald-400/70 text-emerald-200"],
              ["ironbow", "🔥 Thermal", "bg-amber-500/25 border-amber-400/70 text-amber-200"],
              ["whitehot", "White-Hot", "bg-slate-200/20 border-slate-300/70 text-white"],
            ].map(([m, label, activeCls]) => (
              <button key={m} onClick={() => selectMode(m)}
                className={`text-[9px] font-bold px-1.5 py-1 rounded border transition whitespace-nowrap ${feedMode === m ? activeCls : "border-white/10 text-slate-400 hover:text-white"}`}>
                {label}
              </button>
            ))}
          </div>

          {/* Playback controls in expanded mode */}
          {expanded && onTogglePlay && (
            <div className="flex items-center gap-1.5 bg-white/5 rounded-full px-2.5 py-1 border border-white/10">
              <button onClick={onTogglePlay} className="w-6 h-6 rounded-full bg-sky-500/25 border border-sky-400/50 text-sky-200 text-[10px]" title="Play / Pause">{playing ? "❚❚" : "▶"}</button>
              {onResetSim && <button onClick={onResetSim} className="w-6 h-6 rounded-full border border-white/10 text-slate-300 hover:text-white text-[10px]" title="Reset">↺</button>}
              {onSimSpeed && (
                <select value={simSpeed} onChange={(e) => onSimSpeed(Number(e.target.value))}
                  className="bg-transparent text-[10px] text-slate-200 font-mono border border-white/10 rounded px-1 py-0.5">
                  {SPEED_OPTIONS.map((s) => <option key={s} value={s} className="bg-slate-900">{s}×</option>)}
                </select>
              )}
            </div>
          )}

          {/* Overlay toggles */}
          <div className={`grid grid-cols-2 gap-1.5 ${expanded ? "" : "w-full"}`}>
            {[["Route overlay", route, setRoute], ["Place labels", labels, setLabels]].map(([l, on, set]) => (
              <button key={l} onClick={() => set((v) => !v)}
                className={`text-[10px] font-bold px-2 py-1 rounded-md border transition ${on ? "bg-sky-500/20 border-sky-400/60 text-sky-300" : "border-white/10 text-slate-300 hover:text-white"}`}>{l}</button>
            ))}
          </div>
        </div>

        {/* Readouts */}
        <div className={`grid gap-1.5 flex-shrink-0 ${expanded ? "grid-cols-6" : "grid-cols-3"}`}>
          <Cell k="AGL" v={`${Math.round(aglM)} m`} />
          <Cell k="Alt (rel)" v={`${Math.round(altM)} m`} />
          <Cell k="Next WP" v={nextId === "END" ? "LZ" : nextId} />
          <Cell k="Swath" v={footprintM >= 1000 ? `${(footprintM / 1000).toFixed(1)} km` : `${Math.round(footprintM)} m`} />
          <Cell k="Detail" v={`${gsdCm.toFixed(1)} cm/px`} c={gsdCm <= 5 ? "#22c55e" : "#f59e0b"} />
          <Cell k="Link" v={linkStatus.toUpperCase()} c={linkStatus === "blocked" ? "#ef4444" : linkStatus === "marginal" ? "#f59e0b" : "#22c55e"} />
        </div>

        <div className="text-[8px] text-slate-600 leading-snug mt-auto flex-shrink-0">
          Nadir (straight-down) view, heading-up. Imagery © Esri, Maxar, Earthstar Geographics. Beyond zoom {ESRI_NATIVE_ZOOM} tiles are upscaled.
        </div>
      </aside>
    </>
  );
}