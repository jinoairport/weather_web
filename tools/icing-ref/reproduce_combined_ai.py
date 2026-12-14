# -*- coding: utf-8 -*-
"""
[AI 노면온도 보정 결합] 과거 재현 — 573일(결빙 대응 기록 확보 기간, backtest.LABELED)과
북부산(296) 자료가 있는 전체 동절기(2022-23 말~현재)에 최종 θ·k(select_ai_theta_k.py 결과)를
적용해, 기존 6건 '위험' 유지와 AI 추가 주의일 수·유형별 집계를 확인한다.
AI 예측은 그 겨울(season)을 제외하고 학습한 모델(leave-one-season-out)로 계산 — 누설 금지.
사용: python reproduce_combined_ai.py [theta] [k]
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

from backtest import load, EVENTS, labeled, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge, CONFIG  # noqa: E402
from train_ground_model import load_stn296, build_samples, build_matrix, fit_linear, \
    BASE_FEATURE_NAMES, PREV_TS_FEATURE_NAMES, season_of  # noqa: E402
from train_ground_model_v2 import build_samples_24h, build_matrix as build_matrix_v2, \
    FEATURE_NAMES as V2_FEATURE_NAMES  # noqa: E402

H = timedelta(hours=1)
STN296_START = datetime(2023, 1, 11, 1, 0)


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


def main():
    theta = float(sys.argv[1]) if len(sys.argv) > 1 else CONFIG["AI_THETA"]
    k = int(sys.argv[2]) if len(sys.argv) > 2 else CONFIG["AI_K_HOURS"]
    print(f"적용 θ={theta:+.1f} k={k}")

    hours = load([DEFAULT_ARCHIVE])
    airport_by = {h["dt"]: h for h in hours}
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()

    stn296_data = load_stn296()
    by296 = build_by296(stn296_data)
    all_v1_base = build_samples(stn296_data)
    all_v1_prev = [s for s in all_v1_base if s["prev_evening_ts"] is not None]
    all_v2 = build_samples_24h(stn296_data)
    seasons_needed = sorted(set(s["season"] for s in all_v1_base))
    season_models = build_holdout_models(all_v1_base, all_v1_prev, all_v2, seasons_needed)
    print(f"held-out 모델: {list(season_models.keys())}")

    d = first + timedelta(days=1)
    rows = []
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            base = judge(hours, d)
            row = {"date": d.isoformat(), "season": season_of(d), "base_level": base["level"],
                   "base_level_name": base["level_name"], "event": EVENTS.get(d.isoformat(), ""),
                   "labeled": labeled(d), "ai_triggered": False, "ai_corrected_types": []}
            if base["level"] in (0, 1):
                season = row["season"]
                if season in season_models:
                    d0 = datetime.combine(d, datetime.min.time())
                    win_lo, win_hi = d0 - 24 * H, d0 + 24 * H
                    merged_by = {t: dict(v) for t, v in airport_by.items() if win_lo <= t <= win_hi}
                    for t, r296 in by296.items():
                        if win_lo <= t <= win_hi:
                            base_row = dict(merged_by.get(t, {}))
                            base_row.setdefault("dt", t)
                            if base_row.get("T") is None:
                                base_row["T"] = r296["T"]
                            base_row.setdefault("RH", r296.get("RH"))
                            base_row.setdefault("wsd", r296.get("wsd"))
                            base_row.setdefault("sky", r296.get("sky"))
                            base_row.setdefault("pty", r296.get("pty"))
                            base_row.setdefault("pcp", r296.get("pcp"))
                            base_row["TS"] = r296.get("TS")
                            merged_by[t] = base_row
                    old_theta, old_k, old_switch = CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"]
                    CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"] = theta, k, True
                    try:
                        res = judge(list(merged_by.values()), d, ai_models=season_models[season])
                    finally:
                        CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"], CONFIG["AI_RULE_ENABLED"] = old_theta, old_k, old_switch
                    row["ai_triggered"] = bool(res["ai"]["corrected_types"])
                    row["ai_corrected_types"] = res["ai"]["corrected_types"]
                    row["ai_min_pred_temp"] = res["ai"]["min_pred_temp"]
            rows.append(row)
        d += timedelta(days=1)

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

    print("\n=== 기존 '위험' 6건 유지 확인 ===")
    event_rows = {r["date"]: r for r in rows if r["event"]}
    all6_ok = True
    for ev_date, ev_name in EVENTS.items():
        r = event_rows.get(ev_date)
        ok = r is not None and r["base_level"] == 3
        if not ok:
            all6_ok = False
        print(f"  {ev_date} ({ev_name}): base_level={r['base_level_name'] if r else '?'} {'OK' if ok else '!!'}")
    print(f"6건 전부 위험 유지: {'PASS' if all6_ok else 'FAIL'}")

    def summarize(period_rows, label):
        print(f"\n=== {label} ===")
        triggered = [r for r in period_rows if r["ai_triggered"]]
        by_season = defaultdict(list)
        by_type = defaultdict(int)
        catch = fa = unknown = 0
        for r in triggered:
            by_season[r["season"]].append(r)
            for t in r["ai_corrected_types"]:
                by_type[t] += 1
            gt = ground_truth_freeze(datetime.fromisoformat(r["date"]).date(), r["ai_corrected_types"])
            if gt is True:
                catch += 1
            elif gt is False:
                fa += 1
            else:
                unknown += 1
        print(f"AI 추가 '주의' 날: {len(triggered)}건 (잡은날 {catch}, 오경보 {fa}, 실측자료없음 {unknown})")
        for season in sorted(by_season):
            print(f"  {season}: {len(by_season[season])}일")
        print("  유형별:", dict(by_type))
        feb7 = next((r for r in period_rows if r["date"] == "2025-02-07"), None)
        if feb7:
            print(f"  2025-02-07: base_level={feb7['base_level_name']} (기존 '위험' 6건 중 하나 — 기존 판정이 이미 포착)")

    summarize([r for r in rows if labeled(datetime.fromisoformat(r["date"]).date())], "573일(실적 기록 확보 기간) 재현")
    summarize([r for r in rows if datetime.fromisoformat(r["date"]).date() >= STN296_START.date()], "북부산 296 자료 있는 전체 동절기 재현")


if __name__ == "__main__":
    main()
