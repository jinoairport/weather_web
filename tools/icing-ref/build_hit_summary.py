# -*- coding: utf-8 -*-
"""
[③ 적중 결과 자동 집계] icing.html의 buildHitSummaryHtml()과 정의가 완전히 같아야 한다 —
한쪽만 고치면 화면 표와 4월 보고서용 data/report/hit_summary.json이 어긋난다(같이 고칠 것).

판정 기록(data/icing-log/*.json) + 점검 결과(Apps Script doGet, 메모·입력자 미포함)를 대상일
기준으로 맞대어 월별 적중·오경보·놓침·확인못함·미입력을 집계해 data/report/hit_summary.json으로
저장한다. 판정 로직에는 전혀 쓰이지 않는 사후 집계용 스크립트.

사용: python build_hit_summary.py
"""
import json
import os
import re
import sys
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(HERE, "..", "..", "data", "icing-log")
OUT_PATH = os.path.join(HERE, "..", "..", "data", "report", "hit_summary.json")

# icing.html의 CHECKIN_URL과 동일(이미 사이트 공개 소스에 그대로 노출돼 있는 값). doGet은
# 토큰 검사가 없어(doPost만 token 확인) 조회에는 CHECKIN_TOKEN이 필요 없다.
CHECKIN_URL = "https://script.google.com/macros/s/AKfycbw1HSQtVf2DgALC9dTyhc6vdAcdPYGRcJkc3R5hj7vb3QWenJG9zmseAHZ7tApSnYYQ9A/exec"

HIT_SUMMARY_START = "2026-11-26"
HIT_ICE_FROZEN = ("일부 결빙", "넓은 결빙")

MONTH_ABBR = {m: i + 1 for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])}


def parse_record_date(s):
    """Apps Script doGet이 돌려주는 JS Date.toString() 형식
       ("Tue Dec 01 2026 09:31:00 GMT+0900 (...)")을 "YYYY-MM-DD"(KST 대상일)로 바꾼다.
       문자열의 시각 자체가 이미 KST 벽시계 값이라(GMT+0900), 타임존 계산 없이 그대로 읽는다."""
    m = re.match(r"^\w+ (\w+) (\d+) (\d+) (\d+):(\d+):(\d+)", str(s or ""))
    if not m:
        return None
    mon, day, year, hh, mi, ss = m.groups()
    if mon not in MONTH_ABBR:
        return None
    return f"{int(year):04d}-{MONTH_ABBR[mon]:02d}-{int(day):02d}"


def load_all_log_entries():
    entries = []
    if not os.path.isdir(LOG_DIR):
        return entries
    for fn in sorted(os.listdir(LOG_DIR)):
        if not fn.endswith(".json"):
            continue
        with open(os.path.join(LOG_DIR, fn), encoding="utf-8") as f:
            entries.extend(json.load(f))
    return entries


def fetch_checkin_records():
    req = urllib.request.Request(CHECKIN_URL, method="GET")
    with urllib.request.urlopen(req, timeout=10) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if not body.get("ok"):
        raise RuntimeError(body.get("error") or "조회 실패")
    return body.get("records") or []


def day_alert_info(entries):
    """[2026-12-22 수정] 'AI 단독'은 그 대상일에 기존 기준(ai_applied=false)으로는 한 번도
       주의 이상이 된 적 없고, AI 보정으로만 주의 이상 알림이 나간 날만 해당한다 — 수정 전에는
       같은 날 안에서 base_day와 ai_only_day를 독립적으로 판단해, 12/21(12/20 12:23 AI 보정
       저녁결빙으로 첫 알림 → 이후 증발냉각 기존 기준으로 주의 유지·발송)처럼 하루 안에 둘 다
       있으면 '기존 오경보 1'과 'AI 단독 오경보 1'로 같은 날이 두 번 집계되는 문제가 있었다.
       기존 기준으로 한 번이라도 주의 이상이면 그 날은 전부 '기존'으로만 집계한다. """
    sent = [e for e in entries if e.get("sent") and not e.get("is_manual")]
    base_day = any((e.get("level") or 0) >= 2 and not e.get("ai_applied") for e in sent)
    ai_only_day = (not base_day) and any((e.get("level") or 0) >= 2 and e.get("ai_applied") for e in sent)
    return base_day, ai_only_day, (base_day or ai_only_day)


