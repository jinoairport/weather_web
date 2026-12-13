# -*- coding: utf-8 -*-
"""
[보고서용 통계] 북부산(296) vs 서울(108) ASOS 시간자료로 최근 동절기(11~3월) 비교.
판정 로직·운영 파일은 건드리지 않는 순수 분석 스크립트. data/stn296, tools/data/stn108의
원자료만 읽어서 콘솔에 표와 요약을 찍는다(결과 요약은 compare_296_108_summary.md로도 저장).

주의: 북부산 TS(지면온도)는 공항 밖 흙·잔디 표면 관측값이며, 공항 포장 노면 온도가 아니다.

사용: python compare_296_108.py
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
DIR_296 = os.path.join(HERE, "..", "data", "stn296")
DIR_108 = os.path.join(HERE, "..", "data", "stn108")
OUT_MD = os.path.join(HERE, "..", "..", "data", "ai-model", "compare_296_108_summary.md")

FULL_SEASONS = ["2023-24", "2024-25", "2025-26"]  # 두 지점 모두 전체 구간 보유, 공정 비교
DAWN_START_H, DAWN_END_H = 0, 8  # "새벽" = 00~08시(KST, 자료가 이미 KST 시간자료)


def season_of(d):
    sy = d.year if d.month >= 11 else d.year - 1
    return f"{sy}-{(sy + 1) % 100:02d}"


def season_calendar_nights(season):
    """그 동절기(11/1~익년 3/31)에 해당하는 모든 달력 날짜(자료 유무와 무관)."""
    sy = int(season[:4])
    d = date(sy, 11, 1)
    end = date(sy + 1, 3, 31)
    out = []
    while d <= end:
        out.append(d)
        d += timedelta(days=1)
    return out


def load_station(data_dir):
    data = {}
    for fn in sorted(os.listdir(data_dir)):
        if not fn.endswith(".json"):
            continue
        with open(os.path.join(data_dir, fn), encoding="utf-8") as f:
            d = json.load(f)
        for tm, row in d.get("hours", {}).items():
            y, mo, da, hh = int(tm[:4]), int(tm[4:6]), int(tm[6:8]), int(tm[8:10])
            data[datetime(y, mo, da, hh)] = row
    return data


def dawn_nights(data, seasons):
    """판단일별(00~08시, KST) 최저기온(TA)·최저지면온도(TS, 있으면)를 모은다.
       '밤'은 그 날짜의 00~08시 중 TA 값이 한 시간이라도 있으면 포함한다(부분 결측이면
       있는 시간만으로 최저값을 계산 — 그 시간대가 통째로 결측인 날만 "결측 밤"으로 뺀다)."""
    by_day = {}
    for dt, row in data.items():
        if not (DAWN_START_H <= dt.hour <= DAWN_END_H):
            continue
        if dt.month not in (11, 12, 1, 2, 3):
            continue
        day = dt.date()
        s = season_of(dt)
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


def missing_count(nights, seasons):
    expected = set()
    for s in seasons:
        expected.update(season_calendar_nights(s))
    present = set(nights.keys())
    return len(expected - present), len(expected)


BINS = [
    ("-2℃ 이하", lambda t: t <= -2),
    ("-2℃ 초과~0℃ 이하", lambda t: -2 < t <= 0),
    ("0℃ 초과~2℃ 이하", lambda t: 0 < t <= 2),
    ("2℃ 초과", lambda t: t > 2),
]


def dist_rows(nights, with_ground=False):
    """겹치지 않는 4구간으로 분류. with_ground=True면 각 구간에서 지면온도 0℃ 이하 밤 수도 센다."""
    rows = []
    n = len(nights)
    for label, pred in BINS:
        bucket = [v for v in nights.values() if pred(v["ta_min"])]
        row = {"label": label, "n": len(bucket)}
        if with_ground:
            have_ts = [v for v in bucket if v["ts_min"] is not None]
            frozen = [v for v in have_ts if v["ts_min"] <= 0]
            row["ts_n"] = len(have_ts)
            row["ts_frozen"] = len(frozen)
        rows.append(row)
    assert sum(r["n"] for r in rows) == n, "구간 분류 합이 전체 밤 수와 다릅니다(겹침/누락 버그)"
    return rows, n


def main():
    lines = []  # 콘솔 + MD 공용 출력 버퍼

    def emit(s=""):
        print(s)
        lines.append(s)

    data296 = load_station(DIR_296)
    data108 = load_station(DIR_108)
    nights296 = dawn_nights(data296, FULL_SEASONS)
    nights108 = dawn_nights(data108, FULL_SEASONS)
    miss296, exp296 = missing_count(nights296, FULL_SEASONS)
    miss108, exp108 = missing_count(nights108, FULL_SEASONS)

    emit("# 북부산(296) vs 서울(108) 동절기 새벽 기온·지면온도 비교\n")
    emit(f"대상 동절기: {', '.join(FULL_SEASONS)} (11/1~익년 3/31, 달력상 {exp296}일)")
    emit(f"북부산 결측 밤(00~08시 자료 전혀 없음): {miss296}일 / 서울: {miss108}일\n")
    emit("**한계**: 북부산(296) 지면온도 포함 시간자료는 기상청 API허브·공공데이터포털(기상자료개방포털) "
         "모두에서 2023-01-11 이전 자료가 전혀 없다(관측소 신설 추정, 두 자료원 교차검증 완료). "
         "북부산 지면온도 학습·비교 자료는 **2023-01-11 이후 3개 동절기**로 한정된다.\n")

    rows296, n296 = dist_rows(nights296, with_ground=True)
    rows108, n108 = dist_rows(nights108, with_ground=False)

    emit("| 구간(새벽 최저기온) | 북부산 밤 수(비율) | 북부산 지면 0℃이하(비율*) | 서울 밤 수(비율) |")
    emit("|---|---|---|---|")
    for r296, r108 in zip(rows296, rows108):
        p296 = r296["n"] / n296 * 100 if n296 else 0
        p108 = r108["n"] / n108 * 100 if n108 else 0
        if r296["ts_n"]:
            gp = r296["ts_frozen"] / r296["ts_n"] * 100
            gcell = f"{r296['ts_frozen']}/{r296['ts_n']}일({gp:.1f}%)"
        else:
            gcell = "자료없음"
        emit(f"| {r296['label']} | {r296['n']}일({p296:.1f}%) | {gcell} | {r108['n']}일({p108:.1f}%) |")
    emit(f"| **합계** | **{n296}일(100%)** | — | **{n108}일(100%)** |\n")

    emit("\\* 그 구간에 속한 밤 중 지면온도 자료가 있는 밤을 분모로 한 비율.\n")
    emit("표 정의:")
    emit(f"- \"새벽\"은 {DAWN_START_H:02d}~{DAWN_END_H:02d}시(KST)를 뜻한다.")
    emit("- \"밤\"은 그 날짜의 새벽 시간대 중 기온(TA) 값이 하나라도 있는 날을 가리킨다. 그 시간대가 "
         "통째로 결측인 날은 위 표의 \"결측 밤\"으로 따로 빼고, 분포 구간 집계에는 포함하지 않았다.")
    emit("- 네 구간은 서로 겹치지 않으며 합은 전체 밤 수(100%)와 같다(자동 검증됨).")
    emit("- **북부산 지면온도(TS)는 공항 밖 흙·잔디 표면의 온도이며, 공항 포장 노면 온도가 아니다.** "
         "서울(108)은 지면온도 비교 없이 기온 분포만 참고용으로 실었다.\n")

    # [2] 북부산: 새벽 최저기온 영상(>0)인데 지면온도 0℃ 이하
    has_ts = {d: v for d, v in nights296.items() if v["ts_min"] is not None}
    n_has_ts = len(has_ts)
    miss = [d for d, v in has_ts.items() if v["ta_min"] > 0 and v["ts_min"] <= 0]
    emit(f"[2] 북부산: 지면온도 자료 있는 밤 {n_has_ts}일 중, "
         f"새벽 최저기온 영상(>0℃)인데 지면온도는 0℃ 이하: {len(miss)}일 "
         f"({len(miss)/n_has_ts*100:.1f}%)")

    # [3] 북부산: 새벽 최저기온 0~2℃인 밤 중 지면온도 결과
    band = {d: v for d, v in has_ts.items() if 0 < v["ta_min"] <= 2}
    n_band = len(band)
    froze = sum(1 for v in band.values() if v["ts_min"] <= 0)
    not_froze = n_band - froze
    emit(f"\n[3] 북부산: 새벽 최저기온 0~2℃인 밤 {n_band}일 중 "
         f"지면온도 0℃ 이하: {froze}일({froze/n_band*100:.1f}%) / "
         f"0℃ 초과: {not_froze}일({not_froze/n_band*100:.1f}%)")

    # [4] 북부산: 새벽 최저기온 0℃ 초과(영상)인 밤 전체 중 지면 0℃ 이하 비율
    above0_labels = ("0℃ 초과~2℃ 이하", "2℃ 초과")
    above0_n = sum(r["n"] for r in rows296 if r["label"] in above0_labels)
    above0_ts_n = sum(r["ts_n"] for r in rows296 if r["label"] in above0_labels)
    above0_frozen = sum(r["ts_frozen"] for r in rows296 if r["label"] in above0_labels)
    emit(f"\n[4] 북부산: 새벽 최저기온 0℃ 초과(영상)인 밤 {above0_n}일 중 "
         f"(지면온도 자료 있는 {above0_ts_n}일 기준) 지면 0℃ 이하: "
         f"{above0_frozen}일({above0_frozen/above0_ts_n*100:.1f}%)")

    emit("\n[보고서용 한 줄 요약]")
    le0_296 = sum(r["n"] for r in rows296 if r["label"] in ("-2℃ 이하", "-2℃ 초과~0℃ 이하"))
    le0_108 = sum(r["n"] for r in rows108 if r["label"] in ("-2℃ 이하", "-2℃ 초과~0℃ 이하"))
    emit(f"- 최근 3개 동절기 기준, 북부산 새벽(00~08시) 최저기온이 0℃ 이하인 밤은 "
         f"{n296}일 중 {le0_296}일({le0_296/n296*100:.0f}%), "
         f"서울은 {n108}일 중 {le0_108}일({le0_108/n108*100:.0f}%).")
    emit(f"- 북부산은 새벽 기온만 보면 영상(>0℃)인데 지면(흙·잔디)은 이미 0℃ 이하였던 밤이 "
         f"{n_has_ts}일 중 {len(miss)}일({len(miss)/n_has_ts*100:.0f}%) — 기온만으로는 이만큼을 놓침.")
    emit(f"- 북부산 새벽 최저기온이 0~2℃로 같아도, 지면(흙·잔디)이 얼었는지는 {n_band}일 중 "
         f"{froze}일({froze/n_band*100:.0f}%)만 0℃ 이하 — 같은 기온에서도 결과가 갈림.")
    emit(f"- 북부산 새벽 최저기온이 0℃ 초과인 밤 {above0_n}일 중 지면 0℃ 이하는 "
         f"{above0_frozen}일({above0_frozen/above0_ts_n*100:.1f}%) — 영상 기온에서도 결빙 가능성이 남음.")

    os.makedirs(os.path.dirname(OUT_MD), exist_ok=True)
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print(f"\n요약 저장: {OUT_MD}")


if __name__ == "__main__":
    main()
