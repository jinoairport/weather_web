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
    """맑고 바람 약한 저녁~새벽(전날 15시~당일 08시, T=1.0/RH=95/바람 1.0m/s) — 기존 서리(FROST)
    조건의 이슬점(Td<=0) 기준은 비껴가게 해(Td≈+0.29℃, RH 95%) 기존 8개 유형이 전부 미충족
    (base level 0)인데, AI 예측 지면온도만 그 구간에서 theta 이하 '그리고' 이슬점 이하로
    내려가 '서리'가 AI 보정으로 새로 충족되는 사례(실측으로 검증: 같은 조건에서 base level 0,
    ai.corrected_types=['서리']). RH는 95%로 올려 Td를 AI 예측 지면온도보다 충분히 높게 유지함
    (이번 라운드에서 AI 서리 분기에 'AI지면온도≤이슬점' 조건을 추가했기 때문에 기존 RH=55%로는
    Td가 너무 낮아(-7℃대) AI 분기가 더는 충족되지 않아 RH를 조정함)."""
    hours = []
    for k in range(-48, 25):
        dt = D0 + k * H
        if (dt.date() == TARGET - timedelta(days=1) and dt.hour >= 15) or (dt.date() == TARGET and dt.hour <= 8):
            hours.append(hr(dt, 1.0, 95.0, wsd=1.0, sky=1))
        else:
            hours.append(hr(dt, 6.0, 70.0, sky=1))
    return hours


def build_dewpoint_fail_case():
    """서리 AI 분기 신규 조건(AI지면온도≤이슬점) 검증용 — build_normal_case와 거의 동일하지만
    RH를 55%로 낮춰 이슬점을 아주 낮게(-7℃대) 만든다. AI 예측 지면온도는 여전히 theta(-0.3℃)
    이하로 내려가 기존(이슬점 조건 없는) 코드라면 '서리'가 AI로 충족됐겠지만, 이슬점 조건을
    추가한 뒤에는 AI지면온도(약 -5~-8℃대)가 이슬점(-7℃대)보다 낮지 않은 시간이 있어 충족 시간이
    k(3시간) 미만이 되어 서리가 '미충족'으로 남아야 한다(= 이슬점 조건이 실제로 막는지 확인)."""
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


def run(hours_raw, prev_evening_ts, ai_rule_enabled, recent_ground_ts_raw=None):
    hours = [dict(h, dt=datetime.fromisoformat(h["dt"])) for h in hours_raw]
    models = load_ai_models()
    old = CONFIG["AI_RULE_ENABLED"]
    CONFIG["AI_RULE_ENABLED"] = ai_rule_enabled
    recent_ground_ts = None
    if recent_ground_ts_raw is not None:
        recent_ground_ts = dict(recent_ground_ts_raw)
        recent_ground_ts["by_hour"] = {
            datetime.fromisoformat(k): v for k, v in recent_ground_ts_raw["by_hour"].items()
        }
    try:
        res = judge(hours, TARGET, ai_models=models, prev_evening_ts=prev_evening_ts,
                     recent_ground_ts=recent_ground_ts)
    finally:
        CONFIG["AI_RULE_ENABLED"] = old
    return {
        "level": res["level"], "level_name": res["level_name"], "types": res["types"],
        "ai": res["ai"],
    }


def main():
    normal_hours = build_normal_case()
    danger_hours = build_danger_case()
    dewpoint_fail_hours = build_dewpoint_fail_case()

    out = {
        "frost_ai_dewpoint_fail": {
            "hours": dewpoint_fail_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": True, "expected": run(dewpoint_fail_hours, None, True),
        },
        "switch_off_shadow": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False, "expected": run(normal_hours, None, False),
        },
        "switch_on_upgrade_frost": {
            # [이번 라운드] 서리 AI 분기에 'AI지면온도≤이슬점' 조건을 추가한 뒤로는, 예보 기온만으로는
            # (전날 저녁 실측 지면온도 입력 없이) AI 예측이 이슬점 이하까지 내려가는 합성 사례를 만들기
            # 어려워졌다(물리적으로도 타당 — 실제 냉각 신호 없이 "맑고 바람 약함"만으로 지면이 이슬점
            # 밑까지 내려간다고 예측하긴 어려움). 그래서 이 사례도 prev_evening_ts(-2.0)를 넣어
            # '이슬점 조건까지 충족하는 서리 AI 보정'을 재현한다(switch_on_with_prev_ts와 입력은
            # 같지만, 이 사례는 "이슬점 조건 통과"를 보여주는 데 의미를 둠 — frost_ai_dewpoint_fail과
            # 짝을 이루는 "통과" 사례).
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": -2.0,
            "ai_rule_enabled": True, "expected": run(normal_hours, -2.0, True),
        },
        "switch_on_with_prev_ts": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": -2.0,
            "ai_rule_enabled": True, "expected": run(normal_hours, -2.0, True),
        },
        "danger_not_overridden": {
            "hours": danger_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": True, "expected": run(danger_hours, None, True),
        },
        # [3단계] 북부산 실측 지면온도 연결 — 실측 있음/지연(대체)/없음 3가지.
        # 전날 20시(d0-4H, v2가 저녁 결빙 감시에 쓰는 시각)를 예측 대상으로 하고, 그보다 2시간
        # 앞선 전날 18시(d0-6H, recent_ts_gap_adj의 6시간 역탐색 안)에 실측 TS를 꽂아
        # (ai_feature_row_v2가 예측 시각 "자신"이 아니라 그 이전 시각에서 값을 찾으므로)
        # 대체값(TA-3.0)이 아니라 실측값을 그대로 쓰는지 ai.min_pred_temp로 확인한다
        # (직접 비교: 병합 전 -5.2℃ → 병합 후 -8.6℃, tools/icing-ref에서 실측 확인함).
        "ground_ts_real": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False,
            "recent_ground_ts": {
                "by_hour": {(D0 - timedelta(hours=6)).isoformat(): -6.0},
                "source": "real", "value": -6.0, "age_hours": 1.0,
            },
            "expected": run(normal_hours, None, False, {
                "by_hour": {(D0 - timedelta(hours=6)).isoformat(): -6.0},
                "source": "real", "value": -6.0, "age_hours": 1.0,
            }),
        },
        "ground_ts_stale_fallback": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False,
            "recent_ground_ts": {
                "by_hour": {}, "source": "fallback", "value": -6.0, "age_hours": 5.0,
            },
            "expected": run(normal_hours, None, False, {
                "by_hour": {}, "source": "fallback", "value": -6.0, "age_hours": 5.0,
            }),
        },
        "ground_ts_missing": {
            "hours": normal_hours, "target": TARGET.isoformat(), "prev_evening_ts": None,
            "ai_rule_enabled": False,
            "recent_ground_ts": {"by_hour": {}, "source": "none", "value": None, "age_hours": None},
            "expected": run(normal_hours, None, False,
                            {"by_hour": {}, "source": "none", "value": None, "age_hours": None}),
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
