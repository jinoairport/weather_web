# -*- coding: utf-8 -*-
"""
[ICE-09] AI 지면온도 예측 결합 규칙의 JS 포팅 검증용 fixture 생성.
손으로 만든 가상 시간별 자료(강수·서리 등 기존 8개 유형 조건을 전부 피해 기존 판정이
항상 "정상"이 되게 함) + 실제 모델 파일(data/ai-model/ground_temp_v1.json)로 3가지 경우를 검증한다:
  1) 스위치 꺼짐(기본값) — ICE-09 충족해도 level 그대로(그림자 운영)
  2) 스위치 켜짐 — level이 정상(0)→주의(2)로 올라감
  3) 기존 "위험"(결빙형+증발냉각) 사례에 스위치를 켜도 위험이 유지됨(낮추거나 바꾸지 않음)
사용: python tools/make_icing_ice09_fixtures.py
"""
import json
import os
import sys
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "icing-ref"))
from icing_rules import judge, load_ai_model, CONFIG  # noqa: E402

H = timedelta(hours=1)
TARGET = datetime(2031, 1, 10).date()
D0 = datetime(2031, 1, 10)


def hr(dt, T, RH, pty=0, pcp=0.0, wsd=3.0, sky=3):
    return {"dt": dt.isoformat(), "T": T, "RH": RH, "pty": pty, "pcp": pcp, "wsd": wsd, "sky": sky, "src": "SYN"}


def build_normal_case():
    hours = []
    for k in range(-48, 25):
        dt = D0 + k * H
        if dt.date() == TARGET and 0 <= dt.hour <= 8:
            hours.append(hr(dt, 1.0, 92.0))
        else:
            hours.append(hr(dt, 6.0, 70.0))
    return hours


def build_danger_case():
    hours = []
    for k in range(-48, 25):
        dt = D0 + k * H
        if dt.date() == TARGET - timedelta(days=1) and 13 <= dt.hour <= 20:
            hours.append(hr(dt, 3.0, 90.0, pty=1, pcp=1.0))
        elif dt.date() == TARGET and 0 <= dt.hour <= 8:
            hours.append(hr(dt, -1.0, 90.0))
        else:
            hours.append(hr(dt, 6.0, 70.0))
    return hours


def run(hours_raw, prev_evening_ts, ai_rule_enabled):
    hours = [dict(h, dt=datetime.fromisoformat(h["dt"])) for h in hours_raw]
    model = load_ai_model()
    CONFIG["AI_RULE_ENABLED"] = ai_rule_enabled
    try:
        res = judge(hours, TARGET, ai_model=model, prev_evening_ts=prev_evening_ts)
    finally:
        CONFIG["AI_RULE_ENABLED"] = False
    return {
        "level": res["level"], "level_name": res["level_name"], "types": res["types"],
        "ice09": res["ice09"],
    }


def main():
    normal_hours = build_normal_case()
    danger_hours = build_danger_case()

    out = {
        "switch_off_shadow": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False, "expected": run(normal_hours, None, False),
        },
        "switch_on_upgrade": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": True, "expected": run(normal_hours, None, True),
        },
        "switch_on_with_prev_ts": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": -2.0,
            "ai_rule_enabled": True, "expected": run(normal_hours, -2.0, True),
        },
        "danger_not_overridden": {
            "hours": danger_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": True, "expected": run(danger_hours, None, True),
        },
    }
    out_path = os.path.join(HERE, "..", "tests", "icing_ice09_fixtures.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"저장: {out_path}")
    for k, v in out.items():
        print(k, "->", v["expected"]["level_name"], v["expected"]["ice09"])


if __name__ == "__main__":
    main()
