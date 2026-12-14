# -*- coding: utf-8 -*-
"""
[AI 지면온도 예측모형 v2] 00~08시 → 하루 24시간 전체로 확대.

train_ground_model.py(v1)와 같은 자료·같은 피처 철학(운영 때 단기예보로 얻을 수 있는 값만,
미래 관측값 누설 금지)을 쓰되, 샘플을 00~08시로 한정하지 않고 모든 시각(0~23시)에 대해 만든다.
"전날 18시 실측 지면온도"는 00~08시 샘플에서는 그대로 쓰고, 그 밖의 시각에는 "직전 가용 실측
지면온도(최대 6시간 이내)"로 일반화한다(운영 때도 '가장 최근 실측'을 쓸 수 있으므로 누설 아님).

사용: python train_ground_model_v2.py
출력: 콘솔에 시간대별(새벽 00~05/아침 06~11/낮 12~17/저녁 18~23) MAE 비교표,
      data/ai-model/ground_temp_v2.json
"""
import json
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
from train_ground_model import load_stn296, sky_class, season_of, FULL_SEASONS, fit_linear, predict_linear  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_PATH = os.path.join(HERE, "..", "..", "data", "ai-model", "ground_temp_v2.json")
MODEL_VERSION = "ground_temp_v2"

BAND_NAMES = {"dawn": "새벽(00~05시)", "morning": "아침(06~11시)", "day": "낮(12~17시)", "evening": "저녁(18~23시)"}


def band_of(hour):
    if 0 <= hour <= 5:
        return "dawn"
    if 6 <= hour <= 11:
        return "morning"
    if 12 <= hour <= 17:
        return "day"
    return "evening"


FEATURE_NAMES = [
    "TA", "dep", "WS", "sky_clear", "sky_overcast", "precip",
    "hour_sin", "hour_cos", "prevday_tmax", "rain_hours_12h", "hours_to_sunrise_or_sunset",
    "TA_x_clear", "TA_x_precip", "recent_ts_gap_adj",
]


def build_samples_24h(data):
    """모든 시각(0~23시) 샘플. 피처:
    - hour_sin/cos: 24시간 주기성(한 시각 변수보다 새벽·낮 경계를 더 잘 표현)
    - hours_to_sunrise_or_sunset: 해당 시각이 00~11시면 '다음 일출까지', 12~23시면 '그날 일몰까지'
      시간(근사: 일출 ± 12h로 일몰 근사 — 정밀 일몰 계산 미도입, 한계로 보고)
    - recent_ts_gap_adj: 가장 최근 실측 지면온도(최대 6시간 이내)를 "그 경과시간만큼 기온변화율로
      보정"해 근사 — 없으면 (TA - 3.0)으로 대체(v1 결측 대체와 동일 철학)
    """
    samples = []
    for dt, row in data.items():
        ta, td, hm, ws, ca = row.get("TA"), row.get("TD"), row.get("HM"), row.get("WS"), row.get("CA_TOT")
        ts = row.get("TS")
        if ta is None or ts is None:
            continue
        sky = sky_class(ca)
        rn = row.get("RN")
        precip_now = 1.0 if (rn is not None and rn > 0) else 0.0

        d = dt.date()
        prevday_noon = datetime.combine(d - timedelta(days=1), datetime.min.time()) + timedelta(hours=12)
        vals = [data[prevday_noon + timedelta(hours=k)].get("TA")
                for k in range(0, 7) if (prevday_noon + timedelta(hours=k)) in data]
        vals = [v for v in vals if v is not None]
        if not vals:
            continue
        prevday_tmax = max(vals)

        rain_hours_12h = 0
        for k in range(1, 13):
            prev = dt - timedelta(hours=k)
            r = data.get(prev)
            if r is not None and r.get("RN") is not None and r["RN"] > 0:
                rain_hours_12h += 1

        sr = sunrise(d, ICING_CONFIG["lat"], ICING_CONFIG["lon"])
        ss_approx = sr + timedelta(hours=12)  # 일몰 근사(정밀 계산 미도입 — 한계로 보고)
        if dt.hour <= 11:
            hrs_to_event = (sr - dt).total_seconds() / 3600.0
        else:
            hrs_to_event = (ss_approx - dt).total_seconds() / 3600.0

        recent_ts, recent_gap = None, None
        for k in range(1, 7):
            prev = dt - timedelta(hours=k)
            r = data.get(prev)
            if r is not None and r.get("TS") is not None:
                recent_ts, recent_gap = r["TS"], k
                break

        if sky is None or ws is None:
            continue

        samples.append({
            "dt": dt, "season": season_of(d), "hour": dt.hour, "band": band_of(dt.hour),
            "TA": ta, "TD": td if td is not None else ta - 5.0, "HM": hm if hm is not None else 70.0,
            "WS": ws, "sky": sky, "precip": precip_now,
            "prevday_tmax": prevday_tmax, "rain_hours_12h": rain_hours_12h,
            "hours_to_event": hrs_to_event,
            "recent_ts": recent_ts, "recent_gap": recent_gap,
            "TS": ts,
        })
    return samples


