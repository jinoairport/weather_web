# -*- coding: utf-8 -*-
"""
김해공항 노면 결빙 판정 엔진
- 입력: 시간별 기상값 목록 (예보 또는 관측을 같은 형식으로 변환한 것)
- 출력: 대상일 아침의 결빙 위험 단계와 판정 근거

판정식은 '22.1~'26.3 중 살포·제빙 기록이 있는 기간(573일, 결빙 대응 6건)을
RKPK METAR 관측으로 역검증해 정한 잠정 기준이다. 기준값은 CONFIG에서 조정한다.
"""
import json
import math
import os
from datetime import datetime, timedelta, date

# ---------------------------------------------------------------- 기준값
CONFIG = {
    # 결빙형(전날 오후·저녁 비 → 새벽 결빙)
    "A_rain_window_start": 12,     # 전날 몇 시부터의 비를 보는가
    "A_min_rain_hours": 2,         # 전날 12~24시 강수 시간 수 (흔적 1회 제외)
    "A_last_rain_hour": 18,        # 마지막 강수 시각이 이 시각 이후여야 노면이 젖은 채 밤을 맞음
    "A_freeze_temp": 0.0,          # 새벽(00~08시) 기온이 이 값 이하인 시간이 있어야 함
    "A_max_dep": 2.5,              # 그 시간대 기온-이슬점 차 최솟값 (포화에 가까울수록 젖은 노면 유지)
    # 강수형(영하 근처에서 비·눈)
    "DS_night_min_temp": 0.0,      # 전날 18시~당일 10시 최저기온 (노면이 식어 있었는지)
    "DS_precip_temp": 2.0,         # 이 기온 이하에서 내린 강수만 셈
    "DS_min_precip_hours": 2,      # 위 강수가 있었던 시간 수 (1시간짜리 날림 제외)
    "DS_max_dep": 4.5,             # 강수 중 기온-이슬점 차 최솟값 (건조하면 증발·승화)
    # 경보 하향 인자
    "early_sunrise": "07:00",      # 일출이 이보다 이르고
    "recover_temp_09": 3.0,        # 09시 기온이 이 값 이상이고 07~09시 맑으면 빠른 회복으로 봄
    "strong_wind_ms": 6.0,         # 결빙 시간대 평균풍속이 이 이상이면 노면 건조 빠름
    # 주의 단계(증발냉각) — 기온은 영상이지만 건조해 습구온도가 영하인 경우
    "C3_wetbulb_freeze": 0.0,      # 마지막 강수 이후 00~08시 중 습구온도가 이 값 이하인 시간이 있어야 함
    "C3_rh_clamp_min": 5.0,        # Stull(2011) 습구온도 근사식 적용 RH 하한(%)
    "C3_rh_clamp_max": 99.0,       # Stull(2011) 습구온도 근사식 적용 RH 상한(%)
    # 서리(주의) — 맑고 바람 약한 새벽, 기온이 이슬점 가까이 떨어져 생기는 서리
    "FROST_sky": 1,                 # 맑음(코드 1)
    "FROST_wind_max": 2.0,          # 풍속 미만(m/s)
    "FROST_temp_max": 2.0,          # 기온 이하(℃)
    "FROST_dew_max": 0.0,           # 이슬점 이하(℃)
    "FROST_dep_max": 1.5,           # 기온-이슬점 차 이하(℃)
    "FROST_min_hours": 2,
    # 재결빙(주의) — 최근 내린 눈·진눈깨비가 녹지 않고 남았다가 다시 어는 경우
    # [2026-12-22 수정] 48h/시간수 기준 → 24h/연속시간(또는 실시간 적설 신호) 기준으로 변경.
    # 적설 여부와 무관하게 "눈·진눈깨비 2시간 이상"만 보던 것을, 실제로 쌓였을 가능성이 있는
    # 경우(한 번에 오래 이어졌거나, 강수량·신적설이 찍힘)로 좁힌다.
    "RF_window_hours": 24,
    "RF_min_consecutive_hours": 3,
    "RF_snow_precip_mm": 1.0,
    # [2026-12-22 추가] (가)·(나) 집계에 넣을 눈·진눈깨비 시간의 기온 상한 — 2026-12-21 09시
    # 진눈깨비 1시간(기온 +2.3℃)만으로 강수량 합(나)이 채워져 헛경보가 났던 사례 대응.
    "RF_snow_temp_max": 1.0,
    "RF_max_dep": 4.5,
    "RF_freeze_temp": 0.0,
    # 물고임 잔류(주의) — 최근 많은 비가 배수 안 되는 구간에 남아 있다가 어는 경우
    "PD_window_hours": 36,
    "PD_min_mm": 10.0,
    "PD_freeze_temp": 0.0,
    # 기온 영상·노면 영하(주의) — 결빙형(A) 기온 기준만 완화했을 때 충족하는 경우
    "WS_freeze_temp": 1.0,
    # 저녁 결빙(주의) — 매시간 감시에서 00~08시 판정보다 이른, 당일 20~24시 결빙
    "EVE_min_rain_hours": 2,
    "EVE_freeze_temp": 0.0,
    "EVE_max_dep": 2.5,
    # 관심 단계(근접 조건)
    "watch_temp": 2.0,
    # [AI 노면온도 보정 — 결빙형~저녁결빙(①~⑧) 결합, 기본은 그림자 운영(판정엔 미반영, 기록만)]
    # 과거의 별도 ICE-09(⑨) 유형은 폐지하고, 아래 θ·k를 각 기존 유형의 온도 조건에 결합한다.
    # θ·k는 동절기 단위 중첩 leave-one-out(오경보 0 목표)으로 선정한 값(근거: ai_theta_k_selection.md).
    "AI_RULE_ENABLED": True,
    "AI_THETA": 0.5,   # AI 예측 지면온도 보정 임계값(℃) — 이 값 이하인 시간을 "영하"로 본다
    "AI_K_HOURS": 3,    # 위 조건을 만족하는 시간이 이 시간 수 이상 지속돼야 함
    # 위치(김해공항)
    "lat": 35.1795, "lon": 128.9382,
}

