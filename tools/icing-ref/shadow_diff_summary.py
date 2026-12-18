# -*- coding: utf-8 -*-
"""
[보고서용, 읽기 전용] data/icing-log의 모든 회차 기록에서
  - ai_applied == true (AI 보정이 실제로 단계를 끌어올린 회차)
  - ultra_shadow_differs == true (초단기예보로 덮어쓴 그림자 판정이 실제 판정과 달랐던 회차)
인 것만 날짜별로 뽑아 요약한다. data/icing-log를 읽기만 하고 아무 것도 쓰지 않는다
(출력은 콘솔 + docs/shadow_diff_summary.json, docs/shadow_diff_summary.md 뿐).

사용: python shadow_diff_summary.py
"""
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(HERE, "..", "..", "data", "icing-log")
OUT_JSON = os.path.join(HERE, "..", "..", "docs", "shadow_diff_summary.json")
OUT_MD = os.path.join(HERE, "..", "..", "docs", "shadow_diff_summary.md")

try:
    sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:
    pass


def load_all_logs():
    rows = []
    for fn in sorted(glob.glob(os.path.join(LOG_DIR, "*.json"))):
        try:
            with open(fn, encoding="utf-8") as f:
                entries = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            print(f"경고: {fn} 읽기 실패 — {e}", file=sys.stderr)
            continue
        for e in entries:
            e["_source_file"] = os.path.basename(fn)
            rows.append(e)
    return rows


def ai_applied_entry(e):
    return {
        "executed_at": e.get("executed_at"),
        "target": e.get("target"),
        "actual_level_name": e.get("level_name"),
        "actual_types": e.get("types"),
        "ai_corrected_types": e.get("ai_corrected_types"),
        "ai_min_pred_temp": e.get("ai_min_pred_temp"),
        "ai_min_pred_time": e.get("ai_min_pred_time"),
        "ai_model_version_v1": e.get("ai_model_version_v1"),
        "ai_model_version_v2": e.get("ai_model_version_v2"),
    }


def ultra_shadow_entry(e):
    return {
        "executed_at": e.get("executed_at"),
        "target": e.get("target"),
        "actual_level_name": e.get("level_name"),
        "actual_types": e.get("types"),
        "ultra_shadow_level_name": e.get("ultra_shadow_level_name"),
        "ultra_shadow_types": e.get("ultra_shadow_types"),
        "ultra_shadow_pty_overrides": e.get("ultra_shadow_pty_overrides"),
    }


def by_date(entries, date_field="target"):
    out = {}
    for e in entries:
        key = e.get(date_field) or "(알 수 없음)"
        out.setdefault(key, []).append(e)
    return dict(sorted(out.items()))


def main():
    rows = load_all_logs()
    print(f"판정 기록 전체: {len(rows)}건")

    ai_rows = [ai_applied_entry(e) for e in rows if e.get("ai_applied") is True]
    ultra_rows = [ultra_shadow_entry(e) for e in rows if e.get("ultra_shadow_differs") is True]

    ai_by_date = by_date(ai_rows)
    ultra_by_date = by_date(ultra_rows)

    print(f"ai_applied=true: {len(ai_rows)}건 / {len(ai_by_date)}일")
    print(f"ultra_shadow_differs=true: {len(ultra_rows)}건 / {len(ultra_by_date)}일")

    result = {
        "generated_at_note": "data/icing-log 전수 스캔(읽기 전용) 결과",
        "total_log_entries": len(rows),
        "ai_applied": {"count": len(ai_rows), "dates": len(ai_by_date), "by_date": ai_by_date},
        "ultra_shadow_differs": {"count": len(ultra_rows), "dates": len(ultra_by_date), "by_date": ultra_by_date},
    }

    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(f"저장: {OUT_JSON}")

    write_md(result)
    print(f"저장: {OUT_MD}")


def write_md(result):
    lines = []
    lines.append("# 그림자 비교 요약(ai_applied · ultra_shadow_differs)")
    lines.append("")
    lines.append("읽기 전용 스캔 — data/icing-log의 전체 판정 기록 중 AI 보정이 실제로 적용됐거나")
    lines.append("초단기예보 그림자 판정이 실제 판정과 달랐던 회차만 뽑았다. 판정 로직·운영 파일은")
    lines.append("건드리지 않는다.")
    lines.append("")
    lines.append(f"- 전체 판정 기록: {result['total_log_entries']}건")
    lines.append(f"- AI 보정 적용(ai_applied): {result['ai_applied']['count']}건 / {result['ai_applied']['dates']}일")
    lines.append(f"- 초단기예보 그림자 판정 차이(ultra_shadow_differs): "
                 f"{result['ultra_shadow_differs']['count']}건 / {result['ultra_shadow_differs']['dates']}일")
    lines.append("")

    lines.append("## AI 보정 적용(ai_applied=true) — 날짜별")
    lines.append("")
    if not result["ai_applied"]["by_date"]:
        lines.append("(해당 없음 — 이번 겨울 AI 보정이 실제로 단계를 끌어올린 회차 없음)")
    else:
        lines.append("| 대상일 | 실행 시각 | 실제 판정 | AI 보정 유형 | AI 예측 최저(시각) |")
        lines.append("|---|---|---|---|---|")
        for date, entries in result["ai_applied"]["by_date"].items():
            for e in entries:
                lines.append(
                    f"| {date} | {e['executed_at']} | {e['actual_level_name']}"
                    f"({', '.join(e['actual_types']) if e['actual_types'] else '-'}) | "
                    f"{', '.join(e['ai_corrected_types']) if e['ai_corrected_types'] else '-'} | "
                    f"{e['ai_min_pred_temp']}℃({e['ai_min_pred_time']}) |"
                )
    lines.append("")

    lines.append("## 초단기예보 그림자 판정 차이(ultra_shadow_differs=true) — 날짜별")
    lines.append("")
    if not result["ultra_shadow_differs"]["by_date"]:
        lines.append("(해당 없음 — 그림자 판정이 실제 판정과 다른 회차 없음)")
    else:
        lines.append("| 대상일 | 실행 시각 | 실제 판정 | 그림자 판정 | 강수형태 변경 |")
        lines.append("|---|---|---|---|---|")
        for date, entries in result["ultra_shadow_differs"]["by_date"].items():
            for e in entries:
                overrides = e.get("ultra_shadow_pty_overrides") or []
                ov_str = '; '.join(f"{o.get('dt')}: {o.get('base_pty')}→{o.get('chosen_pty')}" for o in overrides) or '-'
                lines.append(
                    f"| {date} | {e['executed_at']} | {e['actual_level_name']}"
                    f"({', '.join(e['actual_types']) if e['actual_types'] else '-'}) | "
                    f"{e['ultra_shadow_level_name']}"
                    f"({', '.join(e['ultra_shadow_types']) if e['ultra_shadow_types'] else '-'}) | {ov_str} |"
                )
    lines.append("")
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


if __name__ == "__main__":
    main()
