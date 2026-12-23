# -*- coding: utf-8 -*-
"""
과거 관측으로 판정식 역검증
- 입력: IEM에서 받은 RKPK METAR CSV (여러 개 가능)
- 관측을 단기예보와 같은 시간별 형식(TMP·REH·PTY·PCP·WSD·SKY)으로 바꿔 icing_rules.judge()에 넣음
- [2026-12-23 추가] 강수량(pcp)은 METAR p01i가 사실상 항상 0이라, 북부산(296) ASOS 강수량(RN,
  3시간 누적)을 시간당 균등 배분(3등분)해 더한다 — 2023-01-13 이후만 커버되고(그 이전은
  API허브 자체에 296 자료가 없음), 그 구간 밖은 기존처럼 METAR p01i(0)만 쓴다.
사용: python backtest.py RKPK.csv [RKPK2.csv ...]
"""
import csv, glob, gzip, json, os, sys
from datetime import datetime, timedelta, date
from collections import defaultdict
from icing_rules import judge

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ARCHIVE = os.path.join(HERE, "..", "data", "rkpk_metar.json.gz")
STN296_DIR = os.path.join(HERE, "..", "data", "stn296")

# 기록으로 확인된 결빙 대응일 (남부공항서비스 월간 업무 실적)
EVENTS = {
    "2022-12-21": "관리지역 제설제 살포",
    "2024-01-10": "결빙지역 제설제 살포",
    "2025-01-06": "관리지역 제설제 살포",
    "2025-02-07": "보도블록 제설제 살포",
    "2025-02-12": "이동·관리지역 제수·제빙",
    "2025-03-18": "제설 비상대기·제빙(기록일 3/17)",
}
# 실적 기록을 확보한 기간 (이 기간의 무기록일만 '살포 없음'으로 간주)
LABELED = [("2022-01-01", "2022-02-28"), ("2022-11-01", "2023-03-31"),
           ("2024-01-01", "2024-03-31"), ("2024-12-01", "2025-03-31"),
           ("2025-11-01", "2026-03-31")]
COVER = {"CLR": 0, "SKC": 0, "NSC": 0, "NCD": 0, "FEW": 2, "SCT": 4, "BKN": 7, "OVC": 8, "VV": 8}


def num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def precip_mm(x):
    """IEM ASOS p01i(1시간 강수량, 인치) -> mm. 'M'(결측)·'T'(미량)는 0으로 처리"""
    if x is None:
        return 0.0
    s = str(x).strip()
    if s in ("M", "", "T"):
        return 0.0
    v = num(s)
    return round(v * 25.4, 2) if v is not None else 0.0


def load_stn296_pcp_add():
    """북부산(296) ASOS RN(3시간 누적 강수량, mm)을 읽어 시간별로 균등 배분한 추가분을 돌려준다
       — {datetime: 추가 mm}. RN은 매 3시간(00/03/06…)에만 값이 있고 그 사이는 null이므로,
       그 값을 해당 시각과 직전 2시간까지 3등분해 나눠 더한다(정확한 시간별 분포는 알 수 없어
       균등 배분을 기본값으로 둠). 결측 음수 표기는 없음(실측으로 0.0~수십mm 범위만 확인됨)."""
    add = {}
    for f in sorted(glob.glob(os.path.join(STN296_DIR, "*.json"))):
        data = json.load(open(f, encoding="utf-8")).get("hours", {})
        for k, v in data.items():
            rn = v.get("RN")
            if rn is None or rn <= 0:
                continue
            dt = datetime.strptime(k, "%Y%m%d%H%M")
            share = round(rn / 3, 3)
            for back in range(3):
                t = dt - timedelta(hours=back)
                add[t] = add.get(t, 0) + share
    return add


