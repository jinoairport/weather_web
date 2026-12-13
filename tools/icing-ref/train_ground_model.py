# -*- coding: utf-8 -*-
"""
[AI 지면온도 예측모형] 학습·검증·모델 내보내기.

입력: tools/data/stn296/{연도}.json (collect_stn296.py로 수집한 북부산 296 ASOS 시간자료).
대상: 판단일 00~08시 각 시각의 북부산 지면온도(TS)와 그 구간 최저값.
입력 변수는 "운영 때 단기예보로 얻을 수 있는 값"만 쓴다(미래 관측값 누설 금지) — 즉 TRAIN 때도
그 시각의 TA/HM/WS/CA_TOT/강수만 쓰고, 그 시각 이후의 어떤 값도 피처로 넣지 않는다.
sklearn/xgboost/pandas가 설치돼 있지 않아(회사망 PC) numpy + 순수 파이썬으로만 구현했다
(선형회귀는 numpy.linalg.lstsq, 트리는 직접 구현한 얕은 회귀트리).

사용: python train_ground_model.py
출력: 콘솔에 비교표, data/ai-model/ground_temp_v1.json
"""
import json
import math
import os
import sys
from datetime import datetime, timedelta

import numpy as np

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from icing_rules import sunrise, CONFIG as ICING_CONFIG  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(HERE, "..", "data", "stn296")
OUT_PATH = os.path.join(HERE, "..", "..", "data", "ai-model", "ground_temp_v1.json")
MODEL_VERSION = "ground_temp_v1"

# ===================================================================== 자료 적재
def load_stn296():
    data = {}
    for fn in sorted(os.listdir(DATA_DIR)):
        if not fn.endswith(".json"):
            continue
        with open(os.path.join(DATA_DIR, fn), encoding="utf-8") as f:
            d = json.load(f)
        for tm, row in d.get("hours", {}).items():
            y, mo, da, hh = int(tm[:4]), int(tm[4:6]), int(tm[6:8]), int(tm[8:10])
            data[datetime(y, mo, da, hh)] = row
    return data


def sky_class(ca_tot):
    """기상청 하늘상태 코드(맑음1/구름많음3/흐림4)로 맞춤 — 지시된 경계(0~5/6~8/9~10)."""
    if ca_tot is None:
        return None
    if ca_tot <= 5:
        return 1
    if ca_tot <= 8:
        return 3
    return 4


def season_of(d):
    sy = d.year if d.month >= 11 else d.year - 1
    return f"{sy}-{(sy + 1) % 100:02d}"


FULL_SEASONS = ["2023-24", "2024-25", "2025-26"]  # 11~3월이 전부 있는, 공정한 테스트 폴드


# ===================================================================== 샘플 생성
def build_samples(data):
    """(날짜, 시각) 하나당 샘플 하나 — 판단일 00~08시만. 미래 관측값 누설 없음:
       같은 시각의 TA/HM/WS/하늘/강수와, 그 시각 '이전' 정보(전날 낮 최고기온, 직전 12시간
       강수 시간 수)만 피처로 쓴다. 전날 18시 실측 지면온도는 별도 변형 모델에서만 쓴다."""
    samples = []
    for dt, row in data.items():
        if not (0 <= dt.hour <= 8):
            continue
        ta, td, hm, ws, ca = row.get("TA"), row.get("TD"), row.get("HM"), row.get("WS"), row.get("CA_TOT")
        ts = row.get("TS")
        if ta is None or ts is None:
            continue
        sky = sky_class(ca)
        # 강수 여부 — RN이 None인 건 "그 시간 강수 없음"(결측 아님, kma_sfctm3 관례: 안 쓴 칸)
        rn = row.get("RN")
        precip_now = 1.0 if (rn is not None and rn > 0) else 0.0

        d = dt.date()
        prevday_noon = datetime.combine(d - timedelta(days=1), datetime.min.time()) + timedelta(hours=12)
        prevday_tmax = None
        vals = [data[prevday_noon + timedelta(hours=k)].get("TA")
                for k in range(0, 7) if (prevday_noon + timedelta(hours=k)) in data]
        vals = [v for v in vals if v is not None]
        if vals:
            prevday_tmax = max(vals)

        rain_hours_12h = 0
        for k in range(1, 13):
            prev = dt - timedelta(hours=k)
            r = data.get(prev)
            if r is not None:
                rv = r.get("RN")
                if rv is not None and rv > 0:
                    rain_hours_12h += 1

        sr = sunrise(d, ICING_CONFIG["lat"], ICING_CONFIG["lon"])
        hours_to_sunrise = (sr - dt).total_seconds() / 3600.0

        prev_evening = dt.replace(hour=18) - timedelta(days=1) if dt.hour <= 8 else None
        prev_evening_ts = None
        if prev_evening is not None:
            r = data.get(prev_evening)
            if r is not None:
                prev_evening_ts = r.get("TS")

        if sky is None or ws is None or prevday_tmax is None:
            continue  # 피처 결측이면 학습에서 제외(지점·결측 처리 원칙과 동일)

        samples.append({
            "dt": dt, "season": season_of(d), "hour": dt.hour,
            "TA": ta, "TD": td if td is not None else ta - 5.0, "HM": hm if hm is not None else 70.0,
            "WS": ws, "sky": sky, "precip": precip_now,
            "prevday_tmax": prevday_tmax, "rain_hours_12h": rain_hours_12h,
            "hours_to_sunrise": hours_to_sunrise,
            "prev_evening_ts": prev_evening_ts,
            "TS": ts,
        })
    return samples


