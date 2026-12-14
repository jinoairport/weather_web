# -*- coding: utf-8 -*-
"""
[AI 노면온도 보정 결합] θ(보정 임계값)·k(지속 시간) 선정 — 목표: 오경보 0.
- 각 동절기를 제외하고 학습한 모델(leave-one-season-out, v1/v2 둘 다)로 그 동절기를 재현.
- 'AI 추가 경보일' = 기존 판정(level)이 정상(0)·관심(1)인데 AI 보정으로 어느 한 유형이라도
  새로 충족되는 날. 판정 기준(ground truth)은 북부산(296) 실측 지면온도:
  그 트리거가 걸린 윈도(아래 사전에 명시)에서 실측 최저 지면온도가 0℃ 이하면 '잡아낸 날',
  초과면 '오경보'.
- 선정: 한 겨울을 떼고 나머지 겨울에서 "오경보 0"을 만족하는 후보 중 잡아낸 날이 가장 많은
  것을 고른 뒤, 뗀 겨울에서 그 (θ,k)의 오경보·잡아낸 날을 확인(nested leave-one-winter-out).
  모든 겨울에 반복.
사용: python select_ai_theta_k.py
"""
import os
import sys
from collections import defaultdict
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from backtest import load, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import (judge, CONFIG, ai_gate, ai_predict_range, is_precip)  # noqa: E402
from train_ground_model import (load_stn296, build_samples, build_matrix, fit_linear,  # noqa: E402
                                 BASE_FEATURE_NAMES, PREV_TS_FEATURE_NAMES, season_of, sunrise)
from train_ground_model_v2 import build_samples_24h, build_matrix as build_matrix_v2, FEATURE_NAMES as V2_FEATURE_NAMES  # noqa: E402

H = timedelta(hours=1)
FULL_SEASONS = ["2023-24", "2024-25", "2025-26"]
THETA_CANDS = [0.0, -0.3, -0.5, -0.8, -1.0]
K_CANDS = [1, 2, 3]


def build_by296(stn296_data):
    by = {}
    for dt, row in stn296_data.items():
        ta, hm, ws, ca, td, ts = (row.get("TA"), row.get("HM"), row.get("WS"),
                                   row.get("CA_TOT"), row.get("TD"), row.get("TS"))
        if ta is None:
            continue
        sky = None
        if ca is not None:
            sky = 1 if ca <= 5 else 3 if ca <= 8 else 4
        rn = row.get("RN")
        dep = (ta - td) if td is not None else None
        by[dt] = {"T": ta, "RH": hm, "Td": td, "dep": dep, "wsd": ws, "sky": sky,
                   "pty": 1 if (rn is not None and rn > 0) else 0, "pcp": rn or 0.0, "TS": ts}
    return by


def build_holdout_models(all_v1_base, all_v1_prev, all_v2, seasons_needed):
    models = {}
    for season in seasons_needed:
        tb = [s for s in all_v1_base if s["season"] != season]
        tp = [s for s in all_v1_prev if s["season"] != season]
        tv2 = [s for s in all_v2 if s["season"] != season]
        if len(tb) < 500 or len(tp) < 500 or len(tv2) < 2000:
            continue
        Xb, yb = build_matrix(tb, False)
        Xp, yp = build_matrix(tp, True)
        Xv2, yv2 = build_matrix_v2(tv2)
        models[season] = {
            "v1": {"version": "holdout", "models": {
                "without_prev_ts": {"feature_names": BASE_FEATURE_NAMES,
                                     "model": {"type": "linear", "coef": fit_linear(Xb, yb).tolist()}},
                "with_prev_ts": {"feature_names": PREV_TS_FEATURE_NAMES,
                                  "model": {"type": "linear", "coef": fit_linear(Xp, yp).tolist()}},
            }},
            "v2": {"version": "holdout", "feature_names": V2_FEATURE_NAMES,
                   "model": {"type": "linear", "coef": fit_linear(Xv2, yv2).tolist()}},
        }
    return models


