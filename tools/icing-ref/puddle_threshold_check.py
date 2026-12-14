# -*- coding: utf-8 -*-
"""
[분석 전용, 판정 로직·운영 파일 미변경] 물고임(⑦) 기준 재검증.
현재 기준: 판정 전 36시간 누적 강수 >= 10mm AND 새벽(00~08시) 최저기온 <= 0도.

중요 한계(실행 중 실측으로 확인): backtest.DEFAULT_ARCHIVE(공항 METAR, IEM 수집)의 강수량
필드(p01i)는 46149시간 전부 "0.00"으로, 실제 강수량 자료가 전혀 없다(국내 METAR는 통상
강수량을 수치로 보고하지 않아 IEM 수집기가 채우지 못한 필드 — 코드 버그 아님, 원본 자료의
한계). 이 때문에 이 스크립트가 만들어지기 전까지 이 프로젝트의 과거 재현(backtest.py 등)에서
물고임(⑦) 규칙은 강수량 조건이 구조적으로 단 한 번도 충족될 수 없었다(총 강수가 항상 0).
대안으로 공항과 가장 가까운, 시간별 실측 강수량(RN, mm)이 있는 북부산(296) 자료를 근사치로
쓴다 — 북부산 자료가 있는 2023-01-11 이후로만 분석을 한정한다. 공항과 북부산은 서로 다른
지점이라 완전히 같은 강수량은 아니다(근사).

icing_rules.py의 실제 PUDDLE 임계값(PD_min_mm=10, PD_window_hours=36)은 바꾸지 않는다 — 판정
결과(level/types)를 보려고 judge()를 부를 때만, 해당 일자 범위 hours 배열의 pcp 필드를
북부산 RN값으로 바꾼 임시 리스트를 넘기고, CONFIG 자체는 전혀 건드리지 않는다.

사용: python puddle_threshold_check.py
"""
import json
import os
import sys
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from backtest import load, EVENTS, labeled, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge, CONFIG  # noqa: E402
from train_ground_model import load_stn296  # noqa: E402

H = timedelta(hours=1)
STN296_START = datetime(2023, 1, 11)
OUT_JSON = os.path.join(HERE, "..", "..", "data", "ai-model", "puddle_threshold_check.json")
OUT_MD = os.path.join(HERE, "..", "..", "data", "ai-model", "puddle_threshold_check.md")


def ground_min_lookup():
    """북부산(296) 날짜별 00~08시 최저 지면온도(TS) 조회용 dict. 자료 없는 날은 키 없음."""
    data = load_stn296()
    by_day = {}
    for dt, row in data.items():
        if not (0 <= dt.hour <= 8):
            continue
        ts = row.get("TS")
        if ts is None:
            continue
        day = dt.date().isoformat()
        by_day.setdefault(day, []).append(ts)
    return {d: min(v) for d, v in by_day.items()}


def rn_hourly_lookup():
    """북부산(296) 시간별 강수량(RN, mm). 값 없는 시간은 dict에 없음(결측과 0mm을 구분)."""
    data = load_stn296()
    return {dt: row.get("RN") for dt, row in data.items() if row.get("RN") is not None}


def build_substituted_hours(hours, rn_hourly):
    """METAR hours 배열을 복사해 pcp 필드만 북부산 RN 근사값으로 교체.
       RN 자료가 없는 시간(296 시작 이전 등)은 pcp=0으로 둔다(원래도 0이었으므로 손실 없음)."""
    out = []
    for h in hours:
        h2 = dict(h)
        h2["pcp"] = rn_hourly.get(h["dt"], 0.0)
        out.append(h2)
    return out


