import { useEffect, useState } from "react";
import { getPredCheckpoints, getPredErrMatrix } from "./api.js";

// 봉단위 × 예측지평 × 6항목 오차를 한 화면에 (미니 히트맵 6개). 진한 초록 = 오차 작음(정확).
const TF_LABEL = { kline60: "1분", kline300: "5분", kline900: "15분", kline1800: "30분", kline3600: "1시간" };
const PRE = "#fe5000";
const DIMS = [
  { k: "close", label: "종가" }, { k: "open", label: "시가" }, { k: "high", label: "고가" },
  { k: "low", label: "저가" }, { k: "volume", label: "거래량" }, { k: "change", label: "변동" },
];
// 정규화 ON = 상대오차(%), OFF = 절대오차($/거래량 원단위)
const mKey = (dim, norm) => norm ? dim : dim + "_abs";
const sKey = (dim, norm) => norm ? dim + "_std" : dim + "_abs_std";
const fmtErr = (dim, v, norm = true) => v == null ? "—"
  : norm ? (dim === "volume" ? `${(v * 100).toFixed(0)}` : `${(v * 100).toFixed(2)}`)
    : (Math.abs(v) >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1));
const TF_COLORS = { kline60: "#fe5000", kline300: "#2f7fd1", kline900: "#1a9e6b", kline1800: "#a05fb0", kline3600: "#c08457" };

// 항목별 오차 vs 예측지평 라인차트 (선 = 봉단위) — Y축 눈금·격자 + 끝값 라벨
function MiniLine({ dim, label, data, cellMap, selTf, norm }) {
  const W = 360, H = 210, pl = 46, pr = 50, pt = 14, pb = 24;
  const hs = data.horizons;
  const mk = mKey(dim, norm);
  const unit = norm ? "%" : "";
  const vals = data.tfs.flatMap((tf) => hs.map((h) => cellMap[`${tf}_${h}`]?.[mk])).filter((v) => v != null);
  const maxE = Math.max(1e-9, ...vals);
  const x = (h) => pl + ((h - hs[0]) / (hs[hs.length - 1] - hs[0])) * (W - pl - pr);
  const y = (v) => pt + (1 - v / maxE) * (H - pt - pb);
  const lab = (v) => v == null ? "" : `${fmtErr(dim, v, norm)}${unit}`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxE);
  // 끝값(지평8) 라벨 겹침 방지: y 오름차순 정렬 후 최소간격 밀어내기
  const ends = data.tfs.map((tf) => { const v = cellMap[`${tf}_${hs[hs.length - 1]}`]?.[mk]; return v == null ? null : { tf, v, y: y(v) }; })
    .filter(Boolean).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 9) ends[i].y = ends[i - 1].y + 9;
  return (
    <div style={{ border: "1px solid #ececec", borderRadius: 8, padding: "10px 12px", background: "#fff" }}>
      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#1f1f1f", marginBottom: 2 }}>{label} 오차</div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={pl} y1={y(t)} x2={W - pr} y2={y(t)} stroke="#f2f2f2" strokeWidth="1" />
            <text x={pl - 4} y={y(t) + 3} textAnchor="end" fontSize="8" fill="#a8a8a8">{lab(t)}</text>
          </g>
        ))}
        {hs.map((h) => <g key={h}><line x1={x(h)} y1={H - pb} x2={x(h)} y2={H - pb + 3} stroke="#c8c8c8" strokeWidth="1" /><text x={x(h)} y={H - pb + 12} textAnchor="middle" fontSize="8" fill="#a8a8a8">+{h}</text></g>)}
        {data.tfs.map((tf) => {
          const pp = hs.map((h) => { const v = cellMap[`${tf}_${h}`]?.[mk]; return v == null ? null : { h, v }; }).filter(Boolean);
          if (pp.length < 2) return null;
          const d = pp.map((p, i) => `${i ? "L" : "M"}${x(p.h).toFixed(1)} ${y(p.v).toFixed(1)}`).join(" ");
          const on = tf === selTf;
          return (
            <g key={tf} opacity={on ? 1 : 0.55}>
              <path d={d} fill="none" stroke={TF_COLORS[tf]} strokeWidth={on ? 2.6 : 1.3} strokeLinejoin="round" />
              {pp.map((p) => <circle key={p.h} cx={x(p.h)} cy={y(p.v)} r={on ? 2 : 1.2} fill={TF_COLORS[tf]} />)}
            </g>
          );
        })}
        {ends.map((e) => <text key={e.tf} x={W - pr + 4} y={e.y + 3} fontSize="8.5" fill={TF_COLORS[e.tf]} fontWeight={e.tf === selTf ? 700 : 400}>{lab(e.v)}</text>)}
      </svg>
    </div>
  );
}