LEVELS = {
    3: ("위험", "제설제 사전 살포 권고"),
    2: ("주의", "새벽 점검으로 결빙 여부 확인, 살포 대비"),
    1: ("관심", "결빙 조건에 근접, 예보 변화 확인"),
    0: ("정상", "결빙 조건 없음"),
}


# ---------------------------------------------------------------- 보조 계산
def dewpoint(t, rh):
    """Magnus 식(a=17.62, b=243.12)으로 이슬점 계산"""
    if t is None or rh is None or rh <= 0:
        return None
    a, b = 17.62, 243.12
    g = math.log(rh / 100.0) + a * t / (b + t)
    return b * g / (a - g)


def wetbulb(t, rh):
    """Stull(2011) 근사식으로 습구온도 계산 (RH는 5~99%로 제한)"""
    if t is None or rh is None:
        return None
    rh_c = min(max(rh, CONFIG["C3_rh_clamp_min"]), CONFIG["C3_rh_clamp_max"])
    return (t * math.atan(0.151977 * math.sqrt(rh_c + 8.313659))
            + math.atan(t + rh_c) - math.atan(rh_c - 1.676331)
            + 0.00391838 * (rh_c ** 1.5) * math.atan(0.023101 * rh_c)
            - 4.686035)


def sunrise(d, lat=CONFIG["lat"], lon=CONFIG["lon"]):
    """NOAA 근사식에 의한 일출 시각(한국시간)"""
    n = d.timetuple().tm_yday
    g = 2 * math.pi / 365 * (n - 1)
    eq = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g)
                   - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    dec = (0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g)
           - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g)
           - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g))
    ha = math.degrees(math.acos(math.cos(math.radians(90.833)) /
                                (math.cos(math.radians(lat)) * math.cos(dec))
                                - math.tan(math.radians(lat)) * math.tan(dec)))
    m = 720 - 4 * (lon + ha) - eq + 540
    return datetime.combine(d, datetime.min.time()) + timedelta(minutes=m)


def is_precip(h):
    return (h.get("pty") or 0) > 0 or (h.get("pcp") or 0) > 0


def longest_consecutive_run(hours_sorted, pred):
    """시간순 정렬된 hours_sorted 중 조건 pred를 만족하는 시간이 '끊기지 않고(1시간 간격)'
    이어진 가장 긴 구간의 길이(시간). 재결빙(⑥)의 '연속 n시간 이상' 판정에 쓴다 — 적설량
    자료가 없는 과거 관측으로는 "산발적 트레이스"와 "한동안 이어진 눈"을 구분할 수 없어
    대신 쓰는 지표."""
    best = cur = 0
    prev_dt = None
    H = timedelta(hours=1)
    for h in hours_sorted:
        if pred(h):
            cur = cur + 1 if (prev_dt is not None and h["dt"] == prev_dt + H) else 1
            best = max(best, cur)
        else:
            cur = 0
        prev_dt = h["dt"]
    return best


PTY_NAME = {0: "", 1: "비", 2: "비/눈", 3: "눈", 4: "소나기"}
SKY_NAME = {1: "맑음", 3: "구름많음", 4: "흐림"}

DEFAULT_AI_MODEL_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..",
                                      "data", "ai-model", "ground_temp_v1.json")
DEFAULT_AI_MODEL_V2_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..",
                                         "data", "ai-model", "ground_temp_v2.json")


