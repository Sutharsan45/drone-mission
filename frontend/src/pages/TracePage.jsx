import React, { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import Card from "../components/Card";
import { traceability } from "../data/jammuData";

/* ═══════════════════════════════════════════════════════════════════════════
   APPENDIX A · TRACEABILITY MATRIX & APPENDIX B · SIGN-OFF CHECKLIST
   • Maps O1–O10 → Module → Requirement → Acceptance Test → Gap → Live Route
   • Interactive verification statuses (Verified / In Review / Pending)
   • Click any objective to inspect evidence, add sign-off notes & jump to page
   • Interactive Appendix B checklist with editable stakeholder decisions
   • Persisted in localStorage + Export CSV / JSON / Print
   ═══════════════════════════════════════════════════════════════════════════ */

const STATUS_KEY = "dma.traceStatus.v1";
const NOTES_KEY = "dma.traceNotes.v1";
const CONFIRM_KEY = "dma.traceConfirm.v1";

const STATUS_CFG = {
  verified: { label: "Verified", text: "text-good", bg: "bg-good/15", border: "border-good/40", hex: "#22c55e" },
  review:   { label: "In Review", text: "text-warn", bg: "bg-warn/15", border: "border-warn/40", hex: "#f59e0b" },
  pending:  { label: "Pending", text: "text-slate-300", bg: "bg-white/5", border: "border-white/15", hex: "#94a3b8" },
};

const DEFAULT_CONFIRM_ITEMS = [
  { id: "c1", label: "Platform classes & models for Jammu sector", value: "Multirotor + Fixed-Wing (DJI M350/Mavic 3T, SWITCH)", owner: "Ops Lead", confirmed: false },
  { id: "c2", label: "Pilot regions beyond Jammu (Ladakh, Arunachal)", value: "Phase 2: Leh-Ladakh (3,500 m+) & Tawang", owner: "Program Mgr", confirmed: false },
  { id: "c3", label: "Target performance accuracy %", value: "±10% endurance · ±5% ETA · ±15 m terrain AGL", owner: "Aero / Flight Eng", confirmed: false },
  { id: "c4", label: "Airspace data refresh cadence", value: "Daily NOTAM + Digital Sky GeoJSON sync", owner: "Airspace Officer", confirmed: false },
  { id: "c5", label: "Waypoint export formats", value: "JSON, KML (Google Earth), CSV NavLog, Printable Brief", owner: "GCS Team", confirmed: true },
  { id: "c6", label: "Number of validation regions & altitudes", value: "3 sectors · 300 m – 4,500 m AMSL bands", owner: "QA / Test", confirmed: false },
];

function guessRouteFor(t) {
  const txt = `${t.obj} ${t.module} ${t.req}`.toLowerCase();
  if (/o3|risk|weather|hazard|env/.test(txt)) return { path: "/risk", label: "Open Risk & Weather →" };
  if (/o8|o10|record|valid|audit|histor/.test(txt)) return { path: "/records", label: "Open Records & Validation →" };
  if (/o6|o7|route|map|waypoint|3d|sim|terrain|geofence|airspace|constraint/.test(txt)) return { path: "/mission-planner", label: "Open Mission Planner →" };
  return { path: "/plan", label: "Open Plan Setup →" };
}

function defaultStatusFor(t) {
  const obj = String(t.obj || "").toUpperCase();
  if (/O1|O2|O3|O4|O5|O6|O7|O8/.test(obj)) return "verified";
  if (/O10/.test(obj)) return "review";
  return "pending";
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

export default function TracePage() {
  const navigate = useNavigate();

  const [statusMap, setStatusMap] = useState(() => {
    try { return JSON.parse(localStorage.getItem(STATUS_KEY) || "{}"); } catch { return {}; }
  });

  const [notesMap, setNotesMap] = useState(() => {
    try { return JSON.parse(localStorage.getItem(NOTES_KEY) || "{}"); } catch { return {}; }
  });

  const [confirmItems, setConfirmItems] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CONFIRM_KEY) || "null");
      return Array.isArray(raw) && raw.length ? raw : DEFAULT_CONFIRM_ITEMS;
    } catch {
      return DEFAULT_CONFIRM_ITEMS;
    }
  });

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [selectedObj, setSelectedObj] = useState(() => traceability?.[0]?.obj || null);
  const [newItemLabel, setNewItemLabel] = useState("");

  const rows = useMemo(
    () => (traceability || []).map((t) => ({
      ...t,
      status: statusMap[t.obj] || defaultStatusFor(t),
      link: guessRouteFor(t),
    })),
    [statusMap],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (q && !`${r.obj} ${r.module} ${r.req} ${r.test} ${r.gap}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rows, query, statusFilter]);

  const selected = useMemo(
    () => rows.find((r) => r.obj === selectedObj) || filtered[0] || rows[0] || null,
    [rows, selectedObj, filtered],
  );

  const metrics = useMemo(() => {
    const total = rows.length || 1;
    const verified = rows.filter((r) => r.status === "verified").length;
    const review = rows.filter((r) => r.status === "review").length;
    const pending = rows.filter((r) => r.status === "pending").length;
    const confirmed = confirmItems.filter((c) => c.confirmed).length;
    return {
      total: rows.length,
      verified,
      review,
      pending,
      pct: Math.round((verified / total) * 100),
      confirmed,
      confirmTotal: confirmItems.length,
    };
  }, [rows, confirmItems]);

  const setObjStatus = (obj, st) => {
    const next = { ...statusMap, [obj]: st };
    setStatusMap(next);
    try { localStorage.setItem(STATUS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const setObjNote = (obj, text) => {
    const next = { ...notesMap, [obj]: text };
    setNotesMap(next);
    try { localStorage.setItem(NOTES_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const updateConfirm = (id, patch) => {
    const next = confirmItems.map((c) => (c.id === id ? { ...c, ...patch } : c));
    setConfirmItems(next);
    try { localStorage.setItem(CONFIRM_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const addConfirmItem = (e) => {
    e.preventDefault();
    if (!newItemLabel.trim()) return;
    const next = [
      ...confirmItems,
      { id: `c_${Date.now()}`, label: newItemLabel.trim(), value: "TBD", owner: "Team", confirmed: false },
    ];
    setConfirmItems(next);
    try { localStorage.setItem(CONFIRM_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    setNewItemLabel("");
  };

  const removeConfirmItem = (id) => {
    const next = confirmItems.filter((c) => c.id !== id);
    setConfirmItems(next);
    try { localStorage.setItem(CONFIRM_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const exportCSV = () => {
    const header = "Objective,Status,Module,Requirements,Test,Gap,SignOffNote";
    const lines = rows.map((r) => {
      const clean = (v) => String(v || "").replace(/"/g, '""');
      return `"${clean(r.obj)}","${STATUS_CFG[r.status].label}","${clean(r.module)}","${clean(r.req)}","${clean(r.test)}","${clean(r.gap)}","${clean(notesMap[r.obj])}"`;
    });
    downloadFile("traceability-matrix.csv", [header, ...lines].join("\n"), "text/csv");
  };

  const exportJSON = () => {
    downloadFile(
      "traceability-signoff.json",
      JSON.stringify({ exportedAt: new Date().toISOString(), metrics, traceability: rows.map((r) => ({ ...r, note: notesMap[r.obj] || "" })), appendixB: confirmItems }, null, 2),
      "application/json",
    );
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">
      {/* Header + Export Actions */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Appendix A · Traceability Matrix</h1>
          <p className="text-sm text-slate-400">
            Every objective (O1–O10) mapped to module, requirement, acceptance test, problem gap, and live verification sign-off.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button onClick={exportCSV} className="px-2.5 py-1.5 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50">
            Export CSV
          </button>
          <button onClick={exportJSON} className="px-2.5 py-1.5 rounded-lg border border-white/15 text-slate-200 font-bold hover:border-sky-400/50">
            JSON
          </button>
          <button onClick={() => window.print()} className="px-2.5 py-1.5 rounded-lg border border-sky-400/50 bg-sky-500/15 text-sky-200 font-bold hover:bg-sky-500/25">
            🖨 Print Appendix
          </button>
        </div>
      </div>

      {/* Verification KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <KpiCard label="Coverage" value={`${metrics.pct}%`} tone={metrics.pct >= 80 ? "text-good" : "text-warn"} sub={`${metrics.verified}/${metrics.total} objectives verified`} />
        <KpiCard label="Verified (Pass)" value={metrics.verified} tone="text-good" sub="Acceptance tests met" />
        <KpiCard label="In Review" value={metrics.review} tone="text-warn" sub="Calibration / QA active" />
        <KpiCard label="Pending" value={metrics.pending} tone="text-slate-300" sub="Awaiting evidence" />
        <KpiCard label="Appendix B Sign-Off" value={`${metrics.confirmed}/${metrics.confirmTotal}`} tone="text-accent" sub="Stakeholder items confirmed" />
      </div>

      {/* Main Split: Matrix Table + Objective Evidence Inspector */}
      <div className="grid lg:grid-cols-12 gap-4">
        <div className="lg:col-span-8">
          <Card title={`O → Module → Requirement → Test (${filtered.length}/${rows.length})`} subtitle="Click any row to inspect evidence, update status, or open the live module">
            <div className="flex flex-wrap items-center justify-between gap-2 mt-2 pb-2 border-b border-white/10 text-[11px]">
              <div className="flex items-center gap-1 flex-wrap">
                {[
                  ["all", `All (${rows.length})`],
                  ["verified", `Verified (${metrics.verified})`],
                  ["review", `In Review (${metrics.review})`],
                  ["pending", `Pending (${metrics.pending})`],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    onClick={() => setStatusFilter(k)}
                    className={`px-2.5 py-1 rounded-md border font-semibold transition ${statusFilter === k ? "border-sky-400/60 bg-sky-500/20 text-sky-200" : "border-white/10 text-slate-400 hover:text-white"}`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search O1–O10, module, test…"
                className="bg-panelLight border border-white/10 rounded-md px-2.5 py-1 text-[11px] text-white w-48"
              />
            </div>

            <div className="overflow-x-auto mt-1">
              <table className="w-full text-[11px]">
                <thead className="text-slate-400 text-left">
                  <tr>
                    <th className="p-2">Objective</th>
                    <th>Status</th>
                    <th>Module</th>
                    <th>Requirements</th>
                    <th>Test</th>
                    <th>Gap</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((t) => {
                    const isSel = selected?.obj === t.obj;
                    const cfg = STATUS_CFG[t.status] || STATUS_CFG.pending;
                    return (
                      <tr
                        key={t.obj}
                        onClick={() => setSelectedObj(t.obj)}
                        className={`border-t border-white/5 cursor-pointer transition align-top ${isSel ? "bg-sky-500/15" : "hover:bg-white/[0.04]"}`}
                      >
                        <td className="p-2 text-accent font-mono font-black whitespace-nowrap">{t.obj}</td>
                        <td className="py-2 pr-2 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${cfg.bg} ${cfg.border} ${cfg.text}`}>
                            {cfg.label}
                          </span>
                        </td>
                        <td className="py-2 pr-2 font-semibold text-white">{t.module}</td>
                        <td className="py-2 pr-2 text-slate-200">{t.req}</td>
                        <td className="py-2 pr-2 text-slate-300">{t.test}</td>
                        <td className="py-2 text-slate-400">{t.gap}</td>
                      </tr>
                    );
                  })}
                  {!filtered.length && (
                    <tr><td colSpan={6} className="p-6 text-center text-slate-500">No objectives match this filter.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>

        {/* Right: Verification & Evidence Inspector */}
        <div className="lg:col-span-4 space-y-4">
          {selected && (
            <Card title={`Verification · ${selected.obj}`} subtitle={selected.module}>
              <div className="space-y-3 mt-1 text-[11px]">
                <div>
                  <div className="text-[10px] uppercase text-slate-400 font-bold mb-1">Verification Status</div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {Object.entries(STATUS_CFG).map(([k, cfg]) => (
                      <button
                        key={k}
                        onClick={() => setObjStatus(selected.obj, k)}
                        className={`py-1.5 rounded-lg border text-[10px] font-bold transition ${selected.status === k ? `${cfg.bg} ${cfg.border} ${cfg.text}` : "border-white/10 text-slate-400 hover:text-white"}`}
                      >
                        {cfg.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-white/5 border border-white/10 space-y-1.5">
                  <div>
                    <div className="text-[10px] uppercase text-accent font-bold">Requirement</div>
                    <div className="text-slate-200">{selected.req}</div>
                  </div>
                  <div className="pt-1 border-t border-white/10">
                    <div className="text-[10px] uppercase text-good font-bold">Acceptance Test</div>
                    <div className="text-slate-200">{selected.test}</div>
                  </div>
                  <div className="pt-1 border-t border-white/10">
                    <div className="text-[10px] uppercase text-warn font-bold">Problem Gap Addressed</div>
                    <div className="text-slate-300">{selected.gap}</div>
                  </div>
                </div>

                <div>
                  <div className="text-[10px] uppercase text-slate-400 font-bold mb-1">Test Evidence / Sign-Off Note (Auto-saved)</div>
                  <textarea
                    rows={3}
                    value={notesMap[selected.obj] || ""}
                    onChange={(e) => setObjNote(selected.obj, e.target.value)}
                    placeholder="Record test run date, Jammu scenario verified, or open caveat..."
                    className="w-full bg-panelLight border border-white/10 rounded-lg p-2 text-[11px] text-white outline-none focus:border-sky-400/60"
                  />
                </div>

                <button
                  onClick={() => navigate(selected.link.path)}
                  className="w-full py-2 rounded-lg bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold hover:bg-sky-500/30 transition"
                >
                  {selected.link.label}
                </button>
              </div>
            </Card>
          )}
        </div>
      </div>

      {/* Appendix B · Interactive Sign-Off Checklist */}
      <Card
        title={`Appendix B · Items to Confirm (${metrics.confirmed}/${metrics.confirmTotal} confirmed)`}
        subtitle="Check off items as stakeholders sign off and edit agreed baseline decisions (auto-saved locally)"
      >
        <div className="mt-2 space-y-2">
          {confirmItems.map((item) => (
            <div
              key={item.id}
              className={`p-2.5 rounded-lg border transition grid sm:grid-cols-12 gap-2 items-center text-[11px] ${
                item.confirmed ? "bg-good/5 border-good/30" : "bg-white/[0.03] border-white/10"
              }`}
            >
              <label className="sm:col-span-5 flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={!!item.confirmed}
                  onChange={(e) => updateConfirm(item.id, { confirmed: e.target.checked })}
                  className="accent-emerald-400 w-3.5 h-3.5 flex-shrink-0"
                />
                <span className={item.confirmed ? "line-through text-slate-400" : "text-white font-semibold"}>
                  {item.label}
                </span>
              </label>

              <input
                value={item.value}
                onChange={(e) => updateConfirm(item.id, { value: e.target.value })}
                className="sm:col-span-5 bg-panelLight border border-white/10 rounded px-2 py-1 text-[11px] text-slate-200"
                placeholder="Agreed value / decision"
              />

              <div className="sm:col-span-2 flex items-center gap-1.5">
                <input
                  value={item.owner}
                  onChange={(e) => updateConfirm(item.id, { owner: e.target.value })}
                  className="w-full bg-panelLight border border-white/10 rounded px-2 py-1 text-[10px] text-accent font-semibold"
                  placeholder="Owner"
                />
                <button
                  onClick={() => removeConfirmItem(item.id)}
                  className="text-slate-500 hover:text-bad px-1"
                  title="Remove item"
                >
                  ✕
                </button>
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={addConfirmItem} className="flex gap-2 mt-3 pt-3 border-t border-white/10 text-xs">
          <input
            value={newItemLabel}
            onChange={(e) => setNewItemLabel(e.target.value)}
            placeholder="Add another item to confirm (e.g., Night DGCA approval workflow)..."
            className="flex-1 bg-panelLight border border-white/10 rounded-lg px-3 py-1.5 text-white"
          />
          <button
            type="submit"
            className="px-3 py-1.5 rounded-lg bg-sky-500/20 border border-sky-400/50 text-sky-200 font-bold hover:bg-sky-500/30"
          >
            + Add Item
          </button>
        </form>
      </Card>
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