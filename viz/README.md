# TSLA 예측 비교 시각화 (Python 백엔드 + React)

두 예측을 **위아래 2단 차트**로 비교한다. 각 패널은 (선택적) 실측 베이스 뒤에 예측을 **연속 타임라인으로 이어서** 렌더하고, 경계에 색 구분 + "예측 시작" 마커를 둔다.

- 위: 우리 모델 예측 (CSV/JSON)
- 아래: Claude 생성 예측 (parquet)

Python(FastAPI)이 parquet/CSV/JSON을 읽어 집계 → React는 가벼운 JSON만 받아 그린다.

## 실행 (터미널 2개)

```bash
# 1) 백엔드
cd viz/backend
pip install -r requirements.txt
uvicorn server:app --reload --port 8000

# 2) 프론트 (/api → 8000 프록시)
cd viz
npm install
npm run dev        # http://localhost:5173
```

## 데이터 등록 — `backend/datasets.json`

특정 날짜/파일에 하드코딩하지 않는다. `series`에 원천을, `panels`에 화면 구성을 등록한다.

```jsonc
{
  "series": [
    { "id": "actual",      "label": "실측",           "path": "../../TSLA.parquet",           "format": "parquet", "role": "actual" },
    { "id": "claude_pred", "label": "Claude 생성 예측", "path": "../../TSLA_2026-06-16.parquet", "format": "parquet", "role": "prediction" },
    { "id": "model_pred",  "label": "우리 모델 예측",   "path": "../../model_pred.csv",          "format": "csv",     "role": "prediction" }
  ],
  "panels": [
    { "id": "model",  "title": "우리 모델 예측",   "base": "actual", "prediction": "model_pred" },
    { "id": "claude", "title": "Claude 생성 예측", "base": "actual", "prediction": "claude_pred" }
  ]
}
```

- `path`는 `backend/` 기준 상대경로 (프로젝트 루트 파일이면 `../../`). `s3://...`도 가능 (pyarrow, `s3fs` 설치 시).
- `base`는 **선택** — 실측이 없으면 생략하면 예측만 렌더된다.
- 파일이 없으면 해당 패널은 "예측 데이터 없음"으로 표시(에러 아님).

## 입력 포맷 (자동 감지)

우리 모델 출력은 CSV/JSON 어느 쪽이든 아래 두 형태면 그대로 읽는다:

- **틱형**: `(sip_timestamp|timestamp|ts)` [ns 정수] 또는 `(datetime|time)` + `price` [+ `size`]
- **봉형**: `(time|datetime)` + `open,high,low,close` [+ `volume`]

`model_pred.csv`는 봉형 예시가 들어 있다 — 실제 모델 출력으로 교체하면 된다.

## 임의 기간 (하루 ~ 한 달)

봉 단위 버튼에서 자동/1분/5분/15분/1시간/1일 선택. "자동"은 데이터 span에 맞춰 버킷을 고른다
(≤1.5일→1분, ≤5일→5분, ≤15일→15분, ≤45일→1시간, 그 이상→1일). 6월 한 달치를 넣어도 동작한다.

## 구조

```
viz/
  backend/server.py       # FastAPI: 정규화+집계 (/api/config, /api/series/{id})
  backend/datasets.json   # series/panels 등록
  backend/requirements.txt
  src/api.js              # 백엔드 fetch
  src/App.jsx             # config 기반 2단 패널
  src/Panel.jsx           # 실측+예측 연속 캔들/거래량, 경계 마커
  vite.config.js          # /api 프록시
```