# ---------------------------------------------------------------- AI 지면온도 예측(v1: 00~08시, v2: 24시간)
def load_ai_model(path=None):
    """v1(00~08시 전용) 모델 파일을 읽어온다. 못 읽으면 None(judge()가 그 부분은 '판정 불가'로 처리)."""
    try:
        with open(path or DEFAULT_AI_MODEL_PATH, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return None


def load_ai_model_v2(path=None):
    """v2(24시간 전체) 모델 파일을 읽어온다. 못 읽으면 None."""
    try:
        with open(path or DEFAULT_AI_MODEL_V2_PATH, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return None


def load_ai_models():
    """judge(ai_models=...)에 그대로 넘길 수 있는 묶음. 하나만 있어도 동작(그 모델이 커버하는
    시간대만 예측 가능)."""
    v1, v2 = load_ai_model(), load_ai_model_v2()
    if v1 is None and v2 is None:
        return None
    return {"v1": v1, "v2": v2}


def ai_feature_row(variant, hour_dt, by, d0, H, sr, prev_evening_ts):
    """variant['feature_names'] 순서에 맞춘 피처 벡터. 그 시각 기온·풍속이 없으면 None
    (그 시간은 예측 불가 — 호출부가 건너뛴다)."""
    h = by.get(hour_dt)
    if h is None or h.get("T") is None or h.get("wsd") is None:
        return None
    ta = h["T"]
    td = h.get("Td")
    dep = (ta - td) if td is not None else 5.0  # 학습 결측 대체(TA-5.0)와 동일한 격차 효과
    sky = h.get("sky")
    sky_clear = 1.0 if sky == 1 else 0.0
    sky_overcast = 1.0 if sky == 4 else 0.0
    precip = 1.0 if is_precip(h) else 0.0
    prevday_noon = d0 - 12 * H
    vals = [by[prevday_noon + k * H]["T"] for k in range(0, 7)
            if (prevday_noon + k * H) in by and by[prevday_noon + k * H].get("T") is not None]
    if not vals:
        return None
    prevday_tmax = max(vals)
    rain_hours_12h = 0
    for k in range(1, 13):
        ph = by.get(hour_dt - k * H)
        if ph is not None and is_precip(ph):
            rain_hours_12h += 1
    hours_to_sunrise = (sr - hour_dt).total_seconds() / 3600.0
    row = {
        "TA": ta, "dep": dep, "WS": h["wsd"], "sky_clear": sky_clear, "sky_overcast": sky_overcast,
        "precip": precip, "hour": float(hour_dt.hour), "prevday_tmax": prevday_tmax,
        "rain_hours_12h": float(rain_hours_12h), "hours_to_sunrise": hours_to_sunrise,
        "TA_x_clear": ta * sky_clear, "TA_x_precip": ta * precip,
        "prev_evening_ts": prev_evening_ts if prev_evening_ts is not None else (ta - 3.0),
    }
    return [row[name] for name in variant["feature_names"]]


def ai_predict_one(variant, feat_row):
    m = variant["model"]
    if m["type"] == "linear":
        coef = m["coef"]
        return coef[0] + sum(c * x for c, x in zip(coef[1:], feat_row))
    node = m["tree"]
    while "leaf" not in node:
        node = node["left"] if feat_row[node["feature"]] <= node["threshold"] else node["right"]
    return node["leaf"]


def ai_predict_ground_temps(model, by, d0, H, sr, prev_evening_ts):
    """target일 00~08시 각 시각의 AI 예측 지면온도(dict: datetime -> ℃).
    전날 18시 실측이 있으면 그 변형(with_prev_ts)을, 없으면 without_prev_ts로 자동 대체한다.
    입력 부족한 시각은 생략."""
    variant_name = "with_prev_ts" if prev_evening_ts is not None else "without_prev_ts"
    variant = model["models"][variant_name]
    preds = {}
    for k in range(0, 9):
        hour_dt = d0 + k * H
        feat_row = ai_feature_row(variant, hour_dt, by, d0, H, sr, prev_evening_ts)
        if feat_row is None:
            continue
        preds[hour_dt] = ai_predict_one(variant, feat_row)
    return preds, variant_name


def ai_feature_row_v2(model_v2, hour_dt, by, d0, H, sr):
    """v2(24시간) 모델의 피처 벡터. train_ground_model_v2.to_row()와 동일한 정의.
    '최근 실측 지면온도'는 judge() 호출부가 넘긴 by[*]['TS']에서만 찾는다 — 운영 중 METAR/단기예보
    기반 hours에는 보통 TS가 없으므로 그때는 자동으로 (TA-3.0) 대체값을 쓴다(학습 결측 대체와 동일)."""
    h = by.get(hour_dt)
    if h is None or h.get("T") is None or h.get("wsd") is None:
        return None
    ta = h["T"]
    td = h.get("Td")
    dep = (ta - td) if td is not None else 5.0
    sky = h.get("sky")
    sky_clear = 1.0 if sky == 1 else 0.0
    sky_overcast = 1.0 if sky == 4 else 0.0
    precip = 1.0 if is_precip(h) else 0.0
    prevday_noon = d0 - 12 * H
    vals = [by[prevday_noon + k * H]["T"] for k in range(0, 7)
            if (prevday_noon + k * H) in by and by[prevday_noon + k * H].get("T") is not None]
    if not vals:
        return None
    prevday_tmax = max(vals)
    rain_hours_12h = 0
    for k in range(1, 13):
        ph = by.get(hour_dt - k * H)
        if ph is not None and is_precip(ph):
            rain_hours_12h += 1
    hour = hour_dt.hour
    hour_rad = 2 * math.pi * hour / 24.0
    ss_approx = sr + 12 * H
    hours_to_event = (sr - hour_dt).total_seconds() / 3600.0 if hour <= 11 \
        else (ss_approx - hour_dt).total_seconds() / 3600.0
    recent_ts = None
    for k in range(1, 7):
        ph = by.get(hour_dt - k * H)
        if ph is not None and ph.get("TS") is not None:
            recent_ts = ph["TS"]
            break
    recent_ts_gap_adj = recent_ts if recent_ts is not None else (ta - 3.0)
    row = {
        "TA": ta, "dep": dep, "WS": h["wsd"], "sky_clear": sky_clear, "sky_overcast": sky_overcast,
        "precip": precip, "hour_sin": math.sin(hour_rad), "hour_cos": math.cos(hour_rad),
        "prevday_tmax": prevday_tmax, "rain_hours_12h": float(rain_hours_12h),
        "hours_to_sunrise_or_sunset": hours_to_event, "TA_x_clear": ta * sky_clear, "TA_x_precip": ta * precip,
        "recent_ts_gap_adj": recent_ts_gap_adj,
    }
    return [row[name] for name in model_v2["feature_names"]]


def ai_predict_range(models, by, d0, H, sr, prev_evening_ts, offsets):
    """결합 판정(①~⑧)에 필요한 넓은 구간(기본 -12~+9시간)의 AI 예측 지면온도.
    0~8시(새벽, 결빙형 등 기존 ICE-09 구간)는 v1(전날 18시 실측 유무로 변형 자동 선택)을,
    그 밖(저녁 20~24시 등)은 v2(24시간)를 쓴다. 두 모델 중 하나만 있어도 그 구간만 채운다."""
    preds = {}
    v1 = models.get("v1") if models else None
    v2 = models.get("v2") if models else None
    if v1 is not None:
        variant_name = "with_prev_ts" if prev_evening_ts is not None else "without_prev_ts"
        variant = v1["models"][variant_name]
        for k in offsets:
            if not (0 <= k <= 8):
                continue
            hour_dt = d0 + k * H
            feat_row = ai_feature_row(variant, hour_dt, by, d0, H, sr, prev_evening_ts)
            if feat_row is not None:
                preds[hour_dt] = ai_predict_one(variant, feat_row)
    if v2 is not None:
        for k in offsets:
            if 0 <= k <= 8:
                continue
            hour_dt = d0 + k * H
            feat_row = ai_feature_row_v2(v2, hour_dt, by, d0, H, sr)
            if feat_row is not None:
                preds[hour_dt] = ai_predict_one(v2, feat_row)
    return preds


def ai_gate(ai_preds, window_start, window_end, theta, k):
    """[window_start, window_end) 안에서 AI 예측 지면온도가 theta 이하인 시간이 k시간 이상이면 충족.
    반환: (충족 여부, 그런 시간 수, 그 시각 목록)"""
    hrs = [t for t in ai_preds if window_start <= t < window_end]
    below = sorted(t for t in hrs if ai_preds[t] <= theta)
    return len(below) >= k, len(below), below


# ---------------------------------------------------------------- 판정
def judge(hours, target, ai_models=None, prev_evening_ts=None, recent_ground_ts=None):
    """
    hours : [{"dt": datetime, "T": 기온, "RH": 습도, "pty": 강수형태코드,
              "pcp": 1시간강수량(mm), "wsd": 풍속(m/s), "sky": 하늘상태코드}, ...]
    target: 결빙을 판정할 아침의 날짜(date)
    recent_ground_ts(선택): 북부산(296) 실측 지면온도를 AI(v2) 입력에 실제로 섞어 넣기 위한 값.
      {"by_hour": {datetime: TS(℃), ...}, "source": "real"|"real_delayed"|"fallback"|"none",
       "value": 최근값(℃) 또는 None, "age_hours": 그 값의 경과시간 또는 None}
      by_hour는 ai_feature_row_v2의 기존 6시간 역탐색(by[t]['TS'])이 그대로 찾아 쓰도록 by에 병합만
      한다 — 탐색 범위·대체값(TA-3.0) 규칙 자체는 바꾸지 않는다(학습 때와 동일한 정의 유지).
      source/value/age_hours는 판정 기록(ai_recent_ground_ts_*)에 그대로 남기기 위한 값이고
      judge()의 level/met 계산에는 전혀 영향을 주지 않는다.
    """
    c = CONFIG
    d0 = datetime.combine(target, datetime.min.time())
    H = timedelta(hours=1)
    by = {h["dt"]: dict(h) for h in hours if h.get("T") is not None}
    for h in by.values():
        h["Td"] = dewpoint(h["T"], h.get("RH"))
        h["dep"] = (h["T"] - h["Td"]) if h["Td"] is not None else None
        h["Tw"] = wetbulb(h["T"], h.get("RH"))
    if recent_ground_ts and recent_ground_ts.get("by_hour"):
        for t, v in recent_ground_ts["by_hour"].items():
            if t in by:
                by[t]["TS"] = v

    def rng(a, b):
        return [by[t] for t in sorted(by) if a <= t < b]

    win = rng(d0 - 12 * H, d0 + 12 * H)
    eve = rng(d0 - (24 - c["A_rain_window_start"]) * H, d0 + 6 * H)
    morning = rng(d0, d0 + 9 * H)          # 00~08시
    night = rng(d0 - 6 * H, d0 + 10 * H)    # 전날 18시~당일 09시
    day = rng(d0, d0 + 24 * H)
    missing = 24 - len(win)

    checks = []

    # ---- 결빙형
    eve_rain = [h for h in eve if is_precip(h) and h["dt"] < d0]
    rain_after = [h for h in eve if is_precip(h)]
    last = rain_after[-1]["dt"] if rain_after else None
    last_hour_ok = last is not None and (last >= d0 - (24 - c["A_last_rain_hour"]) * H)
    freeze = [h for h in morning if h["T"] <= c["A_freeze_temp"] and (last is None or h["dt"] > last)]
    deps = [h["dep"] for h in freeze if h["dep"] is not None]
    dep_min = min(deps) if deps else None
    A = (len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok and freeze
         and dep_min is not None and dep_min <= c["A_max_dep"])
    checks.append({
        "type": "결빙형", "met": bool(A),
        "items": [
            ("전날 오후·저녁 비", len(eve_rain) >= c["A_min_rain_hours"],
             f"{len(eve_rain)}시간 (기준 {c['A_min_rain_hours']}시간 이상)"),
            ("비가 늦게 그침", last_hour_ok,
             f"마지막 강수 {last.strftime('%m/%d %H시') if last else '없음'} (기준 {c['A_last_rain_hour']}시 이후)"),
            ("새벽 영하", bool(freeze),
             f"00~08시 최저 {min(h['T'] for h in morning):.0f}℃" if morning else "자료 없음"),
            ("결빙 시점 습함", dep_min is not None and dep_min <= c["A_max_dep"],
             f"기온-이슬점 차 {dep_min:.1f}℃ (기준 {c['A_max_dep']}℃ 이하)" if dep_min is not None else "해당 시간 없음"),
        ],
        # 표시 전용 구조화 수치(판정에는 쓰이지 않음) — js/icing.js와 같은 필드. backtest의
        # '근접' 분석에 쓴다(level/met 계산에는 전혀 영향 없음).
        "metrics": {
            "전날 오후·저녁 비": {"cur": len(eve_rain), "thr": c["A_min_rain_hours"], "unit": "시간", "dir": "gte"},
            "새벽 영하": {"cur": (min(h["T"] for h in morning) if morning else None), "thr": c["A_freeze_temp"], "unit": "℃", "dir": "lte"},
            "결빙 시점 습함": {"cur": dep_min, "thr": c["A_max_dep"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 강수형
    tmin_night = min((h["T"] for h in night), default=None)
    cold_pr = [h for h in day if is_precip(h) and h["T"] <= c["DS_precip_temp"]]
    pr_deps = [h["dep"] for h in cold_pr if h["dep"] is not None]
    pr_dep = min(pr_deps) if pr_deps else None
    DS = (tmin_night is not None and tmin_night <= c["DS_night_min_temp"]
          and len(cold_pr) >= c["DS_min_precip_hours"]
          and pr_dep is not None and pr_dep <= c["DS_max_dep"])
    kinds = sorted({PTY_NAME.get(h.get("pty") or 0, "") for h in cold_pr} - {""})
    checks.append({
        "type": "강수형", "met": bool(DS),
        "items": [
            ("밤사이 노면 냉각", tmin_night is not None and tmin_night <= c["DS_night_min_temp"],
             f"전날 18시~09시 최저 {tmin_night:.0f}℃ (기준 {c['DS_night_min_temp']:.0f}℃ 이하)" if tmin_night is not None else "자료 없음"),
            ("영하 근처 강수 지속", len(cold_pr) >= c["DS_min_precip_hours"],
             f"{c['DS_precip_temp']:.0f}℃ 이하 강수 {len(cold_pr)}시간{' (' + ', '.join(kinds) + ')' if kinds else ''} (기준 {c['DS_min_precip_hours']}시간 이상)"),
            ("강수 중 습함", pr_dep is not None and pr_dep <= c["DS_max_dep"],
             f"기온-이슬점 차 {pr_dep:.1f}℃ (기준 {c['DS_max_dep']}℃ 이하)" if pr_dep is not None else "해당 강수 없음"),
        ],
        "metrics": {
            "밤사이 노면 냉각": {"cur": tmin_night, "thr": c["DS_night_min_temp"], "unit": "℃", "dir": "lte"},
            "영하 근처 강수 지속": {"cur": len(cold_pr), "thr": c["DS_min_precip_hours"], "unit": "시간", "dir": "gte"},
            "강수 중 습함": {"cur": pr_dep, "thr": c["DS_max_dep"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 증발냉각(주의) — 기온은 영상이지만 젖은 노면이 마르며 노면 온도를 떨어뜨리는 경우
    after_last_rain_morning = [h for h in morning if (last is None or h["dt"] > last)]
    wb_candidates = [h["Tw"] for h in after_last_rain_morning if h["Tw"] is not None]
    wb_min = min(wb_candidates) if wb_candidates else None
    C3 = (len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok
          and wb_min is not None and wb_min <= c["C3_wetbulb_freeze"])
    checks.append({
        "type": "증발냉각", "met": bool(C3),
        "items": [
            ("전날 오후·저녁 비", len(eve_rain) >= c["A_min_rain_hours"],
             f"{len(eve_rain)}시간 (기준 {c['A_min_rain_hours']}시간 이상)"),
            ("비가 늦게 그침", last_hour_ok,
             f"마지막 강수 {last.strftime('%m/%d %H시') if last else '없음'} (기준 {c['A_last_rain_hour']}시 이후)"),
            ("습구온도 영하", wb_min is not None and wb_min <= c["C3_wetbulb_freeze"],
             f"00~08시 최저 습구온도 {wb_min:.1f}℃ (기준 {c['C3_wetbulb_freeze']:.0f}℃ 이하)" if wb_min is not None else "해당 시간 없음"),
        ],
        "metrics": {
            "전날 오후·저녁 비": {"cur": len(eve_rain), "thr": c["A_min_rain_hours"], "unit": "시간", "dir": "gte"},
            "습구온도 영하": {"cur": wb_min, "thr": c["C3_wetbulb_freeze"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 서리(주의) — 맑고 바람 약한 새벽, 기온이 이슬점 가까이 떨어져 생기는 서리
    frost_hours = [h for h in morning
                   if h.get("sky") == c["FROST_sky"] and h.get("wsd") is not None and h["wsd"] < c["FROST_wind_max"]
                   and h["T"] <= c["FROST_temp_max"] and h["Td"] is not None and h["Td"] <= c["FROST_dew_max"]
                   and h["dep"] is not None and h["dep"] <= c["FROST_dep_max"]]
    FROST = len(frost_hours) >= c["FROST_min_hours"]
    checks.append({
        "type": "서리", "met": bool(FROST),
        "items": [
            ("맑고 바람 약한 새벽", len(frost_hours) >= c["FROST_min_hours"],
             f"조건 충족 {len(frost_hours)}시간 (기준 {c['FROST_min_hours']}시간 이상)"),
        ],
        "metrics": {
            "맑고 바람 약한 새벽": {"cur": len(frost_hours), "thr": c["FROST_min_hours"], "unit": "시간", "dir": "gte"},
        }})

    # ---- 재결빙(주의) — 최근 내린 눈·진눈깨비가 녹지 않고 남았다가 다시 어는 경우
    # [2026-12-22 수정] "48시간 중 눈 2시간 이상"(적설 여부 무관)이던 기준을, 실제로 쌓였을
    # 가능성이 있는 경우로 좁혔다: 24시간 이내에 (가) 눈·진눈깨비가 끊기지 않고 연속
    # RF_min_consecutive_hours시간 이상 이어졌거나, (나) 그 시간 강수량 합이 RF_snow_precip_mm
    # 이상이거나, (다) (실시간 단기예보에만 있는 값) 신적설(sno)이 찍힌 시간이 있으면 — 셋 중
    # 하나만 맞아도 "쌓였을 가능성"으로 본다. sno는 과거 관측(METAR) 재현에는 없는 값이라
    # 백테스트에서는 (다)가 항상 거짓으로 평가된다(해당 분기 자체가 사라지는 게 아니라
    # 자료가 없어 실행이 안 되는 것 — 운영에서는 단기예보가 매시간 sno를 주므로 정상 동작).
    # [2026-12-22 추가 수정] (가)·(나)는 기온 <= RF_snow_temp_max인 시간만 센다 — 2026-12-21
    # 09시 진눈깨비 1시간(기온 +2.3℃)만으로 강수량 합(나)이 1mm를 채워 헛경보가 났던 사례
    # 대응(과거 METAR는 pcp=0이라 이 조합이 재현 검증에서 걸러지지 못했었다). (다) 신적설은
    # 그대로 기온 조건 없이 본다(실시간 예보값 자체가 "쌓인 눈"을 직접 말해주므로).
    window24 = sorted(rng(d0 - c["RF_window_hours"] * H, d0), key=lambda h: h["dt"])
    snow_hours = [h for h in window24 if (h.get("pty") or 0) in (2, 3)]

    def _cold_snow(h):
        return (h.get("pty") or 0) in (2, 3) and h.get("T") is not None and h["T"] <= c["RF_snow_temp_max"]

    cold_snow_hours = [h for h in window24 if _cold_snow(h)]
    snow_deps = [h["dep"] for h in snow_hours if h["dep"] is not None]
    snow_dep_min = min(snow_deps) if snow_deps else None
    snow_run_hours = longest_consecutive_run(window24, _cold_snow)
    snow_precip_sum = sum(h.get("pcp") or 0 for h in cold_snow_hours)
    snow_sno_seen = any((h.get("sno") or 0) > 0 for h in snow_hours)
    snow_accumulated = (snow_run_hours >= c["RF_min_consecutive_hours"]
                        or snow_precip_sum >= c["RF_snow_precip_mm"] or snow_sno_seen)
    rf_morning_min = min((h["T"] for h in morning), default=None)
    REFREEZE = (snow_accumulated and snow_dep_min is not None
                and snow_dep_min <= c["RF_max_dep"] and rf_morning_min is not None
                and rf_morning_min <= c["RF_freeze_temp"])
    checks.append({
        "type": "재결빙", "met": bool(REFREEZE),
        "items": [
            ("최근 눈·진눈깨비(쌓였을 가능성)", snow_accumulated,
             f"최근 {c['RF_window_hours']}시간 중 기온 {c['RF_snow_temp_max']}℃ 이하일 때만 연속 {snow_run_hours}시간"
             f"(기준 {c['RF_min_consecutive_hours']}시간)·강수량 합 {snow_precip_sum:.1f}mm"
             f"(기준 {c['RF_snow_precip_mm']}mm)" + ("·신적설 관측" if snow_sno_seen else "")),
            ("녹을 만큼 습함", snow_dep_min is not None and snow_dep_min <= c["RF_max_dep"],
             f"기온-이슬점 차 {snow_dep_min:.1f}℃ (기준 {c['RF_max_dep']}℃ 이하)" if snow_dep_min is not None else "해당 강수 없음"),
            ("새벽 영하", rf_morning_min is not None and rf_morning_min <= c["RF_freeze_temp"],
             f"00~08시 최저 {rf_morning_min:.0f}℃ (기준 {c['RF_freeze_temp']:.0f}℃ 이하)" if rf_morning_min is not None else "자료 없음"),
        ],
        "metrics": {
            "최근 눈·진눈깨비(쌓였을 가능성)": {"cur": snow_run_hours, "thr": c["RF_min_consecutive_hours"], "unit": "시간", "dir": "gte"},
            "녹을 만큼 습함": {"cur": snow_dep_min, "thr": c["RF_max_dep"], "unit": "℃", "dir": "lte"},
            "새벽 영하": {"cur": rf_morning_min, "thr": c["RF_freeze_temp"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 물고임 잔류(주의) — 최근 많은 비가 배수 안 되는 구간에 남아 있다가 어는 경우
    window36 = rng(d0 - c["PD_window_hours"] * H, d0)
    total_pcp = sum(h.get("pcp") or 0 for h in window36)
    pd_morning_min = min((h["T"] for h in morning), default=None)
    PUDDLE = (total_pcp >= c["PD_min_mm"] and pd_morning_min is not None
              and pd_morning_min <= c["PD_freeze_temp"])
    checks.append({
        "type": "물고임", "met": bool(PUDDLE),
        "items": [
            ("최근 많은 비", total_pcp >= c["PD_min_mm"],
             f"최근 {c['PD_window_hours']}시간 누적 {total_pcp:.1f}mm (기준 {c['PD_min_mm']:.0f}mm 이상)"),
            ("새벽 영하", pd_morning_min is not None and pd_morning_min <= c["PD_freeze_temp"],
             f"00~08시 최저 {pd_morning_min:.0f}℃ (기준 {c['PD_freeze_temp']:.0f}℃ 이하)" if pd_morning_min is not None else "자료 없음"),
        ],
        "metrics": {
            "최근 많은 비": {"cur": total_pcp, "thr": c["PD_min_mm"], "unit": "mm", "dir": "gte"},
            "새벽 영하": {"cur": pd_morning_min, "thr": c["PD_freeze_temp"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 기온 영상·노면 영하(주의) — 결빙형(A) 기온 기준만 완화했을 때 충족하는 경우(A 미충족 시만)
    ws_freeze = [h for h in morning if h["T"] <= c["WS_freeze_temp"] and (last is None or h["dt"] > last)]
    ws_deps = [h["dep"] for h in ws_freeze if h["dep"] is not None]
    ws_dep_min = min(ws_deps) if ws_deps else None
    WARM_SURFACE = (not A and len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok and bool(ws_freeze)
                    and ws_dep_min is not None and ws_dep_min <= c["A_max_dep"])
    checks.append({
        "type": "노면영하", "met": bool(WARM_SURFACE),
        "items": [
            ("기온 1℃ 이하(완화 기준)", bool(ws_freeze),
             f"00~08시 최저 {min((h['T'] for h in morning), default=float('nan')):.0f}℃ (완화 기준 {c['WS_freeze_temp']:.0f}℃ 이하)" if morning else "자료 없음"),
        ],
        "metrics": {
            "기온 1℃ 이하(완화 기준)": {"cur": (min(h["T"] for h in morning) if morning else None), "thr": c["WS_freeze_temp"], "unit": "℃", "dir": "lte"},
        }})

    # ---- 저녁 결빙(주의) — 00~08시 판정보다 이른, 당일 20~24시 결빙
    eve_rain_1220 = [h for h in eve if is_precip(h) and d0 - 12 * H <= h["dt"] < d0 - 4 * H]
    eve_freeze_hours = [h for h in eve if d0 - 4 * H <= h["dt"] < d0 and h["T"] <= c["EVE_freeze_temp"]
                         and h["dep"] is not None and h["dep"] <= c["EVE_max_dep"]]
    EVENING = len(eve_rain_1220) >= c["EVE_min_rain_hours"] and bool(eve_freeze_hours)
    checks.append({
        "type": "저녁결빙", "met": bool(EVENING),
        "items": [
            ("저녁 전 비", len(eve_rain_1220) >= c["EVE_min_rain_hours"],
             f"{len(eve_rain_1220)}시간 (기준 {c['EVE_min_rain_hours']}시간 이상)"),
            ("저녁 영하", bool(eve_freeze_hours),
             f"20~24시 결빙 조건 충족 {len(eve_freeze_hours)}시간" if eve else "자료 없음"),
        ],
        "metrics": {
            "저녁 전 비": {"cur": len(eve_rain_1220), "thr": c["EVE_min_rain_hours"], "unit": "시간", "dir": "gte"},
        }})

    # ---- 단계 결정
    level = 3 if (A or DS) else 0
    downs = []
    sr = sunrise(target)
    if level == 3:
        t09 = by.get(d0 + 9 * H)
        skies = [by[d0 + k * H].get("sky") for k in (7, 8, 9) if d0 + k * H in by]
        early = sr.strftime("%H:%M") <= c["early_sunrise"]
        clear = skies and all(s == 1 for s in skies)
        warm = t09 is not None and t09["T"] >= c["recover_temp_09"]
        if early and clear and warm and not DS:
            level = 2
            downs.append(f"일출 {sr:%H:%M}로 이르고 07~09시 맑음, 09시 {t09['T']:.0f}℃ → 노면 조기 회복 예상")
        winds = [h["wsd"] for h in freeze if h.get("wsd") is not None]
        if A and not DS and winds and sum(winds) / len(winds) >= c["strong_wind_ms"]:
            level = min(level, 2)
            downs.append(f"결빙 시간대 평균풍속 {sum(winds)/len(winds):.1f}m/s → 노면 건조 빠름")
    else:
        if C3 or FROST or REFREEZE or PUDDLE or WARM_SURFACE or EVENING:
            level = 2
        else:
            near = (tmin_night is not None and tmin_night <= c["watch_temp"]
                    and any(is_precip(h) for h in eve + day[:10]))
            if near:
                level = 1

    # ---- AI 노면온도 보정 결합(추가 기능) — 기존 판정(위 level 계산)은 이 지점까지 전혀
    # 건드리지 않았다. AI 예측은 스위치(AI_RULE_ENABLED)와 무관하게 항상 계산해 기록에 남긴다
    # ("그림자 운영"). 스위치가 켜져 있고, 기존 판정이 정상·관심(0/1)일 때만, 아래 8개 유형 중
    # 하나라도 "AI 보정 온도" 기준으로 새로 충족되면 주의(2)로 올린다 — 위험·주의를 낮추거나
    # 바꾸는 경로는 없고, AI만으로는 '위험'(level 3)에 절대 도달하지 못한다(아래서 2로 하드코딩).
    ai = {
        "available": False, "applied": False,
        "theta": c["AI_THETA"], "k_hours": c["AI_K_HOURS"],
        "model_version_v1": None, "model_version_v2": None,
        "min_pred_temp": None, "min_pred_time": None,
        "hours_below_theta_morning": 0, "hours_below_theta_night": 0, "hours_below_theta_evening": 0,
        "corrected_types": [], "corrected_detail": {},
        "recent_ground_ts_source": (recent_ground_ts or {}).get("source", "none"),
        "recent_ground_ts_value": (recent_ground_ts or {}).get("value"),
        "recent_ground_ts_age_hours": (recent_ground_ts or {}).get("age_hours"),
    }
    ai_preds = {}
    if ai_models is not None:
        try:
            ai_preds = ai_predict_range(ai_models, by, d0, H, sr, prev_evening_ts, range(-12, 10))
        except Exception:
            ai_preds = {}
    if ai_preds:
        ai["available"] = True
        if ai_models.get("v1"):
            ai["model_version_v1"] = ai_models["v1"].get("version")
        if ai_models.get("v2"):
            ai["model_version_v2"] = ai_models["v2"].get("version")
        # min_pred_temp/min_pred_time은 기록·표시 전용(판정에는 안 쓰임) — 판정일 새벽
        # (00~08시, gate_morning과 같은 범위)만으로 한정한다. 그 밖의 시간대(전날 저녁 등)
        # 최저값은 "새벽 최저 예측"이라는 표시 라벨과 맞지 않아 혼선을 줬었다.
        dawn_preds = {t: v for t, v in ai_preds.items() if d0 <= t < d0 + 9 * H}
        if dawn_preds:
            mt, mv = min(dawn_preds.items(), key=lambda kv: kv[1])
            ai["min_pred_temp"] = round(mv, 1)
            ai["min_pred_time"] = mt.strftime("%m/%d %H시")

        theta, k = c["AI_THETA"], c["AI_K_HOURS"]
        gate_morning, cnt_morning, _ = ai_gate(ai_preds, d0, d0 + 9 * H, theta, k)          # 00~08시
        gate_night, cnt_night, _ = ai_gate(ai_preds, d0 - 6 * H, d0 + 10 * H, theta, k)      # 전날 18시~09시
        k_eve = min(k, 3)  # 저녁 결빙 감시 구간(20~24시)은 4시간뿐이라 k를 그대로 쓰면 항상 미충족일 수 있음
        # 저녁결빙(⑧)은 AI 보정 대상에서 제외(2026-12-21) — AI 검증은 새벽(00~08시, v1)
        # 기준만 했고 저녁 20~24시는 v2 예측이라 미검증. hours_below_theta_evening은
        # 기록·그림자 관찰용으로만 남겨둔다(판정에는 더 이상 쓰이지 않음).
        _, cnt_evening, _ = ai_gate(ai_preds, d0 - 4 * H, d0, theta, k_eve)
        ai["hours_below_theta_morning"] = cnt_morning
        ai["hours_below_theta_night"] = cnt_night
        ai["hours_below_theta_evening"] = cnt_evening

        A_ai = len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok and gate_morning
        DS_ai = (gate_night and len(cold_pr) >= c["DS_min_precip_hours"]
                 and pr_dep is not None and pr_dep <= c["DS_max_dep"])
        C3_ai = len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok and gate_morning
        frost_ai_hours = [t for t in ai_preds if d0 <= t < d0 + 9 * H and by.get(t) is not None
                           and by[t].get("sky") == c["FROST_sky"] and by[t].get("wsd") is not None
                           and by[t]["wsd"] < c["FROST_wind_max"] and ai_preds[t] <= theta
                           and by[t].get("Td") is not None and ai_preds[t] <= by[t]["Td"]]
        FROST_ai = len(frost_ai_hours) >= k
        REFREEZE_ai = (snow_accumulated and snow_dep_min is not None
                        and snow_dep_min <= c["RF_max_dep"] and gate_morning)
        PUDDLE_ai = total_pcp >= c["PD_min_mm"] and gate_morning
        ws_ai_hours = [t for t in ai_preds if d0 <= t < d0 + 9 * H and ai_preds[t] <= c["WS_freeze_temp"]]
        WARM_SURFACE_ai = (not (A or A_ai) and len(eve_rain) >= c["A_min_rain_hours"] and last_hour_ok
                            and len(ws_ai_hours) > 0)

        ai_hits = [
            ("결빙형", A_ai and not A), ("강수형", DS_ai and not DS), ("증발냉각", C3_ai and not C3),
            ("서리", FROST_ai and not FROST), ("재결빙", REFREEZE_ai and not REFREEZE),
            ("물고임", PUDDLE_ai and not PUDDLE), ("노면영하", WARM_SURFACE_ai and not WARM_SURFACE),
            # 저녁결빙(⑧)은 AI 보정 대상 제외 — 위 주석 참고
        ]
        ai["corrected_types"] = [name for name, hit in ai_hits if hit]
        # 화면에 "왜 해당인지"(AI 예측 지면온도 θ℃ 이하 n시간, 기준 k시간) 보여주기 위한
        # 유형별 실제 시간 수·기준 — 유형마다 쓰는 게이트가 달라(결빙형 등은 새벽 gate_morning,
        # 강수형은 전날 18시~09시 gate_night, 서리·노면영하는 각자의 시간 목록) 판정에 쓴 바로
        # 그 수치를 그대로 노출한다(판정 로직 자체는 바뀌지 않음, 표시 전용).
        ai_hours_by_type = {
            "결빙형": cnt_morning, "강수형": cnt_night, "증발냉각": cnt_morning,
            "서리": len(frost_ai_hours), "재결빙": cnt_morning, "물고임": cnt_morning,
            "노면영하": len(ws_ai_hours),
        }
        ai_threshold_by_type = {
            "결빙형": k, "강수형": k, "증발냉각": k, "서리": k, "재결빙": k, "물고임": k,
            "노면영하": 1,  # WARM_SURFACE_ai는 "1시간이라도 있으면" 조건(k와 무관)
        }
        ai["corrected_detail"] = {
            name: {"hours": ai_hours_by_type[name], "threshold": ai_threshold_by_type[name]}
            for name in ai["corrected_types"]
        }
        if c["AI_RULE_ENABLED"] and ai["corrected_types"] and level in (0, 1):
            level = 2  # AI만으로는 '위험'에 도달 불가 — 시범 운영 상한은 '주의'로 고정
            ai["applied"] = True

    first_freeze = freeze[0]["dt"] if (A and freeze) else (cold_pr[0]["dt"] if DS else None)
    name, action = LEVELS[level]
    types = [ck["type"] for ck in checks if ck["met"]]
    return {
        "target": target.isoformat(),
        "level": level, "level_name": name, "action": action,
        "types": types, "ai": ai,
        "checks": checks, "downgrades": downs,
        "first_risk_time": first_freeze.strftime("%m/%d %H시") if first_freeze else None,
        "sunrise": sr.strftime("%H:%M"),
        "missing_hours": max(missing, 0),
        "hours": [{
            "dt": h["dt"].strftime("%Y-%m-%d %H:%M"), "T": h["T"], "RH": h.get("RH"),
            "Td": None if h["Td"] is None else round(h["Td"], 1),
            "pty": h.get("pty") or 0, "pty_name": PTY_NAME.get(h.get("pty") or 0, ""),
            "pcp": h.get("pcp") or 0, "wsd": h.get("wsd"),
            "sky": h.get("sky"), "sky_name": SKY_NAME.get(h.get("sky"), ""),
            "src": h.get("src", "")} for h in win],
    }
