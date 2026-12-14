# -*- coding: utf-8 -*-
"""
[분석 전용, 판정 로직·운영 파일 미변경] compare_296_108.py와 같은 기간(최근 3개 동절기,
11/1~익년 3/31)·같은 새벽 정의(00~08시 KST)로, 기존 4구간의 "-2℃ 이하"를
"-5℃ 이하"와 "-5℃ 초과~-2℃ 이하"로 나눈 5구간 표를 만든다.
전체 동절기 표 1개 + 한겨울(12~2월)만의 표 1개를 생성한다.
기존 compare_296_108_summary.md는 건드리지 않고 새 파일로만 저장한다(.json + .md).

사용: python compare_296_108_5bins.py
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
OUT_MD = os.path.join(HERE, "..", "..", "data", "ai-model", "compare_296_108_5bins.md")
OUT_JSON = os.path.join(HERE, "..", "..", "data", "ai-model", "compare_296_108_5bins.json")

FULL_SEASONS = ["2023-24", "2024-25", "2025-26"]
DAWN_START_H, DAWN_END_H = 0, 8  # "새벽" = 00~08시(KST)


def season_of(d):
    sy = d.year if d.month >= 11 else d.year - 1
    return f"{sy}-{(sy + 1) % 100:02d}"


def season_calendar_nights(season):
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


BINS5 = [
    ("-5℃ 이하", lambda t: t <= -5),
    ("-5℃ 초과~-2℃ 이하", lambda t: -5 < t <= -2),
    ("-2℃ 초과~0℃ 이하", lambda t: -2 < t <= 0),
    ("0℃ 초과~2℃ 이하", lambda t: 0 < t <= 2),
    ("2℃ 초과", lambda t: t > 2),
]


def dist_rows(nights, with_ground=False):
    rows = []
    n = len(nights)
    for label, pred in BINS5:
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


def n_winters(nights, seasons):
    """몇 개 겨울(season) 자료가 실제 포함됐는지(평균 계산용 분모)."""
    present = {v["season"] for v in nights.values()}
    return len(present & set(seasons)) or len(seasons)


def build_table(nights296, nights108, seasons, title, winter_only):
    rows296, n296 = dist_rows(nights296, with_ground=True)
    rows108, n108 = dist_rows(nights108, with_ground=False)
    nw = n_winters(nights296, seasons) or len(seasons)

    lines = []
    lines.append(f"## {title}")
    lines.append("")
    lines.append(f"대상: {', '.join(seasons)} ({'12~2월만' if winter_only else '11/1~익년 3/31'}), "
                 f"겨울 수 {nw}개 / 북부산 밤 수 {n296}일 / 서울 밤 수 {n108}일")
    lines.append("")
    lines.append("| 구간(새벽 최저기온) | 북부산 밤 수(비율) | 겨울당 평균(일) | 북부산 지면 0℃이하(비율*) | 서울 밤 수(비율) |")
    lines.append("|---|---|---|---|---|")
    table_rows = []
    for r296, r108 in zip(rows296, rows108):
        p296 = r296["n"] / n296 * 100 if n296 else 0
        p108 = r108["n"] / n108 * 100 if n108 else 0
        avg = r296["n"] / nw if nw else 0
        if r296["ts_n"]:
            gp = r296["ts_frozen"] / r296["ts_n"] * 100
            gcell = f"{r296['ts_frozen']}/{r296['ts_n']}일({gp:.1f}%)"
        else:
            gcell = "자료없음"
        lines.append(f"| {r296['label']} | {r296['n']}일({p296:.1f}%) | {avg:.1f} | {gcell} | {r108['n']}일({p108:.1f}%) |")
        table_rows.append({
            "label": r296["label"], "n296": r296["n"], "pct296": round(p296, 1),
            "avg_per_winter": round(avg, 1),
            "ts_n": r296["ts_n"], "ts_frozen": r296["ts_frozen"],
            "n108": r108["n"], "pct108": round(p108, 1),
        })
    lines.append(f"| **합계** | **{n296}일(100%)** | **{n296/nw:.1f}** | — | **{n108}일(100%)** |")
    lines.append("")
    lines.append("\\* 그 구간에 속한 밤 중 지면온도 자료가 있는 밤을 분모로 한 비율. "
                 "겨울당 평균은 소수점 1자리(분모: 해당 기간에 자료가 있는 겨울 수).")
    lines.append("")
    return "\n".join(lines), {
        "title": title, "seasons": seasons, "winter_only": winter_only,
        "n_winters": nw, "n296": n296, "n108": n108, "rows": table_rows,
    }


def main():
    data296 = load_station(DIR_296)
    data108 = load_station(DIR_108)
    nights296_full = dawn_nights(data296, FULL_SEASONS)
    nights108_full = dawn_nights(data108, FULL_SEASONS)

    md_sections = []
    json_out = {"definition": {
        "dawn_hours": f"{DAWN_START_H:02d}~{DAWN_END_H:02d}시(KST)",
        "seasons": FULL_SEASONS,
        "note": "북부산 지면온도(TS)는 공항 밖 흙·잔디 표면 온도이며 공항 포장 노면 온도가 아님. "
                "compare_296_108.py와 동일 기간·새벽 정의, -2℃ 이하 구간만 -5℃ 이하/-5~-2℃로 분리한 5구간판.",
    }}

    md_sections.append("# 북부산(296) vs 서울(108) 5구간(−5℃ 경계 포함) 새벽 분포\n")

    md1, j1 = build_table(nights296_full, nights108_full, FULL_SEASONS,
                           "전체 동절기(11/1~익년 3/31, 3개 동절기)", winter_only=False)
    md_sections.append(md1)
    json_out["full_season"] = j1

    nights296_w = {d: v for d, v in nights296_full.items() if d.month in (12, 1, 2)}
    nights108_w = {d: v for d, v in nights108_full.items() if d.month in (12, 1, 2)}
    md2, j2 = build_table(nights296_w, nights108_w, FULL_SEASONS,
                           "한겨울만(12~2월)", winter_only=True)
    md_sections.append(md2)
    json_out["midwinter_only"] = j2

    # 보고서용 한 줄 요약 2개
    full_rows = {r["label"]: r for r in j1["rows"]}
    le5 = full_rows["-5℃ 이하"]
    btw = full_rows["-5℃ 초과~-2℃ 이하"]
    summary_lines = [
        f"- 최근 3개 동절기 북부산 새벽(00~08시) 최저기온이 -5℃ 이하인 밤은 {j1['n296']}일 중 "
        f"{le5['n296']}일(겨울당 평균 {le5['avg_per_winter']}일, {le5['pct296']}%), "
        f"-5℃ 초과~-2℃ 이하는 {btw['n296']}일(겨울당 평균 {btw['avg_per_winter']}일, {btw['pct296']}%).",
        f"- 한겨울(12~2월)만 보면 -5℃ 이하 밤은 {j2['n296']}일 중 "
        f"{ {r['label']: r for r in j2['rows']}['-5℃ 이하']['n296']}일"
        f"(겨울당 평균 { {r['label']: r for r in j2['rows']}['-5℃ 이하']['avg_per_winter']}일).",
    ]
    md_sections.append("## 보고서용 한 줄 요약\n")
    md_sections.append("\n".join(summary_lines))
    json_out["summary_lines"] = summary_lines

    os.makedirs(os.path.dirname(OUT_MD), exist_ok=True)
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n\n".join(md_sections) + "\n")
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(json_out, f, ensure_ascii=False, indent=1)

    print("\n\n".join(md_sections))
    print(f"\n저장: {OUT_MD}")
    print(f"저장: {OUT_JSON}")


if __name__ == "__main__":
    main()
