"""15일 TSLA.parquet -> 16일 TSLA.parquet 생성 (방식 2: LLM 예측 봉 스켈레톤 + 미세구조 보간).

전략
  1) 15일의 실제 틱 타이밍/거래량 프로파일을 '뼈대'로 재사용 (틱 클러스터링·개장폭발·종가경매를
     그대로 보존, 날짜만 +1일 시프트) → 16일도 정확히 177,402틱, 동일 시간대 분포.
  2) 가격은 전량 재생성: 아래 LLM_BAR_CLOSE(내가 15일 흐름을 보고 예측한 16일 15분봉 종가 경로)를
     앵커로, 각 봉 내부는 브라운 브릿지 + 15일 해당 봉 실현변동성 스케일 노이즈로 채움. 0.01 반올림.
  3) size/conditions 는 15일 값을 봉 내부에서 셔플(가격과 탈상관). 나머지 컬럼은 상수/재넘버링.
  4) 스키마(13컬럼·타입)는 15일과 100% 동일하게 저장.

시작가: 15일 애프터마켓 종가 408.98에서 이어짐.

사용법
  python generate_day16.py                       # 로컬 TSLA_2026-06-16.parquet 생성
  python generate_day16.py --out s3://bucket/key  # (자격증명 있을 때) S3 업로드
  python generate_day16.py --src s3://.../15.parquet --out s3://.../16.parquet
"""

import argparse
import os

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

HERE = os.path.dirname(os.path.abspath(__file__))
DAY_NS = 86_400_000_000_000  # 하루(ns) — 6/15 -> 6/16 시프트

# --- LLM 예측: 16일 15분봉 종가 경로 (UTC). 08:00~23:45, 15일과 동일한 64개 버킷 ---
# 15일 종가 408.98에서 출발하는, 완만한 강세 시나리오(개장 갭업 후 눌림·오후 회복).
# 값은 앵커일 뿐이고 봉 내부 변동성은 15일 실측치로 채워짐.
LLM_BAR_CLOSE = {
    # 프리마켓: 얕은 상승 드리프트
    "08:00": 409.15, "08:15": 409.30, "08:30": 409.25, "08:45": 409.45,
    "09:00": 409.60, "09:15": 409.50, "09:30": 409.70, "09:45": 409.85,
    "10:00": 409.75, "10:15": 409.95, "10:30": 410.10, "10:45": 410.00,
    "11:00": 410.30, "11:15": 410.20, "11:30": 410.45, "11:45": 410.35,
    "12:00": 410.60, "12:15": 410.50, "12:30": 410.75, "12:45": 410.90,
    "13:00": 410.80, "13:15": 411.05,
    # 정규장 개장(13:30 UTC): 갭업·고변동, 고점 시도
    "13:30": 412.40, "13:45": 411.90, "14:00": 412.30, "14:15": 411.70,
    "14:30": 411.20, "14:45": 411.60, "15:00": 410.90, "15:15": 411.40,
    "15:30": 411.10, "15:45": 410.70, "16:00": 411.30, "16:15": 411.80,
    "16:30": 411.40, "16:45": 411.00, "17:00": 411.50, "17:15": 411.20,
    "17:30": 411.90, "17:45": 412.20, "18:00": 411.80, "18:15": 412.10,
    "18:30": 412.40, "18:45": 412.20, "19:00": 412.50, "19:15": 412.30,
    "19:30": 412.10, "19:45": 412.35,
    # 정규장 마감(20:00 UTC) 이후 애프터마켓: 소폭 눌림·수렴
    "20:00": 412.20, "20:15": 412.00, "20:30": 411.85, "20:45": 411.90,
    "21:00": 411.80, "21:15": 411.75, "21:30": 411.70, "21:45": 411.60,
    "22:00": 411.50, "22:15": 411.55, "22:30": 411.45, "22:45": 411.50,
    "23:00": 411.40, "23:15": 411.45, "23:30": 411.38, "23:45": 411.42,
}
START_PRICE = 408.98  # 15일 종가에서 이어서


def read_parquet(path: str) -> pd.DataFrame:
    if path.startswith("s3://"):
        import s3fs  # noqa
        return pq.read_table(path).to_pandas()
    return pq.read_table(path).to_pandas()