# ===================================================================== 피처 벡터
# 기본(변형1: 전날 실측 없이): TA, 기온-이슬점차, WS, sky(맑음/구름많음/흐림 더미 2개), precip,
#   hour, prevday_tmax, rain_hours_12h, hours_to_sunrise, TA*sky_clear(상호작용), TA*precip(상호작용)
BASE_FEATURE_NAMES = [
    "TA", "dep", "WS", "sky_clear", "sky_overcast", "precip",
    "hour", "prevday_tmax", "rain_hours_12h", "hours_to_sunrise",
    "TA_x_clear", "TA_x_precip",
]
# 변형2(전날 18시 실측 지면온도 추가)
PREV_TS_FEATURE_NAMES = BASE_FEATURE_NAMES + ["prev_evening_ts"]


def to_row(s, with_prev_ts):
    dep = s["TA"] - s["TD"]
    sky_clear = 1.0 if s["sky"] == 1 else 0.0
    sky_overcast = 1.0 if s["sky"] == 4 else 0.0
    row = [
        s["TA"], dep, s["WS"], sky_clear, sky_overcast, s["precip"],
        float(s["hour"]), s["prevday_tmax"], float(s["rain_hours_12h"]), s["hours_to_sunrise"],
        s["TA"] * sky_clear, s["TA"] * s["precip"],
    ]
    if with_prev_ts:
        row.append(s["prev_evening_ts"] if s["prev_evening_ts"] is not None else s["TA"] - 3.0)
    return row


def build_matrix(samples, with_prev_ts):
    X = np.array([to_row(s, with_prev_ts) for s in samples], dtype=float)
    y = np.array([s["TS"] for s in samples], dtype=float)
    return X, y


# ===================================================================== 모델들
def fit_linear(X, y):
    """절편 포함 최소자승(numpy.linalg.lstsq) — 계수만 저장해두면 JS에서도 바로 계산 가능."""
    Xb = np.hstack([np.ones((X.shape[0], 1)), X])
    coef, *_ = np.linalg.lstsq(Xb, y, rcond=None)
    return coef  # coef[0] = 절편, coef[1:] = 각 피처 가중치


def predict_linear(coef, X):
    Xb = np.hstack([np.ones((X.shape[0], 1)), X])
    return Xb @ coef


