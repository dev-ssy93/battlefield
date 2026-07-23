"""TSLA 시각화 백엔드 (FastAPI) — 범용 버전.

- 원천 데이터(series)를 datasets.json 으로 등록: parquet / csv / json, 틱 또는 봉 자동 감지.
- 임의 기간 지원(하루 ~ 한 달): 요청 span 에 맞춰 적응형 버킷으로 집계.
- 실측(base)이 없어도 예측(prediction)만으로 렌더 가능.
- panels: 화면에 위아래로 쌓일 차트 구성(각 패널 = 선택적 base + prediction).

실행:
  pip install -r requirements.txt
  uvicorn server:app --reload --port 8000

입력 포맷 규칙(자동 감지):
  틱형:  컬럼에 (sip_timestamp|timestamp|ts)[ns 정수] + price[+size]  또는 (datetime|time)+price
  봉형:  컬럼에 time|datetime + open,high,low,close[,volume]
"""

import functools
import json
import os
import re

import numpy as np
import pandas as pd
import pyarrow.parquet as pq
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

HERE = os.path.dirname(os.path.abspath(__file__))

# backend/.env 에서 S3 키 등 환경변수 로드 (파일 없으면 무시)
try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(HERE, ".env"))
except ImportError:
    pass

CONFIG_PATH = os.environ.get("DATASETS", os.path.join(HERE, "datasets.json"))

with open(CONFIG_PATH, encoding="utf-8") as f:
    CONFIG = json.load(f)
SERIES = {s["id"]: s for s in CONFIG["series"]}
PANELS = CONFIG["panels"]

