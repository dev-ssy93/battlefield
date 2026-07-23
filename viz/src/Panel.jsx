import { useEffect, useMemo, useRef } from "react";
import { createChart } from "lightweight-charts";

// 실측=회색, 예측 세그먼트는 상승/하락 색 (여러 예측이면 색조를 번갈아).
const GREY = { up: "#8b98a5", down: "#5b6570" };
const PRED = [
  { up: "#26a69a", down: "#ef5350" }, // 예측1
  { up: "#58a6ff", down: "#bc4bff" }, // 예측2
];

const fmt = (n) => (n == null ? "—" : Number(n).toFixed(2));

const bucketLabel = (s) =>
  s == null ? "" : s % 86400 === 0 ? `${s / 86400}일` : s % 3600 === 0 ? `${s / 3600}시간` : `${s / 60}분`;

// 여러 세그먼트를 시간축에서 끊기지 않게 이어붙인다. 겹치면 앞 세그먼트 끝 뒤로 시프트.
function stitchAll(segments) {
  // segments: [{ id, label, role, bars }]
  const out = [];
  let cursorEnd = null;
  let step = 60;
  for (const seg of segments) {
    const bars = seg.bars || [];
    if (!bars.length) { out.push({ ...seg, bars: [], startTime: null }); continue; }
    if (bars.length > 1) step = bars[1].time - bars[0].time;
    let shifted = bars;
    if (cursorEnd != null && bars[0].time <= cursorEnd) {
      const sh = cursorEnd - bars[0].time + step;
      shifted = bars.map((c) => ({ ...c, time: c.time + sh }));
    }
    out.push({ ...seg, bars: shifted, startTime: shifted[0].time });
    cursorEnd = shifted[shifted.length - 1].time;
  }
  return out;
}

export default function Panel({ title, segments }) {
  const box = useRef(null);

  const stitched = useMemo(() => stitchAll(segments || []), [segments]);
  const anyData = stitched.some((s) => s.bars.length);

  useEffect(() => {
    if (!box.current || !anyData) return;
    const chart = createChart(box.current, {
      height: 360,
      layout: { background: { color: "#0d1117" }, textColor: "#c9d1d9" },
      grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#30363d" },
      rightPriceScale: { borderColor: "#30363d" },
      crosshair: { mode: 0 },
    });

    const allVol = [];
    let predIdx = 0;
    stitched.forEach((seg, i) => {
      if (!seg.bars.length) return;
      const isActual = seg.role === "actual";
      const c = isActual ? GREY : PRED[predIdx++ % PRED.length];
      const s = chart.addCandlestickSeries({
        upColor: c.up, downColor: c.down,
        borderUpColor: c.up, borderDownColor: c.down,
        wickUpColor: c.up, wickDownColor: c.down,
      });
      s.setData(seg.bars);
      // 경계: 첫 세그먼트가 아니면 시작점에 마커+세로 기준선
      if (i > 0) {
        s.setMarkers([{ time: seg.bars[0].time, position: "aboveBar", color: "#f0b429", shape: "arrowDown", text: seg.label }]);
        s.createPriceLine({ price: seg.bars[0].open, color: "#f0b42955", lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
      }
      allVol.push(...seg.bars.map((b) => ({ time: b.time, value: b.volume, color: (b.close >= b.open ? c.up : c.down) + "70" })));
    });
    if (allVol.length) {
      allVol.sort((a, b) => a.time - b.time);
      const vs = chart.addHistogramSeries({ priceScaleId: "", priceFormat: { type: "volume" } });
      vs.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
      vs.setData(allVol);
    }
    chart.timeScale().fitContent();

    const onResize = () => chart.applyOptions({ width: box.current.clientWidth });
    onResize();
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); };
  }, [stitched, anyData]);

  return (
    <div style={{ marginBottom: 22 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
        <h2 style={{ fontSize: 16, margin: 0 }}>{title}</h2>
        {(segments || []).some((s) => s.capped) && (
          <span style={{ fontSize: 12, color: "#f0b429" }}>
            ⚠ 기간이 길어 {bucketLabel((segments.find((s) => s.capped) || {}).bucketSec)}봉으로 자동 집계됨
            (요청: {bucketLabel((segments.find((s) => s.capped) || {}).bucketReqSec)}봉)
          </span>
        )}
        {(segments || []).map((s) => (
          <span key={s.id} style={{ fontSize: 12, color: s.bars?.length ? (s.role === "actual" ? "#8b98a5" : "#26a69a") : "#f0883e" }}>
            {s.label}{s.bars?.length ? ` (종가 ${fmt(s.stats?.close)})` : " (없음)"}
          </span>
        ))}
      </div>
      {anyData
        ? <div ref={box} style={{ width: "100%", border: "1px solid #30363d", borderRadius: 8 }} />
        : <div style={{ height: 120, display: "flex", alignItems: "center", justifyContent: "center", color: "#6e7681", border: "1px dashed #30363d", borderRadius: 8 }}>데이터 없음</div>}
    </div>
  );
}
