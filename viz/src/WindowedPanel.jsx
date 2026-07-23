import { useCallback, useEffect, useRef, useState } from "react";
import { createChart } from "lightweight-charts";
import { getSeries } from "./api.js";

// 트레이딩뷰식 구간 로딩 패널: 최근 구간만 먼저 그리고, 왼쪽으로 스크롤하면 과거를 추가로 당겨온다.
const GREY = { up: "#8b98a5", down: "#5b6570" };
const LIMIT = 1500;          // 한 번에 당겨오는 봉 개수
const EDGE = 8;              // 왼쪽 끝에서 이만큼 남으면 추가 로드
const INIT_VISIBLE = 300;    // 처음 보여줄 봉 개수(오른쪽 최근)

const bucketLabel = (s) =>
  s == null ? "" : s % 86400 === 0 ? `${s / 86400}일` : s % 3600 === 0 ? `${s / 3600}시간` : `${s / 60}분`;

function mergeBars(older, cur) {
  const m = new Map();
  for (const x of older) m.set(x.time, x);
  for (const x of cur) m.set(x.time, x);
  return [...m.values()].sort((a, b) => a.time - b.time);
}

export default function WindowedPanel({ title, seriesId, meta, bucket }) {
  const box = useRef(null);
  const chartRef = useRef(null), candleRef = useRef(null), volRef = useRef(null);
  const barsRef = useRef([]);
  const st = useRef({ dataStart: null, loading: false, reachedStart: false });
  const [info, setInfo] = useState({ bucketSec: null, count: 0, atStart: false });

  const paint = useCallback(() => {
    const bars = barsRef.current;
    candleRef.current.setData(bars);
    volRef.current.setData(bars.map((b) => ({
      time: b.time, value: b.volume, color: (b.close >= b.open ? GREY.up : GREY.down) + "70",
    })));
  }, []);

  // 차트 1회 생성 (봉 변경 시에도 재사용)
  useEffect(() => {
    const chart = createChart(box.current, {
      height: 380,
      layout: { background: { color: "#0d1117" }, textColor: "#c9d1d9" },
      grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#30363d" },
      rightPriceScale: { borderColor: "#30363d" },
      crosshair: { mode: 0 },
    });
    const candle = chart.addCandlestickSeries({
      upColor: GREY.up, downColor: GREY.down, borderUpColor: GREY.up,
      borderDownColor: GREY.down, wickUpColor: GREY.up, wickDownColor: GREY.down,
    });
    const vol = chart.addHistogramSeries({ priceScaleId: "", priceFormat: { type: "volume" } });
    vol.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    chartRef.current = chart; candleRef.current = candle; volRef.current = vol;
    const onResize = () => chart.applyOptions({ width: box.current.clientWidth });
    onResize();
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); chartRef.current = null; };
  }, []);

  // 왼쪽 스크롤 시 과거 창 추가 로드 → 앞에 이어붙이고 보던 위치 유지
  const loadOlder = useCallback(async () => {
    const s = st.current;
    if (s.loading || s.reachedStart || !barsRef.current.length) return;
    s.loading = true;
    try {
      const ts = chartRef.current.timeScale();
      const keep = ts.getVisibleRange();  // 시간 기준(프리펜드해도 안정)
      const earliest = barsRef.current[0].time;
      const r = await getSeries(seriesId, bucket, { to: earliest - 1, limit: LIMIT });
      const older = r.bars || [];
      barsRef.current = mergeBars(older, barsRef.current);
      if (!older.length || (r.dataStart != null && barsRef.current[0].time <= r.dataStart)) s.reachedStart = true;
      paint();
      if (keep) ts.setVisibleRange(keep);
      setInfo((p) => ({ ...p, count: barsRef.current.length, atStart: s.reachedStart }));
    } catch (e) {
      console.error("loadOlder", e);
    } finally {
      s.loading = false;
    }
  }, [seriesId, bucket, paint]);

  // 봉/시리즈 변경 시: 초기 최근 창 로드 + 스크롤 구독
  useEffect(() => {
    if (!chartRef.current) return;
    let cancelled = false;
    barsRef.current = [];
    st.current = { dataStart: null, loading: false, reachedStart: false };
    const ts = chartRef.current.timeScale();

    (async () => {
      try {
        const r = await getSeries(seriesId, bucket, { limit: LIMIT });
        if (cancelled) return;
        st.current.dataStart = r.dataStart;
        const b = (r.bars || []).slice();
        barsRef.current = b;
        if (b.length && r.dataStart != null && b[0].time <= r.dataStart) st.current.reachedStart = true;
        paint();
        if (b.length) {
          const n = Math.min(b.length, INIT_VISIBLE);  // 최근 n개만 보이게(왼쪽 끝 아님) → 즉시 연쇄로드 방지
          ts.setVisibleRange({ from: b[b.length - n].time, to: b[b.length - 1].time });
        }
        setInfo({ bucketSec: r.bucketSec, count: b.length, atStart: st.current.reachedStart });
      } catch (e) {
        console.error("initial load", e);
      }
    })();

    const handler = (range) => { if (range && range.from < EDGE) loadOlder(); };
    ts.subscribeVisibleLogicalRangeChange(handler);
    return () => { cancelled = true; ts.unsubscribeVisibleLogicalRangeChange(handler); };
  }, [seriesId, bucket, paint, loadOlder]);

  return (
    <div style={{ marginBottom: 22 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
        <h2 style={{ fontSize: 16, margin: 0 }}>{title}</h2>
        <span style={{ fontSize: 12, color: "#8b98a5" }}>
          {meta?.label ?? seriesId} · {bucketLabel(info.bucketSec)}봉 · {info.count.toLocaleString()}개 로드
          {info.atStart ? " · 시작 도달" : " · ← 왼쪽으로 스크롤하면 과거 로드"}
        </span>
      </div>
      <div ref={box} style={{ width: "100%", border: "1px solid #30363d", borderRadius: 8 }} />
    </div>
  );
}
