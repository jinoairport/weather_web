# -*- coding: utf-8 -*-
"""
[Phase 5] 573일 과거 재현에 ICE-09(AI 지면동결 예측)를 적용한다.
- 기존 판정(level/types)은 backtest.py와 똑같이 공항 METAR 아카이브로 계산 — 전혀 건드리지 않는다.
- ICE-09 예측 입력은 "그 날 북부산(296) 자기 자신의 관측값"을 쓰고(지시사항 그대로),
  그 겨울(season)을 제외하고 학습한 모델(leave-one-season-out, 누설 금지)로 예측한다.
- "노면 습윤" 조건(전날 12시~당일 06시 강수 또는 기온-이슬점 차 2.0℃ 이하)은 공항 METAR로 본다
  (판정 대상 노면 자체가 공항이므로 — judge() 안의 같은 조건과 같은 자료원).
- 참고용 "실측 기준 상한선": 모델 예측 대신 그 날 북부산 '실측' TS를 그대로 써서 같은 규칙 적용.
사용: python reproduce_573_ice09.py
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

from backtest import load, EVENTS, LABELED, labeled, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge, is_precip, dewpoint, ai_feature_row, ai_predict_one, CONFIG  # noqa: E402
from train_ground_model import (load_stn296, build_samples, build_matrix, fit_linear,  # noqa: E402
                                 BASE_FEATURE_NAMES, PREV_TS_FEATURE_NAMES, season_of, sunrise)

H = timedelta(hours=1)
STN296_START = datetime(2023, 1, 11, 1, 0)  # API가 돌려주는 가장 이른 시각(Phase 1에서 확인)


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


def build_holdout_models(all_base, all_prev, seasons_needed):
    models = {}
    for season in seasons_needed:
        train_base = [s for s in all_base if s["season"] != season]
        train_prev = [s for s in all_prev if s["season"] != season]
        if len(train_base) < 500 or len(train_prev) < 500:
            continue  # 학습 자료가 너무 적으면(해당 시즌 제외 후) 건너뜀
        Xb, yb = build_matrix(train_base, False)
        Xp, yp = build_matrix(train_prev, True)
        models[season] = {
            "without_prev_ts": {"feature_names": BASE_FEATURE_NAMES,
                                 "model": {"type": "linear", "coef": fit_linear(Xb, yb).tolist()}},
            "with_prev_ts": {"feature_names": PREV_TS_FEATURE_NAMES,
                              "model": {"type": "linear", "coef": fit_linear(Xp, yp).tolist()}},
        }
    return models


def ai_predict_for_day(by296, d0, sr, variant_set, prev_evening_ts):
    variant_name = "with_prev_ts" if prev_evening_ts is not None else "without_prev_ts"
    variant = variant_set[variant_name]
    preds = {}
    for k in range(0, 9):
        hour_dt = d0 + k * H
        feat_row = ai_feature_row(variant, hour_dt, by296, d0, H, sr, prev_evening_ts)
        if feat_row is None:
            continue
        preds[hour_dt] = ai_predict_one(variant, feat_row)
    return preds, variant_name


def airport_wet_check(airport_by, d0):
    window = [airport_by[t] for t in sorted(airport_by) if d0 - 12 * H <= t < d0 + 6 * H]
    wet_rain_hours = len([h for h in window if is_precip(h)])
    deps = []
    for h in window:
        t, rh = h.get("T"), h.get("RH")
        if t is None or rh is None or rh <= 0:
            continue
        td = dewpoint(t, rh)
        if td is not None:
            deps.append(t - td)
    dep_min = min(deps) if deps else None
    rain_ok = wet_rain_hours >= CONFIG["ICE09_wet_rain_hours"]
    dep_ok = dep_min is not None and dep_min <= CONFIG["ICE09_wet_max_dep"]
    return (rain_ok or dep_ok), wet_rain_hours, dep_min


def main():
    hours = load(sys.argv[1:] or [DEFAULT_ARCHIVE])
    airport_by = {h["dt"]: h for h in hours}
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()

    print("북부산(296) 자료 적재 중...")
    stn296_data = load_stn296()
    by296 = build_by296(stn296_data)
    all_base = build_samples(stn296_data)
    all_prev = [s for s in all_base if s["prev_evening_ts"] is not None]

    seasons_needed = sorted(set(s["season"] for s in all_base))
    season_models = build_holdout_models(all_base, all_prev, seasons_needed)
    print(f"held-out 모델 학습 완료: {list(season_models.keys())}")

    d = first + timedelta(days=1)
    rows = []
    no_stn296_days = 0
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            base = judge(hours, d)
            d0 = datetime.combine(d, datetime.min.time())
            season = season_of(d)
            ice09_available = False
            ice09_met = False
            ice09_met_actual = False
            below0 = 0
            below0_actual = 0
            wet = False
            min_pred = None

            morning_cov = sum(1 for k in range(0, 9) if (d0 + k * H) in by296)
            if season in season_models and morning_cov >= CONFIG["ICE09_min_hours"]:
                prev_evening_ts = by296.get(d0 - 6 * H, {}).get("TS")
                sr = sunrise(d)
                preds, variant_name = ai_predict_for_day(by296, d0, sr, season_models[season], prev_evening_ts)
                if len(preds) >= CONFIG["ICE09_min_hours"]:
                    ice09_available = True
                    below0 = sum(1 for v in preds.values() if v <= CONFIG["ICE09_ground_freeze"])
                    min_pred = min(preds.values())
                    wet, wet_rain_hours, wet_dep_min = airport_wet_check(airport_by, d0)
                    ice09_met = below0 >= CONFIG["ICE09_min_hours"] and wet

                    actual_ts = [by296[d0 + k * H]["TS"] for k in range(0, 9)
                                 if (d0 + k * H) in by296 and by296[d0 + k * H].get("TS") is not None]
                    if len(actual_ts) >= CONFIG["ICE09_min_hours"]:
                        below0_actual = sum(1 for v in actual_ts if v <= CONFIG["ICE09_ground_freeze"])
                        ice09_met_actual = below0_actual >= CONFIG["ICE09_min_hours"] and wet
            else:
                no_stn296_days += 1

            applied = base["level"] in (0, 1) and ice09_met
            applied_actual = base["level"] in (0, 1) and ice09_met_actual
            rows.append({
                "date": d.isoformat(), "season": season, "base_level": base["level"],
                "base_level_name": base["level_name"], "base_types": base["types"],
                "event": EVENTS.get(d.isoformat(), ""), "labeled": labeled(d),
                "ice09_available": ice09_available, "below0": below0, "wet": wet,
                "min_pred": min_pred, "applied": applied,
                "ice09_available_actual": ice09_available, "below0_actual": below0_actual,
                "applied_actual": applied_actual,
            })
        d += timedelta(days=1)

    # ---- 집계
    event_rows = {r["date"]: r for r in rows if r["event"]}
    print("\n=== 기존 '위험' 6건 유지 확인(ICE-09는 위험을 낮추거나 바꾸지 않음 — 그대로인지만 확인) ===")
    all6_ok = True
    for ev_date, ev_name in EVENTS.items():
        r = event_rows.get(ev_date)
        ok = r is not None and r["base_level"] == 3
        if not ok:
            all6_ok = False
        print(f"  {ev_date} ({ev_name}): base_level={r['base_level_name'] if r else '?'} {'OK' if ok else '!!'}")
    print(f"6건 전부 위험 유지: {'PASS' if all6_ok else 'FAIL'}")

    labeled_rows = [r for r in rows if r["labeled"]]
    baseline_watch = [r for r in labeled_rows if r["base_level"] >= 2 and not r["event"]]
    print(f"\n기존(ICE-09 적용 전) 기록 확보 기간 중 '주의 이상'(사건 제외) 일수: {len(baseline_watch)}일")

    added = [r for r in rows if r["applied"]]
    added_actual = [r for r in rows if r["applied_actual"]]
    print(f"\n=== ICE-09(모델 예측 기준)로 새로 '주의'가 되는 날: {len(added)}건 ===")
    by_season = defaultdict(list)
    for r in added:
        by_season[r["season"]].append(r)
    for season in sorted(by_season):
        lst = by_season[season]
        print(f"  {season}: {len(lst)}일")
        for r in lst:
            print(f"    {r['date']}  기존={r['base_level_name']}  예측 영하 {r['below0']}시간  "
                  f"최저예측 {r['min_pred']:.1f}C  wet={r['wet']}")

    print(f"\n=== 참고: 북부산 '실측' 지면온도 기준 상한선 — 새로 '주의'가 되는 날: {len(added_actual)}건 ===")
    by_season_actual = defaultdict(list)
    for r in added_actual:
        by_season_actual[r["season"]].append(r)
    for season in sorted(by_season_actual):
        print(f"  {season}: {len(by_season_actual[season])}일")

    avail_days = [r for r in rows if r["ice09_available"]]
    print(f"\nICE-09 계산 가능(북부산 자료 확보) 날: {len(avail_days)}/{len(rows)}일 "
          f"(station296 자료 시작: {STN296_START.date()} 이전 날은 전부 계산 불가)")

    print("\n(참고) season별 보유 holdout 모델:", sorted(season_models.keys()))


if __name__ == "__main__":
    main()