def write_parquet(table: pa.Table, path: str) -> None:
    if path.startswith("s3://"):
        import pyarrow.fs as fs
        bucket_key = path[5:]
        s3 = fs.S3FileSystem()
        with s3.open_output_stream(bucket_key) as f:
            pq.write_table(table, f)
    else:
        pq.write_table(table, path)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=os.path.join(HERE, "TSLA.parquet"))
    ap.add_argument("--out", default=os.path.join(HERE, "TSLA_2026-06-16.parquet"))
    ap.add_argument("--seed", type=int, default=616)
    args = ap.parse_args()
    rng = np.random.default_rng(args.seed)

    src = read_parquet(args.src)
    src = src.sort_values("sip_timestamp").reset_index(drop=True)
    n = len(src)

    # 1) 타이밍 뼈대: 날짜 +1일 시프트 (시간대 분포·클러스터링 보존)
    sip = src["sip_timestamp"].to_numpy() + DAY_NS
    part_offset = (src["sip_timestamp"] - src["participant_timestamp"]).to_numpy()
    part = sip - part_offset

    dt = pd.to_datetime(sip, unit="ns", utc=True)
    bucket = pd.Series(dt).dt.floor("15min")

    # 15일 봉별 실현변동성(로그수익률 std) — 봉 내부 노이즈 스케일로 사용
    src_dt = pd.to_datetime(src["sip_timestamp"], unit="ns", utc=True)
    src_bkey = src_dt.dt.floor("15min").dt.strftime("%H:%M")
    logp = np.log(src["price"].to_numpy())
    ret_vol = {k: float(np.nanstd(np.diff(logp[(src_bkey == k).to_numpy()])) or 0.0)
               for k in LLM_BAR_CLOSE}

    # 2) 가격 재생성: 봉별 브라운 브릿지(open->예측close) + 노이즈, 0.01 반올림
    bkey = pd.Series(dt).dt.floor("15min").dt.strftime("%H:%M").to_numpy()
    price = np.empty(n, dtype=float)
    prev_close = START_PRICE
    for k in LLM_BAR_CLOSE:  # 시간순
        idx = np.where(bkey == k)[0]
        if idx.size == 0:
            continue
        target = LLM_BAR_CLOSE[k]
        m = idx.size
        # 선형 추세 + 브라운 브릿지 노이즈
        trend = np.linspace(prev_close, target, m)
        vol = max(ret_vol.get(k, 0.0), 1e-5)
        steps = rng.normal(0, vol, m).cumsum()
        bridge = steps - np.linspace(0, steps[-1], m)  # 양끝 0으로 고정
        p = trend * np.exp(bridge)
        price[idx] = np.round(p, 2)
        prev_close = float(np.round(p[-1], 2))

    # 3) size / conditions: 봉 내부 셔플(가격과 탈상관)
    size = src["size"].to_numpy().copy()
    cond = src["conditions"].to_numpy().copy()
    for k in LLM_BAR_CLOSE:
        idx = np.where(bkey == k)[0]
        if idx.size:
            perm = rng.permutation(idx)
            size[idx] = size[perm]
            cond[idx] = cond[perm]

    # 4) 조립 — 15일과 동일 스키마/타입
    out = pd.DataFrame({
        "ticker": "TSLA",
        "conditions": cond,
        "correction": np.int64(0),
        "exchange": np.int64(12),
        "id": np.arange(1, n + 1, dtype="int64"),
        "participant_timestamp": part.astype("int64"),
        "price": price.astype("float64"),
        "sequence_number": src["sequence_number"].to_numpy().astype("int64"),
        "sip_timestamp": sip.astype("int64"),
        "size": size.astype("float64"),
        "tape": np.int64(3),
        "trf_id": np.int64(0),
        "trf_timestamp": np.int64(0),
    })

    schema = pq.read_schema(args.src) if not args.src.startswith("s3://") else None
    table = pa.Table.from_pandas(out, schema=schema, preserve_index=False)
    write_parquet(table, args.out)

    print(f"생성 완료: {args.out}")
    print(f"  ticks={n}  가격범위={price.min():.2f}~{price.max():.2f}  종가={price[-1]:.2f}")


if __name__ == "__main__":
    main()