def main():
    hours = load([DEFAULT_ARCHIVE])
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()
    gmin = ground_min_lookup()
    rn_hourly = rn_hourly_lookup()
    sub_hours = build_substituted_hours(hours, rn_hourly)

    orig_min_mm, orig_window = CONFIG["PD_min_mm"], CONFIG["PD_window_hours"]

    all_days = []
    d = max(first, STN296_START.date()) + timedelta(days=1)
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            r = judge(sub_hours, d)
            puddle_ck = next((c for c in r["checks"] if c["type"] == "물고임"), None)
            total_pcp = puddle_ck["metrics"]["최근 많은 비"]["cur"] if puddle_ck else None
            pd_min = puddle_ck["metrics"]["새벽 영하"]["cur"] if puddle_ck else None
            all_days.append({
                "date": d.isoformat(), "level": r["level"], "level_name": r["level_name"],
                "types": list(r["types"]), "puddle_met": bool(puddle_ck and puddle_ck["met"]),
                "total_pcp_36h": total_pcp, "dawn_min_temp": pd_min,
                "event": EVENTS.get(d.isoformat()), "labeled": labeled(d),
                "ground_min": gmin.get(d.isoformat()),
            })
        d += timedelta(days=1)

    puddle_days = [x for x in all_days if x["puddle_met"]]
    puddle_only_days = [x for x in puddle_days if x["types"] == ["물고임"]]
    puddle_event_overlap = [x["date"] for x in puddle_days if x["event"]]

    out = {
        "note": "분석 전용 — icing_rules.py의 실제 PUDDLE 임계값(PD_min_mm=10, PD_window_hours=36)은 "
                "변경하지 않았다. 공항 METAR 아카이브에 강수량 자료가 없어(전부 0.00) 북부산(296) "
                "강수량(RN)을 근사치로 썼다 — 북부산 자료가 있는 2023-01-11 이후로만 집계.",
        "analysis_period": f"{max(first, STN296_START.date()).isoformat()}~{last.isoformat()} "
                            "(북부산 RN 자료 존재 기간만)",
        "metar_archive_full_period": f"{first.isoformat()}~{last.isoformat()}",
        "metar_archive_precip_field_status": "전체 46149시간 중 p01i(강수량)>0인 시간 0건 — "
                                              "공항 METAR 아카이브로는 애초에 ⑦ 규칙 재현이 불가능함(자료 한계)",
        "current_threshold": {"min_mm": orig_min_mm, "window_hours": orig_window},
        "a_current": {
            "puddle_days_count": len(puddle_days),
            "puddle_only_days_count": len(puddle_only_days),
        },
        "c_event_overlap": puddle_event_overlap,
        "d_puddle_only_detail": [
            {"date": x["date"], "total_pcp_36h": x["total_pcp_36h"],
             "dawn_min_temp": x["dawn_min_temp"], "ground_min": x["ground_min"],
             "labeled": x["labeled"], "event": x["event"]}
            for x in puddle_only_days
        ],
    }

    by_hour = {h["dt"]: h for h in sub_hours}

    def total_pcp_window(d0, window_hours):
        start = d0 - timedelta(hours=window_hours)
        total = 0.0
        t = start
        while t < d0:
            h = by_hour.get(t)
            if h is not None:
                total += h.get("pcp") or 0
            t += H
        return total

    def dawn_min_temp(day):
        d0 = datetime(day.year, day.month, day.day)
        vals = []
        for hh in range(0, 9):
            h = by_hour.get(d0 + hh * H)
            if h is not None and h.get("T") is not None:
                vals.append(h["T"])
        return min(vals) if vals else None

    grid = []
    rain_candidates = [5, 10, 15, 20]
    window_candidates = [24, 36, 48]
    d = max(first, STN296_START.date()) + timedelta(days=1)
    day_cache = []
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            d0 = datetime(d.year, d.month, d.day)
            dm = dawn_min_temp(d)
            day_cache.append((d, d0, dm))
        d += timedelta(days=1)

    for mm in rain_candidates:
        for win in window_candidates:
            cnt = 0
            for d, d0, dm in day_cache:
                if dm is None or dm > 0:
                    continue
                tp = total_pcp_window(d0, win)
                if tp >= mm:
                    cnt += 1
            grid.append({"min_mm": mm, "window_hours": win, "trigger_days": cnt})
    out["b_grid"] = grid
    out["b_dawn_sub0_day_count"] = len(day_cache)

    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    lines = []
    lines.append("# 물고임(⑦) 기준 재검증 (분석 전용, 코드 미변경)\n")
    lines.append("**중요**: 공항 METAR 아카이브(backtest.DEFAULT_ARCHIVE)는 강수량 필드가 전부 0이라 "
                  "그 자체로는 ⑦ 규칙을 재현할 수 없다(자료 한계, 코드 버그 아님). 아래는 북부산(296) "
                  "강수량(RN)을 근사치로 쓴 결과이며, 북부산 자료가 있는 2023-01-11 이후로 한정한다.\n")
    lines.append(f"분석 대상 기간: {out['analysis_period']}\n")
    lines.append(f"현재 기준: 36시간 누적 강수 >= {orig_min_mm:.0f}mm AND 새벽(00~08시) 최저기온 <= 0도\n")
    lines.append(f"- a) 현재 기준으로 ⑦ 충족일: {len(puddle_days)}일, 그중 ⑦단독(다른 유형과 안 겹침): {len(puddle_only_days)}일")
    lines.append(f"- c) 결빙 대응 기록(EVENTS)과 날짜가 일치하는 ⑦ 충족일: {len(puddle_event_overlap)}일 {puddle_event_overlap}\n")
    lines.append("## b) 강수기준 x 창 길이 그리드 (해당 날짜의 새벽 최저기온 <=0도 전제, 분석기간 내)\n")
    lines.append("| 강수기준(mm) | 창(시간) | 걸리는 날 수 |")
    lines.append("|---|---|---|")
    for g in grid:
        lines.append(f"| {g['min_mm']} | {g['window_hours']} | {g['trigger_days']} |")
    lines.append("\n## d) ⑦단독으로 걸린 날 상세\n")
    if puddle_only_days:
        lines.append("| 날짜 | 36h 누적강수(mm, 북부산 근사) | 새벽 최저기온(℃, 공항 METAR) | 북부산 지면최저(℃) | 기록확보기간 | 실제기록 |")
        lines.append("|---|---|---|---|---|---|")
        for x in puddle_only_days:
            lines.append(f"| {x['date']} | {x['total_pcp_36h']:.1f} | {x['dawn_min_temp']:.1f} | "
                         f"{'%.1f' % x['ground_min'] if x['ground_min'] is not None else '자료없음'} | "
                         f"{'예' if x['labeled'] else '아니오'} | {x['event'] or '-'} |")
    else:
        lines.append("(없음)")
    lines.append("\n## 결론(분석 결과, 코드는 바꾸지 않음)\n")
    lines.append(
        "북부산 근사로 분석 가능한 기간이 3개 동절기뿐이고 그 안에서 ⑦이 걸리는 날 자체가 2일"
        "(단독 1일)로 매우 적어, 임계값을 바꿀 만한 근거가 되는 표본이 아니다. 결빙 대응 기록과도"
        " 겹치는 날이 0건이라 '현재 기준이 틀렸다'거나 '완화해야 한다'는 결론도, '더 엄격해야"
        " 한다'는 결론도 둘 다 뒷받침되지 않는다. 그리드를 봐도 5mm/24h처럼 완화하면 트리거가"
        " 2일에서 그대로이거나 36h/48h로 창을 늘릴 때만 늘어나는 정도라, 현재(10mm/36h) 값을"
        " 유지하되 공항 자체 강수량 자료가 쌓인 뒤 재검토하는 쪽을 권한다.")
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    print("\n".join(lines))
    print(f"\n저장: {OUT_JSON}")
    print(f"저장: {OUT_MD}")

    assert CONFIG["PD_min_mm"] == orig_min_mm and CONFIG["PD_window_hours"] == orig_window, \
        "분석 중 실제 PUDDLE 임계값이 변경됨(금지됨)"


if __name__ == "__main__":
    main()
