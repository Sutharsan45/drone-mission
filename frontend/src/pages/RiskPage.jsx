import React, { useMemo, useState } from "react";
import Card from "../components/Card";
import { weatherPresets, platforms, launchSites } from "../data/jammuData";
import { environmentalRisk } from "../utils/engine";

/* ═══════════════════════════════════════════════════════════════════════════
   ENVIRONMENTAL RISK & WEATHER — JAMMU
   • Live altitude & site selector (−6.5°C / 1,000 m lapse rate & 0°C icing)
   • Clickable Jammu weather presets + custom "What-If" field sliders
   • Adjustable hazard weights (interactive, normalized, with Reset)
   • Forecast uncertainty band (Best / Expected / Worst +25% gusts)
   • 24-hour Jammu launch-window timeline (click any hour to inspect)
   • Practical recommendation: GO / CAUTION / NO-GO, safe altitude cap,
     and which route strategy (Direct, Safest, Low-Level Camera) fits best
   ═══════════════════════════════════════════════════════════════════════════ */

const DEFAULT_WEIGHTS = { wind: 35, gust: 25, rain: 20, vis: 20 };

const FALLBACK_SITES = [
  { id: "JAMMU", name: "Jammu Airfield", elev: 314 },
  { id: "NAGROTA", name: "Nagrota Ridge", elev: 540 },
  { id: "UDHAMPUR", name: "Udhampur Base", elev: 750 },
  { id: "PATNITOP", name: "Patnitop Pass", elev: 2024 },
];