class ShallowTree:
    """sklearn 없이 쓸 얕은 회귀트리(깊이 제한, 분산 감소 기준) — 순수 파이썬 재귀 구현.
       JS/파이썬 양쪽에서 그대로 계산할 수 있게 "피처 인덱스·기준값·좌/우 서브트리"만으로 이뤄진
       중첩 dict(JSON 트리)로 내보낸다."""
    def __init__(self, max_depth=4, min_samples=30):
        self.max_depth = max_depth
        self.min_samples = min_samples

    def fit(self, X, y):
        self.tree = self._build(X, y, 0)
        return self

    def _build(self, X, y, depth):
        if depth >= self.max_depth or len(y) < self.min_samples * 2:
            return {"leaf": float(np.mean(y))}
        n, p = X.shape
        best = None
        parent_var = np.var(y) * n
        for j in range(p):
            vals = np.unique(X[:, j])
            if len(vals) < 2:
                continue
            # 후보 분할점을 너무 많이 보지 않게 분위수 8개로만 추림(속도)
            qs = np.quantile(vals, np.linspace(0.1, 0.9, 8))
            for thr in np.unique(qs):
                left = X[:, j] <= thr
                right = ~left
                if left.sum() < self.min_samples or right.sum() < self.min_samples:
                    continue
                score = np.var(y[left]) * left.sum() + np.var(y[right]) * right.sum()
                if best is None or score < best[0]:
                    best = (score, j, thr)
        if best is None or best[0] >= parent_var:
            return {"leaf": float(np.mean(y))}
        _, j, thr = best
        left = X[:, j] <= thr
        right = ~left
        return {
            "feature": int(j), "threshold": float(thr),
            "left": self._build(X[left], y[left], depth + 1),
            "right": self._build(X[right], y[right], depth + 1),
        }

    def predict_one(self, x, node=None):
        node = node or self.tree
        while "leaf" not in node:
            node = node["left"] if x[node["feature"]] <= node["threshold"] else node["right"]
        return node["leaf"]

    def predict(self, X):
        return np.array([self.predict_one(x) for x in X])


def fit_baseline_b(samples):
    """기준선 B: 지면온도 = 기온 - 하늘상태별 평균 차이(학습으로 구함)."""
    bias = {}
    for sky in (1, 3, 4):
        diffs = [s["TA"] - s["TS"] for s in samples if s["sky"] == sky]
        bias[sky] = float(np.mean(diffs)) if diffs else 0.0
    return bias


def predict_baseline_b(bias, samples):
    return np.array([s["TA"] - bias.get(s["sky"], 0.0) for s in samples])


# ===================================================================== 지표
def metrics(y_true, y_pred, samples):
    mae = float(np.mean(np.abs(y_true - y_pred)))
    bias = float(np.mean(y_pred - y_true))
    # 밤(날짜) 단위로 묶어 "구간 최저" 적중/놓침/오경보 계산
    by_night = {}
    for i, s in enumerate(samples):
        key = (s["season"], s["dt"].date() if s["hour"] > 8 else (s["dt"] - timedelta(hours=s["hour"])).date())
        by_night.setdefault(key, {"true": [], "pred": [], "sky": []})
        by_night[key]["true"].append(y_true[i])
        by_night[key]["pred"].append(y_pred[i])
        by_night[key]["sky"].append(s["sky"])
    hit = miss = fa = ok = 0
    clear_nights, cloudy_nights = {"hit": 0, "miss": 0, "fa": 0, "ok": 0}, {"hit": 0, "miss": 0, "fa": 0, "ok": 0}
    for key, v in by_night.items():
        true_min, pred_min = min(v["true"]), min(v["pred"])
        true_freeze, pred_freeze = true_min <= 0, pred_min <= 0
        mostly_clear = (sum(1 for sk in v["sky"] if sk == 1) >= len(v["sky"]) / 2)
        bucket = clear_nights if mostly_clear else cloudy_nights
        if true_freeze and pred_freeze:
            hit += 1; bucket["hit"] += 1
        elif true_freeze and not pred_freeze:
            miss += 1; bucket["miss"] += 1
        elif not true_freeze and pred_freeze:
            fa += 1; bucket["fa"] += 1
        else:
            ok += 1; bucket["ok"] += 1
    total_nights = hit + miss + fa + ok
    return {
        "mae": mae, "bias": bias, "n": len(y_true), "nights": total_nights,
        "hit": hit, "miss": miss, "fa": fa, "ok": ok,
        "clear": clear_nights, "cloudy": cloudy_nights,
    }


