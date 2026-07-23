import { useCallback, useEffect, useRef, useState } from "react";
import { createChart } from "lightweight-charts";
import { getPredCheckpoints, getPredWindows, getPredSeries, getPredEquity, getPredTrack } from "./api.js";

// 팔레트: 실측 캔들 = 연초록(상승)/연분홍(하락), OTIFY = 오렌지. 퀀트 베이스라인 다색.
const UP = "#aadfc0", DOWN = "#f4b3bf", PRE = "#fe5000";
// 전략 메타(그리는 순서 = 뒤→앞, OTIFY 최상단)
const STRATS = [
  { k: "hold", label: "단순보유", color: "#c8c8c8", w: 1.3, dash: "3 4" },
  { k: "ma", label: "이동평균", color: "#a05fb0", w: 1.6, dash: "0" },
  { k: "momentum", label: "모멘텀", color: "#8a94a6", w: 1.6, dash: "0" },
  { k: "reversion", label: "평균회귀", color: "#2f7fd1", w: 1.6, dash: "0" },
  { k: "otify", label: "OTIFY", color: PRE, w: 2.6, dash: "0" },
];
const SMETA = Object.fromEntries(STRATS.map((s) => [s.k, s]));
const TF_LABEL = { kline60: "1분", kline300: "5분", kline900: "15분", kline1800: "30분", kline3600: "1시간" };
const fmtDay = (s) => new Date(s * 1000).toISOString().slice(5, 10).replace("-", "/");
const usd = (n) => n == null ? "—" : "$" + Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 });
const pct = (x) => x == null ? "—" : `${x > 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;

// 종가 추종 — 실제 트레이딩뷰 차트(lightweight-charts). 실측·예측 종가 라인 + 네이티브 줌/크로스헤어
function TrackChart({ step, tf, horizon = 1 }) {
  const box = useRef(null), tip = useRef(null);
  const chartRef = useRef(null), actRef = useRef(null), predRef = useRef(null);
  const mapRef = useRef({ a: new Map(), p: new Map() });

  useEffect(() => {
    const chart = createChart(box.current, {
      height: 250,
      layout: { background: { color: "#ffffff" }, textColor: "#6b6b6b", fontSize: 10 },
      grid: { vertLines: { color: "#f0f0f0" }, horzLines: { color: "#f0f0f0" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#dcdcdc" },
      rightPriceScale: { borderColor: "#dcdcdc" },
      crosshair: { mode: 1 },
    });
    const act = chart.addLineSeries({ color: "#9aa0a6", lineWidth: 1.6, priceLineVisible: false, lastValueVisible: true });
    const pred = chart.addLineSeries({ color: PRE, lineWidth: 1.6, priceLineVisible: false, lastValueVisible: true });
    chartRef.current = chart; actRef.current = act; predRef.current = pred;
    chart.subscribeCrosshairMove((param) => {
      const el = tip.current;
      if (!param.time || !param.point || param.point.x < 0) { el.style.display = "none"; return; }
      const a = mapRef.current.a.get(param.time), p = mapRef.current.p.get(param.time);
      if (a == null && p == null) { el.style.display = "none"; return; }
      const t = new Date(param.time * 1000).toISOString().slice(5, 16).replace("T", " ");
      const n = (v) => v == null ? "—" : "$" + Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 });
      el.innerHTML = `<div style="color:#6b6b6b">${t}</div><div><span style="color:#9aa0a6">실측</span> ${n(a)}</div><div><span style="color:${PRE}">예측</span> ${n(p)}</div>`;
      el.style.display = "block";
      el.style.left = Math.min(param.point.x + 12, box.current.clientWidth - 150) + "px";
      el.style.top = "6px";
    });
    const onResize = () => chart.applyOptions({ width: box.current.clientWidth });
    onResize(); window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); };
  }, []);

  useEffect(() => {
    if (step == null) return;
    let cancel = false;
    getPredTrack(step, tf, horizon).then((d) => {
      if (cancel) return;
      const pts = d.points || [];
      const am = new Map(), pm = new Map();
      const build = (k, m) => {
        const out = [];
        pts.forEach((p, i) => {
          if (i > 0 && pts[i - 1].win !== p.win) out.push({ time: pts[i - 1].t + 60 });   // 구간 사이 끊기
          out.push({ time: p.t, value: p[k] }); m.set(p.t, p[k]);
        });
        return out;
      };
      actRef.current.setData(build("actual", am));
      predRef.current.setData(build("pred", pm));
      mapRef.current = { a: am, p: pm };
      chartRef.current.timeScale().fitContent();
    }).catch(() => {});
    return () => { cancel = true; };
  }, [step, tf, horizon]);

  return (
    <div style={{ position: "relative" }}>
      <div ref={box} style={{ width: "100%" }} />
      <div ref={tip} style={{
        display: "none", position: "absolute", pointerEvents: "none", zIndex: 3, color: "#1f1f1f",
        background: "rgba(255,255,255,0.97)", border: "1px solid #dcdcdc", borderRadius: 6,
        boxShadow: "0 2px 8px rgba(0,0,0,0.08)", padding: "4px 8px", fontSize: 11, lineHeight: 1.5, whiteSpace: "nowrap",
      }} />
    </div>
  );
}

// 곡선 영역 — [누적수익] 다전략 곡선 / [종가] 실측 vs OTIFY 예측 종가 토글
function EquityChart({ eq, step, tf, horizon = 1 }) {
  const wrapRef = useRef(null);
  const [w, setW] = useState(560);
  const [mode, setMode] = useState("equity");
  useEffect(() => {
    const el = wrapRef.current; if (!el) return;
    const ro = new ResizeObserver((es) => setW(es[0].contentRect.width));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const W = Math.max(240, Math.round(w)), H = 250, pl = 10, pr = 14, pt = 16, pb = 20;
  const tabBtn = (v, lab) => (
    <button onClick={() => setMode(v)} style={{
      padding: "2px 9px", fontSize: 11, border: "none", cursor: "pointer",
      background: mode === v ? PRE : "#ffffff", color: mode === v ? "#fff" : "#6b6b6b", fontWeight: mode === v ? 700 : 400,
    }}>{lab}</button>
  );
  return (
    <div style={{ border: "1px solid #ececec", borderRadius: 10, padding: "12px 14px", background: "#ffffff", height: "100%", boxSizing: "border-box" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6, gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, color: "#1f1f1f", fontWeight: 600 }}>{mode === "equity" ? "누적 수익 곡선 · 전략별" : "종가 추종 · 실측 vs 예측"}</span>
        <span style={{ display: "flex", border: "1px solid #dcdcdc", borderRadius: 5, overflow: "hidden" }}>{tabBtn("equity", "누적수익")}{tabBtn("track", "종가")}</span>
      </div>
      <div ref={wrapRef} style={{ width: "100%" }}>
        {mode === "equity" && eq && eq.points && eq.points.length >= 2 && (() => {
          const pts = eq.points, n = pts.length;
          const vals = pts.flatMap((p) => STRATS.map((s) => p[s.k]));
          let lo = Math.min(...vals, 0), hi = Math.max(...vals, 0);
          const pad = (hi - lo) * 0.1 || 0.001; lo -= pad; hi += pad;
          const x = (i) => pl + (i / (n - 1)) * (W - pl - pr);
          const y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
          const path = (k) => pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p[k]).toFixed(1)}`).join(" ");
          const area = `M${x(0).toFixed(1)} ${(H - pb).toFixed(1)} ` + pts.map((p, i) => `L${x(i).toFixed(1)} ${y(p.otify).toFixed(1)}`).join(" ") + ` L${x(n - 1).toFixed(1)} ${(H - pb).toFixed(1)} Z`;
          const zeroY = y(0);
          return (
            <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: "block" }}>
              <defs><linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={PRE} stopOpacity="0.18" /><stop offset="100%" stopColor={PRE} stopOpacity="0" /></linearGradient></defs>
              {zeroY > pt && zeroY < H - pb && <line x1={pl} y1={zeroY} x2={W - pr} y2={zeroY} stroke="#ededed" strokeWidth="1" strokeDasharray="2 3" />}
              <path d={area} fill="url(#eqGrad)" stroke="none" />
              {STRATS.map((s) => <path key={s.k} d={path(s.k)} fill="none" stroke={s.color} strokeWidth={s.w} strokeDasharray={s.dash} strokeLinejoin="round" strokeLinecap="round" />)}
              <circle cx={x(n - 1)} cy={y(pts[n - 1].otify)} r="3.5" fill={PRE} />
            </svg>
          );
        })()}
        {mode === "track" && <TrackChart step={step} tf={tf} horizon={horizon} />}
      </div>
      {mode === "track" && <div style={{ fontSize: 11, color: "#8a8a8a", marginTop: 4 }}><span style={{ color: "#9aa0a6" }}>━</span> 실측 종가 &nbsp; <span style={{ color: PRE }}>━</span> OTIFY 예측 종가 · 구간별(스크롤·줌 가능)</div>}
    </div>
  );
}

