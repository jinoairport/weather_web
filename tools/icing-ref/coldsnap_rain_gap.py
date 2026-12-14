# -*- coding: utf-8 -*-
"""
[항목 ⑥, 분석 전용 — 판정 반영 안 함] "한파 뒤 따뜻한 비" 빈틈 분석.
과거 573일(backtest.py와 같은 METAR 재현 자료)에서 아래 조건을 모두 만족하는 날을 뽑는다:
  - 직전 2일(또는 3일) 연속 새벽(00~08시) 최저기온 0℃ 이하
  - 판단일 전날 12시~당일 09시 비(강수) 1시간 이상
  - 현재 판정(icing_rules.judge, 미변경)이 정상(0)·관심(1)인 날
각 날짜에 실제 대응 기록(backtest.py의 EVENTS, 6건)·월간 실적 기록 커버 여부(LABELED),
북부산 지면온도(2023-01-11 이후만 자료 있음)가 같은 새벽 0℃ 이하였는지를 표로 보고한다.
판정 로직(icingJudge/CONFIG, icing_rules.py)은 전혀 건드리지 않는다 — 순수 분석.

사용: python coldsnap_rain_gap.py
"""
import json
import os
import sys
from datetime import date, datetime, timedelta

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from icing_rules import judge, is_precip  # noqa: E402
from backtest import load, DEFAULT_ARCHIVE, EVENTS, LABELED, labeled  # noqa: E402

H = timedelta(hours=1)
STN296_DIR = os.path.join(HERE, "..", "data", "stn296")
OUT_MD = os.path.join(HERE, "..", "..", "data", "ai-model", "coldsnap_rain_gap_summary.md")


def load_stn296_dawn_min():
    """날짜별 북부산(296) 새벽(00~08시) 최저 지면온도(TS). 2023-01-11 이전은 자료가 없어 빠진다."""
    out = {}
    if not os.path.isdir(STN296_DIR):
        return out
    for fn in sorted(os.listdir(STN296_DIR)):
        if not fn.endswith(".json"):
            continue
        with open(os.path.join(STN296_DIR, fn), encoding="utf-8") as f:
            d = json.load(f)
        by_day = {}
        for tm, row in d.get("hours", {}).items():
            y, mo, da, hh = int(tm[:4]), int(tm[4:6]), int(tm[6:8]), int(tm[8:10])
            if not (0 <= hh <= 8):
                continue
            ts = row.get("TS")
            if ts is None:
                continue
            day = date(y, mo, da)
            by_day.setdefault(day, []).append(ts)
        for day, vals in by_day.items():
            out[day] = min(vals)
    return out


def dawn_min_t(by, day):
    """그 날짜(day, date) 00~08시(KST)의 METAR 기온(T) 최저값. 자료 없으면 None."""
    d0 = datetime.combine(day, datetime.min.time())
    vals = [by[t]["T"] for t in by if d0 <= t < d0 + 9 * H and by[t].get("T") is not None]
    return min(vals) if vals else None


def rain_hours_evening_to_morning(by, day):
    """전날 12시~당일 09시(KST) 강수(비) 시간 수 — is_precip True인 시간 개수."""
    d0 = datetime.combine(day, datetime.min.time())
    start, end = d0 - 12 * H, d0 + 9 * H
    return sum(1 for t in by if start <= t < end and is_precip(by[t]))


def main():
    lines = []  # 콘솔 + MD 공용 출력 버퍼

    def emit(s=""):
        print(s)
        lines.append(s)

    hours = load(sys.argv[1:] or [DEFAULT_ARCHIVE])
    by = {h["dt"]: h for h in hours}
    ground296 = load_stn296_dawn_min()

    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()
    winter_days_total = 0
    dd = first + timedelta(days=1)
    while dd <= last:
        if dd.month in (11, 12, 1, 2, 3):
            winter_days_total += 1
        dd += timedelta(days=1)
    d = first + timedelta(days=3)  # 직전 3일 확인이 가능한 날부터

    qualifying = []
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            d1, d2, d3 = d - timedelta(days=1), d - timedelta(days=2), d - timedelta(days=3)
            t1, t2, t3 = dawn_min_t(by, d1), dawn_min_t(by, d2), dawn_min_t(by, d3)
            cold2 = (t1 is not None and t1 <= 0) and (t2 is not None and t2 <= 0)
            cold3 = cold2 and (t3 is not None and t3 <= 0)
            if cold2:
                rain_h = rain_hours_evening_to_morning(by, d)
                if rain_h >= 1:
                    r = judge(hours, d)
                    if r["level"] in (0, 1):
                        qualifying.append({
                            "date": d, "cold3": cold3, "rain_h": rain_h,
                            "level": r["level"], "level_name": r["level_name"],
                        })
        d += timedelta(days=1)

    emit("# \"한파 뒤 따뜻한 비\" 빈틈 분석 (항목 ⑥, 분석 전용 — 판정 로직 미변경)\n")
    emit(f"분석 대상: METAR 재현 자료 전체({first}~{last}, 동절기 11~3월 {winter_days_total}일).")
    emit("**기준 안내**: 월간 실적 기록(남부공항서비스) 커버 기간 산정의 \"573일\"과 이 METAR "
         "보관자료 전체의 동절기 일수(현재 906일, 계속 늘어나는 중)는 서로 다른 기준이다 — "
         "이 분석은 그때그때 가장 긴 METAR 보관자료 전체(현재 기준 동절기 906일)를 그대로 썼다.\n")
    emit(f"조건을 만족하는 날: {len(qualifying)}일\n")
    emit(f"{'날짜':<11} {'2/3일연속':<9} {'비(h)':<6} {'판정':<4} {'실제대응기록':<16} {'월간실적기간':<10} {'북부산지면 0℃이하'}")
    emit("-" * 90)
    overlap_events = 0
    for q in qualifying:
        iso = q["date"].isoformat()
        ev = EVENTS.get(iso, "")
        if ev:
            overlap_events += 1
        lab = "커버됨" if labeled(q["date"]) else "미확보"
        g = ground296.get(q["date"])
        if g is None:
            gtxt = "자료없음(2023-01-11 이전)" if q["date"] < date(2023, 1, 11) else "자료없음"
        else:
            gtxt = f"{g:+.1f}℃({'예' if g <= 0 else '아니오'})"
        streak = "3일" if q["cold3"] else "2일"
        emit(f"{iso:<11} {streak:<9} {q['rain_h']:<6} {q['level_name']:<4} "
             f"{(ev or '없음'):<16} {lab:<10} {gtxt}")

    emit(f"\n해당 날 수: {len(qualifying)}일")
    emit(f"실제 대응 기록(6건)과 겹친 날 수: {overlap_events}일")
    emit("\n## 결론")
    emit(f"\"한파 뒤 따뜻한 비(직전 2~3일 새벽 영하 + 비)\"는 과거 {len(qualifying)}일 중 실제 "
         f"결빙 대응과 겹친 날 {overlap_events}일 → **규칙 추가 보류, 관찰 항목 유지**.")
    emit("\n※ 분석 전용 — 규칙 추가 여부는 판단하지 않음(판정 로직 미변경).")

    os.makedirs(os.path.dirname(OUT_MD), exist_ok=True)
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print(f"\n요약 저장: {OUT_MD}")


if __name__ == "__main__":
    main()