def read_rows(p):
    """CSV(IEM ASOS 내보내기) 또는 tools/build_rkpk_archive.py가 만든 .json.gz/.json 모두 지원"""
    if p.endswith(".json.gz"):
        with gzip.open(p, "rt", encoding="utf-8") as f:
            return json.load(f)
    if p.endswith(".json"):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    with open(p, encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def load(paths):
    obs = {}
    for p in paths:
        for row in read_rows(p):
            t = datetime.strptime(row["valid"], "%Y-%m-%d %H:%M") + timedelta(hours=9)
            obs[t] = row
    hourly = defaultdict(list)
    for t, row in obs.items():
        hourly[t.replace(minute=0)].append((t, row))
    pcp_add = load_stn296_pcp_add()
    out = []
    frz_hours = []
    for hr, rows in sorted(hourly.items()):
        rows.sort()
        main = rows[0][1]  # 정시 관측
        tf, rh = num(main["tmpf"]), num(main["relh"])
        if tf is None:
            continue
        wx = " ".join(r["wxcodes"] for _, r in rows if r["wxcodes"] not in ("M", ""))
        # [2026-12-23 추가] FZRA/FZDZ(어는비)는 "RA"/"DZ" 부분 문자열에도 걸리므로 먼저 따로
        # 찾아낸다 — 판정용 pty는 그대로 비(1)로 두되(수치 조건은 안 바꿈, 기존과 동일하게
        # "강수 있음"으로만 취급), frz 플래그로 표시해 기록·요약에서 구분할 수 있게 한다.
        frz = any(k in wx for k in ("FZRA", "FZDZ"))
        rain = any(k in wx for k in ("RA", "DZ"))
        snow = any(k in wx for k in ("SN", "PL", "GR", "GS"))
        pty = 2 if (rain and snow) else 3 if snow else 1 if rain else 0
        if frz:
            frz_hours.append(hr)
        cov = max([COVER.get(main.get(f"skyc{i}", "M"), 0) for i in (1, 2, 3)] + [0])
        if "CAVOK" in main.get("metar", ""):
            cov = 0
        sky = 1 if cov <= 2 else 3 if cov <= 7 else 4
        kt = num(main["sknt"])
        if pty:  # 강수가 관측된 시간은 강수 관측 시점의 기온·습도를 대표값으로
            pr = [r for _, r in rows if r["wxcodes"] not in ("M", "") and num(r["tmpf"]) is not None]
            if pr:
                rep = min(pr, key=lambda r: num(r["tmpf"]))
                tf, rh = num(rep["tmpf"]), num(rep["relh"])
        pcp = precip_mm(main.get("p01i")) + pcp_add.get(hr, 0)
        out.append({"dt": hr, "T": round((tf - 32) * 5 / 9, 1), "RH": rh, "pty": pty,
                    "pcp": round(pcp, 3), "wsd": None if kt is None else kt * 0.5144,
                    "sky": sky, "src": "METAR", "frz": frz})
    if frz_hours:
        print(f"[참고] 어는비(FZRA/FZDZ) wxcodes 발견: {len(frz_hours)}시간 — "
              + ", ".join(h.strftime("%Y-%m-%d %H:%M") for h in frz_hours), file=sys.stderr)
    return out


def labeled(d):
    s = d.isoformat()
    return any(a <= s <= b for a, b in LABELED)


if __name__ == "__main__":
    hours = load(sys.argv[1:] or [DEFAULT_ARCHIVE])
    first, last = hours[0]["dt"].date(), hours[-1]["dt"].date()
    d = first + timedelta(days=1)
    rows, hit, miss, fa, n = [], 0, 0, 0, 0
    while d <= last:
        if d.month in (11, 12, 1, 2, 3):
            r = judge(hours, d)
            ev = EVENTS.get(d.isoformat(), "")
            lab = labeled(d)
            if lab:
                n += 1
                if ev and r["level"] >= 2: hit += 1
                elif ev: miss += 1
                elif r["level"] == 3: fa += 1
            if r["level"] >= 2 or ev:
                rows.append((d, r["level_name"], "/".join(r["types"]) or "-",
                             "; ".join(r["downgrades"]) or "-", ev or ("(기록 없음)" if lab else "(기록 미확보 기간)")))
        d += timedelta(days=1)
    print(f"{'날짜':<11} {'단계':<3} {'유형':<10} 기록 / 하향 사유")
    for d, lv, ty, dn, ev in rows:
        print(f"{d}  {lv:<3} {ty:<10} {ev}" + ("" if dn == "-" else f"  [하향: {dn}]"))
    print(f"\n기록 확보 기간 {n}일: 결빙 대응 {hit+miss}건 중 주의 이상 {hit}건, 놓침 {miss}건, 무기록일 '위험' {fa}건")
