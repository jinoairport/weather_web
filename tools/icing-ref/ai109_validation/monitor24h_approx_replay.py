# -*- coding: utf-8 -*-
"""
[분석 전용, 운영 코드 미수정] 24시간 감시(A단계) 근사 재현.

중요한 전제: 과거 단기예보 원문 아카이브가 없으므로(data/obs-cache/forecast-hourly.json은
최근 7일만 보관), "그 시각의 실제 METAR 관측값을 그 시각이 보던 예보인 것처럼 가정"하는
관측값 기반 근사(perfect-foresight approximation)다 — 실제 예보 재현이 아니다.

판단 로직 자체는 scripts/icing-notify.js의 decideAlertKind()/sixHourSnowOrFreezingRainUpgrade()를
그대로 옮긴 것(단순화된 근사가 아니라 같은 조건식)이며, 입력만 "그 시각 기준 실제 관측"으로
바꿔치기했다.

구조적 한계(정직하게 명시): judge()는 대상일(target) 00~08시 구간을 하루 단위로 한 번만
판정하므로, 05~11시 "지속/해소" 체크에서 res.level은 같은 날 안에서 시간대별로 달라지지
않는다. decideAlertKind()의 stillIcy = res.level>=2 OR 북부산 실측 지면온도 영하 는 OR
조건이라, level>=2인 날은 그 날 안에서 "해소"가 구조적으로 나올 수 없다(레벨 자체가 바뀌지
않으므로). 그래서 이 근사에서 morning_resolved는 항상 0에 가깝게 나오며, 이는 버그가 아니라
"일 단위 판정 아카이브로는 분 단위 해소 시점을 재현할 수 없다"는 한계다.

사용: python monitor24h_approx_replay.py
"""
import json
import os
import sys
from datetime import datetime, timedelta, date

HERE = os.path.dirname(os.path.abspath(__file__))
REF = os.path.dirname(HERE)
sys.path.insert(0, REF)

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

from backtest import load, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge  # noqa: E402
from train_ground_model import load_stn296  # noqa: E402

H = timedelta(hours=1)
STN296_START = date(2023, 1, 11)
SNOW_LIKE_PTY = {2, 3, 6, 7}


def season_of(d):
    sy = d.year if d.month >= 11 else d.year - 1
    return f"{sy}-{(sy + 1) % 100:02d}"


def six_hour_snow_upgrade(by_hour, now_t):
    """scripts/icing-notify.js의 sixHourSnowOrFreezingRainUpgrade()와 같은 조건 —
       now_t부터 6시간(now_t+1 ~ now_t+6) 안에 눈 계열(PTY 2/3/6/7) 또는 1도 이하 비가
       있으면 trigger. (그 시각 '실제' 관측을 그 시각이 보던 예보인 것처럼 가정.)"""
    for k in range(1, 7):
        t = now_t + k * H
        row = by_hour.get(t)
        if not row:
            continue
        pty = row.get("pty") or 0
        if pty in SNOW_LIKE_PTY:
            return True, t
        if pty == 1 and row.get("T") is not None and row["T"] <= 1:
            return True, t
    return False, None