function MiniHeat({ dim, label, data, cellMap, selTf, norm }) {
  // 색 = OTIFY 오차 크기만: 오차 작을수록 진한 초록(정확)
  const mk = mKey(dim, norm), sk = sKey(dim, norm);
  const unit = norm ? "%" : (dim === "volume" ? "" : "$");
  const vals = data.tfs.flatMap((tf) => data.horizons.map((h) => cellMap[`${tf}_${h}`]?.[mk])).filter((v) => v != null);
  const maxE = Math.max(1e-9, ...vals);
  const bg = (c) => {
    if (!c || c[mk] == null) return "transparent";
    const a = (1 - c[mk] / maxE) * 0.55 + 0.08;   // 오차 작을수록 진함
    return `rgba(38,158,107,${a})`;
  };
  return (
    <div style={{ border: "1px solid #ececec", borderRadius: 8, padding: "10px 12px", background: "#fff" }}>
      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#1f1f1f", marginBottom: 6 }}>{label} 오차 <span style={{ color: "#a8a8a8", fontWeight: 400, fontSize: 10 }}>OTIFY {unit ? `(${unit})` : ""}</span></div>
      <table style={{ borderCollapse: "separate", borderSpacing: 2, fontVariantNumeric: "tabular-nums", width: "100%" }}>
        <thead>
          <tr>
            <th />
            {data.horizons.map((h) => <th key={h} style={{ fontSize: 9.5, color: "#a8a8a8", fontWeight: 400, padding: "0 0 2px" }}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {data.tfs.map((tf) => (
            <tr key={tf}>
              <td style={{ fontSize: 10, color: tf === selTf ? PRE : "#8a8a8a", fontWeight: tf === selTf ? 700 : 400, paddingRight: 4, whiteSpace: "nowrap" }}>{tf === selTf ? "▶ " : ""}{TF_LABEL[tf] || tf}</td>
              {data.horizons.map((h) => {
                const c = cellMap[`${tf}_${h}`];
                return (
                  <td key={h} title={c ? `${TF_LABEL[tf]}봉 · +${h}봉\nOTIFY 오차 ${fmtErr(dim, c[mk], norm)}${unit} (σ ${fmtErr(dim, c[sk], norm)})` : ""}
                    style={{ fontSize: 9.5, textAlign: "center", padding: "3px 1px", borderRadius: 3, background: bg(c), color: "#1f1f1f", outline: tf === selTf ? `1px solid ${PRE}55` : "none" }}>
                    {fmtErr(dim, c && c[mk], norm)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {/* 표준편차 σ — 오차의 일관성(작을수록 안정적). 히트맵 아래에 같은 tf×지평 격자로 */}
      <div style={{ fontSize: 10, color: "#a8a8a8", fontWeight: 600, margin: "8px 0 2px" }}>표준편차 σ <span style={{ fontWeight: 400 }}>(오차 일관성, 작을수록 안정)</span></div>
      <table style={{ borderCollapse: "separate", borderSpacing: 2, fontVariantNumeric: "tabular-nums", width: "100%" }}>
        <tbody>
          {data.tfs.map((tf) => (
            <tr key={tf}>
              <td style={{ fontSize: 10, color: tf === selTf ? PRE : "#c4c4c4", fontWeight: tf === selTf ? 700 : 400, paddingRight: 4, whiteSpace: "nowrap" }}>{TF_LABEL[tf] || tf}</td>
              {data.horizons.map((h) => {
                const c = cellMap[`${tf}_${h}`];
                return (
                  <td key={h} style={{ fontSize: 9, textAlign: "center", padding: "2px 1px", color: tf === selTf ? "#6b6b6b" : "#9a9a9a", background: tf === selTf ? "#fff4ef" : "#fafafa", borderRadius: 3 }}>
                    {fmtErr(dim, c && c[sk], norm)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function MatrixPanel({ tf: selTf = "kline60", norm = false }) {
  const [cps, setCps] = useState([]);
  const [step, setStep] = useState(null);
  const [data, setData] = useState(null);
  const [view, setView] = useState("heat");   // heat | graph
  const [err, setErr] = useState(null);

  useEffect(() => {
    getPredCheckpoints()
      .then((c) => { setCps(c.checkpoints); if (c.checkpoints.length) setStep(c.checkpoints[c.checkpoints.length - 1].step); })
      .catch((e) => setErr(String(e)));
  }, []);
  useEffect(() => {
    if (step == null) return;
    let cancel = false; setData(null);
    getPredErrMatrix(step).then((d) => { if (!cancel) setData(d); }).catch((e) => setErr(String(e)));
    return () => { cancel = true; };
  }, [step]);

  const cellMap = data ? Object.fromEntries(data.cells.map((c) => [`${c.tf}_${c.h}`, c])) : {};
  const sel = { padding: "5px 8px", background: "#fff", color: "#1f1f1f", border: "1px solid #dcdcdc", borderRadius: 6, fontSize: 13 };

  return (
    <div>
      <div style={{ display: "flex", gap: 12, marginBottom: 8, alignItems: "center", flexWrap: "wrap" }}>
        <div>
          <span style={{ fontSize: 12, color: "#6b6b6b", marginRight: 4 }}>학습 정도</span>
          <select style={sel} value={step ?? ""} onChange={(e) => setStep(Number(e.target.value))}>
            {cps.map((c) => <option key={c.step} value={c.step}>{c.progressPct}% 훈련 (step {c.step.toLocaleString()})</option>)}
          </select>
        </div>
        <span style={{ display: "flex", border: "1px solid #dcdcdc", borderRadius: 5, overflow: "hidden" }}>
          {[["heat", "히트맵"], ["graph", "그래프"]].map(([v, l]) => (
            <button key={v} onClick={() => setView(v)} style={{ padding: "4px 11px", fontSize: 12, border: "none", cursor: "pointer", background: view === v ? PRE : "#fff", color: view === v ? "#fff" : "#6b6b6b", fontWeight: view === v ? 700 : 400 }}>{l}</button>
          ))}
        </span>
        <span style={{ fontSize: 12, color: "#8a8a8a" }}>OTIFY 예측 오차 · <b style={{ color: "#1f1f1f" }}>{norm ? "상대오차(%)" : "절대오차($)"}</b> · {view === "heat" ? <span style={{ color: "#1a9e6b" }}>진한 초록 = 오차 작음</span> : "x=예측지평, y=오차"} · <b style={{ color: PRE }}>{TF_LABEL[selTf]}봉</b> 강조</span>
      </div>
      {view === "graph" && data && (
        <div style={{ display: "flex", gap: 14, fontSize: 12, marginBottom: 10, flexWrap: "wrap" }}>
          {data.tfs.map((tf) => <span key={tf} style={{ color: TF_COLORS[tf], fontWeight: tf === selTf ? 700 : 500 }}>━ {TF_LABEL[tf]}{tf === selTf ? " ●" : ""}</span>)}
        </div>
      )}
      {err && <div style={{ color: "#d1242f", marginBottom: 8 }}>오류: {err}</div>}
      {!data && !err && <div style={{ color: "#6b6b6b", padding: "20px 0" }}>계산 중… (첫 로드는 몇 초)</div>}
      {data && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 12 }}>
          {DIMS.map((d) => view === "heat"
            ? <MiniHeat key={d.k} dim={d.k} label={d.label} data={data} cellMap={cellMap} selTf={selTf} norm={norm} />
            : <MiniLine key={d.k} dim={d.k} label={d.label} data={data} cellMap={cellMap} selTf={selTf} norm={norm} />)}
        </div>
      )}
    </div>
  );
}