def run():
    print("자료 적재 중...")
    hours = load(sys.argv[1:] or [DEFAULT_ARCHIVE])
    airport_by = {h["dt"]: h for h in hours}
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()

    stn296_data = load_stn296()
    by296 = build_by296(stn296_data)
    all_v1_base = build_samples(stn296_data)
    all_v1_prev = [s for s in all_v1_base if s["prev_evening_ts"] is not None]
    all_v2 = build_samples_24h(stn296_data)

    seasons_needed = sorted(set(s["season"] for s in all_v1_base))
    season_models = build_holdout_models(all_v1_base, all_v1_prev, all_v2, seasons_needed)
    print(f"held-out 모델 준비: {list(season_models.keys())}")

    # ---- 날짜별 사전 계산: base_level, 그리고 각 (theta,k)별 corrected_types / 트리거 윈도
    STN296_START = datetime(2023, 1, 11, 1, 0)
    days = []
    d = max(first + timedelta(days=1), STN296_START.date())
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            days.append(d)
        d += timedelta(days=1)
    print(f"대상 날짜 수(296 자료 있는 동절기): {len(days)}일")

    base_levels = {}
    ai_results = {}  # (date, theta, k) -> (triggered, corrected_types)
    for d in days:
        base = judge(hours, d)
        base_levels[d] = base["level"]
        if base["level"] not in (0, 1):
            continue
        season = season_of(d)
        if season not in season_models:
            continue
        d0 = datetime.combine(d, datetime.min.time())
        morning_cov = sum(1 for k2 in range(0, 9) if (d0 + k2 * H) in by296)
        if morning_cov < 2:
            continue
        # by에 공항 METAR + 북부산 관측(그 자체 시각의 TS만, 미래 아님)을 병합해 ai 피처 산출에 쓴다.
        # judge()가 실제로 쓰는 구간은 d0±24시간을 넘지 않으므로(win -12~+12h, ai 예측 -12~+9h),
        # 매번 수만 건짜리 전체 공항 아카이브를 통째로 복사하지 않고 그 구간만 추려 쓴다(성능).
        win_lo, win_hi = d0 - 24 * H, d0 + 24 * H
        merged_by = {t: dict(v) for t, v in airport_by.items() if win_lo <= t <= win_hi}
        for t, row in by296.items():
            if d0 - 24 * H <= t <= d0 + 24 * H:
                base_row = dict(merged_by.get(t, {}))
                base_row.setdefault("dt", t)
                if base_row.get("T") is None:
                    base_row["T"] = row["T"]
                base_row.setdefault("RH", row.get("RH"))
                base_row.setdefault("wsd", row.get("wsd"))
                base_row.setdefault("sky", row.get("sky"))
                base_row.setdefault("pty", row.get("pty"))
                base_row.setdefault("pcp", row.get("pcp"))
                base_row["TS"] = row.get("TS")  # 지면온도는 북부산 자료에만 있음
                merged_by[t] = base_row
        merged_hours = list(merged_by.values())
        for theta in THETA_CANDS:
            for k in K_CANDS:
                old_theta, old_k, old_switch = CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"]
                CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"] = theta, k, True
                try:
                    res = judge(merged_hours, d, ai_models=season_models[season])
                finally:
                    CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"] = old_theta, old_k, old_switch
                triggered = bool(res["ai"]["corrected_types"])
                ai_results[(d, theta, k)] = (triggered, res["ai"]["corrected_types"])

    # ---- ground truth: 그 날 북부산 00~08시(새벽) 또는 (저녁결빙만 걸렸으면) 전날 20~24시 실측 지면온도 <=0
    def ground_truth_freeze(d, types):
        d0 = datetime.combine(d, datetime.min.time())
        if types == ["저녁결빙"]:
            window = [d0 - 4 * H + k2 * H for k2 in range(4)]
        else:
            window = [d0 + k2 * H for k2 in range(9)]
        ts_vals = [by296[t]["TS"] for t in window if t in by296 and by296[t].get("TS") is not None]
        if not ts_vals:
            return None
        return min(ts_vals) <= 0.0

    # ---- 겨울별 (theta,k) 성적표
    print("\n=== θ·k 후보별 겨울별 성적(오경보 0 겨울 수, 잡아낸 날 수) ===")
    grid_stats = {}
    for theta in THETA_CANDS:
        for k in K_CANDS:
            by_season = defaultdict(lambda: {"catch": 0, "fa": 0, "dates": []})
            for d in days:
                season = season_of(d)
                key = (d, theta, k)
                if key not in ai_results:
                    continue
                triggered, types = ai_results[key]
                if not triggered:
                    continue
                gt = ground_truth_freeze(d, types)
                if gt is None:
                    continue
                if gt:
                    by_season[season]["catch"] += 1
                else:
                    by_season[season]["fa"] += 1
                    by_season[season]["dates"].append(d.isoformat())
            grid_stats[(theta, k)] = by_season
            total_catch = sum(v["catch"] for v in by_season.values())
            total_fa = sum(v["fa"] for v in by_season.values())
            print(f"  θ={theta:+.1f} k={k}: 전체 잡아낸날={total_catch} 전체오경보={total_fa}  "
                  + ", ".join(f"{s}(잡{v['catch']}/오{v['fa']})" for s, v in sorted(by_season.items())))

    # ---- 중첩 leave-one-winter-out 선정
    print("\n=== 중첩 leave-one-winter-out 선정 ===")
    final_choice_per_fold = {}
    for held_out in FULL_SEASONS:
        train_seasons = [s for s in FULL_SEASONS if s != held_out]
        cands_zero_fa = []
        for (theta, k), by_season in grid_stats.items():
            fa_in_train = sum(by_season.get(s, {"fa": 0})["fa"] for s in train_seasons)
            catch_in_train = sum(by_season.get(s, {"catch": 0})["catch"] for s in train_seasons)
            if fa_in_train == 0:
                cands_zero_fa.append((catch_in_train, theta, k))
        if not cands_zero_fa:
            print(f"  [{held_out} 제외 학습] 오경보 0인 후보 없음 — 선정 불가")
            continue
        cands_zero_fa.sort(reverse=True)
        best_catch, best_theta, best_k = cands_zero_fa[0]
        held_stats = grid_stats[(best_theta, best_k)].get(held_out, {"catch": 0, "fa": 0, "dates": []})
        final_choice_per_fold[held_out] = (best_theta, best_k, best_catch, held_stats)
        print(f"  [{held_out} 떼고 선정] 후보: θ={best_theta:+.1f} k={best_k} "
              f"(나머지 겨울 잡은날 {best_catch}, 오경보 0) -> {held_out}에서 잡은날 {held_stats['catch']} "
              f"오경보 {held_stats['fa']}{' 날짜:' + ','.join(held_stats['dates']) if held_stats['fa'] else ''}")

    # ---- 최종(전체 3개 겨울 공통) θ·k: 3개 겨울 전부 오경보 0인 후보 중 전체 잡은 날 최대
    print("\n=== 최종 θ·k(전체 3개 동절기 오경보 0 기준) ===")
    full_zero_fa = []
    for (theta, k), by_season in grid_stats.items():
        total_fa = sum(v["fa"] for v in by_season.values())
        total_catch = sum(v["catch"] for v in by_season.values())
        if total_fa == 0:
            full_zero_fa.append((total_catch, theta, k))
    if full_zero_fa:
        full_zero_fa.sort(reverse=True)
        fcatch, ftheta, fk = full_zero_fa[0]
        print(f"선정: θ={ftheta:+.1f} k={fk}  (전체 3개 동절기 오경보 0, 전체 잡은 날 {fcatch})")
    else:
        print("3개 동절기 모두 오경보 0인 후보가 없음 — 가장 오경보가 적은 후보로 대체 보고")
        best = min(grid_stats.items(), key=lambda kv: (sum(v["fa"] for v in kv[1].values()),
                                                        -sum(v["catch"] for v in kv[1].values())))
        (ftheta, fk), by_season = best
        total_fa = sum(v["fa"] for v in by_season.values())
        total_catch = sum(v["catch"] for v in by_season.values())
        print(f"대체 선정: θ={ftheta:+.1f} k={fk} (오경보 {total_fa}, 잡은날 {total_catch})")
        for season, v in sorted(by_season.items()):
            if v["fa"]:
                print(f"  오경보 날짜({season}): {', '.join(v['dates'])}")

    return ftheta, fk, grid_stats, final_choice_per_fold


if __name__ == "__main__":
    run()