def fmt_metrics(m):
    miss_rate = m["miss"] / max(1, m["hit"] + m["miss"]) * 100
    return (f"MAE={m['mae']:.2f}C bias={m['bias']:+.2f}C  "
            f"0C이하 적중{m['hit']}/놓침{m['miss']}/오경보{m['fa']}/정상판별{m['ok']} "
            f"(놓침률 {miss_rate:.1f}%)")


# ===================================================================== 교차검증
def cross_validate(samples, with_prev_ts):
    X, y = build_matrix(samples, with_prev_ts)
    results = {"baseline_a": [], "baseline_b": [], "linear": [], "tree": []}
    for test_season in FULL_SEASONS:
        test_idx = np.array([i for i, s in enumerate(samples) if s["season"] == test_season])
        train_idx = np.array([i for i, s in enumerate(samples) if s["season"] != test_season])
        Xtr, ytr = X[train_idx], y[train_idx]
        Xte, yte = X[test_idx], y[test_idx]
        samples_te = [samples[i] for i in test_idx]
        samples_tr = [samples[i] for i in train_idx]

        pred_a = np.array([s["TA"] for s in samples_te])
        results["baseline_a"].append((test_season, metrics(yte, pred_a, samples_te)))

        bias_b = fit_baseline_b(samples_tr)
        pred_b = predict_baseline_b(bias_b, samples_te)
        results["baseline_b"].append((test_season, metrics(yte, pred_b, samples_te)))

        coef = fit_linear(Xtr, ytr)
        pred_lin = predict_linear(coef, Xte)
        results["linear"].append((test_season, metrics(yte, pred_lin, samples_te)))

        tree = ShallowTree(max_depth=4, min_samples=40).fit(Xtr, ytr)
        pred_tree = tree.predict(Xte)
        results["tree"].append((test_season, metrics(yte, pred_tree, samples_te)))
    return results


def pooled(results_model):
    """계절별 결과를 전체 풀링(샘플 수 가중 평균과 밤 단위 합산)."""
    tot_n = sum(m["n"] for _, m in results_model)
    mae = sum(m["mae"] * m["n"] for _, m in results_model) / tot_n
    bias = sum(m["bias"] * m["n"] for _, m in results_model) / tot_n
    hit = sum(m["hit"] for _, m in results_model)
    miss = sum(m["miss"] for _, m in results_model)
    fa = sum(m["fa"] for _, m in results_model)
    ok = sum(m["ok"] for _, m in results_model)
    clear_hit = sum(m["clear"]["hit"] for _, m in results_model)
    clear_miss = sum(m["clear"]["miss"] for _, m in results_model)
    cloudy_hit = sum(m["cloudy"]["hit"] for _, m in results_model)
    cloudy_miss = sum(m["cloudy"]["miss"] for _, m in results_model)
    return {"mae": mae, "bias": bias, "hit": hit, "miss": miss, "fa": fa, "ok": ok,
            "clear_hit": clear_hit, "clear_miss": clear_miss,
            "cloudy_hit": cloudy_hit, "cloudy_miss": cloudy_miss}


