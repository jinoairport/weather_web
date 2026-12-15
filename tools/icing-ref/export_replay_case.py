# -*- coding: utf-8 -*-
"""
[결빙예측 사이트 과거 사례 재현용] METAR 아카이브(data/rkpk_metar.json.gz)에서 특정 날짜의
판정 구간(대상일 전날 12시~당일 24시, icingCollectHours와 같은 창: -48h~+24h)을 뽑아
브라우저(icing.html?replay=YYYY-MM-DD)가 바로 쓸 수 있는 JSON으로 내보낸다.

판정 로직은 전혀 건드리지 않는다 — 그냥 같은 원자료를 JS가 읽을 수 있는 형태로 옮겨 적을 뿐이고,
실제 판정(icingJudge)은 브라우저 쪽에서 그 자리에서 다시 계산한다(미리 계산한 결과를 저장해
"읽기만" 하는 방식이 아님 — 조작 여지를 없애기 위함).

사용: python export_replay_case.py 2025-01-06 [2025-02-07 ...]
출력: data/replay-cases/<date>.json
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

from backtest import load, EVENTS, DEFAULT_ARCHIVE  # noqa: E402
from icing_rules import judge  # noqa: E402

OUT_DIR = os.path.join(HERE, "..", "..", "data", "replay-cases")
H = timedelta(hours=1)
EPOCH = datetime(1970, 1, 1)


def kst_naive_to_epoch_ms(dt):
    """사이트 전역 규약(js/icing.js의 icingKstMs/icingKstDateParts): 이 'ms' 값은 실제 UTC epoch가
    아니라 KST 벽시계 숫자(y,mo,d,h,mi)를 Date.UTC()에 그대로 넣은 값이다(getUTCHours() 등으로
    읽으면 KST 시각이 그대로 나옴 — 9시간을 더하거나 빼면 안 된다). backtest.load()의 dt는 이미
    KST 벽시계 시각을 담은 naive datetime이므로, 그 숫자를 UTC로 '그대로' 해석한 epoch ms만 쓰면
    같은 규약이 된다."""
    return int((dt - EPOCH).total_seconds() * 1000)


def main():
    dates = sys.argv[1:] or ["2025-01-06"]
    hours = load([DEFAULT_ARCHIVE])
    by_dt = {h["dt"]: h for h in hours}
    os.makedirs(OUT_DIR, exist_ok=True)

    for date_str in dates:
        d0 = datetime.strptime(date_str, "%Y-%m-%d")
        win_lo, win_hi = d0 - 48 * H, d0 + 24 * H
        win_hours = []
        t = win_lo
        while t < win_hi:
            row = by_dt.get(t)
            if row is not None:
                win_hours.append({
                    "dt": kst_naive_to_epoch_ms(t), "T": row["T"], "RH": row["RH"],
                    "pty": row["pty"], "pcp": row["pcp"], "wsd": row["wsd"], "sky": row["sky"],
                    "src": row.get("src", "METAR"),
                })
            t += H

        out = {"target": date_str, "window": "전날 12시~당일 24시(-48h~+24h)",
                "source": "data/rkpk_metar.json.gz(IEM RKPK METAR 아카이브)", "hours": win_hours}
        out_path = os.path.join(OUT_DIR, f"{date_str}.json")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=1)

        # 확인용(콘솔만 — 파일에는 안 남김, 브라우저가 그 자리에서 다시 계산하게 하기 위함)
        d = d0.date()
        res = judge(hours, d)
        ev = EVENTS.get(date_str, "")
        print(f"{date_str}: {len(win_hours)}칸 저장 -> {out_path}")
        print(f"  판정 확인(참고용, 파일엔 미포함): {res['level_name']} "
              f"{'(실제 결빙 대응 기록: ' + ev + ')' if ev else ''}")


if __name__ == "__main__":
    main()
