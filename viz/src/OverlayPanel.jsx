import { useEffect, useMemo, useRef, useState } from "react";
import { createChart } from "lightweight-charts";

// 종가 라인 오버레이: 공통 베이스(회색) + 모델별 예측 라인(컬러). 같은 가격/시간축에서 직접 비교.
const MODEL_COLORS = ["#26a69a", "#f0883e", "#58a6ff", "#bc4bff"];
const BASE_COLOR = "#8b98a5";
const fmt = (n) => (n == null ? "—" : Number(n).toFixed(2));

const closeLine = (bars) => (bars || []).map((b) => ({ time: b.time, value: b.close }));

export default function OverlayPanel({ base, models }) {
  const box = useRef(null);
  const [hover, setHover] = useState(null); // {time, values:{label:price}}

  const series = useMemo(() => {
    const list = [];
    if (base?.bars?.length) list.push({ key: "__base", label: base.label, color: BASE_COLOR, data: closeLine(base.bars) });
    models.forEach((m, i) => {
      if (m.bars?.length) list.push({ key: m.id, label: m.label, color: MODEL_COLORS[i % MODEL_COLORS.length], data: closeLine(m.bars) });
    });
    return list;
  }, [base, models]);

  const anyData = series.length > 0;

  useEffect(() => {
    if (!box.current || !anyData) return;
    const chart = createChart(box.current, {
      height: 440,
      layout: { background: { color: "#0d1117" }, textColor: "#c9d1d9" },
      grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#30363d" },
      rightPriceScale: { borderColor: "#30363d" },
      crosshair: { mode: 1 },
    });

    const handles = {};
    series.forEach((s) => {
      const ls = chart.addLineSeries({ color: s.color, lineWidth: s.key === "__base" ? 1 : 2, title: s.label });
      ls.setData(s.data);
      handles[s.key] = { label: s.label, color: s.color, ls };
    });

    // 예측 시작 경계선(첫 모델 라인의 시작 시각)
    const firstPred = series.find((s) => s.key !== "__base");
    if (firstPred) {
      handles[firstPred.key].ls.createPriceLine({
        price: firstPred.data[0].value, color: "#f0b42955", lineWidth: 1, lineStyle: 2, axisLabelVisible: false,
      });
    }

    // 크로스헤어 → 범례 실시간 값
    chart.subscribeCrosshairMove((param) => {
      if (!param.time) { setHover(null); return; }
      const values = {};
      for (const [k, h] of Object.entries(handles)) {
        const p = param.seriesData.get(h.ls);
        if (p) values[h.label] = p.value;
      }
      setHover({ time: param.time, values });
    });

    chart.timeScale().fitContent();
    const onResize = () => chart.applyOptions({ width: box.current.clientWidth });
    onResize();
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); };
  }, [series, anyData]);

  // 범례: 최신 종가 + 모델 간 Δ
  const latest = useMemo(() => {
    const o = {};
    series.forEach((s) => { o[s.label] = s.data[s.data.length - 1]?.value; });
    return o;
  }, [series]);
  const modelVals = models.map((m) => (m.bars?.length ? m.bars[m.bars.length - 1].close : null)).filter((v) => v != null);
  const delta = modelVals.length >= 2 ? modelVals[0] - modelVals[1] : null;

  return (
    <div>
      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 8, fontSize: 13 }}>
        {series.map((s) => {
          const v = hover?.values?.[s.label] ?? latest[s.label];
          return (
            <span key={s.key} style={{ color: s.color, fontWeight: s.key === "__base" ? 400 : 700 }}>
              ● {s.label} {fmt(v)}
            </span>
          );
        })}
        {delta != null && (
          <span style={{ color: "#c9d1d9" }}>
            Δ(모델 간) {delta >= 0 ? "+" : ""}{fmt(delta)}
          </span>
        )}
      </div>
      {anyData
        ? <div ref={box} style={{ width: "100%", border: "1px solid #30363d", borderRadius: 8 }} />
        : <div style={{ height: 120, display: "flex", alignItems: "center", justifyContent: "center", color: "#6e7681", border: "1px dashed #30363d", borderRadius: 8 }}>데이터 없음</div>}
      <p style={{ color: "#8b949e", fontSize: 12, marginTop: 8 }}>
        회색=실측 베이스 · 컬러 라인=각 모델 예측 종가 · 세로 점선=예측 시작 · 마우스를 올리면 위 범례에 해당 시점 값 표시
      </p>
    </div>
  );
}