def main():
    hours = load([DEFAULT_ARCHIVE])
    by_hour = {h["dt"]: h for h in hours}
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()

    stn296_data = load_stn296()
    by296_ts = {}
    for dt, row in stn296_data.items():
        ts = row.get("TS")
        if ts is not None:
            by296_ts[dt] = ts

    def ground_still_freezing(t):
        """morningGroundStillFreezing()의 근사 — 과거 재현이라 신선도는 항상 'real'로 본다
           (실제 관측값 자체를 바로 쓰므로 지연 개념이 없음)."""
        row = by296_ts.get(t)
        return row is not None and row <= 0.0

    per_winter = {}
    feb7_result = None
    all_day_sends = {}  # date_iso -> {"daytime_snow": n, "morning_persist": n, "morning_resolved": n}

    d_cur = first + timedelta(days=1)
    while d_cur <= last:
        if d_cur.month not in (11, 12, 1, 2, 3):
            d_cur += timedelta(days=1)
            continue
        season = season_of(d_cur)
        per_winter.setdefault(season, {"daytime_snow": 0, "morning_persist": 0, "morning_resolved": 0})
        day_sends = {"daytime_snow": 0, "morning_persist": 0, "morning_resolved": 0}
        sent_kinds_today = set()

        base = judge(hours, d_cur)
        level = base["level"]
        max_alerted = level if level >= 2 else 0  # 근사: level>=2면 그 날 밤 initial이 이미 나갔다고 가정

        # ---- 전 시간대: 6시간 내 눈/영하권 비 상향(daytime_snow), 하루 1회(최초 발견 시각) ----
        snow_trigger_hour = None
        for hh in range(0, 24):
            now_t = datetime.combine(d_cur, datetime.min.time()) + hh * H
            trig, _ = six_hour_snow_upgrade(by_hour, now_t)
            if trig and "daytime_snow" not in sent_kinds_today:
                sent_kinds_today.add("daytime_snow")
                snow_trigger_hour = hh
                day_sends["daytime_snow"] += 1
                per_winter[season]["daytime_snow"] += 1
                break  # 하루 1회만(반복 금지)

        # ---- 05~11시: 결빙 지속/해소(2023-01-11 이후, 북부산 실측 있을 때만) ----
        if max_alerted >= 2 and d_cur >= STN296_START:
            for hh in range(5, 11):
                now_t = datetime.combine(d_cur, datetime.min.time()) + hh * H
                still_icy = (level >= 2) or ground_still_freezing(now_t)
                if still_icy and "morning_persist" not in sent_kinds_today:
                    sent_kinds_today.add("morning_persist")
                    day_sends["morning_persist"] += 1
                    per_winter[season]["morning_persist"] += 1
                elif not still_icy and "morning_resolved" not in sent_kinds_today:
                    sent_kinds_today.add("morning_resolved")
                    day_sends["morning_resolved"] += 1
                    per_winter[season]["morning_resolved"] += 1

        total_today = sum(day_sends.values())
        if total_today > 0:
            all_day_sends[d_cur.isoformat()] = day_sends

        if d_cur.isoformat() == "2025-02-07":
            feb7_result = {
                "triggered": "daytime_snow" in sent_kinds_today,
                "hour": snow_trigger_hour,
                "base_level": base["level_name"],
            }

        d_cur += timedelta(days=1)

    busiest_date = max(all_day_sends, key=lambda k: sum(all_day_sends[k].values())) if all_day_sends else None
    busiest = {
        "date": busiest_date,
        "counts": all_day_sends.get(busiest_date),
        "total": sum(all_day_sends[busiest_date].values()) if busiest_date else 0,
    } if busiest_date else None

    out = {
        "method_note": "관측값 기반 근사(perfect-foresight approximation) — 실제 단기예보 재현 아님. "
                        "그 시각 실제 METAR/북부산 관측값을 그 시각의 예보인 것처럼 가정해 "
                        "scripts/icing-notify.js의 decideAlertKind()/sixHourSnowOrFreezingRainUpgrade()와 "
                        "같은 조건식을 그대로 적용했다.",
        "structural_limitation_note": "judge()가 대상일 00~08시를 하루 단위로 한 번만 판정하므로, "
                                       "같은 날 안에서 res.level이 시간대별로 바뀌지 않는다. "
                                       "stillIcy = level>=2 OR 지면실측영하 가 OR 조건이라 level>=2인 날은 "
                                       "같은 날 안에서 구조적으로 '해소'가 나올 수 없다 — 버그 아님, "
                                       "일 단위 아카이브의 한계.",
        "feb_2025_02_07": feb7_result,
        "per_winter_counts": per_winter,
        "busiest_day": busiest,
    }
    out_path = os.path.join(HERE, "monitor24h_approx_replay_result.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1, default=str)
    print(f"저장: {out_path}")
    print("2025-02-07:", feb7_result)
    print("겨울별:", json.dumps(per_winter, ensure_ascii=False))
    print("최대 발송일:", busiest)


if __name__ == "__main__":
    main()
