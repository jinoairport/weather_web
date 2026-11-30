# -*- coding: utf-8 -*-
"""
[1-4] 근접 표시 backtest — judge()의 level/met은 전혀 바꾸지 않고, 화면에 추가하는
"근접"(level==0인데 미충족 조건이 전부 기준 가까이)이 573일 중 며칠에 뜨는지만 센다.
icing.html의 isCheckNear()와 같은 공차: ℃=1, 시간=1, mm=3.
사용: python near_backtest.py
"""
import sys
from datetime import timedelta
from backtest import load, labeled, DEFAULT_ARCHIVE
from icing_rules import judge

TOL = {"℃": 1, "시간": 1, "mm": 3}


def is_near(ck):
    if ck["met"] or "metrics" not in ck:
        return False
    unmet = [(name, ) for name, ok, _ in ck["items"] if not ok]
    if not unmet:
        # 화면 항목은 전부 충족인데 met=False인 경우(예: 노면영하는 기온 조건 1개만 보이고
        # 전날 비·마지막 강수 시각 등 안 보이는 조건도 같이 걸려 있음) — 알 수 없으니 근접 아님
        return False
    for (name,) in unmet:
        m = ck["metrics"].get(name)
        if not m or m.get("cur") is None or m.get("thr") is None:
            return False
        tol = TOL.get(m["unit"])
        if tol is None:
            return False
        gap = (m["thr"] - m["cur"]) if m["dir"] == "gte" else (m["cur"] - m["thr"])
        if gap < 0 or gap > tol:
            return False
    return True


def season_label(d):
    sy = d.year if d.month >= 10 else d.year - 1
    return f"{sy}-{(sy + 1) % 100:02d}"


if __name__ == "__main__":
    hours = load(sys.argv[1:] or [DEFAULT_ARCHIVE])
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()
    d = first + timedelta(days=1)
    by_season = {}
    total_labeled = 0
    total_near = 0
    near_dates = []
    while d <= last:
        if d.month in (11, 12, 1, 2, 3) and labeled(d):
            total_labeled += 1
            r = judge(hours, d)
            near = r["level"] == 0 and any(is_near(ck) for ck in r["checks"])
            sl = season_label(d)
            by_season.setdefault(sl, {"labeled": 0, "near": 0})
            by_season[sl]["labeled"] += 1
            if near:
                total_near += 1
                by_season[sl]["near"] += 1
                near_dates.append(d.isoformat())
        d += timedelta(days=1)

    print(f"기록 확보 기간 전체: {total_labeled}일 중 근접 {total_near}일 ({total_near/total_labeled*100:.1f}%)")
    print()
    print("동절기별:")
    for sl in sorted(by_season):
        v = by_season[sl]
        print(f"  {sl}: {v['labeled']}일 중 근접 {v['near']}일")
    print()
    print("근접 표시된 날짜:")
    for ds in near_dates:
        print(" ", ds)