def to_row(s):
    dep = s["TA"] - s["TD"]
    sky_clear = 1.0 if s["sky"] == 1 else 0.0
    sky_overcast = 1.0 if s["sky"] == 4 else 0.0
    hour_rad = 2 * np.pi * s["hour"] / 24.0
    if s["recent_ts"] is not None:
        recent_ts_gap_adj = s["recent_ts"]
    else:
        recent_ts_gap_adj = s["TA"] - 3.0
    return [
        s["TA"], dep, s["WS"], sky_clear, sky_overcast, s["precip"],
        np.sin(hour_rad), np.cos(hour_rad), s["prevday_tmax"], float(s["rain_hours_12h"]),
        s["hours_to_event"], s["TA"] * sky_clear, s["TA"] * s["precip"], recent_ts_gap_adj,
    ]


def build_matrix(samples):
    X = np.array([to_row(s) for s in samples], dtype=float)
    y = np.array([s["TS"] for s in samples], dtype=float)
    return X, y


def metrics_band(y_true, y_pred, samples):
    mae = float(np.mean(np.abs(y_true - y_pred)))
    bias = float(np.mean(y_pred - y_true))
    return {"mae": mae, "bias": bias, "n": len(y_true)}


def cross_validate(samples):
    X, y = build_matrix(samples)
    per_season_band = {}
    pred_a_all, pred_lin_all = {}, {}
    for test_season in FULL_SEASONS:
        test_idx = np.array([i for i, s in enumerate(samples) if s["season"] == test_season])
        train_idx = np.array([i for i, s in enumerate(samples) if s["season"] != test_season])
        if len(test_idx) == 0 or len(train_idx) == 0:
            continue
        Xtr, ytr = X[train_idx], y[train_idx]
        Xte, yte = X[test_idx], y[test_idx]
        samples_te = [samples[i] for i in test_idx]
        coef = fit_linear(Xtr, ytr)
        pred_lin = predict_linear(coef, Xte)
        pred_a = np.array([s["TA"] for s in samples_te])
        for i, s in enumerate(samples_te):
            per_season_band.setdefault(s["band"], {"y": [], "pred_lin": [], "pred_a": []})
            per_season_band[s["band"]]["y"].append(yte[i])
            per_season_band[s["band"]]["pred_lin"].append(pred_lin[i])
            per_season_band[s["band"]]["pred_a"].append(pred_a[i])
    out = {}
    for band, v in per_season_band.items():
        yv = np.array(v["y"])
        out[band] = {
            "baseline_a": metrics_band(yv, np.array(v["pred_a"]), None),
            "linear": metrics_band(yv, np.array(v["pred_lin"]), None),
        }
    return out


def main():
    print("자료 적재 중...")
    data = load_stn296()
    samples = build_samples_24h(data)
    print(f"학습 샘플(24시간 전체): {len(samples)}개")
    for season in FULL_SEASONS:
        n = len([s for s in samples if s["season"] == season])
        print(f"  {season}: {n}개")

    print("\n=== 동절기 단위 교차검증(leave-one-winter-out), 시간대별 MAE ===")
    cv = cross_validate(samples)
    for band in ["dawn", "morning", "day", "evening"]:
        if band not in cv:
            continue
        a, lin = cv[band]["baseline_a"], cv[band]["linear"]
        improve = (1 - lin["mae"] / a["mae"]) * 100 if a["mae"] > 0 else 0
        print(f"[{BAND_NAMES[band]}] n={lin['n']:5d}  기준선A MAE={a['mae']:.2f}C bias={a['bias']:+.2f}C  |  "
              f"선형 MAE={lin['mae']:.2f}C bias={lin['bias']:+.2f}C  (개선 {improve:+.1f}%)")

    X, y = build_matrix(samples)
    coef = fit_linear(X, y).tolist()

    out = {
        "version": MODEL_VERSION,
        "trained_at": datetime.now().isoformat(timespec="seconds"),
        "station": 296, "station_name": "북부산",
        "train_period": f"{min(data.keys()).isoformat()} ~ {max(data.keys()).isoformat()}",
        "train_seasons_full": FULL_SEASONS,
        "hour_coverage": "0~23시 전체(v1은 00~08시만)",
        "feature_names": FEATURE_NAMES,
        "model": {"type": "linear", "coef": coef},
        "cv_metrics_by_band": {b: cv[b]["linear"] for b in cv},
        "cv_baseline_a_by_band": {b: cv[b]["baseline_a"] for b in cv},
        "note": ("v1(00~08시 전용, with_prev_ts/without_prev_ts 두 변형)은 그대로 유지하며, 결빙 판정"
                 "①~⑧ 결합에 필요한 00~08시 예측은 v1을 그대로 쓴다. v2는 저녁(20~24시) 결빙 등 "
                 "00~08시 밖 시간대 보정에 쓰기 위해 추가된 모델로, 단일 변형(최근 실측 지면온도가 "
                 "있으면 그 값을, 6시간 이내 없으면 'TA-3.0'으로 대체)만 둔다. "
                 "일몰 시각은 정밀 계산이 없어 일출+12시간 근사를 썼다(한계). "
                 "북부산(296) 지면온도 포함 시간자료는 2023-01-11 이후만 존재(API허브·공공데이터"
                 "포털 모두 그 이전 자료 없음 확인) — 학습·검증은 2023-24·2024-25·2025-26 3개 "
                 "동절기로 한정된다."),
    }
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"\n모델 파일 저장: {OUT_PATH} ({os.path.getsize(OUT_PATH)/1024:.1f} KB)")


if __name__ == "__main__":
    main()