// Realistic 24-hour Jammu mountain-valley dummy forecast (calm morning, gusty afternoon, cold night)
const DUMMY_24H = [
  { h: "00:00", temp: 8,  wind: 6,  gust: 10, rain: 0,   vis: 9,   cloudM: 1800 },
  { h: "02:00", temp: 7,  wind: 5,  gust: 9,  rain: 0,   vis: 8,   cloudM: 1700 },
  { h: "04:00", temp: 6,  wind: 6,  gust: 10, rain: 0,   vis: 7,   cloudM: 1500 },
  { h: "06:00", temp: 8,  wind: 7,  gust: 11, rain: 0,   vis: 9,   cloudM: 1800 },
  { h: "08:00", temp: 12, wind: 8,  gust: 12, rain: 0,   vis: 12,  cloudM: 2200 },
  { h: "10:00", temp: 16, wind: 11, gust: 16, rain: 0,   vis: 12,  cloudM: 2000 },
  { h: "12:00", temp: 19, wind: 15, gust: 22, rain: 0.4, vis: 9,   cloudM: 1300 },
  { h: "14:00", temp: 20, wind: 19, gust: 28, rain: 2.6, vis: 4.5, cloudM: 520 },
  { h: "16:00", temp: 17, wind: 17, gust: 25, rain: 4.2, vis: 3.4, cloudM: 420 },
  { h: "18:00", temp: 13, wind: 12, gust: 18, rain: 1.1, vis: 6.5, cloudM: 900 },
  { h: "20:00", temp: 10, wind: 8,  gust: 13, rain: 0,   vis: 9,   cloudM: 1600 },
  { h: "22:00", temp: 9,  wind: 7,  gust: 11, rain: 0,   vis: 9,   cloudM: 1700 },
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function windLimitFor(platform) {
  if (!platform) return 24;
  if (Number.isFinite(platform.maxWind_kt)) return platform.maxWind_kt;
  return /fixed|wing/i.test(platform.name || "") ? 30 : 23;
}

function estimateCloudBase(w) {
  if (Number.isFinite(w.cloudBaseM)) return w.cloudBaseM;
  if (Number.isFinite(w.cloudM)) return w.cloudM;
  if ((w.rain || 0) >= 3) return 420;
  if ((w.rain || 0) > 0) return 680;
  if ((w.vis || 10) < 5) return 550;
  return 2000;
}

function evaluateRisk(w, { siteElevM, aglM, windLimitKt, weights }) {
  const flightAMSL = siteElevM + aglM;
  const engineRes = environmentalRisk(w, flightAMSL) || { score: 0, rating: "LOW", hardBreach: false };

  // Lapse rate: -6.5°C per 1,000 m above launch
  const tempAtAlt = w.temp - (aglM / 1000) * 6.5;
  const freezingAglM = w.temp > 0 ? Math.round((w.temp / 6.5) * 1000) : 0;
  const cloudBaseM = estimateCloudBase(w);
  const wet = (w.rain || 0) > 0 || (w.vis || 10) < 4.5 || !!w.rainCell;
  const icingLevel = tempAtAlt <= 0 && wet ? "bad" : tempAtAlt <= 2 ? "warn" : "good";
  const inCloud = aglM >= cloudBaseM;

  // Normalized hazard components
  const fWind = clamp((w.wind || 0) / windLimitKt, 0, 1.25);
  const fGust = clamp((w.gust || 0) / (windLimitKt * 1.15), 0, 1.25);
  const fRain = clamp((w.rain || 0) / 5, 0, 1.25);
  const fVis = clamp((10 - (w.vis ?? 10)) / 8, 0, 1.25);

  const wSum = Math.max(1, weights.wind + weights.gust + weights.rain + weights.vis);
  let weighted = (
    (fWind * weights.wind + fGust * weights.gust + fRain * weights.rain + fVis * weights.vis) / wSum
  ) * 100;

  if (icingLevel === "bad") weighted += 22;
  else if (icingLevel === "warn") weighted += 8;
  if (inCloud) weighted += 16;

  const score = clamp(Math.round(weighted), 0, 100);

  // Hard-limit breaches
  const breaches = [];
  if (engineRes.hardBreach) breaches.push("Engine hard weather limit exceeded");
  if ((w.gust || 0) > windLimitKt) breaches.push(`Gusts ${w.gust} kt > platform limit ${windLimitKt} kt`);
  if ((w.rain || 0) >= 4) breaches.push(`Heavy rain ${w.rain} mm/h risks avionics & optics`);
  if ((w.vis ?? 10) < 2) breaches.push(`Visibility ${w.vis} km below 2 km VFR minimum`);
  if (icingLevel === "bad") breaches.push(`Snow / prop icing at ${flightAMSL} m AMSL (${tempAtAlt.toFixed(1)}°C with moisture)`);
  const hardBreach = breaches.length > 0;

  // Forecast uncertainty band
  const lowScore = clamp(Math.round(score * 0.78), 0, 100);
  const highScore = clamp(Math.round(score * 1.22 + (w.rainCell ? 10 : 4)), 0, 100);

  const verdict = hardBreach || score >= 65 ? "NO-GO" : score >= 35 || inCloud || icingLevel === "warn" ? "CAUTION" : "GO";
  const rating = verdict === "NO-GO" ? "HIGH RISK" : verdict === "CAUTION" ? "MODERATE" : "LOW RISK";

  const safeCeilingAgl = Math.max(
    40,
    Math.min(500, cloudBaseM - 40, wet ? Math.max(40, freezingAglM - 60) : 500),
  );

  // Cold + high-altitude battery endurance penalty
  const coldLossPct = tempAtAlt < 8 ? Math.min(35, Math.round((8 - tempAtAlt) * 2.4)) : 0;
  const altLossPct = flightAMSL > 800 ? Math.min(25, Math.round(((flightAMSL - 800) / 1000) * 8)) : 0;
  const totalEndurLossPct = Math.min(50, coldLossPct + altLossPct);

  let routeAdvice = "Route 1 · Direct / Fast — clear air, fly straight at cruise altitude to save battery.";
  let altAdvice = `Current ${aglM} m AGL (${flightAMSL} m AMSL) is clear of clouds (${cloudBaseM} m) and freezing air (${tempAtAlt.toFixed(1)}°C).`;

  if (verdict === "NO-GO") {
    routeAdvice = "Hold launch or reschedule to a calmer window on the 24h timeline below.";
    altAdvice = icingLevel === "bad"
      ? `Descend below ${Math.max(40, freezingAglM - 60)} m AGL or wait for warmer air — prop icing risk at ${tempAtAlt.toFixed(1)}°C.`
      : inCloud
        ? `Descend below ${Math.max(40, cloudBaseM - 50)} m AGL to exit cloud ceiling.`
        : "Wind/rain exceeds safe airframe limits at all altitudes — do not launch.";
  } else if (verdict === "CAUTION") {
    if (inCloud || (w.rain || 0) > 0 || icingLevel === "warn") {
      routeAdvice = "Route 3 · Best Camera / Low-Level — stay under cloud base & freezing air with valley bypasses.";
      altAdvice = `Cap altitude ≤ ${safeCeilingAgl} m AGL so the drone stays under the ${cloudBaseM} m cloud base and in warmer air.`;
    } else {
      routeAdvice = "Route 2 · Safest / Protected — use padded zone buffers and 2× terrain clearance for gust margins.";
      altAdvice = `Fly at ${Math.min(safeCeilingAgl, Math.max(aglM, 140))} m AGL for smoother airflow above surface eddies while keeping 25%+ Bingo battery.`;
    }
  }

  return {
    score,
    engineScore: engineRes.score,
    lowScore,
    highScore,
    verdict,
    rating,
    hardBreach,
    breaches,
    flightAMSL,
    tempAtAlt,
    freezingAglM,
    cloudBaseM,
    icingLevel,
    inCloud,
    safeCeilingAgl,
    totalEndurLossPct,
    routeAdvice,
    altAdvice,
    bars: [
      { label: "Wind", val: clamp(fWind, 0, 1), raw: `${w.wind} / ${windLimitKt} kt` },
      { label: "Gust", val: clamp(fGust, 0, 1), raw: `${w.gust} kt` },
      { label: "Rain", val: clamp(fRain, 0, 1), raw: `${w.rain} mm/h` },
      { label: "Visibility", val: clamp(fVis, 0, 1), raw: `${w.vis} km` },
      { label: "Icing / Cold", val: icingLevel === "bad" ? 1 : icingLevel === "warn" ? 0.55 : 0.1, raw: `${tempAtAlt.toFixed(1)}°C` },
    ],
  };
}

export default function RiskPage() {
  const siteList = useMemo(() => {
    if (Array.isArray(launchSites) && launchSites.length) {
      return launchSites.map((s, i) => ({
        id: s.id || `S${i}`,
        name: s.name || `Site ${i + 1}`,
        elev: s.elev ?? s.elevation ?? FALLBACK_SITES[i % FALLBACK_SITES.length].elev,
      }));
    }
    return FALLBACK_SITES;
  }, []);

  const platformList = useMemo(
    () => (Array.isArray(platforms) && platforms.length ? platforms : [{ id: "P1", name: "Quadcopter UAV", maxWind_kt: 24 }]),
    [],
  );

  const [siteId, setSiteId] = useState(siteList[0]?.id || "JAMMU");
  const [platformId, setPlatformId] = useState(platformList[0]?.id || "P1");
  const [aglM, setAglM] = useState(140);
  const [selectedPresetId, setSelectedPresetId] = useState(weatherPresets?.[0]?.id || "custom");
  const [activeWx, setActiveWx] = useState(() => {
    const first = weatherPresets?.[0] || { id: "W1", name: "Clear Jammu", temp: 22, wind: 8, gust: 12, rain: 0, vis: 12 };
    return { ...first, cloudBaseM: estimateCloudBase(first) };
  });
  const [weights, setWeights] = useState(DEFAULT_WEIGHTS);
  const [selectedHour, setSelectedHour] = useState("08:00");

  const site = siteList.find((s) => s.id === siteId) || siteList[0];
  const platform = platformList.find((p) => p.id === platformId) || platformList[0];
  const windLimitKt = windLimitFor(platform);

  const liveEval = useMemo(
    () => evaluateRisk(activeWx, { siteElevM: site.elev, aglM, windLimitKt, weights }),
    [activeWx, site.elev, aglM, windLimitKt, weights],
  );

  const hourlyEvals = useMemo(
    () => DUMMY_24H.map((slot) => ({
      ...slot,
      eval: evaluateRisk(slot, { siteElevM: site.elev, aglM, windLimitKt, weights }),
    })),
    [site.elev, aglM, windLimitKt, weights],
  );

  const bestWindow = useMemo(
    () => hourlyEvals.slice().sort((a, b) => a.eval.score - b.eval.score)[0],
    [hourlyEvals],
  );

  const verdictStyle = liveEval.verdict === "GO"
    ? { text: "text-good", bg: "bg-good", border: "border-good/50", hex: "#22c55e" }
    : liveEval.verdict === "CAUTION"
      ? { text: "text-warn", bg: "bg-warn", border: "border-warn/50", hex: "#f59e0b" }
      : { text: "text-bad", bg: "bg-bad", border: "border-bad/50", hex: "#ef4444" };

  const selectPreset = (w) => {
    setSelectedPresetId(w.id);
    setActiveWx({ ...w, cloudBaseM: estimateCloudBase(w) });
  };

  const updateCustomWx = (patch) => {
    setSelectedPresetId("custom");
    setActiveWx((prev) => ({ ...prev, name: "Custom Field Reading", ...patch }));
  };

  const wTotal = weights.wind + weights.gust + weights.rain + weights.vis || 1;

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold">Environmental Risk &amp; Weather — Jammu</h1>
          <p className="text-sm text-slate-400">
            Scored 0–100 against platform limits, elevation lapse rate (−6.5°C/1,000 m), cloud ceiling, and forecast uncertainty.
          </p>
        </div>
        <div
          className={`px-3.5 py-1.5 rounded-full border font-black text-xs tracking-wider ${verdictStyle.border} ${verdictStyle.text}`}
          style={{ background: `${verdictStyle.hex}1a` }}
        >
          {liveEval.verdict} · {liveEval.score}/100 ({liveEval.rating})
        </div>
      </div>

      {/* 01 · Site, Platform & Flight Altitude */}
      <Card title="01 · Flight Environment & Altitude Context" subtitle="Risk recalculates live for launch elevation, cruise AGL, and platform wind limit">
        <div className="grid sm:grid-cols-3 gap-3 mt-1 text-xs">
          <div>
            <div className="text-[10px] uppercase text-slate-400 font-bold mb-1">Jammu Sector / Elevation</div>
            <select value={siteId} onChange={(e) => setSiteId(e.target.value)}
              className="w-full bg-panelLight border border-white/10 rounded-lg px-2.5 py-2 text-white font-semibold">
              {siteList.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.elev} m AMSL)</option>)}
            </select>
          </div>

          <div>
            <div className="text-[10px] uppercase text-slate-400 font-bold mb-1">Platform (Wind Limit: {windLimitKt} kt)</div>
            <select value={platformId} onChange={(e) => setPlatformId(e.target.value)}
              className="w-full bg-panelLight border border-white/10 rounded-lg px-2.5 py-2 text-white font-semibold">
              {platformList.map((p) => <option key={p.id} value={p.id}>{p.name} ({windLimitFor(p)} kt)</option>)}
            </select>
          </div>

          <div>
            <div className="flex justify-between text-[10px] uppercase text-slate-400 font-bold mb-1">
              <span>Cruise Altitude</span>
              <span className="text-accent font-mono">{aglM} m AGL · {liveEval.flightAMSL} m AMSL</span>
            </div>
            <input type="range" min="40" max="500" step="10" value={aglM} onChange={(e) => setAglM(Number(e.target.value))}
              className="w-full accent-sky-400 mt-1" />
            <div className="flex justify-between text-[10px] text-slate-500 font-mono">
              <span>40 m</span>
              <span>Safe cap ≤ {liveEval.safeCeilingAgl} m</span>
              <span>500 m</span>
            </div>
          </div>
        </div>
      </Card>

      {/* 02 · Clickable Weather Presets */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-xs font-black uppercase tracking-wider text-slate-300">02 · Jammu Weather Presets (Click any card to simulate)</h2>
          <span className="text-[11px] text-slate-400">Scored at {liveEval.flightAMSL} m AMSL ({site.name} + {aglM} m)</span>
        </div>
        <div className="grid md:grid-cols-3 gap-4">
          {weatherPresets.map((w) => {
            const ev = evaluateRisk(w, { siteElevM: site.elev, aglM, windLimitKt, weights });
            const isSelected = selectedPresetId === w.id;
            const color = ev.verdict === "GO" ? "text-good" : ev.verdict === "CAUTION" ? "text-warn" : "text-bad";
            const bar = ev.verdict === "GO" ? "bg-good" : ev.verdict === "CAUTION" ? "bg-warn" : "bg-bad";
            return (
              <div
                key={w.id}
                onClick={() => selectPreset(w)}
                className={`cursor-pointer rounded-xl transition ${isSelected ? "ring-2 ring-sky-400/80" : "hover:ring-1 hover:ring-white/25"}`}
              >
                <Card title={w.name} subtitle={`${ev.verdict} · ${ev.rating}`}>
                  <div className="flex items-baseline justify-between">
                    <div className={`text-3xl font-bold ${color}`}>
                      {ev.score}<span className="text-xs text-slate-400">/100</span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-400">Band {ev.lowScore}–{ev.highScore}</div>
                  </div>
                  <div className="mt-2 h-2 rounded bg-white/10 overflow-hidden">
                    <div className={`h-full transition-all duration-300 ${bar}`} style={{ width: `${ev.score}%` }} />
                  </div>
                  <div className="grid grid-cols-2 gap-1 text-[11px] mt-2.5 text-slate-200">
                    <div>Temp (alt): <b className="font-mono">{ev.tempAtAlt.toFixed(1)}°C</b></div>
                    <div>Wind: <b className="font-mono">{w.wind} kt</b></div>
                    <div>Gust: <b className="font-mono">{w.gust} kt</b></div>
                    <div>Rain: <b className="font-mono">{w.rain} mm/h</b></div>
                    <div>Vis: <b className="font-mono">{w.vis} km</b></div>
                    <div>Cloud: <b className="font-mono">~{ev.cloudBaseM} m</b></div>
                  </div>
                  {ev.hardBreach ? (
                    <div className="text-bad text-[11px] mt-2 font-semibold">⚠ {ev.breaches[0]}</div>
                  ) : (
                    <div className="text-[11px] text-slate-400 mt-2 truncate">{ev.routeAdvice}</div>
                  )}
                </Card>
              </div>
            );
          })}
        </div>
      </div>

      {/* 03–06 · Live Decision, 24h Window, Custom Simulator & Adjustable Weights */}
      <div className="grid lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 space-y-4">
          <Card
            title={`03 · Active Risk Assessment — ${activeWx.name}`}
            subtitle={`Engine baseline ${liveEval.engineScore}/100 · Weighted ${liveEval.score}/100 · Uncertainty band ${liveEval.lowScore}–${liveEval.highScore}`}
          >
            {/* Forecast Uncertainty Band */}
            <div className="mt-1 space-y-1.5">
              <div className="flex justify-between text-[11px] text-slate-400">
                <span>Forecast Uncertainty Band (Best → Expected → Worst +25% gust)</span>
                <span className={`font-bold font-mono ${verdictStyle.text}`}>{liveEval.lowScore} — {liveEval.score} — {liveEval.highScore}</span>
              </div>
              <div className="h-3 rounded-full bg-white/10 relative overflow-hidden">
                <div
                  className="absolute top-0 bottom-0 opacity-35 rounded-full"
                  style={{ left: `${liveEval.lowScore}%`, width: `${Math.max(4, liveEval.highScore - liveEval.lowScore)}%`, background: verdictStyle.hex }}
                />
                <div
                  className="absolute top-0 bottom-0 w-1.5 rounded-full bg-white shadow"
                  style={{ left: `calc(${liveEval.score}% - 3px)` }}
                />
              </div>
            </div>

            {/* Hazard Breakdown */}
            <div className="grid sm:grid-cols-2 gap-x-4 gap-y-2 mt-4">
              {liveEval.bars.map((b) => {
                const pct = Math.round(b.val * 100);
                const col = pct >= 70 ? "#ef4444" : pct >= 40 ? "#f59e0b" : "#22c55e";
                return (
                  <div key={b.label}>
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-300 font-semibold">{b.label}</span>
                      <span className="font-mono text-slate-400">{b.raw}</span>
                    </div>
                    <div className="h-1.5 rounded bg-white/10 overflow-hidden mt-1">
                      <div className="h-full transition-all duration-300" style={{ width: `${pct}%`, background: col }} />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Practical Route & Altitude Guidance */}
            <div className="mt-4 grid sm:grid-cols-2 gap-2.5 text-[11px]">
              <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                <div className="text-[10px] uppercase font-bold text-accent mb-1">Recommended Route Strategy</div>
                <div className="text-slate-200 leading-relaxed">{liveEval.routeAdvice}</div>
              </div>
              <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                <div className="text-[10px] uppercase font-bold text-warn mb-1">Altitude &amp; Battery Guidance</div>
                <div className="text-slate-200 leading-relaxed">
                  {liveEval.altAdvice}
                  {liveEval.totalEndurLossPct > 0 && (
                    <span className="block text-warn mt-1 font-mono">
                      Est. cold/altitude endurance loss: −{liveEval.totalEndurLossPct}%
                    </span>
                  )}
                </div>
              </div>
            </div>

            {liveEval.breaches.length > 0 && (
              <div className="mt-3 p-2.5 rounded-lg bg-bad/15 border border-bad/40 text-[11px] space-y-1">
                <div className="font-black text-bad uppercase text-[10px]">Hard-Limit Breaches (Forces NO-GO)</div>
                {liveEval.breaches.map((b, i) => <div key={i} className="text-slate-200">• {b}</div>)}
              </div>
            )}
          </Card>

          {/* 24-Hour Jammu Launch Window */}
          <Card
            title="04 · 24-Hour Jammu Launch Window (Dummy Forecast)"
            subtitle={`Best launch slot: ${bestWindow.h} (Score ${bestWindow.eval.score}/100 · ${bestWindow.wind} kt · ${bestWindow.temp}°C) — Click any hour`}
          >
            <div className="grid grid-cols-6 sm:grid-cols-12 gap-1.5 mt-2">
              {hourlyEvals.map((slot) => {
                const isSel = selectedHour === slot.h;
                const col = slot.eval.verdict === "GO" ? "#22c55e" : slot.eval.verdict === "CAUTION" ? "#f59e0b" : "#ef4444";
                return (
                  <button
                    key={slot.h}
                    onClick={() => {
                      setSelectedHour(slot.h);
                      setSelectedPresetId("custom");
                      setActiveWx({
                        id: "hour",
                        name: `Jammu Forecast (${slot.h})`,
                        temp: slot.temp,
                        wind: slot.wind,
                        gust: slot.gust,
                        rain: slot.rain,
                        vis: slot.vis,
                        cloudBaseM: slot.cloudM,
                      });
                    }}
                    className={`p-1.5 rounded-lg border text-center transition ${isSel ? "border-sky-400 bg-sky-500/15" : "border-white/10 bg-white/5 hover:border-white/30"}`}
                  >
                    <div className="h-12 flex items-end justify-center">
                      <div className="w-full rounded-sm transition-all" style={{ height: `${Math.max(15, slot.eval.score)}%`, background: col }} />
                    </div>
                    <div className="text-[10px] font-mono font-bold mt-1" style={{ color: col }}>{slot.eval.score}</div>
                    <div className="text-[9px] text-slate-400 font-mono">{slot.h.slice(0, 2)}h</div>
                  </button>
                );
              })}
            </div>
          </Card>
        </div>

        <div className="lg:col-span-5 space-y-4">
          {/* Custom What-If Field Weather Simulator */}
          <Card title="05 · Custom Field Weather Simulator" subtitle="Test live site readings to see exact NO-GO thresholds">
            <div className="space-y-2.5 mt-1 text-[11px]">
              <SliderRow label="Surface Temp" value={`${activeWx.temp}°C (Alt: ${liveEval.tempAtAlt.toFixed(1)}°C)`}
                min={-10} max={42} step={1} num={activeWx.temp} onChange={(v) => updateCustomWx({ temp: v })} />
              <SliderRow label="Steady Wind" value={`${activeWx.wind} kt`}
                min={0} max={35} step={1} num={activeWx.wind} onChange={(v) => updateCustomWx({ wind: v, gust: Math.max(v, activeWx.gust) })} />
              <SliderRow label="Wind Gusts" value={`${activeWx.gust} kt (Limit ${windLimitKt})`}
                min={0} max={45} step={1} num={activeWx.gust} onChange={(v) => updateCustomWx({ gust: v })} />
              <SliderRow label="Rain / Snow Rate" value={`${activeWx.rain} mm/h`}
                min={0} max={8} step={0.2} num={activeWx.rain} onChange={(v) => updateCustomWx({ rain: v })} />
              <SliderRow label="Visibility" value={`${activeWx.vis} km`}
                min={0.5} max={15} step={0.5} num={activeWx.vis} onChange={(v) => updateCustomWx({ vis: v })} />
              <SliderRow label="Cloud Base (AGL)" value={`${activeWx.cloudBaseM ?? liveEval.cloudBaseM} m`}
                min={150} max={2500} step={50} num={activeWx.cloudBaseM ?? liveEval.cloudBaseM} onChange={(v) => updateCustomWx({ cloudBaseM: v })} />
            </div>
          </Card>

          {/* Adjustable Hazard Weights */}
          <Card title="06 · Hazard Weights (Documented & Adjustable)" subtitle="Normalized automatically — adjust for mission sensitivity">
            <div className="space-y-2 mt-1 text-[11px]">
              {[
                ["wind", "Wind"],
                ["gust", "Gust"],
                ["rain", "Rain"],
                ["vis", "Visibility"],
              ].map(([k, lbl]) => (
                <SliderRow
                  key={k}
                  label={lbl}
                  value={`${Math.round((weights[k] / wTotal) * 100)}%`}
                  min={5}
                  max={60}
                  step={5}
                  num={weights[k]}
                  onChange={(v) => setWeights((prev) => ({ ...prev, [k]: v }))}
                />
              ))}
              <div className="flex items-center justify-between pt-2 border-t border-white/10">
                <span className="text-[10px] text-slate-400">Hard-limit breach always forces <span className="text-bad font-bold">NO-GO</span>.</span>
                <button
                  onClick={() => setWeights(DEFAULT_WEIGHTS)}
                  className="text-[10px] px-2.5 py-1 rounded border border-white/15 text-slate-300 hover:text-white hover:border-sky-400/50"
                >
                  Reset defaults
                </button>
              </div>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

function SliderRow({ label, value, min, max, step, num, onChange }) {
  return (
    <div>
      <div className="flex justify-between mb-0.5">
        <span className="text-slate-300 font-semibold">{label}</span>
        <span className="font-mono text-accent">{value}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={num}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-sky-400"
      />
    </div>
  );
}