def build_summary(log_entries, checkin_records):
    by_date = {}
    for e in log_entries:
        if e.get("anomaly") or not e.get("target"):
            continue
        by_date.setdefault(e["target"], []).append(e)

    checkin_by_date = {}
    for r in checkin_records:
        iso = parse_record_date(r.get("date"))
        if not iso:
            continue
        checkin_by_date.setdefault(iso, []).append(r)

    dates = sorted(d for d in by_date if d >= HIT_SUMMARY_START)
    by_month = {}
    for d in dates:
        base_day, ai_only_day, is_alert_day = day_alert_info(by_date[d])
        matches = checkin_by_date.get(d) or []
        ice = matches[-1].get("ice") if matches else None  # None = 미입력
        month = d[:7]
        m = by_month.setdefault(month, {
            "base": {"alert": 0, "hit": 0, "fa": 0, "unknown": 0, "missing": 0},
            "ai": {"alert": 0, "hit": 0, "fa": 0, "unknown": 0, "missing": 0},
            "miss_total": 0,
        })

        def classify(row, is_alert):
            if not is_alert:
                return
            row["alert"] += 1
            if ice is None:
                row["missing"] += 1
            elif ice == "확인 못 함":
                row["unknown"] += 1
            elif ice in HIT_ICE_FROZEN:
                row["hit"] += 1
            elif ice == "없음":
                row["fa"] += 1

        classify(m["base"], base_day)
        classify(m["ai"], ai_only_day)
        if not is_alert_day and ice in HIT_ICE_FROZEN:
            m["miss_total"] += 1

    def with_rate(row):
        denom = row["alert"] - row["unknown"] - row["missing"]
        out = dict(row)
        out["hit_rate"] = round(row["hit"] / denom * 100, 1) if denom else None
        out["false_alarm_rate"] = round(row["fa"] / denom * 100, 1) if denom else None
        out["rate_denominator"] = denom
        return out

    months = {}
    for month, m in sorted(by_month.items()):
        months[month] = {
            "base": with_rate(m["base"]),
            "ai_only": with_rate(m["ai"]),
            "miss_total": m["miss_total"],
        }

    return {
        "definition": {
            "period_start": HIT_SUMMARY_START,
            "경보일": "발송 단계(sent=true, 수동 제외)가 level>=2(주의 이상)인 날 — 기존 판정(ai_applied=false)과 "
                      "AI 단독(ai_applied=true)을 따로 집계",
            "실제_결빙일": f"점검 ice가 {HIT_ICE_FROZEN} 중 하나",
            "적중": "경보일 ∧ 실제_결빙일", "오경보": "경보일 ∧ ice=='없음'",
            "놓침": "경보 아닌 날(정상·관심) ∧ 실제_결빙일(기존·AI단독 구분 없이 1개 값)",
            "확인못함": "ice=='확인 못 함'", "미입력": "경보일인데 점검 기록 자체가 없음",
            "rate_note": "적중률·오경보율은 확인못함·미입력을 분모에서 제외하고 계산",
        },
        "months": months,
    }


def main():
    log_entries = load_all_log_entries()
    try:
        checkin_records = fetch_checkin_records()
        fetch_failed = None
    except Exception as e:  # noqa: BLE001 — 조회 실패를 그대로 결과에 남기기 위함(숨기지 않음)
        checkin_records = []
        fetch_failed = str(e)

    summary = build_summary(log_entries, checkin_records)
    if fetch_failed:
        summary["fetch_error"] = fetch_failed
        print(f"점검 결과(doGet) 조회 실패 — 집계는 판정 기록만으로 계산됨(미입력 과다 집계될 수 있음): {fetch_failed}")

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print(f"\n저장: {OUT_PATH}")


if __name__ == "__main__":
    main()
