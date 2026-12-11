# -*- coding: utf-8 -*-
"""
[항목 3 확인용] 공공데이터포털 ASOS 시간자료(AsosHourlyInfoService)로 북부산(296) 2022-12
한 달만 받아서, 지면온도(TS)·기온(TA) 값이 실제로 존재하는지 확인한다(전체 수집 전 사전 확인).
API허브(kma_sfctm3.php)는 2023-01-11 이전 296 자료가 전혀 없는데, 관측 방식이 바뀌어
포털 쪽에는 있을 수도 있다는 가설을 확인하는 것이 목적 — 전체 수집은 이 확인 후 별도로 돌린다.

사용: python probe_portal_asos_202212.py
필요: C:\\data\\icing\\local_keys.json 에 "KMA_SERVICE_KEY"(공공데이터포털 일반 인증키, Decoding) 설정.
"""
import json
import sys
import urllib.parse
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

sys.path.insert(0, r"C:\data\icing")
from key_loader import load_key  # noqa: E402

try:
    import truststore
    truststore.inject_into_ssl()
except ImportError:
    pass

STN = "296"
BASE = "http://apis.data.go.kr/1360000/AsosHourlyInfoService/getWthrDataList"


def main():
    key = load_key("KMA_SERVICE_KEY")
    if not key:
        print("오류: KMA_SERVICE_KEY를 찾을 수 없습니다(C:\\data\\icing\\local_keys.json에 추가 필요).",
              file=sys.stderr)
        sys.exit(1)

    params = {
        "serviceKey": key,
        "pageNo": "1",
        "numOfRows": "999",
        "dataType": "JSON",
        "dataCd": "ASOS",
        "dateCd": "HR",
        "startDt": "20221201",
        "endDt": "20221231",
        "startHh": "00",
        "endHh": "23",
        "stnIds": STN,
    }
    url = BASE + "?" + urllib.parse.urlencode(params)
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            body = r.read().decode("utf-8", errors="replace")
    except Exception as e:
        print(f"요청 실패: {type(e).__name__}: {e}", file=sys.stderr)
        sys.exit(1)

    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        # 포털은 오류 시 XML을 돌려주는 경우가 많다(권한 오류 등) — 그대로 보고(키 값은 제외)
        safe_body = body.replace(key, "***")
        print("JSON 파싱 실패 — 응답 원문(키 값은 가림):")
        print(safe_body[:2000])
        sys.exit(1)

    header = data.get("response", {}).get("header", {})
    code, msg = header.get("resultCode"), header.get("resultMsg")
    print(f"resultCode={code} resultMsg={msg}")
    if code != "00":
        print("권한 오류 또는 요청 오류로 보입니다 — 위 코드/메시지를 그대로 사용자에게 보고하세요.")
        sys.exit(1)

    items = data.get("response", {}).get("body", {}).get("items", {}).get("item", [])
    if isinstance(items, dict):
        items = [items]
    print(f"받은 행 수: {len(items)}")
    if not items:
        print("2022-12 자료 없음(빈 응답).")
        return

    ta_present = sum(1 for it in items if it.get("ta") not in (None, "", "-9", "-99"))
    ts_present = sum(1 for it in items if it.get("ts") not in (None, "", "-9", "-99"))
    print(f"TA(기온) 값 있는 행: {ta_present}/{len(items)}")
    print(f"TS(지면온도) 값 있는 행: {ts_present}/{len(items)}")
    print("\n샘플 3건:")
    for it in items[:3]:
        print({k: v for k, v in it.items() if k in ("tm", "ta", "ts", "stnId", "stnNm")})


if __name__ == "__main__":
    main()
