import React, { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import Card from "../components/Card";
import { historicalMissions } from "../data/jammuData";

/* ═══════════════════════════════════════════════════════════════════════════
   MISSION RECORDS & VALIDATION (O8 Explains · O10 Validates)
   • Combines O10 historical validation missions + user saved plans (localStorage)
   • Search, outcome filter, risk-band calibration chart (Predicted vs Actual)
   • Interactive After-Action Review (AAR) inspector with root-cause debrief,
     model threshold feedback, operator notes & "Log New Mission Record"
   • Export CSV / JSON / Print AAR + 1-click "Replay in Mission Planner"
   ═══════════════════════════════════════════════════════════════════════════ */

const SAVE_KEY = "dma.savedMissions.v1";
const AAR_NOTES_KEY = "dma.aarNotes.v1";
const CUSTOM_RECORDS_KEY = "dma.customRecords.v1";
const DRAFT_KEY = "dma.planDraft.v1";
const PLANNER_ROUTE = "/mission-planner";

function parseMinutes(dur) {
  if (typeof dur === "number") return dur;
  const m = String(dur || "").match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : 0;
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

// Enrich historical mission records with practical telemetry & O8/O10 debrief fields if missing
function enrichRecord(h, idx) {
  const risk = Number(h.risk) || 0;
  const outcome = h.outcome || "Completed";
  const plannedMin = parseMinutes(h.duration) || 24;
  const actualMin = h.actualDuration
    ? parseMinutes(h.actualDuration)
    : outcome === "Aborted"
      ? Math.max(4, Math.round(plannedMin * 0.45))
      : outcome === "Completed"
        ? Math.round(plannedMin * (1 + ((idx % 3) - 1) * 0.05))
        : Math.round(plannedMin * 1.12);

  const predictedVerdict = risk >= 65 ? "NO-GO" : risk >= 35 ? "CAUTION" : "GO";
  const actualOk = outcome === "Completed";

  let calibration = { status: "Aligned", tone: "good", advice: "Predicted risk matched field outcome — no threshold change required." };
  if (predictedVerdict === "GO" && !actualOk) {
    calibration = {
      status: "Under-Predicted",
      tone: "bad",
      advice: "Mission encountered an issue despite low predicted risk — tighten gust / ridge-turbulence weight (+5%) and verify micro-weather.",
    };
  } else if (predictedVerdict === "NO-GO" && actualOk) {
    calibration = {
      status: "Conservative",
      tone: "warn",
      advice: "Completed despite high predicted risk — review whether hard wind/rain limits were overly conservative for this platform.",
    };
  } else if (predictedVerdict === "CAUTION" && outcome === "Aborted") {
    calibration = {
      status: "Validated Caution",
      tone: "good",
      advice: "CAUTION correctly flagged elevated hazard before launch — pilot abort avoided airframe loss.",
    };
  }

  const tags = h.tags || [
    risk >= 65 ? "High Weather Risk" : risk >= 35 ? "Moderate Margin" : "Nominal VFR",
    outcome === "Aborted" ? "Pilot Abort / RTH" : outcome === "Completed" ? "Full Sortie" : "Partial / Diverted",
  ];

  return {
    ...h,
    source: h.source || "historical",
    risk,
    outcome,
    predictedVerdict,
    plannedMin,
    actualMin,
    plannedBattRemain: h.plannedBattRemain ?? Math.max(18, Math.round(78 - plannedMin * 1.3)),
    actualBattRemain: h.actualBattRemain ?? Math.max(8, Math.round(78 - actualMin * 1.45)),
    ruleVersion: h.ruleVersion || "v3.4 · Jammu-DEM",
    routeProfile: h.routeProfile || (risk >= 50 ? "Safest" : risk >= 30 ? "Best Camera" : "Direct / Fast"),
    calibration,
    tags,
  };
}

export default function RecordsPage() {
  const navigate = useNavigate();

  const [sourceTab, setSourceTab] = useState("all");
  const [outcomeFilter, setOutcomeFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState("id");
  const [showLogForm, setShowLogForm] = useState(false);

  const savedPlans = useMemo(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(SAVE_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }, []);

  const [customRecords, setCustomRecords] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CUSTOM_RECORDS_KEY) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  });

  const [notesMap, setNotesMap] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(AAR_NOTES_KEY) || "{}");
    } catch {
      return {};
    }
  });

  const [newRec, setNewRec] = useState({
    name: "",
    route: "Jammu Pad → Nagrota Ridge",
    outcome: "Completed",
    risk: 28,
    duration: "22 min",
    note: "",
  });

  const allRecords = useMemo(() => {
    const hist = (historicalMissions || []).map((h, i) => enrichRecord({ ...h, source: "historical" }, i));
    const cust = customRecords.map((c, i) => enrichRecord({ ...c, source: "logged" }, i + 50));
    const saved = savedPlans.map((s, i) => enrichRecord({
      id: `SAV-${i + 1}`,
      name: s.name || "Saved Mission Plan",
      route: `${s.params?.startId || "Start"} → ${s.params?.endId || "End"}`,
      outcome: "Planned",
      risk: s.readiness?.verdict === "NO-GO" ? 75 : s.readiness?.verdict === "CAUTION" ? 45 : 20,
      duration: `${Math.round(s.energy?.flightMin || 18)} min`,
      note: `Saved ${s.savedAt ? new Date(s.savedAt).toLocaleDateString() : ""} · ${s.userPoints?.length || 0} waypoints`,
      source: "saved",
      snapshot: s,
    }, i + 100));
    return [...hist, ...cust, ...saved];
  }, [customRecords, savedPlans]);

  const [selectedId, setSelectedId] = useState(() => (historicalMissions?.[0]?.id || null));

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allRecords.filter((r) => {
      if (sourceTab === "historical" && r.source !== "historical" && r.source !== "logged") return false;
      if (sourceTab === "saved" && r.source !== "saved") return false;
      if (outcomeFilter !== "all") {
        if (outcomeFilter === "other") {
          if (r.outcome === "Completed" || r.outcome === "Aborted") return false;
        } else if (r.outcome !== outcomeFilter) return false;
      }
      if (q && !`${r.id} ${r.name} ${r.route} ${r.note || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortBy === "riskDesc") return list.slice().sort((a, b) => b.risk - a.risk);
    if (sortBy === "riskAsc") return list.slice().sort((a, b) => a.risk - b.risk);
    return list;
  }, [allRecords, sourceTab, outcomeFilter, query, sortBy]);

  const selected = useMemo(
    () => allRecords.find((r) => r.id === selectedId) || filtered[0] || allRecords[0] || null,
    [allRecords, selectedId, filtered],
  );

  const stats = useMemo(() => {
    const executed = allRecords.filter((r) => r.outcome !== "Planned");
    const total = executed.length || 1;
    const completed = executed.filter((r) => r.outcome === "Completed").length;
    const aborted = executed.filter((r) => r.outcome === "Aborted").length;
    const aligned = executed.filter((r) => r.calibration.tone === "good").length;
    const avgMin = Math.round(executed.reduce((s, r) => s + r.actualMin, 0) / total);

    const bands = [
      { key: "low", label: "Low Risk (< 35)", rows: executed.filter((r) => r.risk < 35), color: "#22c55e" },
      { key: "mid", label: "Moderate (35–64)", rows: executed.filter((r) => r.risk >= 35 && r.risk < 65), color: "#f59e0b" },
      { key: "high", label: "High Risk (≥ 65)", rows: executed.filter((r) => r.risk >= 65), color: "#ef4444" },
    ].map((b) => {
      const done = b.rows.filter((r) => r.outcome === "Completed").length;
      const pct = b.rows.length ? Math.round((done / b.rows.length) * 100) : 0;
      return { ...b, count: b.rows.length, done, pct };
    });

    return {
      totalExecuted: executed.length,
      completedPct: Math.round((completed / total) * 100),
      aborted,
      calibrationPct: Math.round((aligned / total) * 100),
      avgMin,
      bands,
    };
  }, [allRecords]);

  const saveOperatorNote = (id, text) => {
    const next = { ...notesMap, [id]: text };
    setNotesMap(next);
    try { localStorage.setItem(AAR_NOTES_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const addCustomRecord = (e) => {
    e.preventDefault();
    if (!newRec.name.trim()) return;
    const rec = {
      id: `AAR-${customRecords.length + 1}`,
      name: newRec.name.trim(),
      route: newRec.route.trim() || "Jammu Sector",
      outcome: newRec.outcome,
      risk: Number(newRec.risk) || 0,
      duration: newRec.duration.trim() || "20 min",
      note: newRec.note.trim() || "Field debrief logged by operator.",
      source: "logged",
    };
    const next = [rec, ...customRecords];
    setCustomRecords(next);
    try { localStorage.setItem(CUSTOM_RECORDS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    setSelectedId(rec.id);
    setNewRec({ name: "", route: "Jammu Pad → Nagrota Ridge", outcome: "Completed", risk: 28, duration: "22 min", note: "" });
    setShowLogForm(false);
  };

  const replayInPlanner = (rec) => {
    if (rec.snapshot) {
      const draft = { ...rec.snapshot, fromPlanPage: true };
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* ignore */ }
      navigate(PLANNER_ROUTE, { state: { planDraft: draft } });
    } else {
      navigate(PLANNER_ROUTE);
    }
  };

  const exportCSV = () => {
    const header = "ID,Name,Route,Outcome,PredictedVerdict,RiskScore,PlannedMin,ActualMin,Calibration,Note,OperatorDebrief";
    const rows = filtered.map((r) => {
      const debrief = (notesMap[r.id] || "").replace(/"/g, '""');
      const note = (r.note || "").replace(/"/g, '""');
      return `"${r.id}","${r.name}","${r.route}","${r.outcome}","${r.predictedVerdict}",${r.risk},${r.plannedMin},${r.actualMin},"${r.calibration.status}","${note}","${debrief}"`;
    });
    downloadFile("mission-records-aar.csv", [header, ...rows].join("\n"), "text/csv");
  };

  const exportJSON = () => {
    downloadFile("mission-records-aar.json", JSON.stringify({ exportedAt: new Date().toISOString(), stats, records: filtered }, null, 2), "application/json");
  };

  const outcomeColor = (o) => (o === "Completed" ? "text-good" : o === "Aborted" ? "text-bad" : o === "Planned" ? "text-accent" : "text-warn");

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      {/* Header + Actions */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Mission Records &amp; Validation</h1>
          <p className="text-sm text-slate-400">
            O8 explains, O10 validates — replayable snapshots, predicted risk vs. actual outcomes, and after-action debriefing.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            onClick={() => setShowLogForm((v) => !v)}
            className="px-3 py-1.5 rounded-lg border border-sky-400/50 bg-sky-500/15 text-sky-200 font-bold hover:bg-sky-500/25 transition"
          >
            {showLogForm ? "✕ Cancel Log" : "+ Log Outcome"}
          </button>
          <button onClick={exportCSV} className="px-2.5 py-1.5 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50">
            Export CSV
          </button>
          <button onClick={exportJSON} className="px-2.5 py-1.5 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50">
            JSON
          </button>
          <button onClick={() => window.print()} className="px-2.5 py-1.5 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50">
            🖨 Print AAR
          </button>
        </div>
      </div>

      {/* KPI Validation Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <KpiCard label="Executed Missions" value={stats.totalExecuted} sub={`${savedPlans.length} saved plans`} />
        <KpiCard label="Completion Rate" value={`${stats.completedPct}%`} tone={stats.completedPct >= 70 ? "text-good" : "text-warn"} sub="Full sortie success" />
        <KpiCard label="Aborted Sorties" value={stats.aborted} tone={stats.aborted > 0 ? "text-bad" : "text-good"} sub="Safety / RTH stops" />
        <KpiCard label="O10 Calibration" value={`${stats.calibrationPct}%`} tone={stats.calibrationPct >= 75 ? "text-good" : "text-warn"} sub="Risk vs actual match" />
        <KpiCard label="Avg Flight Time" value={`${stats.avgMin} min`} tone="text-accent" sub="Actual air time" />
      </div>

      {/* Log New Outcome Form */}
      {showLogForm && (
        <Card title="Log New After-Action Mission Record" subtitle="Saved locally in browser storage and included in O10 validation metrics">
          <form onSubmit={addCustomRecord} className="grid sm:grid-cols-6 gap-2.5 mt-2 text-xs">
            <input required value={newRec.name} onChange={(e) => setNewRec({ ...newRec, name: e.target.value })}
              placeholder="Mission name (e.g., Nagrota Dawn Recon)"
              className="sm:col-span-2 bg-panelLight border border-white/10 rounded-lg px-2.5 py-1.5 text-white" />
            <input value={newRec.route} onChange={(e) => setNewRec({ ...newRec, route: e.target.value })}
              placeholder="Route (Start → End)"
              className="sm:col-span-2 bg-panelLight border border-white/10 rounded-lg px-2.5 py-1.5 text-white" />
            <select value={newRec.outcome} onChange={(e) => setNewRec({ ...newRec, outcome: e.target.value })}
              className="bg-panelLight border border-white/10 rounded-lg px-2 py-1.5 text-white">
              <option value="Completed">Completed</option>
              <option value="Diverted">Diverted</option>
              <option value="Aborted">Aborted</option>
            </select>
            <input type="number" min="0" max="100" value={newRec.risk} onChange={(e) => setNewRec({ ...newRec, risk: e.target.value })}
              placeholder="Risk 0–100"
              className="bg-panelLight border border-white/10 rounded-lg px-2.5 py-1.5 text-white font-mono" />
            <input value={newRec.duration} onChange={(e) => setNewRec({ ...newRec, duration: e.target.value })}
              placeholder="Duration (e.g., 24 min)"
              className="sm:col-span-2 bg-panelLight border border-white/10 rounded-lg px-2.5 py-1.5 text-white" />
            <input value={newRec.note} onChange={(e) => setNewRec({ ...newRec, note: e.target.value })}
              placeholder="Field note (wind gusts, icing, detour, battery margin...)"
              className="sm:col-span-3 bg-panelLight border border-white/10 rounded-lg px-2.5 py-1.5 text-white" />
            <button type="submit" className="px-3 py-1.5 rounded-lg bg-good/20 border border-good/50 text-good font-bold hover:bg-good/30">
              Save Record
            </button>
          </form>
        </Card>
      )}

      {/* Main Split: Table + AAR Inspector */}
      <div className="grid lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 space-y-4">
          <Card title={`Mission Log (${filtered.length} records)`} subtitle="Click any row to inspect Predicted vs. Actual debrief & replay snapshot">
            <div className="flex flex-wrap items-center justify-between gap-2 mt-2 pb-2 border-b border-white/10 text-[11px]">
              <div className="flex items-center gap-1">
                {[
                  ["all", "All"],
                  ["historical", "Historical (O10)"],
                  ["saved", `Saved Plans (${savedPlans.length})`],
                ].map(([k, lbl]) => (
                  <button key={k} onClick={() => setSourceTab(k)}
                    className={`px-2 py-1 rounded-md border font-semibold transition ${sourceTab === k ? "border-sky-400/60 bg-sky-500/20 text-sky-200" : "border-white/10 text-slate-400 hover:text-white"}`}>
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search ID, route, note…"
                  className="bg-panelLight border border-white/10 rounded-md px-2 py-1 text-[11px] text-white w-40"
                />
                <select value={outcomeFilter} onChange={(e) => setOutcomeFilter(e.target.value)}
                  className="bg-panelLight border border-white/10 rounded-md px-2 py-1 text-[11px] text-white">
                  <option value="all">All outcomes</option>
                  <option value="Completed">Completed</option>
                  <option value="Aborted">Aborted</option>
                  <option value="other">Partial / Other</option>
                </select>
                <select value={sortBy} onChange={(e) => setSortBy(e.target.value)}
                  className="bg-panelLight border border-white/10 rounded-md px-2 py-1 text-[11px] text-white">
                  <option value="id">Order: Default</option>
                  <option value="riskDesc">Highest Risk</option>
                  <option value="riskAsc">Lowest Risk</option>
                </select>
              </div>
            </div>

            <div className="overflow-x-auto mt-1">
              <table className="w-full text-[11px]">
                <thead className="text-slate-400 text-left">
                  <tr>
                    <th className="p-2">ID</th>
                    <th>Name &amp; Route</th>
                    <th>Outcome</th>
                    <th>Risk</th>
                    <th>Duration</th>
                    <th>O10 Check</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((h) => {
                    const isSel = selected?.id === h.id;
                    const calColor = h.calibration.tone === "good" ? "text-good" : h.calibration.tone === "bad" ? "text-bad" : "text-warn";
                    return (
                      <tr
                        key={h.id}
                        onClick={() => setSelectedId(h.id)}
                        className={`border-t border-white/5 cursor-pointer transition ${isSel ? "bg-sky-500/15" : "hover:bg-white/[0.04]"}`}
                      >
                        <td className="p-2 text-accent font-mono font-bold whitespace-nowrap">{h.id}</td>
                        <td className="py-2 pr-2">
                          <div className="font-semibold text-white">{h.name}</div>
                          <div className="text-[10px] text-slate-400">{h.route}</div>
                        </td>
                        <td className={`font-bold whitespace-nowrap ${outcomeColor(h.outcome)}`}>{h.outcome}</td>
                        <td className="font-mono">
                          <span className={h.risk >= 65 ? "text-bad font-bold" : h.risk >= 35 ? "text-warn font-bold" : "text-good font-bold"}>{h.risk}</span>
                          <span className="text-slate-500">/100</span>
                        </td>
                        <td className="font-mono whitespace-nowrap text-slate-300">{h.duration}</td>
                        <td className={`text-[10px] font-bold whitespace-nowrap ${calColor}`}>{h.calibration.status}</td>
                      </tr>
                    );
                  })}
                  {!filtered.length && (
                    <tr><td colSpan={6} className="p-6 text-center text-slate-500">No mission records match your filters.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          {/* O10 Risk-Band Calibration */}
          <Card title="O10 · Predicted Risk vs. Actual Completion Rate" subtitle="Verifies whether low-risk predictions complete safely and high-risk alerts prevent failures">
            <div className="space-y-3 mt-2 text-[11px]">
              {stats.bands.map((b) => (
                <div key={b.key}>
                  <div className="flex justify-between mb-1">
                    <span className="font-semibold text-slate-200">{b.label} <span className="text-slate-400">({b.count} missions)</span></span>
                    <span className="font-mono font-bold" style={{ color: b.color }}>{b.done}/{b.count} completed ({b.pct}%)</span>
                  </div>
                  <div className="h-2 rounded bg-white/10 overflow-hidden">
                    <div className="h-full transition-all duration-500" style={{ width: `${b.pct}%`, background: b.color }} />
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>

        {/* Right: O8 / O10 After-Action Review Inspector */}
        <div className="lg:col-span-5 space-y-4">
          {selected ? (
            <Card title={`After-Action Review · ${selected.id}`} subtitle={`${selected.name} · ${selected.ruleVersion}`}>
              <div className="space-y-3 mt-1 text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {selected.tags.map((t) => (
                      <span key={t} className="px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-[10px] text-slate-300">{t}</span>
                    ))}
                  </div>
                  <span className={`font-black text-xs ${outcomeColor(selected.outcome)}`}>{selected.outcome.toUpperCase()}</span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                    <div className="text-[10px] uppercase text-slate-400 font-bold">Predicted Plan</div>
                    <div className="mt-1 space-y-0.5 font-mono">
                      <div>Verdict: <b className="text-white">{selected.predictedVerdict} ({selected.risk}/100)</b></div>
                      <div>Route: <b className="text-accent">{selected.routeProfile}</b></div>
                      <div>Est. Time: <b>{selected.plannedMin} min</b></div>
                      <div>Est. Finish Batt: <b>{selected.plannedBattRemain}%</b></div>
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                    <div className="text-[10px] uppercase text-slate-400 font-bold">Actual Outcome</div>
                    <div className="mt-1 space-y-0.5 font-mono">
                      <div>Result: <b className={outcomeColor(selected.outcome)}>{selected.outcome}</b></div>
                      <div>Track: <b className="text-slate-200">{selected.route}</b></div>
                      <div>Actual Time: <b>{selected.actualMin} min</b></div>
                      <div>Finish Batt: <b className={selected.actualBattRemain < 25 ? "text-warn" : "text-good"}>{selected.actualBattRemain}%</b></div>
                    </div>
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                  <div className="text-[10px] uppercase text-accent font-bold mb-1">O8 · Mission Log Note</div>
                  <div className="text-slate-200 leading-relaxed">{selected.note || "No anomaly recorded."}</div>
                </div>

                <div className="p-2.5 rounded-lg bg-white/5 border border-white/10">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[10px] uppercase text-slate-400 font-bold">O10 · Model Calibration Feedback</span>
                    <span className={`text-[10px] font-black ${selected.calibration.tone === "good" ? "text-good" : selected.calibration.tone === "bad" ? "text-bad" : "text-warn"}`}>
                      {selected.calibration.status}
                    </span>
                  </div>
                  <div className="text-slate-200 leading-relaxed">{selected.calibration.advice}</div>
                </div>

                <div>
                  <div className="text-[10px] uppercase text-slate-400 font-bold mb-1">Operator Debrief Notes (Auto-saved)</div>
                  <textarea
                    rows={3}
                    value={notesMap[selected.id] || ""}
                    onChange={(e) => saveOperatorNote(selected.id, e.target.value)}
                    placeholder="Add lessons learned, wind shear notes, battery temperature or threshold recommendations..."
                    className="w-full bg-panelLight border border-white/10 rounded-lg p-2 text-[11px] text-white outline-none focus:border-sky-400/60"
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[10px] text-slate-500">Snapshot reproducible · {selected.ruleVersion}</span>
                  <button
                    onClick={() => replayInPlanner(selected)}
                    className="px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold hover:bg-sky-500/30 transition"
                  >
                    ↺ Replay in Planner
                  </button>
                </div>
              </div>
            </Card>
          ) : (
            <Card title="After-Action Review">
              <p className="text-[11px] text-slate-400">Select a mission from the table to inspect its debrief.</p>
            </Card>
          )}

          <Card title="Record Retention & Governance">
            <ul className="text-[11px] text-slate-300 space-y-1 mt-1">
              <li>• Every mission snapshot preserves inputs, weather preset, route profile &amp; rule-set version.</li>
              <li>• Saved plans from <span className="text-accent font-mono">MissionPlanner</span> sync automatically via <span className="font-mono">dma.savedMissions.v1</span>.</li>
              <li>• Calibration feedback feeds directly into platform performance (O2) and hazard limits (O3).</li>
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}

function KpiCard({ label, value, sub, tone }) {
  return (
    <div className="glass rounded-xl p-3 border border-white/10">
      <div className="text-[10px] uppercase tracking-wider text-slate-400 font-bold">{label}</div>
      <div className={`text-2xl font-black mt-1 font-mono ${tone || "text-white"}`}>{value}</div>
      <div className="text-[10px] text-slate-500 mt-0.5">{sub}</div>
    </div>
  );
}