def main():
    print("자료 적재 중...")
    data = load_stn296()
    samples = build_samples(data)
    print(f"학습 샘플(판단일 00~08시): {len(samples)}개, 밤(날짜) 단위로는 약 {len(samples)//9}개")

    print("\n=== 변형1: 전날 18시 실측 지면온도 없이(단기예보만) ===")
    res1 = cross_validate(samples, with_prev_ts=False)
    for name in ["baseline_a", "baseline_b", "linear", "tree"]:
        p = pooled(res1[name])
        print(f"[{name:11s}] " + fmt_metrics({**p, "n": 1}))
        print(f"             맑은 밤: 적중{p['clear_hit']}/놓침{p['clear_miss']}  "
              f"흐린 밤: 적중{p['cloudy_hit']}/놓침{p['cloudy_miss']}")

    samples_with_prev = [s for s in samples if s["prev_evening_ts"] is not None]
    print(f"\n=== 변형2: 전날 18시 실측 지면온도 포함 (샘플 {len(samples_with_prev)}개) ===")
    res2 = cross_validate(samples_with_prev, with_prev_ts=True)
    for name in ["baseline_a", "baseline_b", "linear", "tree"]:
        p = pooled(res2[name])
        print(f"[{name:11s}] " + fmt_metrics({**p, "n": 1}))
        print(f"             맑은 밤: 적중{p['clear_hit']}/놓침{p['clear_miss']}  "
              f"흐린 밤: 적중{p['cloudy_hit']}/놓침{p['cloudy_miss']}")

    # ---- 최종 모델 선정: 변형1·변형2 중 MAE가 더 낮은 선형회귀(이식성 우선 — 트리보다 계수표가 더 간단)
    p1_lin = pooled(res1["linear"])
    p2_lin = pooled(res2["linear"])
    p1_tree = pooled(res1["tree"])
    p2_tree = pooled(res2["tree"])
    p1_a = pooled(res1["baseline_a"])

    print("\n=== 최종 후보 요약(MAE) ===")
    print(f"기준선 A: {p1_a['mae']:.2f}C")
    print(f"변형1-선형: {p1_lin['mae']:.2f}C   변형1-트리: {p1_tree['mae']:.2f}C")
    print(f"변형2-선형: {p2_lin['mae']:.2f}C   변형2-트리: {p2_tree['mae']:.2f}C")

    # 모델 종류는 선형회귀로 선정(변형1·변형2 모두 트리보다 MAE가 낮고, 이식성도 더 좋음).
    # 운영 중 "전날 18시 실측 지면온도"가 없을 수 있으므로(지시사항: "실측이 없으면 위 모델로
    # 대체") 두 변형을 모두 같은 파일에 담아, 호출부가 그 값의 유무에 따라 고른다.
    print(f"\n선정(모델 종류): 선형회귀 - with_prev_ts(MAE {p2_lin['mae']:.3f}C, 주), "
          f"without_prev_ts(MAE {p1_lin['mae']:.3f}C, 전날 18시 자료 없을 때 대체)")

    coef_with = fit_linear(*build_matrix(samples_with_prev, True)).tolist()
    coef_without = fit_linear(*build_matrix(samples, False)).tolist()

    def metrics_block(p):
        return {"mae": p["mae"], "bias": p["bias"], "hit": p["hit"], "miss": p["miss"], "fa": p["fa"]}

    out = {
        "version": MODEL_VERSION,
        "trained_at": datetime.now().isoformat(timespec="seconds"),
        "station": 296,
        "station_name": "북부산",
        "train_period": f"{min(data.keys()).isoformat()} ~ {max(data.keys()).isoformat()}",
        "train_seasons_full": FULL_SEASONS,
        "primary_variant": "with_prev_ts",
        "feature_fill_defaults": {
            "TD_missing": "TA-5.0", "HM_missing": "70.0",
        },
        "models": {
            "with_prev_ts": {
                "feature_names": PREV_TS_FEATURE_NAMES,
                "model": {"type": "linear", "coef": coef_with},
                "cv_metrics_pooled": metrics_block(p2_lin),
            },
            "without_prev_ts": {
                "feature_names": BASE_FEATURE_NAMES,
                "model": {"type": "linear", "coef": coef_without},
                "cv_metrics_pooled": metrics_block(p1_lin),
            },
        },
        "baseline_a_mae_pooled": p1_a["mae"],
        "note": ("학습은 '관측값'(북부산 ASOS 실측)을 입력으로 쓰고, 운영 때는 '단기예보값'을 입력으로 쓴다 — "
                 "예보 오차만큼 실제 운영 오차가 더 클 수 있다. 북부산은 공항 밖 흙 지면 관측소로 "
                 "공항 포장 노면과 다를 수 있다. 북부산(296) 지면온도 포함 시간자료는 기상청 API허브·"
                 "공공데이터포털(기상자료개방포털) 모두에서 2023-01-11 이전 자료가 전혀 없어(관측소 "
                 "신설 추정), 학습·검증에 쓸 수 있는 자료는 2023-01-11 이후 3개 동절기(2023-24, "
                 "2024-25, 2025-26)로 한정된다 — 더 긴 과거 자료로 재확인할 방법이 현재는 없다."),
    }
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    size_kb = os.path.getsize(OUT_PATH) / 1024
    print(f"\n모델 파일 저장: {OUT_PATH} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
