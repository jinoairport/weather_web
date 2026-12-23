# -*- coding: utf-8 -*-
"""
[덕천종점(15212) 도로기상 그림자 — 과거분 백필] road_stn_obs.php(mode=1, var=15212)로
2026-10-25(실측으로 확인한 유효자료 시작 시점 근방) ~ 현재까지를 하루 단위로 받는다
(API 명세: "단일지점 조회기간은 24시간으로 제한" — 월 단위 요청 불가, collect_stn296.py와
달리 날짜별로 나눠 받아야 한다).

1분 원자료를 그대로 저장하면 하루 1440행 × 수개월이라 용량이 커지므로, 시간 단위
대표값(최저·평균, SFS 최빈·최악)으로 줄여 저장한다(지시사항: "10분 또는 1시간 대표값으로
줄여도 됨 — 최저·평균·SFS 최빈/최악값 보존"). 이 스크립트는 1시간 대표값을 택했다.

SFS "최악값" 판단 기준(이 스크립트만의 정의 — 기상청 공식 위험도 서열이 아니라, 사용자가
알려준 코드 설명을 바탕으로 이 작업자가 임의로 매긴 결빙 위험도 순서임을 분석 시 참고할 것):
  01 Dry(0) < 14 Damp(1) < 02 Wet(2) < 12 Chemically wet(3) < 11 Standing water(4)
  < 13 Critically wet(5, 노면 1.5℃ 미만 결빙 시작) < 03 Snow(6) < 15 Snow/ice(7) < 04 Ice(8)
그 외 코드(05~10 등, 명세에 없음)는 순위 밖으로 두고 "최악값" 선정에서는 무시하되(최빈값에는
포함), 모든 원본 코드는 hourly 대표값의 sfs_codes_seen에 그대로 남긴다.

이미 받아둔 월 파일에 그 날짜가 있으면 다시 요청하지 않는다(재실행 안전·호출 절약).
키는 C:\\data\\icing\\key_loader.py(load_key)로만 읽고, 로그에 key/URL을 남기지 않는다.

사용: python collect_road15212.py [시작일(YYYY-MM-DD)] [끝일(YYYY-MM-DD)]
  인자 없이 실행하면 2026-10-25부터 어제(KST)까지.
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error
from datetime import date, datetime, timedelta

sys.path.insert(0, r"C:\data\icing")
from key_loader import load_key  # noqa: E402

try:
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(HERE, "..", "data", "road15212")
STN = "15212"

SFS_SEVERITY = {1: 0, 14: 1, 2: 2, 12: 3, 11: 4, 13: 5, 3: 6, 15: 7, 4: 8}


def value_or_none(raw):
    try:
        v = float(raw)
    except (TypeError, ValueError):
        return None
    if v <= -50 or v == -9.0:
        return None
    return v


def sfs_or_none(raw):
    try:
        v = int(float(raw))
    except (TypeError, ValueError):
        return None
    return v if v >= 0 else None


def fetch_day(key, day_str):
    """day_str: 'YYYYMMDD'. 그 날 00:00~23:59(KST) 1분 자료를 받는다."""
    tm1 = f"{day_str}0000"
    tm2 = f"{day_str}2359"
    url = (f"https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php"
           f"?mode=1&var={STN}&tm1={tm1}&tm2={tm2}&help=2&disp=1&authKey={key}")
    last_err = None
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read().decode("utf-8", errors="replace")
            lines = [l.strip() for l in body.splitlines() if l.strip() and not l.startswith("#")]
            return lines
        except Exception as e:  # noqa: BLE001
            last_err = e
            wait = 3 * (attempt + 1)
            print(f"  [{day_str}] 시도 {attempt+1} 실패({type(e).__name__}: {e}) — {wait}초 후 재시도",
                  file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"{day_str} 수집 실패(4회 재시도 소진): {last_err}")


def aggregate_hourly(lines):
    """1분 행 리스트 -> {'YYYYMMDDHH00': {...}} 시간 단위 대표값."""
    buckets = {}
    for line in lines:
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 15:
            continue
        tm = parts[0]
        if len(tm) < 10:
            continue
        hour_key = tm[:10] + "00"  # 분을 00으로 내림
        tr1 = value_or_none(parts[9])
        ta = value_or_none(parts[14])
        sfs = sfs_or_none(parts[8])
        b = buckets.setdefault(hour_key, {"tr1": [], "ta": [], "sfs": [], "n": 0})
        b["n"] += 1
        if tr1 is not None:
            b["tr1"].append(tr1)
        if ta is not None:
            b["ta"].append(ta)
        if sfs is not None:
            b["sfs"].append(sfs)

    out = {}
    for hour_key, b in buckets.items():
        tr1_list, ta_list, sfs_list = b["tr1"], b["ta"], b["sfs"]
        sfs_worst = None
        if sfs_list:
            ranked = [s for s in sfs_list if s in SFS_SEVERITY]
            if ranked:
                sfs_worst = max(ranked, key=lambda s: SFS_SEVERITY[s])
        sfs_mode = None
        if sfs_list:
            sfs_mode = max(set(sfs_list), key=sfs_list.count)
        out[hour_key] = {
            "tr1_min": round(min(tr1_list), 2) if tr1_list else None,
            "tr1_mean": round(sum(tr1_list) / len(tr1_list), 2) if tr1_list else None,
            "ta_min": round(min(ta_list), 2) if ta_list else None,
            "ta_mean": round(sum(ta_list) / len(ta_list), 2) if ta_list else None,
            "sfs_worst": sfs_worst,
            "sfs_mode": sfs_mode,
            "sfs_codes_seen": sorted(set(sfs_list)),
            "n_minutes": b["n"],
        }
    return out


def month_file(ym):
    os.makedirs(OUT_DIR, exist_ok=True)
    return os.path.join(OUT_DIR, f"{ym}.json")


def load_month(ym):
    f = month_file(ym)
    if os.path.exists(f):
        with open(f, encoding="utf-8") as fh:
            return json.load(fh)
    return {"days_done": [], "hours": {}}


def save_month(ym, data):
    with open(month_file(ym), "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)


def main():
    start_str = sys.argv[1] if len(sys.argv) > 1 else "2026-10-25"
    end_str = sys.argv[2] if len(sys.argv) > 2 else (date.today() - timedelta(days=1)).isoformat()
    start = datetime.strptime(start_str, "%Y-%m-%d").date()
    end = datetime.strptime(end_str, "%Y-%m-%d").date()

    key = load_key("KMA_APIHUB_KEY")
    if not key:
        print("KMA_APIHUB_KEY 없음", file=sys.stderr)
        sys.exit(1)

    call_count = 0
    day = start
    while day <= end:
        ym = day.strftime("%Y%m")
        day_str = day.strftime("%Y%m%d")
        data = load_month(ym)
        if day_str in data["days_done"]:
            day += timedelta(days=1)
            continue
        print(f"수집: {day_str}")
        lines = fetch_day(key, day_str)
        call_count += 1
        time.sleep(1.0)
        hourly = aggregate_hourly(lines)
        data["hours"].update(hourly)
        data["days_done"].append(day_str)
        data["days_done"] = sorted(set(data["days_done"]))
        save_month(ym, data)
        day += timedelta(days=1)

    print(f"완료. 호출 횟수(이번 실행): {call_count}")


if __name__ == "__main__":
    main()
