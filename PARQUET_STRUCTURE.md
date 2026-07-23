# TSLA 틱데이터 Parquet 구조 분석

분석 대상: `TSLA.parquet` (2026-06-15 나스닥 TSLA 체결 틱)
분석 기준일: 2026-07-17

원천은 Polygon.io US Stocks SIP `trades_v1` 플랫파일이며, `csv2parquet` 파이프라인이 나스닥(exchange=12) TSLA 체결만 필터링해 생성한 단일 종목·단일 거래일 틱 데이터셋이다.

---

## 1. 파일 개요

| 항목 | 값 |
|---|---|
| 행 수(틱) | 177,402 |
| 컬럼 수 | 13 |
| Row group 수 | 1 |
| 파일 크기 | 3,347,366 bytes (≈3.19 MB) |
| Row group 원본 크기 | 6,883,246 bytes (≈6.56 MB) → 압축비 약 2.06× |
| 압축 코덱 | ZSTD (전 컬럼) |
| Parquet 포맷 버전 | 2.6 |
| 생성 엔진 | parquet-cpp-arrow 25.0.0 |
| 시간 범위(UTC) | 2026-06-15 08:00:00.223 ~ 2026-06-15 23:59:59.065 |

시간 범위 08:00–24:00 UTC는 미 동부시각(ET) 기준 04:00–20:00으로, 프리마켓·정규장·애프터마켓을 모두 포함한 하루 전체다.

---

## 2. 스키마 및 컬럼 의미

| 컬럼 | 물리 타입 | 논리 타입 | 의미 | 고유값 | 예시 |
|---|---|---|---|---|---|
| `ticker` | BYTE_ARRAY | string | 종목 심볼 | 1 | `TSLA` |
| `conditions` | BYTE_ARRAY | string | 체결 조건 코드(쉼표 구분) | 12 | `14,37,41` |
| `correction` | INT64 | int64 | 정정 표시(0=정상) | 1 | `0` |
| `exchange` | INT64 | int64 | 체결 거래소 ID(12=Nasdaq) | 1 | `12` |
| `id` | INT64 | int64 | 체결 ID(파일 내 1..N 재넘버링) | 177,402 | `1` |
| `participant_timestamp` | INT64 | int64(ns) | 거래소(참여자) 타임스탬프 | 114,869 | `1781510400223483451` |
| `price` | DOUBLE | float64 | 체결 가격(USD) | 1,464 | `411.0` |
| `sequence_number` | INT64 | int64 | SIP 시퀀스 번호 | 177,402 | `3074` |
| `sip_timestamp` | INT64 | int64(ns) | SIP 타임스탬프(정렬 키) | 177,402 | `1781510400223530799` |
| `size` | DOUBLE | float64 | 체결 수량(주) | 896 | `20.0` |
| `tape` | INT64 | int64 | 테이프(3=Tape C, Nasdaq) | 1 | `3` |
| `trf_id` | INT64 | int64 | 장외체결시설(TRF) ID(0=해당없음) | 1 | `0` |
| `trf_timestamp` | INT64 | int64(ns) | TRF 타임스탬프(0=없음) | 1 | `0` |

### 타임스탬프

세 개의 나노초 정수 타임스탬프가 있으며 모두 Unix epoch 기준 ns다.

- `sip_timestamp` — SIP가 체결을 수신·기록한 시각. **이 데이터셋의 기본 정렬 키**이며 유일값(177,402개 = 행 수)이다.
- `participant_timestamp` — 거래소가 체결을 발생시킨 시각. `sip_timestamp`보다 항상 앞선다(중앙값 14,427 ns ≈ 14µs, 최대 13.7 ms).
- `trf_timestamp` — 장외(off-exchange) 체결 시각. 이 파일은 전부 나스닥 온-익스체인지라 0이다.

ns → 사람이 읽는 시각 변환: `pandas.to_datetime(col, unit="ns", utc=True)`.

---

## 3. 물리 레이아웃

- **단일 row group**: 177,402행 전체가 하나의 row group에 저장. 부분 스캔·병렬 읽기보다 단일 종목·단일 거래일 통짜 로드에 최적화됨.
- **압축**: 모든 컬럼 ZSTD. 브라우저 파서(hyparquet)는 기본으로 ZSTD를 지원하지 않아 별도 코덱(`hyparquet-compressors`)이 필요하다.
- **인코딩**: 전 컬럼 `PLAIN` + `RLE` + `RLE_DICTIONARY`. `ticker`/`exchange`/`tape` 등 상수 컬럼은 딕셔너리+RLE로 사실상 무비용 저장된다.

