# -*- coding: utf-8 -*-
"""보고서용 사례 추출 — AI 추가 '주의' 날 중 몇 건의 상세(예보 기온 대역, AI 예측, 실측, 하늘)."""
import os
import sys
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from backtest import load, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge, CONFIG  # noqa: E402
from train_ground_model import load_stn296, build_samples, build_matrix, fit_linear, \
    BASE_FEATURE_NAMES, PREV_TS_FEATURE_NAMES, season_of  # noqa: E402
from train_ground_model_v2 import build_samples_24h, build_matrix as build_matrix_v2, \
    FEATURE_NAMES as V2_FEATURE_NAMES  # noqa: E402
from reproduce_combined_ai import build_by296, build_holdout_models, STN296_START  # noqa: E402

H = timedelta(hours=1)
CANDIDATE_DATES = ["2023-01-15", "2023-02-20", "2024-01-05", "2024-02-14", "2025-01-20", "2025-12-05", "2026-01-10"]


def main():
    hours = load([DEFAULT_ARCHIVE])
    airport_by = {h["dt"]: h for h in hours}
    stn296_data = load_stn296()
    by296 = build_by296(stn296_data)
    all_v1_base = build_samples(stn296_data)
    all_v1_prev = [s for s in all_v1_base if s["prev_evening_ts"] is not None]
    all_v2 = build_samples_24h(stn296_data)
    seasons_needed = sorted(set(s["season"] for s in all_v1_base))
    season_models = build_holdout_models(all_v1_base, all_v1_prev, all_v2, seasons_needed)

    CONFIG["AI_THETA"], CONFIG["AI_K_HOURS"] = -0.3, 3
    d = STN296_START.date()
    last = max(hours, key=lambda h: h["dt"])["dt"].date()
    found = []
    while d <= last and len(found) < 6:
        if d.month in (11, 12, 1, 2, 3):
            base = judge(hours, d)
            if base["level"] in (0, 1):
                season = season_of(d)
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
                    CONFIG["AI_RULE_ENABLED"] = True
                    res = judge(list(merged_by.values()), d, ai_models=season_models[season])
                    CONFIG["AI_RULE_ENABLED"] = False
                    if res["ai"]["corrected_types"]:
                        morning_metar_t = [airport_by[t]["T"] for t in [d0 + k * H for k in range(9)] if t in airport_by]
                        actual_ts = [by296[t]["TS"] for t in [d0 + k * H for k in range(9)]
                                     if t in by296 and by296[t].get("TS") is not None]
                        skies = [by296[t].get("sky") for t in [d0 + k * H for k in range(9)] if t in by296]
                        found.append({
                            "date": d.isoformat(), "forecast_metar_t_range": (min(morning_metar_t), max(morning_metar_t)) if morning_metar_t else None,
                            "ai_min_pred": res["ai"]["min_pred_temp"], "ai_min_time": res["ai"]["min_pred_time"],
                            "actual_ts_min": min(actual_ts) if actual_ts else None,
                            "sky_mode": max(set(skies), key=skies.count) if skies else None,
                            "types": res["ai"]["corrected_types"],
                        })
        d += timedelta(days=1)

    for c in found:
        print(c)


if __name__ == "__main__":
    main()