app = FastAPI(title="TSLA Viz API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

_CACHE: dict[str, pd.DataFrame] = {}  # id -> 1분봉(최소단위) DataFrame

# ---------- S3 ----------
# datasets.json 의 path 에 "s3://bucket/key" 형태를 그대로 쓸 수 있다.
# 인증: 표준 AWS 체인(환경변수 AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_DEFAULT_REGION,
#       ~/.aws/credentials, IAM Role) 자동 사용.
# 옵션 환경변수:
#   S3_ENDPOINT_URL  MinIO/R2 등 호환 스토리지 엔드포인트
#   S3_ANON=1        퍼블릭 버킷 익명 접근

@functools.lru_cache(maxsize=1)
def _s3fs():
    try:
        import s3fs
    except ImportError as e:
        raise RuntimeError(
            "s3:// 경로를 사용하려면 s3fs 가 필요합니다: pip install s3fs"
        ) from e
    kwargs: dict = {}
    endpoint = os.environ.get("S3_ENDPOINT_URL")
    if endpoint:
        kwargs["client_kwargs"] = {"endpoint_url": endpoint}
    return s3fs.S3FileSystem(anon=os.environ.get("S3_ANON") == "1", **kwargs)


# ---------- 입력 정규화 ----------

def _resolve(path: str) -> str:
    return path if path.startswith("s3://") else os.path.normpath(os.path.join(HERE, path))


def _expand(path: str) -> list[str]:
    """glob(``*?[]``) 포함 경로를 실제 파일 목록으로 확장. s3/로컬 모두 지원.
    glob 이 아니면 그대로 1개 반환(존재 여부는 확인 안 함)."""
    globby = any(c in path for c in "*?[")
    if path.startswith("s3://"):
        if not globby:
            return [path]
        keys = _s3fs().glob(path)  # 'bucket/key...' (스킴 없음) 반환
        return sorted(k if k.startswith("s3://") else "s3://" + k for k in keys)
    if not globby:
        return [path]
    import glob as _glob
    return sorted(_glob.glob(path))


def _paths(spec: dict) -> list[str]:
    """spec['path'] 는 문자열 또는 문자열 리스트. 각 항목을 확장해 이어붙인 파일 목록."""
    raw = spec["path"]
    items = raw if isinstance(raw, list) else [raw]
    out: list[str] = []
    for it in items:
        out.extend(_expand(_resolve(it)))
    return out


def _read_one(f, fmt: str) -> pd.DataFrame:
    if fmt == "parquet":
        return pq.read_table(f).to_pandas()
    if fmt == "csv":
        return pd.read_csv(f)
    if fmt == "json":
        return pd.read_json(f)
    raise ValueError(f"unsupported format: {fmt}")


def _read_any(spec: dict) -> pd.DataFrame:
    fmt = spec["format"].lower()
    paths = _paths(spec)
    if not paths:
        raise FileNotFoundError(f"매칭된 파일이 없습니다: {spec['path']}")
    frames = []
    for p in paths:
        if p.startswith("s3://"):
            with _s3fs().open(p, "rb") as f:
                frames.append(_read_one(f, fmt))
        else:
            frames.append(_read_one(p, fmt))
    return pd.concat(frames, ignore_index=True) if len(frames) > 1 else frames[0]


def _epoch_sec(col: pd.Series) -> np.ndarray:
    """정수(s/ms/us/ns) 또는 날짜/문자열 컬럼을 epoch 초 배열로 변환 (pandas 표준 API).

    정수 epoch 는 단위가 제각각(초/밀리/마이크로/나노)이라 최대 절대값 자릿수로
    단위를 자동 감지한다. 현재(~2020s) epoch 초는 약 1.7e9.
    """
    if isinstance(col, pd.DataFrame):  # 중복 컬럼명 방어
        col = col.iloc[:, 0]
    if pd.api.types.is_integer_dtype(col):
        v = col.to_numpy(dtype="int64")
        m = int(np.abs(v).max()) if v.size else 0
        if   m >= 10 ** 17: div = 1_000_000_000   # 나노초
        elif m >= 10 ** 14: div = 1_000_000       # 마이크로초 (예: time_us)
        elif m >= 10 ** 11: div = 1_000           # 밀리초
        else:               div = 1               # 초
        return v // div
    if pd.api.types.is_datetime64_any_dtype(col):
        return (col.to_numpy(dtype="datetime64[ns]").astype("int64") // 1_000_000_000)
    # 문자열 등 → 파싱
    t = pd.to_datetime(col, utc=True, errors="coerce")
    return (t.to_numpy(dtype="datetime64[ns]").astype("int64") // 1_000_000_000)


def _to_min_bars(df: pd.DataFrame) -> pd.DataFrame:
    """틱형/봉형을 자동 감지해 1분봉(time[epoch sec], o,h,l,c,volume)으로 정규화."""
    cols = {c.lower(): c for c in df.columns}
    has = lambda *names: next((cols[n] for n in names if n in cols), None)

    ohlc = all(has(k) for k in ("open", "high", "low", "close"))
    if ohlc:  # 이미 봉형
        tcol = has("time", "time_us", "time_ms", "time_ns", "datetime", "timestamp", "date")
        sec = _epoch_sec(df[tcol])
        vcol = has("volume", "size", "vol")
        out = pd.DataFrame({
            "sec": sec,
            "open": df[has("open")].astype(float).to_numpy(),
            "high": df[has("high")].astype(float).to_numpy(),
            "low": df[has("low")].astype(float).to_numpy(),
            "close": df[has("close")].astype(float).to_numpy(),
            "volume": df[vcol].astype(float).to_numpy() if vcol else 0.0,
        }).dropna()
        out["t"] = (out["sec"] // 60) * 60
        g = out.groupby("t", sort=True)
        return pd.DataFrame({
            "time": g.size().index, "open": g["open"].first(), "high": g["high"].max(),
            "low": g["low"].min(), "close": g["close"].last(), "volume": g["volume"].sum(),
        }).reset_index(drop=True)

    # 틱형
    pcol = has("price", "p")
    if pcol is None:
        raise ValueError("price 컬럼을 찾을 수 없습니다")
    tcol = has("sip_timestamp", "timestamp", "ts", "datetime", "time", "time_us", "time_ms", "time_ns", "date")
    if tcol is None:
        raise ValueError("시간 컬럼을 찾을 수 없습니다")
    sec = _epoch_sec(df[tcol])
    scol = has("size", "volume", "s")
    tmp = pd.DataFrame({
        "t": (sec // 60) * 60,
        "price": df[pcol].astype(float).to_numpy(),
        "size": df[scol].astype(float).to_numpy() if scol else 0.0,
    }).dropna().sort_values("t")
    g = tmp.groupby("t", sort=True)
    return pd.DataFrame({
        "time": g.size().index, "open": g["price"].first(), "high": g["price"].max(),
        "low": g["price"].min(), "close": g["price"].last(), "volume": g["size"].sum(),
    }).reset_index(drop=True)


def _min_bars(sid: str) -> pd.DataFrame:
    if sid in _CACHE:
        return _CACHE[sid]
    df = _to_min_bars(_read_any(SERIES[sid]))
    _CACHE[sid] = df
    return df


def _available(sid: str) -> bool:
    try:
        paths = _paths(SERIES[sid])
    except Exception:
        return False
    if not paths:
        return False
    p0 = paths[0]  # glob 은 이미 존재하는 것만 반환됨. 비글롭 단일 경로는 존재 확인.
    if p0.startswith("s3://"):
        try:
            return _s3fs().exists(p0)
        except Exception:
            return False
    return os.path.exists(p0)


# ---------- 집계/버킷 ----------

# 한 번에 프론트로 보낼 최대 캔들 수. 초과하면 봉을 굵게(coarsen)해 브라우저 과부하 방지.
# (화면 폭상 수만 개 이상은 표시도 안 되고 16MB+ 페이로드로 탭이 죽음)
MAX_BARS = 12000
_BUCKET_LADDER = [60, 300, 900, 1800, 3600, 14400, 43200, 86400, 604800]


def _auto_bucket(span_sec: float) -> int:
    d = span_sec / 86400
    if d <= 1.5: return 60          # 1분
    if d <= 5:   return 300         # 5분
    if d <= 15:  return 900         # 15분
    if d <= 45:  return 3600        # 1시간
    return 86400                    # 1일


def _cap_bucket(span_sec: float, sec: int) -> int:
    """요청 봉이 너무 촘촘해 MAX_BARS 를 넘기면 넘지 않을 때까지 봉을 한 단계씩 키운다."""
    if sec <= 0 or span_sec <= 0:
        return sec
    while span_sec / sec > MAX_BARS:
        nxt = next((x for x in _BUCKET_LADDER if x > sec), None)
        if nxt is None:
            sec *= 2          # 사다리 최상단도 부족하면 2배씩
        else:
            sec = nxt
    return sec


def _rebucket(bars: pd.DataFrame, sec: int) -> list[dict]:
    if bars.empty:
        return []
    b = bars.copy()
    b["g"] = (b["time"] // sec) * sec
    g = b.groupby("g", sort=True)
    out = pd.DataFrame({
        "time": g.size().index, "open": g["open"].first(), "high": g["high"].max(),
        "low": g["low"].min(), "close": g["close"].last(), "volume": g["volume"].sum(),
    })
    return [
        {"time": int(t), "open": float(o), "high": float(h), "low": float(l),
         "close": float(c), "volume": float(v)}
        for t, o, h, l, c, v in zip(out["time"], out["open"], out["high"],
                                    out["low"], out["close"], out["volume"])
    ]


# ---------- 엔드포인트 ----------

@app.get("/api/config")
def get_config():
    series = [{**s, "available": _available(s["id"])} for s in CONFIG["series"]]
    return {"series": series, "panels": PANELS}


@app.get("/api/series/{sid}")
def get_series(
    sid: str,
    bucket: str = Query("auto"),
    frm: int | None = Query(None, alias="from"),  # 창 시작(epoch sec)
    to: int | None = Query(None),                 # 창 끝(epoch sec). 없으면 최신
    limit: int | None = Query(None),              # from 없을 때 to 기준 뒤로 가져올 봉 개수
):
    """트레이딩뷰식 구간 로딩 지원.

    - from/to/limit 미지정: 전체 반환(구 동작, 하위호환).
    - limit 지정: to(없으면 최신) 기준으로 최근 limit 개 봉만.
    - from 지정: [from, to] 구간만.
    항상 dataStart/dataEnd(전체 가용 범위)를 함께 반환해 클라가 스크롤 한계를 안다.
    """
    if sid not in SERIES:
        raise HTTPException(404, f"unknown series: {sid}")
    if not _available(sid):
        return {"id": sid, "available": False, "bars": [], "stats": None}
    bars = _min_bars(sid)
    if not len(bars):
        return {"id": sid, "available": True, "bars": [], "stats": None,
                "dataStart": None, "dataEnd": None}

    full_start, full_end = int(bars["time"].iloc[0]), int(bars["time"].iloc[-1])
    requested = _auto_bucket(full_end - full_start) if bucket == "auto" else int(bucket)

    win_to = full_end if to is None else int(to)
    if frm is not None:
        win_from = int(frm)
    elif limit is not None:
        win_from = win_to - max(1, limit) * requested
    else:
        win_from = full_start  # 구 동작: 전체

    sec = _cap_bucket(win_to - win_from, requested)  # 창이 과도하게 크면 봉 굵게(안전망)
    sub = bars[(bars["time"] >= win_from) & (bars["time"] <= win_to)]
    data = _rebucket(sub, sec)

    resp = {
        "id": sid, "label": SERIES[sid]["label"], "role": SERIES[sid]["role"],
        "available": True, "bucketSec": sec, "bucketReqSec": requested,
        "capped": sec != requested,
        "dataStart": full_start, "dataEnd": full_end,
        "windowFrom": win_from, "windowTo": win_to,
        "bars": data,
    }
    if data:
        resp.update({
            "start": data[0]["time"], "end": data[-1]["time"],
            "stats": {
                "open": data[0]["open"], "close": data[-1]["close"],
                "high": max(d["high"] for d in data), "low": min(d["low"] for d in data),
                "volume": sum(d["volume"] for d in data),
            },
        })
    else:
        resp.update({"start": None, "end": None, "stats": None})
    return resp


# ---------- 예측(모델 추론 결과) ----------
# train/{project}/{exec}/...-{step}-gpu{N}-val-base.parquet 에 예측이 가격 OHLC 로 디코딩돼 있다.
# 각 체크포인트(=글로벌 step)는 고정된 8개 검증창(gpu0~7, ~15일 간격 80분)에서 평가됨.
# 실측은 datasets.json 의 'btc' 시리즈(바이낸스 kline60) 캐시를 재사용해 같은 축에 비교.

PRED_PROJECT = os.environ.get("PRED_PROJECT", "goai-BTCUSD_PERP-20260720-130000")
PRED_TRAIN = f"otify-goai-data/train/{PRED_PROJECT}/"
PRED_ACTUAL_SID = "btc"  # 실측(비교용) 시리즈 id
_TF_SEC = {"kline60": 60, "kline300": 300, "kline900": 900, "kline1800": 1800, "kline3600": 3600}


@functools.lru_cache(maxsize=1)
def _pred_checkpoints():
    """모든 exec 를 훑어 사용 가능한 (globalStep, execId) 목록. step 중복 시 첫 exec 유지."""
    fs = _s3fs()
    found: dict[int, str] = {}
    for ex in fs.ls(PRED_TRAIN):
        exid = ex.rstrip("/").split("/")[-1]
        steps = set()
        for p in fs.ls(ex):
            m = re.search(r"-(\d{8})-gpu\d-val-base\.parquet$", p)
            if m:
                steps.add(int(m.group(1)))
        for s in sorted(steps):
            found.setdefault(s, exid)
    return sorted(found.items())  # [(step, exid), ...]


@functools.lru_cache(maxsize=128)
def _pred_base_shard(step: int, exid: str, gpu: int) -> pd.DataFrame | None:
    """한 체크포인트의 한 검증창(gpu 샤드) val-base 로드: anchor_time + kline60 예측 OHLC 8스텝."""
    fs = _s3fs()
    cands = fs.glob(f"{PRED_TRAIN}{exid}/*-{step:08d}-gpu{gpu}-val-base.parquet")
    if not cands:
        return None
    key = cands[0] if cands[0].startswith("s3://") else "s3://" + cands[0]
    cols = ["anchor_time"]
    for tf in _TF_SEC:
        cols.append(f"{tf}_time_anchor")
        cols.append(f"{tf}_close_anchor")   # 정규화 분모(예측 기준 봉의 종가)
        cols += [f"{tf}_{x}_fut_{k}" for x in ("open", "high", "low", "close", "volume") for k in range(1, 9)]
    with fs.open(key, "rb") as f:
        return pq.read_table(f, columns=cols).to_pandas().sort_values("anchor_time")


@functools.lru_cache(maxsize=1)
def _pred_windows():
    """gpu 샤드별 커버 구간(검증창). 최신 체크포인트 기준(모든 스텝 동일)."""
    cps = _pred_checkpoints()
    if not cps:
        return []
    step, exid = cps[-1]
    wins = []
    for gpu in range(8):
        df = _pred_base_shard(step, exid, gpu)
        if df is None or not len(df):
            continue
        lo, hi = int(df["anchor_time"].min()) // 1000, int(df["anchor_time"].max()) // 1000
        wins.append({"idx": gpu, "start": lo, "end": hi})
    wins.sort(key=lambda w: w["start"])
    return wins


@app.get("/api/pred/checkpoints")
def pred_checkpoints():
    cps = _pred_checkpoints()
    maxs = cps[-1][0] if cps else 0
    return {
        "project": PRED_PROJECT, "maxStep": maxs,
        "checkpoints": [
            {"step": s, "execId": ex, "progressPct": round(100 * s / maxs) if maxs else 0}
            for s, ex in cps
        ],
    }


@app.get("/api/pred/windows")
def pred_windows():
    return {"windows": _pred_windows()}


# ── 다전략 퀀트 비교 ──
# 모든 전략은 '예측 로그수익률'을 만들고 → 동일 채점 알고리즘(편향제거 후 부호로 롱/숏)으로 평가.
STRAT_KEYS = ["otify", "momentum", "reversion", "ma", "hold"]
_SMA_K = 10


def _window_arrays(step, exid, gpu, tf, tfsec, horizon, at2c):
    """한 검증창의 전략용 배열: 각 전략의 예측 로그수익률(rhat) + 실측 로그수익률(ract)."""
    df = _pred_base_shard(step, exid, gpu)
    if df is None or not len(df):
        return None
    sub = df.drop_duplicates(subset=f"{tf}_time_anchor", keep="last")
    ta = sub[f"{tf}_time_anchor"].to_numpy() // 1000
    pt = ta + tfsec * horizon
    pc = sub[f"{tf}_close_fut_{horizon}"].to_numpy()
    now, prev, nxt, sma, pcl, tm = [], [], [], [], [], []
    for t, c in sorted(zip(pt.tolist(), pc.tolist())):
        n, x, pv = at2c.get(t - tfsec), at2c.get(t), at2c.get(t - 2 * tfsec)
        if n is None or x is None or n <= 0 or x <= 0:
            continue
        hist = [h for h in (at2c.get(t - tfsec * (1 + j)) for j in range(_SMA_K)) if h and h > 0]
        now.append(n); prev.append(pv if pv else n); nxt.append(x)
        sma.append(sum(hist) / len(hist) if hist else n); pcl.append(float(c)); tm.append(int(t))
    if not now:
        return None
    now = np.array(now); prev = np.array(prev); nxt = np.array(nxt); sma = np.array(sma); pcl = np.array(pcl)
    ract = np.log(nxt) - np.log(now)
    lastret = np.log(now) - np.log(prev)
    rhat = {
        "otify": np.log(pcl) - np.log(now),      # 모델 예측 다음 종가
        "momentum": lastret,                      # 직전 수익률 지속
        "reversion": -lastret,                    # 직전 수익률 되돌림
        "ma": np.log(now) - np.log(sma),          # 이동평균 대비 위치
    }
    return {"tm": tm, "ract": ract, "rhat": rhat, "now": now}


def _score_all(rhat: dict, ract) -> dict:
    """전략별 (누적 로그수익, 방향 적중률). 편향제거 후 부호 × 실측수익."""
    out = {}
    for k, rh in rhat.items():
        s = np.sign(rh - rh.mean())
        out[k] = {"ret": float((s * ract).sum()), "hit": float((s == np.sign(ract)).mean())}
    out["hold"] = {"ret": float(ract.sum()), "hit": float((ract > 0).mean())}   # 단순보유=항상 롱
    return out


_NORM_KEYS = ("open", "high", "low", "close", "volume")

def _norm_into(bar: dict, denom):
    """앵커 종가(denom)로 OHLCV·adj를 나눠 n* 필드 추가 → 프론트 [정규화] 모드에서 ~1.0로 겹쳐 봄.
    거래량도 종가로 나눔(단위는 안 맞지만 상대크기 지표로 사용). denom 없으면 정규화 안 함."""
    if not denom or denom <= 0:
        return bar
    for k in _NORM_KEYS:
        v = bar.get(k)
        if v is not None:
            bar["n" + k] = v / denom
    if bar.get("adj") is not None:
        bar["nadj"] = bar["adj"] / denom
    return bar


@app.get("/api/pred/series")
def pred_series(step: int, window: int = Query(0), tf: str = Query("kline60"), horizon: int = Query(1)):
    """선택 체크포인트/검증창/타임프레임의 예측 캔들 + 같은 해상도 실측 캔들.

    tf 는 봉 단위(kline60=1분 … kline3600=1시간). 예측 봉 시각 = {tf}_time_anchor + tf초*horizon.
    5분봉 이상은 여러 1분 앵커가 같은 봉을 공유하므로 dedupe(최신 컨텍스트 유지).
    """
    if tf not in _TF_SEC:
        raise HTTPException(400, f"unknown tf: {tf}")
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    horizon = max(1, min(8, horizon))
    df = _pred_base_shard(step, ex, window)
    if df is None or not len(df):
        raise HTTPException(404, f"no shard step {step} window {window}")

    tfsec = _TF_SEC[tf]
    sub = df.drop_duplicates(subset=f"{tf}_time_anchor", keep="last")   # tf 봉 단위로 축약
    ta = sub[f"{tf}_time_anchor"].to_numpy() // 1000
    pred_time = ta + tfsec * horizon
    po = sub[f"{tf}_open_fut_{horizon}"].to_numpy()
    ph = sub[f"{tf}_high_fut_{horizon}"].to_numpy()
    pl = sub[f"{tf}_low_fut_{horizon}"].to_numpy()
    pc = sub[f"{tf}_close_fut_{horizon}"].to_numpy()
    pv = sub[f"{tf}_volume_fut_{horizon}"].to_numpy()
    pca = sub[f"{tf}_close_anchor"].to_numpy()   # 예측 기준 봉 종가(정규화 분모)
    pred = sorted(
        ({"time": int(t), "open": float(o), "high": float(h), "low": float(l), "close": float(c),
          "volume": float(v), "aclose": float(ca)}
         for t, o, h, l, c, v, ca in zip(pred_time, po, ph, pl, pc, pv, pca)),
        key=lambda x: x["time"],
    )

    # 같은 구간·해상도 실측(바이낸스) — btc 1분 캐시를 tf 초로 재집계
    w0, w1 = int(ta.min()), int(pred_time.max())
    actual = []
    ret = hit = bh = mae = None
    at2c = {}
    if _available(PRED_ACTUAL_SID):
        bars = _min_bars(PRED_ACTUAL_SID)
        win = bars[(bars["time"] >= w0) & (bars["time"] <= w1)]
        actual = _rebucket(win, tfsec)
        # 로그수익률 + 편향보정 방향 전략.
        # 모델은 로그수익률로 학습됐고 예측에 체계적 편향(드리프트)이 있어, 가격 레벨 비교는 왜곡됨.
        # → 예측 로그수익률에서 구간 평균(편향)을 빼고 부호로 롱/숏, 실측 로그수익률로 손익.
        at2c = dict(zip(bars["time"].to_numpy().tolist(), bars["close"].to_numpy().tolist()))
        rows = []  # (time, now, pred_logret, actual_logret)
        for p in pred:
            now, nxt = at2c.get(p["time"] - tfsec), at2c.get(p["time"])
            if now is None or nxt is None or now <= 0 or nxt <= 0:
                continue
            rows.append((p["time"], now, np.log(p["close"]) - np.log(now), np.log(nxt) - np.log(now)))
        if rows:
            pr = np.array([r[2] for r in rows])           # 예측 로그수익률
            ac = np.array([r[3] for r in rows])           # 실측 로그수익률
            bias = float(pr.mean())                       # 체계적 편향(평균 드리프트)
            sig = np.sign(pr - bias)                      # 편향 제거 후 방향
            ret = float((sig * ac).sum())                 # 전략 누적 로그수익률
            hit = float((sig == np.sign(ac)).mean())      # 편향보정 방향 적중률
            bh = float(ac.sum())                          # 단순보유 로그수익률
            # 화면용 예측선: 편향 제거 + 진폭을 실측 스케일로 보정(방향 유지).
            # 지표는 방향(부호)만 쓰므로, 예측의 과대 진폭을 캔들 스케일에 맞춰야 지표와 시각이 일치.
            prstd = float(np.std(pr - bias)) or 1e-9
            scale = min(1.0, float(np.std(ac)) / prstd)
            adj = {t: float(now * np.exp((plr - bias) * scale)) for t, now, plr, _ in rows}
            for p in pred:
                if p["time"] in adj:
                    p["adj"] = adj[p["time"]]
            mae = float(np.mean([abs(v - at2c[t]) for t, v in adj.items()]))

    # ── LLM(세션 베이스라인) 예측 ──
    # API 없이 세션에서 생성. 도메인 학습 없는 범용 LLM이 실제로 하는 방식(직전 추세 연장)을 규칙화:
    # 다음봉 = 현재 + 0.5*(현재-직전) [댐핑 모멘텀]. goai 가 이 베이스라인을 이기는지 비교용.
    llm, llm_ret = [], {"ret": None, "hit": None, "mae": None}
    if actual:
        lp, la, le = [], [], []
        for p in pred:
            now = at2c.get(p["time"] - tfsec)
            prev = at2c.get(p["time"] - 2 * tfsec)
            nxt = at2c.get(p["time"])
            if now is None or nxt is None or now <= 0 or nxt <= 0:
                continue
            guess = now + 0.5 * (now - prev) if prev is not None else now
            llm.append({"time": p["time"], "value": float(guess)})
            lp.append(np.log(guess) - np.log(now))
            la.append(np.log(nxt) - np.log(now))
            le.append(abs(guess - nxt))
        if lp:
            lp, la = np.array(lp), np.array(la)
            lsig = np.sign(lp - lp.mean())
            llm_ret = {"ret": float((lsig * la).sum()), "hit": float((lsig == np.sign(la)).mean()), "mae": float(np.mean(le))}

    # 다전략 지표(이 창): 모멘텀/평균회귀/이동평균/단순보유 vs OTIFY
    strats = {}
    if actual:
        wa = _window_arrays(step, ex, window, tf, tfsec, horizon, at2c)
        if wa:
            strats = _score_all(wa["rhat"], wa["ract"])

    # 정규화 필드: 예측·실측 모두 '앵커 종가'(예측 기준 봉 종가)로 나눠 ~1.0. 분모는 예측/실측 동일하게 실측 앵커 종가 우선.
    tfh = tfsec * horizon
    for p in pred:
        _norm_into(p, at2c.get(p["time"] - tfh) or p.get("aclose"))
    for a in actual:
        _norm_into(a, at2c.get(a["time"] - tfh))

    return {
        "step": step, "execId": ex, "window": window, "tf": tf, "tfSec": tfsec, "horizon": horizon,
        "normalized": True, "actual": actual, "pred": pred, "windowStart": w0, "windowEnd": w1,
        "ret": ret, "hit": hit, "buyHold": bh, "mae": mae, "strats": strats,
        "llm": llm, "llmRet": llm_ret["ret"], "llmHit": llm_ret["hit"], "llmMae": llm_ret["mae"],
    }


@app.get("/api/pred/overlay")
def pred_overlay(step: int, tf: str = Query("kline60"), horizon: int = Query(1)):
    """한 체크포인트의 '모든' 검증창 예측을 한 번에 반환(창 선택 없이 전부 오버레이)."""
    if tf not in _TF_SEC:
        raise HTTPException(400, f"unknown tf: {tf}")
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    horizon = max(1, min(8, horizon))
    tfsec = _TF_SEC[tf]
    bars = _min_bars(PRED_ACTUAL_SID) if _available(PRED_ACTUAL_SID) else None

    # 선택 tf의 예측(fut=horizon)을 각 앵커마다 뽑아 시각순으로 나열. 창(=검증구간)별로 처리.
    # 실측도 같은 tf 해상도로 같은 구간만 반환 → 예측과 1:1 정렬.
    pred, actual = [], []
    for w in _pred_windows():
        df = _pred_base_shard(step, ex, w["idx"])
        if df is None or not len(df):
            continue
        sub = df.drop_duplicates(subset=f"{tf}_time_anchor", keep="last")
        ta = sub[f"{tf}_time_anchor"].to_numpy() // 1000
        pt = ta + tfsec * horizon
        o = sub[f"{tf}_open_fut_{horizon}"].to_numpy()
        h = sub[f"{tf}_high_fut_{horizon}"].to_numpy()
        lo = sub[f"{tf}_low_fut_{horizon}"].to_numpy()
        c = sub[f"{tf}_close_fut_{horizon}"].to_numpy()
        vv = sub[f"{tf}_volume_fut_{horizon}"].to_numpy()
        ca = sub[f"{tf}_close_anchor"].to_numpy()
        for t, oo, hh, ll, cc, vo, ac in zip(pt, o, h, lo, c, vv, ca):
            pred.append({"time": int(t), "open": float(oo), "high": float(hh), "low": float(ll),
                         "close": float(cc), "volume": float(vo), "aclose": float(ac)})
        if bars is not None:
            win = bars[(bars["time"] >= int(ta.min())) & (bars["time"] <= int(pt.max()))]
            actual.extend(_rebucket(win, tfsec))

    pred.sort(key=lambda x: x["time"])
    actual.sort(key=lambda x: x["time"])

    # 정규화 필드(앵커 종가 기준) + 종가 MAE
    tfh = tfsec * horizon
    at2close = dict(zip(bars["time"].to_numpy().tolist(), bars["close"].to_numpy().tolist())) if bars is not None else {}
    for p in pred:
        _norm_into(p, at2close.get(p["time"] - tfh) or p.get("aclose"))
    for a in actual:
        _norm_into(a, at2close.get(a["time"] - tfh))
    mae = None
    if at2close and pred:
        errs = [abs(p["close"] - at2close[p["time"]]) for p in pred if p["time"] in at2close]
        mae = float(np.mean(errs)) if errs else None

    return {"step": step, "execId": ex, "tf": tf, "tfSec": tfsec, "horizon": horizon,
            "windows": len(_pred_windows()), "pred": pred, "actual": actual, "mae": mae}


@app.get("/api/pred/equity")
def pred_equity(step: int, tf: str = Query("kline60"), horizon: int = Query(1)):
    """전 검증구간 누적 수익 곡선 — OTIFY vs 퀀트 베이스라인들(모멘텀·평균회귀·이동평균)·단순보유.

    모든 전략을 동일 채점 알고리즘(편향제거 후 부호 × 실측수익)으로 스텝마다 누적.
    """
    if tf not in _TF_SEC:
        raise HTTPException(400, f"unknown tf: {tf}")
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    horizon = max(1, min(8, horizon))
    tfsec = _TF_SEC[tf]
    if not _available(PRED_ACTUAL_SID):
        return {"points": [], "final": None}
    bars = _min_bars(PRED_ACTUAL_SID)
    at2c = dict(zip(bars["time"].to_numpy().tolist(), bars["close"].to_numpy().tolist()))

    cum = {k: 0.0 for k in STRAT_KEYS}
    hits = {k: 0 for k in STRAT_KEYS}
    pts = [{"i": 0, **{k: 0.0 for k in STRAT_KEYS}}]
    i = 0
    for w in _pred_windows():
        wa = _window_arrays(step, ex, w["idx"], tf, tfsec, horizon, at2c)
        if wa is None:
            continue
        ract = wa["ract"]
        sig = {k: np.sign(rh - rh.mean()) for k, rh in wa["rhat"].items()}
        sig["hold"] = np.ones(len(ract))
        for j in range(len(ract)):
            i += 1
            for k in STRAT_KEYS:
                g = float(sig[k][j] * ract[j])
                cum[k] += g
                if np.sign(sig[k][j]) == np.sign(ract[j]):
                    hits[k] += 1
            pts.append({"i": i, **{k: cum[k] for k in STRAT_KEYS}})
    final = {k: {"ret": cum[k], "hit": (hits[k] / i if i else None)} for k in STRAT_KEYS}
    return {"points": pts, "final": final, "strats": STRAT_KEYS, "steps": i}


@app.get("/api/pred/track")
def pred_track(step: int, tf: str = Query("kline60"), horizon: int = Query(1)):
    """전 검증구간의 실측 종가 vs OTIFY 예측 종가(원본). 구간별 세그먼트(win)로 표시."""
    if tf not in _TF_SEC:
        raise HTTPException(400, f"unknown tf: {tf}")
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    horizon = max(1, min(8, horizon))
    tfsec = _TF_SEC[tf]
    if not _available(PRED_ACTUAL_SID):
        return {"points": []}
    bars = _min_bars(PRED_ACTUAL_SID)
    at2c = dict(zip(bars["time"].to_numpy().tolist(), bars["close"].to_numpy().tolist()))

    pts = []
    i = 0
    for wi, w in enumerate(_pred_windows()):
        df = _pred_base_shard(step, ex, w["idx"])
        if df is None or not len(df):
            continue
        sub = df.drop_duplicates(subset=f"{tf}_time_anchor", keep="last")
        ta = sub[f"{tf}_time_anchor"].to_numpy() // 1000
        pt = ta + tfsec * horizon
        pc = sub[f"{tf}_close_fut_{horizon}"].to_numpy()
        for t, c in sorted(zip(pt.tolist(), pc.tolist())):
            a = at2c.get(int(t))
            if a is None:
                continue
            i += 1
            pts.append({"i": i, "win": wi, "t": int(t), "actual": float(a), "pred": float(c)})
    return {"points": pts, "windows": len(_pred_windows())}


@app.get("/api/pred/matrix")
def pred_matrix(step: int):
    """봉단위 × 예측지평(1~8) 성능 매트릭스: 각 칸 = OTIFY 누적수익·적중률 + 최고 베이스라인."""
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    if not _available(PRED_ACTUAL_SID):
        return {"cells": []}
    bars = _min_bars(PRED_ACTUAL_SID)
    at2c = dict(zip(bars["time"].to_numpy().tolist(), bars["close"].to_numpy().tolist()))
    wins = _pred_windows()
    base_keys = ("momentum", "reversion", "ma", "hold")

    cells = []
    for tf, tfsec in _TF_SEC.items():
        for h in range(1, 9):
            cum = {k: 0.0 for k in STRAT_KEYS}
            ohit = 0
            n = 0
            for w in wins:
                wa = _window_arrays(step, ex, w["idx"], tf, tfsec, h, at2c)
                if wa is None:
                    continue
                ract = wa["ract"]
                sig = {k: np.sign(rh - rh.mean()) for k, rh in wa["rhat"].items()}
                sig["hold"] = np.ones(len(ract))
                for k in STRAT_KEYS:
                    cum[k] += float((sig[k] * ract).sum())
                ohit += int((sig["otify"] == np.sign(ract)).sum())
                n += len(ract)
            best = max(cum[k] for k in base_keys)
            cells.append({
                "tf": tf, "h": h, "n": n,
                "ret": cum["otify"], "hit": (ohit / n if n else None),
                "best": best, "win": cum["otify"] > best,
            })
    return {"tfs": list(_TF_SEC.keys()), "horizons": list(range(1, 9)), "cells": cells}


@functools.lru_cache(maxsize=8)
def _actual_tf_bars(tfsec: int):
    """실측 1분봉을 tf초 봉으로 재집계 → 시각→(o,h,l,c,v) 딕셔너리(캐시)."""
    bars = _min_bars(PRED_ACTUAL_SID)
    b = bars.copy()
    b["g"] = (b["time"] // tfsec) * tfsec
    g = b.groupby("g", sort=True)
    agg = pd.DataFrame({"o": g["open"].first(), "h": g["high"].max(), "l": g["low"].min(),
                        "c": g["close"].last(), "v": g["volume"].sum()})
    return {int(t): (float(o), float(h), float(l), float(c), float(v))
            for t, o, h, l, c, v in zip(agg.index, agg["o"], agg["h"], agg["l"], agg["c"], agg["v"])}


ERR_DIMS = ["open", "high", "low", "close", "volume", "change"]


@app.get("/api/pred/errmatrix")
def pred_errmatrix(step: int):
    """봉단위 × 예측지평 항목별 오차(OTIFY 예측 vs 실측). 가격/거래량=평균 절대 %오차, 변동=절대 pp오차."""
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    if not _available(PRED_ACTUAL_SID):
        return {"cells": []}
    wins = _pred_windows()
    cells = []
    for tf, tfsec in _TF_SEC.items():
        at2bar = _actual_tf_bars(tfsec)
        for h in range(1, 9):
            acc = {d: [] for d in ERR_DIMS}          # OTIFY 상대오차(%)
            acca = {d: [] for d in ERR_DIMS}         # OTIFY 절대오차($/거래량)
            accb = {d: [] for d in ERR_DIMS}         # 베이스라인(직전봉 반복) 오차
            for w in wins:
                df = _pred_base_shard(step, ex, w["idx"])
                if df is None or not len(df):
                    continue
                sub = df.drop_duplicates(subset=f"{tf}_time_anchor", keep="last")
                ta = sub[f"{tf}_time_anchor"].to_numpy() // 1000
                pt = (ta + tfsec * h).tolist()
                po = sub[f"{tf}_open_fut_{h}"].to_numpy()
                ph = sub[f"{tf}_high_fut_{h}"].to_numpy()
                pl = sub[f"{tf}_low_fut_{h}"].to_numpy()
                pc = sub[f"{tf}_close_fut_{h}"].to_numpy()
                pv = sub[f"{tf}_volume_fut_{h}"].to_numpy()
                for j, t in enumerate(pt):
                    a = at2bar.get(int(t))              # 실측 미래 봉
                    ab = at2bar.get(int(t) - tfsec * h)  # 앵커(직전) 봉 = 베이스라인 예측
                    if a is None:
                        continue
                    ao, ah, al, ac, av = a
                    if ao <= 0 or ah <= 0 or al <= 0 or ac <= 0:
                        continue
                    acc["open"].append(abs(po[j] - ao) / ao)
                    acc["high"].append(abs(ph[j] - ah) / ah)
                    acc["low"].append(abs(pl[j] - al) / al)
                    acc["close"].append(abs(pc[j] - ac) / ac)
                    acc["volume"].append(abs(pv[j] - av) / max(av, 1e-9))
                    acc["change"].append(abs((pc[j] - po[j]) / po[j] - (ac - ao) / ao))
                    # 절대오차: 가격은 $, 거래량은 원단위, 변동은 봉내 가격이동 차($)
                    acca["open"].append(abs(po[j] - ao))
                    acca["high"].append(abs(ph[j] - ah))
                    acca["low"].append(abs(pl[j] - al))
                    acca["close"].append(abs(pc[j] - ac))
                    acca["volume"].append(abs(pv[j] - av))
                    acca["change"].append(abs((pc[j] - po[j]) - (ac - ao)))
                    if ab is not None and ab[0] > 0 and ab[3] > 0:
                        bo, bh, bl, bc, bv = ab
                        accb["open"].append(abs(bo - ao) / ao)
                        accb["high"].append(abs(bh - ah) / ah)
                        accb["low"].append(abs(bl - al) / al)
                        accb["close"].append(abs(bc - ac) / ac)
                        accb["volume"].append(abs(bv - av) / max(av, 1e-9))
                        accb["change"].append(abs((bc - bo) / bo - (ac - ao) / ao))
            cell = {"tf": tf, "h": h, "n": len(acc["close"])}
            for d in ERR_DIMS:
                cell[d] = float(np.mean(acc[d])) if acc[d] else None
                cell[d + "_std"] = float(np.std(acc[d])) if acc[d] else None   # 상대오차 표준편차
                cell[d + "_abs"] = float(np.mean(acca[d])) if acca[d] else None       # 절대오차($/거래량)
                cell[d + "_abs_std"] = float(np.std(acca[d])) if acca[d] else None
                cell["b_" + d] = float(np.mean(accb[d])) if accb[d] else None
            cells.append(cell)
    return {"tfs": list(_TF_SEC.keys()), "horizons": list(range(1, 9)), "dims": ERR_DIMS, "cells": cells}


def _dim_errs(pred, a):
    po, ph, pl, pc, pv = pred
    ao, ah, al, ac, av = a
    return {"open": abs(po - ao) / ao, "high": abs(ph - ah) / ah, "low": abs(pl - al) / al,
            "close": abs(pc - ac) / ac, "volume": abs(pv - av) / max(av, 1e-9),
            "change": abs((pc - po) / po - (ac - ao) / ao)}


@app.get("/api/pred/claudematrix")
def pred_claudematrix(step: int):
    """claude_pred.json(세션 예측)을 읽어 봉단위×지평×항목별 오차를 Claude/OTIFY/나이브 3자로 구조화."""
    base = {"tfs": list(_TF_SEC.keys()), "horizons": list(range(1, 9)), "dims": ERR_DIMS, "predictors": ["claude", "otify", "naive"]}
    p = os.path.join(HERE, "claude_pred.json")
    if not os.path.exists(p) or not _available(PRED_ACTUAL_SID):
        return {**base, "cells": [], "dates": []}
    with open(p, encoding="utf-8") as f:
        cj = json.load(f)
    ex = dict(_pred_checkpoints()).get(step)
    if ex is None:
        raise HTTPException(404, f"no checkpoint step {step}")
    start2gpu = {w["start"]: w["idx"] for w in _pred_windows()}

    acc = {}
    used = []
    for date, dd in cj.get("dates", {}).items():
        anchor = dd["anchor"]
        gpu = start2gpu.get(anchor)
        if gpu is None:
            continue
        df = _pred_base_shard(step, ex, gpu)
        if df is None:
            continue
        rows = df[df["kline60_time_anchor"] // 1000 == anchor]
        if not len(rows):
            continue
        orow = rows.iloc[0]
        used.append(date)
        for tf, tfsec in _TF_SEC.items():
            atb = _actual_tf_bars(tfsec)
            nb = atb.get(anchor - tfsec)
            for h in range(1, 9):
                a = atb.get(anchor + h * tfsec)
                if a is None:
                    continue
                cp = dd[tf][h - 1]
                cpred = (cp["open"], cp["high"], cp["low"], cp["close"], cp["volume"])
                opred = tuple(float(orow[f"{tf}_{x}_fut_{h}"]) for x in ("open", "high", "low", "close", "volume"))
                d = acc.setdefault((tf, h), {m: {k: [] for k in ERR_DIMS} for m in ("claude", "otify", "naive")})
                for name, pred in (("claude", cpred), ("otify", opred), ("naive", nb)):
                    if pred is None:
                        continue
                    e = _dim_errs(pred, a)
                    for k in ERR_DIMS:
                        d[name][k].append(e[k])

    cells = []
    for (tf, h), d in acc.items():
        cell = {"tf": tf, "h": h}
        for m in ("claude", "otify", "naive"):
            for k in ERR_DIMS:
                arr = d[m][k]
                cell[f"{m}_{k}"] = float(np.mean(arr)) if arr else None
        cells.append(cell)
    return {**base, "cells": cells, "dates": used}


@app.get("/api/health")
def health():
    return {"ok": True, "series": {s: _available(s) for s in SERIES}}