### 스키마 KV 메타데이터 — `massive_build`

파일 스키마에 파이프라인 출처(provenance)가 JSON으로 임베드되어 있다:

```json
{
  "built_at": "2026-07-16T12:16:25Z",
  "match": { "exchange": 12, "ticker": "TSLA" },
  "rows_matched": 177402,
  "rows_scanned": 156365033,
  "script_version": "1.0.0",
  "sort_keys": ["sip_timestamp", "sequence_number", "id"],
  "source_bucket": "otify-massive",
  "source_key": "us_stocks_sip/trades_v1/2026/06/2026-06-15.csv.gz",
  "source_size": 3705884788,
  "source_etag": "9af8f29e5e58b89b3111119e69d72ab9-707"
}
```

원본 CSV.gz(약 3.7 GB, 전 종목 1억 5,636만 행)를 스캔해 TSLA·나스닥 체결 177,402행만 추출했음을 알 수 있다(매칭률 약 0.11%). 정렬 키는 `sip_timestamp → sequence_number → id`.

---

## 4. 값 분포·품질

| 컬럼 | 분포 요약 |
|---|---|
| `price` | 407.10 ~ 416.00, 평균 410.53, 고유가격 1,464개(0.01 호가단위) |
| `size` | 1 ~ 3,137,711주, 중앙값 20주, 합계 14,630,116주. 극단 대형 체결(종가 크로스 등)이 롱테일 형성 |
| `sequence_number` | 3,074 ~ 11,321,495, 단조 증가. 값 간격은 전 종목 SIP 스트림 기준이라 불연속(우리 종목만 필터했으므로) |
| `id` | 1 ~ 177,402, 파일 내 재넘버링된 연속 정수 |
| 상수 컬럼 | `ticker=TSLA`, `exchange=12`, `tape=3`, `correction=0`, `trf_id=0`, `trf_timestamp=0` |
| 결측 | 전 컬럼 null 0개 |

### `conditions` 코드 분포 (상위)

| 코드 | 건수 | 의미(Polygon 조건 코드) |
|---|---|---|
| `14,37,41` | 56,432 | 14=Form-T(장외시간), 37/41=처리·정산 관련 |
| `37` | 48,761 | |
| `14,41` | 31,483 | |
| (빈 문자열) | 29,518 | 조건 없음 |
| `14,12,37,41` | 4,869 | 12=파생/기타 |
| `12,37` | 3,695 | |
| `14,12,41` | 1,486 | |
| `12` | 1,154 | |

`conditions`는 **쉼표로 구분된 정수 코드 문자열**이며, 선행 0이 붙을 수 있어 반드시 문자열로 다뤄야 한다(파이프라인 설정에서도 string으로 명시).

---

## 5. 로드 예시

```python
import pyarrow.parquet as pq
import pandas as pd

# 전체 로드
df = pq.read_table("TSLA.parquet").to_pandas()

# 필요한 컬럼만(권장 — 시각화·집계용)
df = pq.read_table("TSLA.parquet", columns=["sip_timestamp", "price", "size"]).to_pandas()
df = df.sort_values("sip_timestamp")
df["t"] = pd.to_datetime(df["sip_timestamp"], unit="ns", utc=True)

# 스키마 KV 메타데이터 읽기
meta = pq.read_schema("TSLA.parquet").metadata
import json; print(json.loads(meta[b"massive_build"]))
```

---

## 6. 파생 파일 참고

동일 파이프라인/실험으로 만든 파생 parquet은 **위 13컬럼 스키마와 100% 동일**하다(타입·컬럼 순서 포함). 날짜만 시프트되고 `id`는 1..N 재넘버링, 상수 컬럼(exchange=12·tape=3 등)도 그대로 유지된다.

| 파일 | 날짜 | 성격 | 종가 |
|---|---|---|---|
| `TSLA.parquet` / `data/TSLA_2026-06-15.parquet` | 6/15 | 실측 | 408.98 |
| `data/TSLA_2026-06-16.parquet` | 6/16 | 생성(예측) | 411.42 |
| `data/TSLA_2026-06-17.parquet` | 6/17 | 생성(예측) | 410.80 |

생성 파일은 기본 압축이 snappy일 수 있어(pyarrow 기본값) ZSTD인 원본과 코덱만 다를 수 있으나, 스키마·타입·구조는 동일하다.
