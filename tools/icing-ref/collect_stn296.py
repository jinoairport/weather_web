# -*- coding: utf-8 -*-
"""
[AI 지면온도 모델] 북부산 ASOS(지점 296) 시간자료 수집 — kma_sfctm3.php(기간 조회).
API가 한 번 요청에 실제로 돌려주는 자료가 ~1개월(744시간) 남짓으로 잘리는 것을 실측으로
확인해서(5개월을 한 번에 요청했더니 마지막 1개월분만 왔음), 월 단위로 나눠 요청한다.
요청 사이에 간격을 두고(기본 1.5초), 실패하면 지수 백오프로 재시도한다(최대 4회).
이미 받아둔 연도 파일이 있고 그 달이 이미 들어있으면 다시 요청하지 않는다(재실행 안전·
하루 한도 절약). 키는 C:\\data\\icing\\key_loader.py(load_key)로만 읽고, 로그에 key/URL을
그대로 남기지 않는다.

사용: python collect_stn296.py [시작월(YYYYMM)] [끝월(YYYYMM)]
  인자 없이 실행하면 2023-01부터 이번 달까지(실제 자료가 있는 2023-01-11부터 응답이 옴).
"""
import calendar
import json
import os
import sys
import time
import urllib.request
import urllib.error
from datetime import date

sys.path.insert(0, r"C:\data\icing")
from key_loader import load_key  # noqa: E402

try:
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
# [296 vs 108 비교용] 세 번째 인자로 다른 지점(예: 108 서울)을 줄 수 있다 — 기본은 그대로 296.
STN = sys.argv[3] if len(sys.argv) > 3 else "296"
OUT_DIR = os.path.join(HERE, "..", "data", f"stn{STN}")

# 기상청 결측 표기 — 항목별로 다르다(지시사항 그대로).
TEMP_FIELDS = {"TA", "TD", "TS", "TE_005", "TE_01", "TE_02", "TE_03"}  # -50℃ 이하 결측
NONNEG_FIELDS = {"HM", "WS", "WD", "PA", "PS", "PV", "RN", "RN_DAY", "RN_JUN", "RN_INT",
                 "CA_TOT", "CA_MID", "VS", "SS", "SI"}  # 음수면 결측


def clean_value(key, raw):
    """문자열 숫자를 float으로, 결측이면 None. 숫자가 아닌 필드(WW·CT 등)는 공백만 정리."""
    s = str(raw).strip()
    if key in TEMP_FIELDS:
        try:
            v = float(s)
        except ValueError:
            return None
        return None if v <= -50 else v
    if key in NONNEG_FIELDS:
        try:
            v = float(s)
        except ValueError:
            return None
        return None if v < 0 else v
    return s if s not in ("-", "") else None


def fetch_month(key, ym):
    """ym: 'YYYYMM'. 그 달 1일 00:00 ~ 말일 23:00 KST 자료를 받는다."""
    y, m = int(ym[:4]), int(ym[4:6])
    last_day = calendar.monthrange(y, m)[1]
    tm1 = f"{ym}010000"
    tm2 = f"{ym}{last_day:02d}2300"
    url = (f"https://apihub.kma.go.kr/api/typ01/url/kma_sfctm3.php"
           f"?tm1={tm1}&tm2={tm2}&stn={STN}&disp=1&authKey={key}")
    last_err = None
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read().decode("utf-8", errors="replace")
            return json.loads(body)
        except Exception as e:  # noqa: BLE001 — 재시도용으로 일단 폭넓게 잡고 마지막에 올림
            last_err = e
            wait = 3 * (attempt + 1)
            print(f"  [{ym}] 시도 {attempt+1} 실패({type(e).__name__}: {e}) — {wait}초 후 재시도",
                  file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"{ym} 수집 실패(4회 재시도 소진): {last_err}")


def load_year_file(year):
    path = os.path.join(OUT_DIR, f"{year}.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return {}


def save_year_file(year, data):
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, f"{year}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    return path


def months_between(start_ym, end_ym):
    y, m = int(start_ym[:4]), int(start_ym[4:6])
    ey, em = int(end_ym[:4]), int(end_ym[4:6])
    out = []
    while (y, m) <= (ey, em):
        out.append(f"{y}{m:02d}")
        m += 1
        if m > 12:
            m, y = 1, y + 1
    return out


def main():
    start_ym = sys.argv[1] if len(sys.argv) > 1 else "202301"
    end_ym = sys.argv[2] if len(sys.argv) > 2 else date.today().strftime("%Y%m")
    key = load_key("KMA_APIHUB_KEY")
    if not key:
        print("오류: KMA_APIHUB_KEY를 찾을 수 없습니다(환경변수 또는 local_keys.json 확인).",
              file=sys.stderr)
        sys.exit(1)

    months = months_between(start_ym, end_ym)
    print(f"수집 범위: {months[0]} ~ {months[-1]} ({len(months)}개월), 지점 {STN}")

    by_year = {}
    total_new_hours = 0
    failed_months = []
    for ym in months:
        year = ym[:4]
        if year not in by_year:
            by_year[year] = load_year_file(year)
        if ym in by_year[year].get("_months_done", []):
            print(f"  {ym}: 이미 있음(건너뜀)")
            continue
        try:
            rows = fetch_month(key, ym)
        except RuntimeError as e:
            # 한 달이 4회 재시도 끝에 실패해도 전체를 중단하지 않고 건너뛴다(재실행 시 다시 시도됨,
            # _months_done에 안 넣으므로). 여기서 죽으면 이미 모은 다른 달까지 통째로 날아간다.
            print(f"  {ym}: 수집 실패, 건너뜀({e})", file=sys.stderr)
            failed_months.append(ym)
            time.sleep(1.5)
            continue
        kept = 0
        for row in rows:
            tm = row.get("TM")
            if not tm:
                continue
            cleaned = {k: clean_value(k, v) for k, v in row.items() if k not in ("TM", "STN_ID")}
            by_year[year].setdefault("hours", {})[tm] = cleaned
            kept += 1
        by_year[year].setdefault("_months_done", []).append(ym)
        total_new_hours += kept
        print(f"  {ym}: {kept}시간 수집")
        save_year_file(year, by_year[year])  # 매 달마다 즉시 저장 — 도중에 죽어도 그때까지 분량은 보존
        time.sleep(1.5)  # 하루 한도를 넘지 않게 호출 간격을 둠

    for year, data in by_year.items():
        path = save_year_file(year, data)
        print(f"저장: {path} ({len(data.get('hours', {}))}시간 누적)")

    print(f"\n이번 실행 신규 수집: {total_new_hours}시간")
    if failed_months:
        print(f"수집 실패(건너뜀, 재실행하면 재시도): {len(failed_months)}개월 {failed_months}",
              file=sys.stderr)


if __name__ == "__main__":
    main()
