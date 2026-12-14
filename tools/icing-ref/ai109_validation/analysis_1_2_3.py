# -*- coding: utf-8 -*-
"""
[분석 전용, 판정 로직·운영 파일 수정·커밋·push 금지]
항목 1·2·3 — AI 지면온도 예측 성능(27일 밴드) + 전체기간 AI 추가 '주의' 날 재분류(가/나) +
(가) 그룹 상세 케이스 파일. 결과는 .json/.md로만 저장(.csv 금지).

사용: python analysis_1_2_3.py
"""
import json
import os
import sys
from datetime import datetime, timedelta, date

HERE = os.path.dirname(os.path.abspath(__file__))
REF = os.path.dirname(HERE)  # tools/icing-ref
sys.path.insert(0, REF)

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from backtest import load, EVENTS, labeled, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge, CONFIG  # noqa: E402
from train_ground_model import load_stn296, build_samples, build_matrix, fit_linear, \
    BASE_FEATURE_NAMES, PREV_TS_FEATURE_NAMES, season_of  # noqa: E402
from train_ground_model_v2 import build_samples_24h, build_matrix as build_matrix_v2, \
    FEATURE_NAMES as V2_FEATURE_NAMES  # noqa: E402
from reproduce_combined_ai import build_by296, build_holdout_models  # noqa: E402
import icing_rules  # noqa: E402

# icing_rules.judge()는 ai.hourly를 기록하지 않는다(그래프 표시용은 JS에만 있음) — 시간별
# AI 예측값을 뽑기 위해 ai_predict_range 호출 결과만 가로채는 런타임 몽키패치(파일 수정 아님,
# 이 분석 스크립트 프로세스 안에서만 유효).
_orig_ai_predict_range = icing_rules.ai_predict_range
_captured_ai_preds = {}


def _capturing_ai_predict_range(*args, **kwargs):
    result = _orig_ai_predict_range(*args, **kwargs)
    _captured_ai_preds['last'] = result
    return result


icing_rules.ai_predict_range = _capturing_ai_predict_range

H = timedelta(hours=1)
OUT_DIR = HERE
STN296_START = datetime(2023, 1, 11, 1, 0)  # reproduce_combined_ai.py와 동일한 "296 자료 있는 전체
# 동절기" 하한 — 이 기준 없이 돌리면 296 자료가 아예 없는 2022-23 시즌 앞부분(2022-12-02~2023-01-09
# 등)까지 세어져 실제보다 11일 더 많게 집계된다(초안에서 실제로 이 버그가 났던 것을 재실행 중 발견·수정).

WETNESS_TYPES = {"결빙형", "증발냉각", "노면영하", "재결빙", "물고임", "저녁결빙"}  # ①③⑤⑥⑦⑧
FROST_ONLY_TYPE = "서리"  # ④


def season_calendar_nights(season):
    sy = int(season[:4])
    d = date(sy, 11, 1)
    end = date(sy + 1, 3, 31)
    out = []
    while d <= end:
        out.append(d)
        d += timedelta(days=1)
    return out


def load_station_296():
    DIR_296 = os.path.join(REF, "..", "data", "stn296")
    data = {}
    for fn in sorted(os.listdir(DIR_296)):
        if not fn.endswith(".json"):
            continue
        with open(os.path.join(DIR_296, fn), encoding="utf-8") as f:
            d = json.load(f)
        for tm, row in d.get("hours", {}).items():
            y, mo, da, hh = int(tm[:4]), int(tm[4:6]), int(tm[6:8]), int(tm[8:10])
            data[datetime(y, mo, da, hh)] = row
    return data


def dawn_nights_296(data296_raw, seasons):
    by_day = {}
    for dt, row in data296_raw.items():
        if not (0 <= dt.hour <= 8):
            continue
        if dt.month not in (11, 12, 1, 2, 3):
            continue
        s = season_of(dt.date()) if False else None
        day = dt.date()
        sy = day.year if day.month >= 11 else day.year - 1
        s = f"{sy}-{(sy + 1) % 100:02d}"
        if s not in seasons:
            continue
        ta = row.get("TA")
        ts = row.get("TS")
        rec = by_day.setdefault(day, {"season": s, "ta_list": [], "ts_list": []})
        if ta is not None:
            rec["ta_list"].append(ta)
        if ts is not None:
            rec["ts_list"].append(ts)
    nights = {}
    for day, rec in by_day.items():
        if not rec["ta_list"]:
            continue
        nights[day] = {
            "season": rec["season"],
            "ta_min": min(rec["ta_list"]),
            "ts_min": min(rec["ts_list"]) if rec["ts_list"] else None,
        }
    return nights