// 전략 비교표 — data = {key:{ret,hit}}. 누적수익 내림차순 랭킹, OTIFY 강조.
function StratTable({ title, sub, data, big }) {
  const num = { textAlign: "right", padding: big ? "8px 0" : "6px 4px", fontVariantNumeric: "tabular-nums" };
  const ranked = STRATS.map((s) => ({ ...s, ...(data[s.k] || {}) })).filter((s) => s.ret != null).sort((a, b) => b.ret - a.ret);
  return (
    <div style={{ border: "1px solid #ececec", borderRadius: 8, padding: big ? "14px 16px" : "12px 14px", marginBottom: 12, background: "#ffffff" }}>
      {title && <div style={{ fontSize: big ? 13 : 12, color: "#1f1f1f", fontWeight: 600 }}>{title}</div>}
      {sub && <div style={{ fontSize: 11, color: "#a8a8a8", marginTop: 2 }}>{sub}</div>}
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: big ? 13 : 12, marginTop: 8 }}>
        <thead>
          <tr style={{ fontSize: 11, color: "#6b6b6b" }}>
            <th style={{ textAlign: "left", fontWeight: 400, padding: "0 0 4px" }}>전략</th>
            <th style={{ ...num, fontWeight: 400 }}>누적수익</th>
            <th style={{ ...num, fontWeight: 400 }}>방향적중</th>
          </tr>
        </thead>
        <tbody>
          {ranked.map((s, i) => {
            const isO = s.k === "otify";
            return (
              <tr key={s.k} style={{ borderTop: "1px solid #f0f0f0", background: isO ? "#fff6f1" : "transparent" }}>
                <td style={{ textAlign: "left", padding: big ? "8px 0" : "6px 4px", color: isO ? PRE : "#3a3a3a", fontWeight: isO ? 700 : 400 }}>
                  <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: s.color, marginRight: 6 }} />{s.label}
                </td>
                <td style={{ ...num, color: isO ? PRE : (s.ret >= 0 ? "#1f1f1f" : "#9a9a9a"), fontWeight: isO ? 800 : 500 }}>{pct(s.ret)}</td>
                <td style={{ ...num, color: "#6b6b6b" }}>{s.hit == null ? "—" : `${Math.round(s.hit * 100)}%`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PredChart({ step, win, tf, dateLabel, big, onOpen, onMetrics, horizon = 1, norm = false }) {
  const box = useRef(null), tip = useRef(null);
  const chartRef = useRef(null), candleRef = useRef(null), predRef = useRef(null), pcandRef = useRef(null);
  const dataRef = useRef({ am: new Map(), pm: new Map() });   // 시각→OHLC (툴팁용)
  const [m, setM] = useState(null);
  const [rows, setRows] = useState(null);   // 데이터 테이블용 원본 행
  const [open, setOpen] = useState(false);   // 데이터 영역 on/off
  const [candleMode, setCandleMode] = useState(false);   // 예측: 선 / 캔들

  useEffect(() => {
    const chart = createChart(box.current, {
      height: big ? 440 : 200,
      layout: { background: { color: "#ffffff" }, textColor: "#6b6b6b", fontSize: big ? 11 : 10 },
      grid: { vertLines: { color: "#f0f0f0" }, horzLines: { color: "#f0f0f0" } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#dcdcdc" },
      rightPriceScale: { borderColor: "#dcdcdc" },
      handleScroll: big, handleScale: big,
      crosshair: { mode: 1 },
    });
    const candle = chart.addCandlestickSeries({
      upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN,
    });
    const pred = chart.addLineSeries({ color: PRE, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: true });
    // 예측 캔들(오렌지 외곽선, 속 비움) — 토글 시 표시
    const pcand = chart.addCandlestickSeries({
      upColor: "rgba(0,0,0,0)", downColor: "rgba(0,0,0,0)", borderUpColor: PRE, borderDownColor: PRE,
      wickUpColor: PRE, wickDownColor: PRE, priceLineVisible: false, lastValueVisible: false, visible: false,
    });
    chartRef.current = chart; candleRef.current = candle; predRef.current = pred; pcandRef.current = pcand;

    chart.subscribeCrosshairMove((param) => {
      const el = tip.current;
      if (!param.time || !param.point || param.point.x < 0) { el.style.display = "none"; return; }
      const a = dataRef.current.am.get(param.time), pd = dataRef.current.pm.get(param.time);
      const t = new Date(param.time * 1000).toISOString().slice(5, 16).replace("T", " ");
      const n = (v) => v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 });
      const ohlc = (o) => o ? `O ${n(o.open)}  H ${n(o.high)}  L ${n(o.low)}  C ${n(o.close)}` : "—";
      const chg = (o) => (o && o.open) ? `${o.close >= o.open ? "+" : ""}${((o.close - o.open) / o.open * 100).toFixed(3)}%` : "—";
      const chgColor = (o) => (o && o.close >= o.open) ? "#1a9e6b" : "#d1497a";
      const sub = (o) => `<div style="margin-left:34px;color:#8a8a8a">변동 <span style="color:${chgColor(o)}">${chg(o)}</span> · 거래량 ${n(o && o.volume)}</div>`;
      el.innerHTML = `<div style="color:#6b6b6b;margin-bottom:2px">${t}</div>`
        + `<div><span style="color:#9a9a9a;display:inline-block;width:30px">실측</span> ${ohlc(a)}</div>${sub(a)}`
        + `<div style="margin-top:3px"><span style="color:${PRE};display:inline-block;width:30px">예측</span> ${ohlc(pd)}</div>${sub(pd)}`;
      el.style.display = "block";
      el.style.left = Math.min(param.point.x + 12, box.current.clientWidth - 270) + "px";
      el.style.top = "8px";
    });

    const onResize = () => chart.applyOptions({ width: box.current.clientWidth });
    onResize(); window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); chart.remove(); };
  }, [big]);

  useEffect(() => {
    if (step == null) return;
    let cancel = false;
    getPredSeries(step, win, tf, horizon).then((d) => {
      if (cancel) return;
      // 정규화 모드: 앵커 종가로 나눈 n* 필드 사용(1.0 근처). 기본 모드: 원가격.
      const ohlc = (b) => norm
        ? { time: b.time, open: b.nopen, high: b.nhigh, low: b.nlow, close: b.nclose }
        : { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close };
      const lineVal = (p) => norm ? p.nadj : p.adj;
      candleRef.current.setData(d.actual.filter((a) => !norm || a.nclose != null).map(ohlc));
      predRef.current.setData(d.pred.filter((p) => lineVal(p) != null).map((p) => ({ time: p.time, value: lineVal(p) })));
      pcandRef.current.setData(d.pred.filter((p) => !norm || p.nclose != null).map(ohlc));
      chartRef.current.timeScale().fitContent();
      const mm = { ret: d.ret, hit: d.hit, strats: d.strats };
      setM(mm);
      onMetrics && onMetrics(win, mm);
      // 시각→OHLC 맵(툴팁/표) + 표 행
      const am = new Map(d.actual.map((a) => [a.time, a]));
      const pm = new Map(d.pred.map((p) => [p.time, p]));
      dataRef.current = { am, pm };
      setRows(d.pred.map((p) => ({ time: p.time, a: am.get(p.time), p })));
    }).catch(() => {});
    return () => { cancel = true; };
  }, [step, win, tf, big, horizon, norm]);

  // 선 ↔ 예측캔들 전환
  useEffect(() => {
    if (!predRef.current || !pcandRef.current) return;
    predRef.current.applyOptions({ visible: !candleMode });
    pcandRef.current.applyOptions({ visible: candleMode });
  }, [candleMode]);

  // 축 포맷: 정규화 모드는 앵커 종가=100% 기준 ±% 로 표시
  useEffect(() => {
    const fmt = norm
      ? { type: "price", precision: 4, minMove: 0.0001 }   // 앵커 종가=1 기준 비율(1.0001…)
      : { type: "price", precision: 1, minMove: 0.1 };
    candleRef.current?.applyOptions({ priceFormat: fmt });
    predRef.current?.applyOptions({ priceFormat: fmt });
    pcandRef.current?.applyOptions({ priceFormat: fmt });
  }, [norm]);

  return (
    <div
      onClick={onOpen ? () => onOpen(win) : undefined}
      style={{ border: "1px solid #ececec", borderRadius: 8, padding: 8, background: "#ffffff", cursor: onOpen ? "pointer" : "default" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", fontSize: big ? 14 : 12, marginBottom: 4, gap: 8, flexWrap: "wrap" }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ color: "#1f1f1f", fontWeight: 600 }}>{dateLabel}</span>
          {big && (
            <span style={{ display: "flex", border: "1px solid #dcdcdc", borderRadius: 5, overflow: "hidden" }} onClick={(e) => e.stopPropagation()}>
              {[["선", false], ["예측캔들", true]].map(([lab, v]) => (
                <button key={lab} onClick={() => setCandleMode(v)}
                  style={{ padding: "2px 8px", fontSize: 11, border: "none", cursor: "pointer",
                    background: candleMode === v ? PRE : "#ffffff", color: candleMode === v ? "#fff" : "#6b6b6b", fontWeight: candleMode === v ? 700 : 400 }}>
                  {lab}
                </button>
              ))}
            </span>
          )}
        </span>
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          <span style={{ color: PRE, fontWeight: 700 }}>OTIFY {pct(m?.ret)}</span>
          <span style={{ color: "#9a9a9a", marginLeft: 8 }}>적중 {m?.hit == null ? "—" : `${Math.round(m.hit * 100)}%`}</span>
        </span>
      </div>
      <div style={{ position: "relative" }}>
        <div ref={box} />
        <div ref={tip} style={{
          display: "none", position: "absolute", pointerEvents: "none", zIndex: 3, color: "#1f1f1f",
          background: "rgba(255,255,255,0.97)", border: "1px solid #dcdcdc", borderRadius: 6,
          boxShadow: "0 2px 8px rgba(0,0,0,0.08)", padding: "4px 8px", fontSize: 11, lineHeight: 1.5, whiteSpace: "nowrap",
        }} />
      </div>

      <button
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        style={{ marginTop: 6, padding: "3px 8px", fontSize: 11, color: "#6b6b6b", background: "#fafafa", border: "1px solid #ececec", borderRadius: 5, cursor: "pointer" }}
      >
        데이터 {open ? "▲ 닫기" : `▼ 보기 (${rows ? rows.length : 0})`}
      </button>
      {open && rows && (() => {
        const nf = (v) => v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 });
        const chgTxt = (o) => (o && o.open) ? `${o.close >= o.open ? "+" : ""}${((o.close - o.open) / o.open * 100).toFixed(2)}%` : "—";
        const chgCol = (o) => !o || !o.open ? "#9a9a9a" : (o.close >= o.open ? "#1a9e6b" : "#d1497a");
        const cell = { padding: "4px 7px", textAlign: "right", whiteSpace: "nowrap" };
        const sub = ["O", "H", "L", "C", "변동", "량"];
        const grp = (o, color) => (
          <>
            {["open", "high", "low", "close"].map((k, i) => <td key={k} style={{ ...cell, color, borderLeft: i === 0 ? "1px solid #ececec" : "none" }}>{nf(o && o[k])}</td>)}
            <td style={{ ...cell, color: chgCol(o) }}>{chgTxt(o)}</td>
            <td style={{ ...cell, color: "#8a8a8a" }}>{nf(o && o.volume)}</td>
          </>
        );
        return (
          <div style={{ marginTop: 6, maxHeight: big ? 320 : 200, overflow: "auto", border: "1px solid #ececec", borderRadius: 6 }}>
            <table style={{ borderCollapse: "collapse", fontSize: 11, fontVariantNumeric: "tabular-nums", minWidth: "100%" }}>
              <thead style={{ position: "sticky", top: 0, background: "#f6f6f6" }}>
                <tr style={{ color: "#6b6b6b" }}>
                  <th style={{ ...cell, textAlign: "left" }} rowSpan={2}>시각</th>
                  <th style={{ ...cell, textAlign: "center", color: "#3a3a3a", borderBottom: "1px solid #ececec" }} colSpan={6}>실측</th>
                  <th style={{ ...cell, textAlign: "center", color: PRE, borderBottom: "1px solid #ececec", borderLeft: "1px solid #ececec" }} colSpan={6}>AI 예측</th>
                </tr>
                <tr style={{ color: "#8a8a8a" }}>
                  {sub.map((h, i) => <th key={"a" + i} style={{ ...cell, borderLeft: i === 0 ? "1px solid #ececec" : "none" }}>{h}</th>)}
                  {sub.map((h, i) => <th key={"p" + i} style={{ ...cell, borderLeft: i === 0 ? "1px solid #ececec" : "none" }}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.time} style={{ borderTop: "1px solid #f4f4f4" }}>
                    <td style={{ padding: "4px 7px", color: "#6b6b6b", whiteSpace: "nowrap" }}>{new Date(r.time * 1000).toISOString().slice(5, 16).replace("T", " ")}</td>
                    {grp(r.a, "#1f1f1f")}
                    {grp(r.p, PRE)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })()}
    </div>
  );
}

export default function PredictionPanel({ tf = "kline60", norm = false }) {
  const [cps, setCps] = useState([]);
  const [wins, setWins] = useState([]);
  const [step, setStep] = useState(null);
  const [detail, setDetail] = useState(null);   // null=격자, 숫자=상세 창 idx
  const [metrics, setMetrics] = useState({});    // win idx → { ret, hit, strats }
  const [eq, setEq] = useState(null);            // 전 구간 누적 성과 {points, final}
  const [horizon, setHorizon] = useState(1);     // 예측 지평 (fut_1~8)
  const [err, setErr] = useState(null);

  useEffect(() => {
    Promise.all([getPredCheckpoints(), getPredWindows()])
      .then(([c, w]) => {
        setCps(c.checkpoints); setWins(w.windows);
        if (c.checkpoints.length) setStep(c.checkpoints[c.checkpoints.length - 1].step);
      })
      .catch((e) => setErr(String(e)));
  }, []);

  useEffect(() => { setMetrics({}); }, [step, tf, horizon]);
  const report = useCallback((win, mm) => setMetrics((m) => ({ ...m, [win]: mm })), []);

  useEffect(() => {
    if (step == null) return;
    let cancel = false;
    setEq(null);
    getPredEquity(step, tf, horizon).then((r) => { if (!cancel) setEq(r); }).catch(() => {});
    return () => { cancel = true; };
  }, [step, tf, horizon]);

  const sel = { padding: "5px 8px", background: "#ffffff", color: "#1f1f1f", border: "1px solid #dcdcdc", borderRadius: 6, fontSize: 13 };
  const btn = { ...sel, cursor: "pointer" };
  const detailWin = wins.find((w) => w.idx === detail);
  const dm = detail != null ? metrics[detail] : null;

  return (
    <div style={{ marginBottom: 22 }}>
      <div style={{ display: "flex", gap: 12, marginBottom: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div>
          <span style={{ fontSize: 12, color: "#6b6b6b", marginRight: 4 }}>학습 정도</span>
          <select style={sel} value={step ?? ""} onChange={(e) => setStep(Number(e.target.value))}>
            {cps.map((c) => <option key={c.step} value={c.step}>{c.progressPct}% 훈련 (step {c.step.toLocaleString()})</option>)}
          </select>
        </div>
        <div>
          <span style={{ fontSize: 12, color: "#6b6b6b", marginRight: 4 }}>예측 지평</span>
          <select style={sel} value={horizon} onChange={(e) => setHorizon(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 7, 8].map((h) => <option key={h} value={h}>{h}번째 앞 봉 (+{h * (({ kline60: 1, kline300: 5, kline900: 15, kline1800: 30, kline3600: 60 })[tf] || 1)}분)</option>)}
          </select>
        </div>
        {detail == null ? (
          <span style={{ fontSize: 13, color: "#1f1f1f", fontWeight: 600 }}>{TF_LABEL[tf] ?? tf}봉</span>
        ) : (
          <>
            <button style={btn} onClick={() => setDetail(null)}>← 목록</button>
            <button style={btn} onClick={() => setDetail(wins[(wins.findIndex((w) => w.idx === detail) - 1 + wins.length) % wins.length].idx)}>◀</button>
            <button style={btn} onClick={() => setDetail(wins[(wins.findIndex((w) => w.idx === detail) + 1) % wins.length].idx)}>▶</button>
            <span style={{ fontSize: 13, color: "#9a9a9a" }}>{TF_LABEL[tf] ?? tf}봉 · <b style={{ color: "#1f1f1f" }}>{detailWin && fmtDay(detailWin.start)} 구간</b> · 스크롤/줌 가능</span>
          </>
        )}
      </div>
      {err && <div style={{ color: "#d1242f", marginBottom: 8, fontSize: 13 }}>오류: {err}</div>}

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "stretch", marginBottom: 12 }}>
        <div style={{ flex: "2 1 420px", minWidth: 0 }}>
          <EquityChart eq={eq} step={step} tf={tf} horizon={horizon} />
        </div>
        <div style={{ flex: "1 1 300px", minWidth: 0, display: "flex" }}>
          <div style={{ width: "100%" }}>
            {eq && eq.final && <StratTable big title="전체 검증 구간 누적 성과" sub={`${TF_LABEL[tf] ?? tf}봉 · 동일 채점 알고리즘`} data={eq.final} />}
          </div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 14, fontSize: 12, color: "#6b6b6b", margin: "0 0 12px", alignItems: "center", flexWrap: "wrap" }}>
        {STRATS.slice().reverse().map((s) => (
          <span key={s.k} style={{ color: s.color, fontWeight: s.k === "otify" ? 700 : 500 }}>■ {s.label}</span>
        ))}
        <span style={{ color: "#6b6b6b" }}><span style={{ color: UP }}>■</span><span style={{ color: DOWN }}>■</span> 실측</span>
      </div>

      {detail == null ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(440px, 1fr))", gap: 12 }}>
          {wins.map((w) => (
            <PredChart key={w.idx} step={step} win={w.idx} tf={tf} dateLabel={fmtDay(w.start)} big={false} onOpen={setDetail} onMetrics={report} horizon={horizon} norm={norm} />
          ))}
        </div>
      ) : (
        <>
          {dm && dm.strats && <StratTable title={`${detailWin && fmtDay(detailWin.start)} 구간 성과`} data={dm.strats} />}
          <PredChart key={`d${detail}`} step={step} win={detail} tf={tf} dateLabel={detailWin && fmtDay(detailWin.start)} big={true} onMetrics={report} horizon={horizon} norm={norm} />
        </>
      )}
    </div>
  );
}
