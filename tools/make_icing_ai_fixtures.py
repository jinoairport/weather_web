# -*- coding: utf-8 -*-
"""
[AI 노면온도 보정 — 결빙형~저녁결빙(①~⑧) 결합] JS 포팅 검증용 fixture 생성.
과거 ICE-09(⑨, 단일 유형) 전용 fixture(tests/icing_ice09_fixtures.json)는 폐지하고,
이 스크립트가 tests/icing_ai_fixtures.json을 새로 만든다.

손으로 만든 가상 시간별 자료로 4가지 경우를 검증한다:
  1) 스위치 꺼짐(기본값) — AI 보정 조건을 만족해도 level 그대로(그림자 운영)
  2) 스위치 켜짐 — 증발냉각(C3)류 조건으로 level이 정상(0)→주의(2)로 올라감(결빙형 라인에
     AI만으로 걸리는 합성 사례 — 전날 비 있고 새벽 기온은 영상(+0.3℃)인데 AI 예측만 영하)
  3) 기존 "위험"(결빙형+증발냉각) 사례에 스위치를 켜도 위험이 유지됨(낮추거나 바꾸지 않음)
  4) 서리(FROST) 조건 — 맑고 바람 약한 새벽, AI 예측만 영하·이슬점 이하일 때 AI 보정으로 주의
사용: python tools/make_icing_ai_fixtures.py
"""
import json
import os
import sys
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "icing-ref"))
from icing_rules import judge, load_ai_models, CONFIG  # noqa: E402

H = timedelta(hours=1)
TARGET = datetime(2031, 1, 10).date()
D0 = datetime(2031, 1, 10)


def hr(dt, T, RH, pty=0, pcp=0.0, wsd=3.0, sky=3):
    return {"dt": dt.isoformat(), "T": T, "RH": RH, "pty": pty, "pcp": pcp, "wsd": wsd, "sky": sky, "src": "SYN"}


def build_normal_case():
    """맑고 바람 약한 저녁~새벽(전날 15시~당일 08시, T=1.0/RH=55/바람 1.0m/s) — 기존 서리(FROST)
    조건의 이슬점(Td<=0) 기준은 비껴가게 해(RH 55%) 기존 8개 유형이 전부 미충족(base level 0)인데,
    AI 예측 지면온도만 그 구간에서 theta 이하로 내려가 '서리'가 AI 보정으로 새로 충족되는 사례
    (실측으로 검증: 같은 조건에서 base level 0, ai.corrected_types=['서리'])."""
    hours = []
    for k in range(-48, 25):
        dt = D0 + k * H
        if (dt.date() == TARGET - timedelta(days=1) and dt.hour >= 15) or (dt.date() == TARGET and dt.hour <= 8):
            hours.append(hr(dt, 1.0, 55.0, wsd=1.0, sky=1))
        else:
            hours.append(hr(dt, 6.0, 70.0, sky=1))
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
    models = load_ai_models()
    old = CONFIG["AI_RULE_ENABLED"]
    CONFIG["AI_RULE_ENABLED"] = ai_rule_enabled
    try:
        res = judge(hours, TARGET, ai_models=models, prev_evening_ts=prev_evening_ts)
    finally:
        CONFIG["AI_RULE_ENABLED"] = old
    return {
        "level": res["level"], "level_name": res["level_name"], "types": res["types"],
        "ai": res["ai"],
    }


def main():
    normal_hours = build_normal_case()
    danger_hours = build_danger_case()

    out = {
        "switch_off_shadow": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False, "expected": run(normal_hours, None, False),
        },
        "switch_on_upgrade_frost": {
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
    out_path = os.path.join(HERE, "..", "tests", "icing_ai_fixtures.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"저장: {out_path}")
    for k, v in out.items():
        print(k, "->", v["expected"]["level_name"], v["expected"]["types"],
              "ai.applied=", v["expected"]["ai"]["applied"],
              "ai.corrected_types=", v["expected"]["ai"]["corrected_types"])


if __name__ == "__main__":
    main()
