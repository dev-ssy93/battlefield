import { useEffect, useMemo, useState } from "react";
import { getConfig, getSeries } from "./api.js";
import Panel from "./Panel.jsx";
import WindowedPanel from "./WindowedPanel.jsx";
import OverlayPanel from "./OverlayPanel.jsx";
import PredictionPanel from "./PredictionPanel.jsx";
import MatrixPanel from "./MatrixPanel.jsx";

const BUCKETS = [
  { label: "자동", v: "auto" },
  { label: "1분", v: "60" },
  { label: "5분", v: "300" },
  { label: "15분", v: "900" },
  { label: "30분", v: "1800" },
  { label: "1시간", v: "3600" },
  { label: "1일", v: "86400" },
];

// 예측 오버레이에서 봉 단위 → 모델 타임프레임 매핑 (자동/1일은 예측이 없어 1분으로)
const BUCKET_TF = { "60": "kline60", "300": "kline300", "900": "kline900", "1800": "kline1800", "3600": "kline3600" };

export default function App() {
  const [config, setConfig] = useState(null);
  const [seriesData, setSeriesData] = useState({});
  const [bucket, setBucket] = useState("60"); // 예측 오버레이 기본 = 1분봉
  const [view, setView] = useState("overlay");
  const [norm, setNorm] = useState(false);    // 전역 정규화(예측: 앵커종가=1 / 매트릭스: 절대$↔상대%)
  const [err, setErr] = useState(null);

  useEffect(() => {
    getConfig().then(setConfig).catch((e) => setErr(String(e)));
  }, []);

  // 예측 오버레이는 봉 단위가 타임프레임이라 auto/1일이면 1분으로 스냅
  useEffect(() => {
    if (view === "overlay" && !BUCKET_TF[bucket]) setBucket("60");
  }, [view, bucket]);

  const neededIds = useMemo(() => {
    if (!config) return [];
    const ids = new Set();
    config.panels.forEach((p) => (p.segments || []).forEach((id) => ids.add(id)));
    return [...ids];
  }, [config]);

  useEffect(() => {
    if (!neededIds.length) return;
    const meta = Object.fromEntries(config.series.map((s) => [s.id, s]));
    const avail = new Set(config.series.filter((s) => s.available).map((s) => s.id));
    Promise.all(
      neededIds.map(async (id) => {
        const base = { id, label: meta[id]?.label ?? id, role: meta[id]?.role ?? "prediction" };
        if (!avail.has(id)) return [id, { ...base, available: false, bars: [] }];
        const r = await getSeries(id, bucket);
        return [id, { ...base, ...r }];
      })
    ).then((pairs) => setSeriesData(Object.fromEntries(pairs))).catch((e) => setErr(String(e)));
  }, [neededIds, bucket, config]);

  // 오버레이용: 공통 베이스(실측) + 패널별 예측 라인(예측 세그먼트들을 시간순 결합)
  const overlay = useMemo(() => {
    if (!config) return { base: null, models: [] };
    const meta = Object.fromEntries(config.series.map((s) => [s.id, s]));
    let base = null;
    const models = [];
    for (const p of config.panels) {
      const segs = (p.segments || []).map((id) => seriesData[id]).filter(Boolean);
      const actual = segs.find((s) => meta[s.id]?.role === "actual" && s.bars?.length);
      if (actual && !base) base = actual;
      const predBars = segs
        .filter((s) => meta[s.id]?.role !== "actual")
        .flatMap((s) => s.bars || [])
        .sort((a, b) => a.time - b.time);
      models.push({ id: p.id, label: p.title, bars: predBars });
    }
    return { base, models };
  }, [config, seriesData]);

  const btn = (active) => ({
    padding: "6px 14px", borderRadius: 6, cursor: "pointer", fontSize: 13,
    border: `1px solid ${active ? "#fe5000" : "#e2e2e2"}`, background: active ? "#fe5000" : "#ffffff",
    color: active ? "#fff" : "#3a3a3a", fontWeight: active ? 700 : 500,
  });

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", background: "#ffffff", color: "#0a0a0a", minHeight: "100vh", padding: 28 }}>
      <div style={{ fontSize: 11, letterSpacing: 2.5, color: "#fe5000", fontWeight: 700, marginBottom: 10 }}>OTIFY LARGE PREDICTIVE MODEL</div>
      <h1 style={{ fontSize: 30, margin: "0 0 20px", fontWeight: 800, letterSpacing: -0.6 }}>범용 LLM을 넘어서는 예측<span style={{ color: "#fe5000" }}>.</span></h1>

      {err && <div style={{ color: "#d1242f", marginBottom: 12 }}>오류: {err} (백엔드 8000 실행 중인지 확인)</div>}
      {!config && !err && <div style={{ color: "#6b6b6b" }}>설정 로딩 중…</div>}

      {config && (
        <>
          <div style={{ display: "flex", gap: 8, marginBottom: 16, alignItems: "center", flexWrap: "wrap" }}>
            <button style={btn(view !== "matrix")} onClick={() => setView("pred")}>예측 비교</button>
            <button style={btn(view === "matrix")} onClick={() => setView("matrix")}>성능 매트릭스</button>
            <span style={{ width: 10 }} />
            <span style={{ fontSize: 13, color: "#8b949e" }}>봉 단위</span>
            {BUCKETS.filter((b) => BUCKET_TF[b.v]).map((b) => (
              <button key={b.v} style={btn(bucket === b.v)} onClick={() => setBucket(b.v)}>{b.label}</button>
            ))}
            <span style={{ width: 10 }} />
            <span style={{ fontSize: 13, color: "#8b949e" }}>표시</span>
            <button style={btn(!norm)} onClick={() => setNorm(false)} title={view === "matrix" ? "절대오차($)" : "실제 가격($)"}>기본</button>
            <button style={btn(norm)} onClick={() => setNorm(true)} title={view === "matrix" ? "상대오차(%)" : "앵커 종가=1 비율"}>정규화</button>
          </div>

          {view === "matrix"
            ? <MatrixPanel tf={BUCKET_TF[bucket] ?? "kline60"} norm={norm} />
            : <PredictionPanel tf={BUCKET_TF[bucket] ?? "kline60"} norm={norm} />}
        </>
      )}
    </div>
  );
}
