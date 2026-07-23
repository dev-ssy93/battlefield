"""이전 날 parquet -> 다음 날 parquet 생성 (방식 2: LLM 예측 봉 스켈레톤 + 미세구조 보간).

generate_day16.py 를 일반화한 버전. 임의의 참조일/시작가/목표일/봉 스켈레톤을 받는다.

  - 참조 parquet(--ref)의 틱 타이밍/거래량 프로파일을 뼈대로 재사용(날짜만 목표일로 시프트)
  - 가격은 --skeleton(15분봉 종가 경로)을 앵커로 브라운 브릿지 + 참조일 실현변동성으로 채움
  - 시작가(--start-price)에서 이어짐. 스키마는 참조 parquet과 100% 동일.

사용:
  # 16일을 참조 뼈대로, 16일 종가 411.42 에서 이어 17일 생성
  python generate_next_day.py --ref TSLA_2026-06-16.parquet \
      --date 2026-06-17 --start-price 411.42 --skeleton skeletons/day17.json \
      --out data/TSLA_2026-06-17.parquet
"""

import argparse
import json
import os

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

HERE = os.path.dirname(os.path.abspath(__file__))
DAY_NS = 86_400_000_000_000


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", required=True, help="타이밍/거래량 뼈대로 쓸 참조 parquet")
    ap.add_argument("--date", required=True, help="목표 날짜 YYYY-MM-DD (UTC)")
    ap.add_argument("--start-price", type=float, required=True)
    ap.add_argument("--skeleton", required=True, help="15분봉 종가 경로 JSON ({'HH:MM': price})")
    ap.add_argument("--out", required=True)
    ap.add_argument("--seed", type=int, default=None)
    args = ap.parse_args()

    ref_path = args.ref if os.path.isabs(args.ref) else os.path.join(HERE, args.ref)
    skel = json.load(open(args.skeleton if os.path.isabs(args.skeleton) else os.path.join(HERE, args.skeleton)))
    seed = args.seed if args.seed is not None else int(args.date.replace("-", "")) % 100000
    rng = np.random.default_rng(seed)

    src = pq.read_table(ref_path).to_pandas().sort_values("sip_timestamp").reset_index(drop=True)
    n = len(src)

    # 참조일 -> 목표일 날짜 시프트 (참조 날짜의 자정 기준)
    ref_dt = pd.to_datetime(src["sip_timestamp"], unit="ns", utc=True)
    ref_day = ref_dt.dt.floor("D").iloc[0]
    tgt_day = pd.Timestamp(args.date, tz="UTC")
    shift_ns = int((tgt_day - ref_day).value)  # ns

    sip = src["sip_timestamp"].to_numpy() + shift_ns
    part_offset = (src["sip_timestamp"] - src["participant_timestamp"]).to_numpy()
    part = sip - part_offset

    dt = pd.to_datetime(sip, unit="ns", utc=True)
    bkey = pd.Series(dt).dt.floor("15min").dt.strftime("%H:%M").to_numpy()

    # 참조일 봉별 실현변동성
    src_bkey = ref_dt.dt.floor("15min").dt.strftime("%H:%M")
    logp = np.log(src["price"].to_numpy())
    ret_vol = {k: float(np.nanstd(np.diff(logp[(src_bkey == k).to_numpy()])) or 0.0) for k in skel}

    # 가격: 봉별 브라운 브릿지(start->skeleton close) + 노이즈
    price = np.empty(n, dtype=float)
    prev_close = args.start_price
    for k in skel:  # dict 삽입순 = 시간순 가정
        idx = np.where(bkey == k)[0]
        if idx.size == 0:
            continue
        m = idx.size
        trend = np.linspace(prev_close, skel[k], m)
        vol = max(ret_vol.get(k, 0.0), 1e-5)
        steps = rng.normal(0, vol, m).cumsum()
        bridge = steps - np.linspace(0, steps[-1], m)
        p = trend * np.exp(bridge)
        price[idx] = np.round(p, 2)
        prev_close = float(np.round(p[-1], 2))
    # 스켈레톤에 없는 버킷 방어
    price[price == 0] = prev_close

    # size/conditions 봉 내부 셔플
    size = src["size"].to_numpy().copy()
    cond = src["conditions"].to_numpy().copy()
    for k in skel:
        idx = np.where(bkey == k)[0]
        if idx.size:
            perm = rng.permutation(idx)
            size[idx] = size[perm]
            cond[idx] = cond[perm]

    out = pd.DataFrame({
        "ticker": "TSLA", "conditions": cond, "correction": np.int64(0), "exchange": np.int64(12),
        "id": np.arange(1, n + 1, dtype="int64"), "participant_timestamp": part.astype("int64"),
        "price": price.astype("float64"), "sequence_number": src["sequence_number"].to_numpy().astype("int64"),
        "sip_timestamp": sip.astype("int64"), "size": size.astype("float64"),
        "tape": np.int64(3), "trf_id": np.int64(0), "trf_timestamp": np.int64(0),
    })

    out_path = args.out if os.path.isabs(args.out) else os.path.join(HERE, args.out)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    schema = pq.read_schema(ref_path)
    pq.write_table(pa.Table.from_pandas(out, schema=schema, preserve_index=False), out_path)
    print(f"생성 완료: {out_path}")
    print(f"  ticks={n}  날짜={pd.to_datetime(sip.min(),unit='ns',utc=True).date()}  "
          f"가격범위={price.min():.2f}~{price.max():.2f}  종가={price[-1]:.2f}")


if __name__ == "__main__":
    main()