def main():
    FULL_SEASONS = ["2023-24", "2024-25", "2025-26"]

    # ---------- 공통 준비: leave-one-season-out AI 모델, 공항 METAR, 북부산 296 ----------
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

    def ai_min_pred_for_date(d, season):
        """그 날짜(d, date 객체) 00~08시 구간의 AI 예측 지면온도 최저값 — base_level과 무관하게
           judge()가 항상 계산하는 ai.min_pred_temp를 그대로 쓴다(해당 윈터 제외 학습 모델 사용)."""
        if season not in season_models:
            return None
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
        res = judge(list(merged_by.values()), d, ai_models=season_models[season])
        return res["ai"].get("min_pred_temp"), res

    # ========== 항목 1: 27일 밴드(새벽 최저기온 0~2℃) AI 예측 성능 ==========
    nights296 = dawn_nights_296(load_station_296(), FULL_SEASONS)
    band = {d: v for d, v in nights296.items() if v["ts_min"] is not None and 0 < v["ta_min"] <= 2}
    froze = {d: v for d, v in band.items() if v["ts_min"] <= 0}      # 27일(기대)
    not_froze = {d: v for d, v in band.items() if v["ts_min"] > 0}   # 20일(기대)

    item1_rows = []
    hit = miss = 0
    for d, v in sorted(froze.items()):
        pred, _ = ai_min_pred_for_date(d, v["season"])
        caught = (pred is not None and pred <= 0.0)
        if caught:
            hit += 1
        else:
            miss += 1
        item1_rows.append({"date": d.isoformat(), "group": "frozen(실제 0이하)", "season": v["season"],
                            "ta_min": v["ta_min"], "ts_min_actual": v["ts_min"],
                            "ai_pred_min": pred, "ai_caught": caught})

    fp = ok = 0
    for d, v in sorted(not_froze.items()):
        pred, _ = ai_min_pred_for_date(d, v["season"])
        false_pos = (pred is not None and pred <= 0.0)
        if false_pos:
            fp += 1
        else:
            ok += 1
        item1_rows.append({"date": d.isoformat(), "group": "not_frozen(실제 0초과)", "season": v["season"],
                            "ta_min": v["ta_min"], "ts_min_actual": v["ts_min"],
                            "ai_pred_min": pred, "ai_false_positive": false_pos})

    item1_summary = {
        "band_definition": "새벽(00~08시 KST) 최저 기온 0~2℃ & 북부산 지면온도 자료 있음",
        "n_frozen_actual": len(froze), "n_not_frozen_actual": len(not_froze),
        "ai_hit_of_frozen": hit, "ai_miss_of_frozen": miss,
        "ai_hit_rate_pct": round(hit / len(froze) * 100, 1) if froze else None,
        "ai_false_positive_in_not_frozen": fp, "ai_true_negative_in_not_frozen": ok,
    }

    # ========== 항목 2: 전체기간(296 자료 있는 전체 동절기) AI 추가 '주의' 날 재분류 ==========
    stn296_full_data = stn296_data
    ta_set = sorted(set(s["season"] for s in build_samples(stn296_full_data)))
    group_a_rows = []  # (가) ①③⑤⑥⑦⑧
    group_b_count = 0  # (나) ④ 서리만

    d_cur = max(first + timedelta(days=1), STN296_START.date())
    group_b_dates = []
    while d_cur <= last:
        if d_cur.month in (11, 12, 1, 2, 3):
            base = judge(hours, d_cur)
            if base["level"] in (0, 1):
                season = (lambda dd: f"{dd.year if dd.month>=11 else dd.year-1}-{(dd.year+1 if dd.month>=11 else dd.year)%100:02d}")(d_cur)
                if season in season_models:
                    pred, res = ai_min_pred_for_date(d_cur, season)
                    corrected = res["ai"].get("corrected_types") or []
                    if corrected:
                        is_wetness = any(t in WETNESS_TYPES for t in corrected)
                        is_frost_only = corrected == [FROST_ONLY_TYPE]
                        actual_min = None
                        d0 = datetime.combine(d_cur, datetime.min.time())
                        ts_vals = [by296[t]["TS"] for t in [d0 + k * H for k in range(9)]
                                   if t in by296 and by296[t].get("TS") is not None]
                        if ts_vals:
                            actual_min = min(ts_vals)
                        rec_date = d_cur.isoformat()
                        in_record_period = labeled(d_cur)
                        if is_wetness:
                            group_a_rows.append({
                                "date": rec_date, "corrected_types": corrected,
                                "in_response_record_period": in_record_period,
                                "response_record_event": EVENTS.get(rec_date, None),
                                "actual_ground_min": actual_min,
                                "actual_ground_le0": (actual_min is not None and actual_min <= 0.0),
                            })
                        elif is_frost_only:
                            group_b_count += 1
                            group_b_dates.append(rec_date)
        d_cur += timedelta(days=1)

    # ========== 항목 3: (가) 그룹 상세 케이스 파일 ==========
    case_files = []
    for row in group_a_rows:
        d_iso = row["date"]
        y, mo, da = [int(x) for x in d_iso.split("-")]
        d_date = date(y, mo, da)
        d0 = datetime.combine(d_date, datetime.min.time())
        # 전날 12시 ~ 당일 12시(저녁결빙 규칙의 강수 판단 구간 d0-12H~d0-4H를 포함하도록 12시부터)
        win = [d0 - 12 * H + k * H for k in range(25)]
        metar_rows = []
        for t in win:
            if t in airport_by:
                r = airport_by[t]
                metar_rows.append({"dt": t.isoformat(), "T": r.get("T"), "Td": r.get("Td"),
                                    "wsd": r.get("wsd"), "sky": r.get("sky"), "pty": r.get("pty"),
                                    "pcp": r.get("pcp")})
        # 전날 강수(오후·저녁) 요약
        rain_hours = [m for m in metar_rows if (m["pty"] or 0) > 0 or (m["pcp"] or 0) > 0]
        rain_summary = None
        if rain_hours:
            rain_summary = {
                "start": rain_hours[0]["dt"], "end": rain_hours[-1]["dt"],
                "hours": len(rain_hours),
                "total_mm": round(sum(m["pcp"] or 0 for m in rain_hours), 1),
            }
        # AI 예측 vs 북부산 실측 지면온도, 시간별(18시~12시)
        pred_vs_actual = []
        season = row.get("_season")
        # season 재계산
        sy = d_date.year if d_date.month >= 11 else d_date.year - 1
        season = f"{sy}-{(sy + 1) % 100:02d}"
        if season in season_models:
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
            res = judge(list(merged_by.values()), d_date, ai_models=season_models[season])
            # icing_rules.judge()는 ai.hourly를 기록하지 않으므로(모듈 상단에서 몽키패치해둔)
            # ai_predict_range 호출 결과를 그대로 가져온다 — judge() 내부와 완전히 같은 호출.
            hourly = _captured_ai_preds.get('last') or {}
            for t in win:
                val = hourly.get(t)
                val = round(val, 1) if val is not None else None
                actual = by296.get(t, {}).get("TS")
                pred_vs_actual.append({"dt": t.isoformat(), "ai_pred": val, "actual_296": actual})

        sunrise = None  # judge() 결과의 sunrise는 대상일 기준으로만 제공 — 참고용, 아래 res 사용
        recover_time = None
        for m in metar_rows:
            if m["T"] is not None and m["T"] > 0 and m["dt"] >= d0.isoformat():
                recover_time = m["dt"]
                break

        case_files.append({
            "date": d_iso,
            "in_response_record_period": row["in_response_record_period"],
            "response_record_event": row["response_record_event"],
            "corrected_types": row["corrected_types"],
            "actual_ground_min": row["actual_ground_min"],
            "prior_day_rainfall": rain_summary,
            "dawn_metar": metar_rows,
            "ai_pred_vs_actual_296": pred_vs_actual,
            "ground_recovery_time_above_0": recover_time,
        })

    out = {
        "item1_27night_band": {"summary": item1_summary, "rows": item1_rows},
        "item2_group_a_wetness_confirmed": group_a_rows,
        "item2_group_b_frost_only_count": group_b_count,
        "item2_group_b_dates": group_b_dates,
        "item3_case_files": case_files,
    }
    out_path = os.path.join(OUT_DIR, "result.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1, default=str)
    print(f"저장: {out_path}")
    print(f"[항목1] frozen={len(froze)} hit={hit} miss={miss} hit_rate={item1_summary['ai_hit_rate_pct']}% "
          f"| not_frozen={len(not_froze)} false_positive={fp}")
    print(f"[항목2] (가) wetness-confirmed: {len(group_a_rows)}건 / (나) 서리만: {group_b_count}건")
    for r in group_a_rows:
        print(f"  (가) {r['date']} types={r['corrected_types']} actual_min={r['actual_ground_min']} "
              f"기록기간={r['in_response_record_period']} 기록={r['response_record_event']}")


if __name__ == "__main__":
    main()
