# -*- coding: utf-8 -*-
"""
[보고서용] 새벽(00~08시) 지면온도에 대해 AI 예측 vs 실측, 예보 기온 vs 실측 각각의
r(피어슨 상관), R²(결정계수), MAE(평균절대오차)를 겨울 단위 교차검증으로 계산한다.

- AI 예측: train_ground_model.py의 운영 모델(v1, with_prev_ts=True — data/ai-model/
  ground_temp_v1.json의 primary_variant와 동일)을 겨울 하나씩 빼고 학습해 그 겨울을
  예측한 "검증 전용(out-of-fold)" 값만 쓴다(학습에 쓴 겨울 자신을 맞히는 것은 과적합이라
  제외 — build_samples/build_matrix/fit_linear/predict_linear/FULL_SEASONS를
  train_ground_model.py에서 그대로 재사용해 운영 모델과 같은 피처·분할 방식 보장).
- 예보 기온: 같은 샘플의 관측 기온(TA, 단기예보로 얻는 값과 동일한 역할)을 그대로
  "예보 기온"으로 보고 실측 지면온도(TS)와 비교(기준선 A와 동일한 정의, 모델 학습 불필요).
- R²는 scikit-learn 없이 1 - SS_res/SS_tot으로 직접 계산(검증 세트 기준 — 음수가 나올
  수 있는 정의, 훈련 R²보다 보수적).

사용: python r_analysis.py
출력: 콘솔 요약, docs/r_analysis.json, docs/r_analysis.md (.csv 금지)
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from train_ground_model import (  # noqa: E402
    load_stn296, build_samples, build_matrix, fit_linear, predict_linear, FULL_SEASONS,
)

OUT_JSON = os.path.join(HERE, "..", "..", "docs", "r_analysis.json")
OUT_MD = os.path.join(HERE, "..", "..", "docs", "r_analysis.md")


def pearson_r(y_true, y_pred):
    if len(y_true) < 2 or np.std(y_true) == 0 or np.std(y_pred) == 0:
        return None
    return float(np.corrcoef(y_true, y_pred)[0, 1])


def r_squared(y_true, y_pred):
    ss_res = float(np.sum((y_true - y_pred) ** 2))
    ss_tot = float(np.sum((y_true - np.mean(y_true)) ** 2))
    if ss_tot == 0:
        return None
    return 1.0 - ss_res / ss_tot


def mae(y_true, y_pred):
    return float(np.mean(np.abs(y_true - y_pred)))


def series_stats(y_true, y_pred, n):
    return {
        "n": n,
        "r": pearson_r(y_true, y_pred),
        "r2": r_squared(y_true, y_pred),
        "mae": mae(y_true, y_pred),
    }


def main():
    print("자료 적재 중...")
    data = load_stn296()
    samples = build_samples(data)
    n_total = len(samples)
    nights = n_total // 9
    print(f"새벽(00~08시) 샘플: {n_total}개(약 {nights}박)")

    X, y = build_matrix(samples, with_prev_ts=True)  # 운영 v1의 primary_variant와 동일 피처

    # 겨울 단위 교차검증 — 각 겨울의 AI 예측은 그 겨울을 뺀 자료로 학습한 모델에서만 얻는다
    ai_true_all, ai_pred_all = [], []
    fcst_true_all, fcst_pred_all = [], []
    per_season = {}
    for test_season in FULL_SEASONS:
        test_idx = np.array([i for i, s in enumerate(samples) if s["season"] == test_season])
        train_idx = np.array([i for i, s in enumerate(samples) if s["season"] != test_season])
        if len(test_idx) == 0:
            continue
        Xtr, ytr = X[train_idx], y[train_idx]
        Xte, yte = X[test_idx], y[test_idx]
        samples_te = [samples[i] for i in test_idx]

        coef = fit_linear(Xtr, ytr)
        pred_ai = predict_linear(coef, Xte)
        pred_fcst = np.array([s["TA"] for s in samples_te])

        ai_true_all.append(yte); ai_pred_all.append(pred_ai)
        fcst_true_all.append(yte); fcst_pred_all.append(pred_fcst)

        per_season[test_season] = {
            "ai": series_stats(yte, pred_ai, len(yte)),
            "forecast_temp": series_stats(yte, pred_fcst, len(yte)),
        }
        print(f"[{test_season}] AI: {per_season[test_season]['ai']} / 예보기온: {per_season[test_season]['forecast_temp']}")

    ai_true_all = np.concatenate(ai_true_all)
    ai_pred_all = np.concatenate(ai_pred_all)
    fcst_true_all = np.concatenate(fcst_true_all)
    fcst_pred_all = np.concatenate(fcst_pred_all)

    pooled = {
        "ai": series_stats(ai_true_all, ai_pred_all, len(ai_true_all)),
        "forecast_temp": series_stats(fcst_true_all, fcst_pred_all, len(fcst_true_all)),
    }
    print("\n=== 전체 풀링(겨울 3개 합산, out-of-fold) ===")
    print("AI 예측 vs 실측     :", pooled["ai"])
    print("예보 기온 vs 실측   :", pooled["forecast_temp"])

    result = {
        "generated_at": "2026-12-18",
        "scope": "새벽(00~08시), 북부산(296) 지면온도, 겨울 단위 교차검증(out-of-fold)",
        "model": "ground_temp_v1 운영 모델과 동일 피처(with_prev_ts=True), leave-one-winter-out 재학습",
        "winters": FULL_SEASONS,
        "n_total": n_total,
        "nights_approx": nights,
        "pooled": pooled,
        "per_season": per_season,
    }

    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(f"\n저장: {OUT_JSON}")

    write_md(result)
    print(f"저장: {OUT_MD}")


def write_md(result):
    lines = []
    lines.append("# 새벽(00~08시) 지면온도 — AI 예측 vs 예보 기온 상관·오차 분석")
    lines.append("")
    lines.append(f"- 범위: {result['scope']}")
    lines.append(f"- 모델: {result['model']}")
    lines.append(f"- 대상 겨울: {', '.join(result['winters'])}")
    lines.append(f"- 전체 자료: {result['n_total']}개(약 {result['nights_approx']}박, 겨울 경계 걸친 자료 포함)")
    pooled_n = result['pooled']['ai']['n']
    lines.append(f"- 분석 대상(겨울 3개 full winter만): {pooled_n}개 — 2023-01-11 이후부터 자료가 있어 2022-23 겨울은")
    lines.append("  11~3월 전체가 없는 반쪽 겨울이라 교차검증 공정성을 위해 제외(기존 train_ground_model.py와 같은 기준)")
    lines.append("")
    lines.append("## 전체 풀링(겨울 3개 합산, out-of-fold)")
    lines.append("")
    lines.append("| 비교 | n | r | R² | MAE(℃) |")
    lines.append("|---|---|---|---|---|")
    for key, label in [("ai", "AI 예측 vs 실측"), ("forecast_temp", "예보 기온 vs 실측")]:
        s = result["pooled"][key]
        lines.append(f"| {label} | {s['n']} | {s['r']:.3f} | {s['r2']:.3f} | {s['mae']:.3f} |")
    lines.append("")
    lines.append("## 겨울별")
    lines.append("")
    lines.append("| 겨울 | 비교 | n | r | R² | MAE(℃) |")
    lines.append("|---|---|---|---|---|---|")
    for season in result["winters"]:
        if season not in result["per_season"]:
            continue
        for key, label in [("ai", "AI 예측 vs 실측"), ("forecast_temp", "예보 기온 vs 실측")]:
            s = result["per_season"][season][key]
            lines.append(f"| {season} | {label} | {s['n']} | {s['r']:.3f} | {s['r2']:.3f} | {s['mae']:.3f} |")
    lines.append("")
    lines.append("## 참고")
    lines.append("")
    lines.append("- AI 예측은 겨울 단위 교차검증(leave-one-winter-out)의 검증 세트(out-of-fold) 예측값만 사용 —")
    lines.append("  학습에 쓴 겨울 자신을 맞히는 값은 과적합이라 제외했다.")
    lines.append("- 예보 기온은 같은 샘플의 관측 기온(TA)을 그대로 사용(기준선 A와 동일한 정의) — 모델 학습 없음.")
    lines.append("- R²는 scikit-learn 없이 1 - SS_res/SS_tot으로 직접 계산(검증 세트 기준이라 음수가 나올 수 있음).")
    lines.append("- 분석 전용 문서 — 운영 코드(js/icing.js, icing_rules.py)나 스위치는 건드리지 않았다.")
    lines.append("")
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


if __name__ == "__main__":
    main()
