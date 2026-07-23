// 백엔드(FastAPI)에서 config와 집계된 봉 데이터를 가져온다. parquet/csv/json 파싱은 서버 담당.

export async function getConfig() {
  const r = await fetch("/api/config");
  if (!r.ok) throw new Error(`config ${r.status}`);
  return r.json(); // { series:[{id,label,role,available}], panels:[{id,title,base,prediction}] }
}

// ── 예측(모델 추론 결과) ──
export async function getPredCheckpoints() {
  const r = await fetch("/api/pred/checkpoints");
  if (!r.ok) throw new Error(`checkpoints ${r.status}`);
  return r.json(); // { project, maxStep, checkpoints:[{step,execId,progressPct}] }
}

export async function getPredWindows() {
  const r = await fetch("/api/pred/windows");
  if (!r.ok) throw new Error(`windows ${r.status}`);
  return r.json(); // { windows:[{idx,start,end}] }
}

export async function getPredSeries(step, window, tf = "kline60", horizon = 1) {
  const q = new URLSearchParams({ step, window, tf, horizon });
  const r = await fetch(`/api/pred/series?${q.toString()}`);
  if (!r.ok) throw new Error(`pred ${r.status}`);
  return r.json(); // { step, window, tf, tfSec, horizon, actual:[ohlc], pred:[ohlc] }
}

// 누적 수익 곡선(equity): OTIFY vs LLM vs 보유
export async function getPredEquity(step, tf = "kline60", horizon = 1) {
  const q = new URLSearchParams({ step, tf, horizon });
  const r = await fetch(`/api/pred/equity?${q.toString()}`);
  if (!r.ok) throw new Error(`equity ${r.status}`);
  return r.json(); // { points:[{i,otify,llm,hold}], final:{otify,llm,hold}, steps }
}

// 봉단위 × 예측지평 성능 매트릭스 (누적수익/적중)
export async function getPredMatrix(step) {
  const r = await fetch(`/api/pred/matrix?step=${step}`);
  if (!r.ok) throw new Error(`matrix ${r.status}`);
  return r.json(); // { tfs, horizons, cells:[{tf,h,ret,hit,best,win}] }
}

// 봉단위 × 예측지평 항목별 오차 매트릭스 (OTIFY vs 실측)
export async function getPredErrMatrix(step) {
  const r = await fetch(`/api/pred/errmatrix?step=${step}`);
  if (!r.ok) throw new Error(`errmatrix ${r.status}`);
  return r.json(); // { tfs, horizons, dims, cells:[{tf,h,n,open,high,low,close,volume,change}] }
}

// Claude(세션 예측) vs OTIFY vs 나이브 3자 오차
export async function getPredClaudeMatrix(step) {
  const r = await fetch(`/api/pred/claudematrix?step=${step}`);
  if (!r.ok) throw new Error(`claudematrix ${r.status}`);
  return r.json(); // { tfs, horizons, dims, predictors, dates, cells:[{tf,h, claude_*, otify_*, naive_*}] }
}

// 실측 종가 vs OTIFY 예측 종가 (종가 추종 add-on)
export async function getPredTrack(step, tf = "kline60", horizon = 1) {
  const q = new URLSearchParams({ step, tf, horizon });
  const r = await fetch(`/api/pred/track?${q.toString()}`);
  if (!r.ok) throw new Error(`track ${r.status}`);
  return r.json(); // { points:[{i,win,t,actual,pred}], windows }
}

// 모든 검증창 예측을 한 번에 (창 선택 없이 전부 오버레이)
export async function getPredOverlay(step, tf = "kline60", horizon = 1) {
  const q = new URLSearchParams({ step, tf, horizon });
  const r = await fetch(`/api/pred/overlay?${q.toString()}`);
  if (!r.ok) throw new Error(`pred overlay ${r.status}`);
  return r.json(); // { step, tf, tfSec, horizon, windows, actual:[ohlc], pred:[ohlc] }
}

// opts: { from, to, limit } — 구간(윈도우) 로딩용. 미지정 시 전체 반환(하위호환).
export async function getSeries(id, bucket = "auto", opts = {}) {
  const q = new URLSearchParams({ bucket });
  if (opts.from != null) q.set("from", opts.from);
  if (opts.to != null) q.set("to", opts.to);
  if (opts.limit != null) q.set("limit", opts.limit);
  const r = await fetch(`/api/series/${id}?${q.toString()}`);
  if (!r.ok) throw new Error(`series ${id} ${r.status}`);
  return r.json(); // { available, label, role, bucketSec, bars, start, end, stats, dataStart, dataEnd }
}
