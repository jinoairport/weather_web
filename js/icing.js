/* ===================================================
   노면 결빙 예측 — tools/icing-ref/icing_rules.py 포팅
   판정 로직·기준값·화면 문구는 원본과 동일 (바꾸지 않음).
   기준값은 ICING_CONFIG 한 곳에서만 관리.
   격자(nx,ny)는 config.js의 CONFIG.NX/NY(사이트 기존 값, 96/76)를 그대로 사용 —
   여기서 쓰는 lat/lon은 격자 조회용이 아니라 일출 계산 전용.
   모든 시간 계산은 한국시간(KST, UTC+9) 기준 — 아래 icingKst* 함수들을 통해서만
   날짜/시각을 다루고, Date의 로컬 getter(getHours 등)는 "그 숫자가 이미 KST다"라고
   가정해도 되는 hourlyRows 변환 지점 한 곳에서만 쓴다. 그 외에는 전부 UTC getter로
   읽고 Date.UTC(...)로 만든 epoch를 "KST 벽시계"로 취급한다.
   =================================================== */

/* ---- 기준값 (icing_rules.py CONFIG) ---- */
const ICING_CONFIG = {
  A_rain_window_start: 12,
  A_min_rain_hours: 2,
  A_last_rain_hour: 18,
  A_freeze_temp: 0.0,
  A_max_dep: 2.5,
  DS_night_min_temp: 0.0,
  DS_precip_temp: 2.0,
  DS_min_precip_hours: 2,
  DS_max_dep: 4.5,
  early_sunrise: '07:00',
  recover_temp_09: 3.0,
  strong_wind_ms: 6.0,
  C3_wetbulb_freeze: 0.0,
  C3_rh_clamp_min: 5.0,
  C3_rh_clamp_max: 99.0,
  FROST_sky: 1,
  FROST_wind_max: 2.0,
  FROST_temp_max: 2.0,
  FROST_dew_max: 0.0,
  FROST_dep_max: 1.5,
  FROST_min_hours: 2,
  // [2026-12-22 수정] 48h/시간수 기준 → 24h/연속시간(또는 실시간 적설 신호) 기준으로 변경.
  // 적설 여부와 무관하게 "눈·진눈깨비 2시간 이상"만 보던 것을, 실제로 쌓였을 가능성이 있는
  // 경우(한 번에 오래 이어졌거나, 강수량·신적설이 찍힘)로 좁힌다 — RF_snow_accumulated_* 참고.
  RF_window_hours: 24,
  RF_min_consecutive_hours: 3,
  RF_snow_precip_mm: 1.0,
  // [2026-12-22 추가] (가)·(나) 집계에 넣을 눈·진눈깨비 시간의 기온 상한 — 2026-12-21 09시
  // 진눈깨비 1시간(기온 +2.3℃)만으로 강수량 합(나)이 채워져 헛경보가 났던 사례 대응.
  RF_snow_temp_max: 1.0,
  RF_max_dep: 4.5,
  RF_freeze_temp: 0.0,
  PD_window_hours: 36,
  PD_min_mm: 10.0,
  PD_freeze_temp: 0.0,
  WS_freeze_temp: 1.0,
  EVE_min_rain_hours: 2,
  EVE_freeze_temp: 0.0,
  EVE_max_dep: 2.5,
  watch_temp: 2.0,
  // [AI 노면온도 보정 — 결빙형~저녁결빙(①~⑧) 결합] icing_rules.py CONFIG와 동일, 기본은 그림자 운영.
  // 과거의 별도 ICE-09(⑨) 유형은 폐지하고 아래 θ·k를 기존 8개 유형의 온도 조건에 결합한다.
  AI_RULE_ENABLED: true,
  AI_THETA: 0.5,
  AI_K_HOURS: 3,
  lat: 35.1795, lon: 128.9382,
};

const ICING_LEVELS = {
  3: ['위험', '제설제 사전 살포 권고'],
  2: ['주의', '새벽 점검으로 결빙 여부 확인, 살포 대비'],
  1: ['관심', '결빙 조건에 근접, 예보 변화 확인'],
  0: ['정상', '결빙 조건 없음'],
};

const ICING_PTY_NAME = { 0: '', 1: '비', 2: '비/눈', 3: '눈', 4: '소나기' };
const ICING_SKY_NAME = { 1: '맑음', 3: '구름많음', 4: '흐림' };

/* ===================== KST 시간 유틸 ===================== */
/* Date.now()(순수 UTC epoch)에 9시간을 더해두면, 그 결과를 UTC getter로 읽을 때
   나오는 값이 항상 KST 벽시계 값과 같다 — 브라우저 로컬 시간대 설정과 무관. */
function icingKstNowMs() {
  return Date.now() + 9 * 3600000;
}

/* y,mo(0-based),d,h,mi를 "KST 벽시계"로 보고 그 값을 그대로 담은 epoch(ms)를 만든다 */
function icingKstMs(y, mo, d, h, mi) {
  return Date.UTC(y, mo, d, h || 0, mi || 0);
}

/* 기존 hourlyRows의 Date(.time)는 브라우저 로컬 getter로 만들어진 값이며,
   사이트 전역적으로 "그 숫자가 KST다"라고 가정하고 쓰고 있음(이 파일만의 예외 아님).
   그 가정을 한 번만 적용해 KST epoch로 변환한다. */
function icingMsFromLocalDate(dtLocal) {
  return icingKstMs(dtLocal.getFullYear(), dtLocal.getMonth(), dtLocal.getDate(), dtLocal.getHours());
}

function icingKstDateParts(ms) {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}

function icingPad2(n) { return String(n).padStart(2, '0'); }

function icingFmtYmd(ms) {
  const p = icingKstDateParts(ms);
  return `${p.y}-${icingPad2(p.mo + 1)}-${icingPad2(p.d)}`;
}

function icingFmtHm(ms) {
  const p = icingKstDateParts(ms);
  return `${icingPad2(p.h)}:${icingPad2(p.mi)}`;
}

/* "YYYY-MM-DD HH:MM" (icing_rules.py judge()의 hours[].dt 포맷과 동일) */
function icingFmtDateTime(ms) {
  const p = icingKstDateParts(ms);
  return `${p.y}-${icingPad2(p.mo + 1)}-${icingPad2(p.d)} ${icingPad2(p.h)}:${icingPad2(p.mi)}`;
}

/* "MM/DD HH시" (judge()의 last/first_risk_time 등 표시 포맷) */
function icingFmtMdH(ms) {
  const p = icingKstDateParts(ms);
  return `${icingPad2(p.mo + 1)}/${icingPad2(p.d)} ${icingPad2(p.h)}시`;
}

/* 정오 이후면 내일, 그 전이면 오늘 — {y,mo,d} 반환 (app.py default_target과 동일) */
function icingDefaultTarget(nowMs) {
  const p = icingKstDateParts(nowMs);
  const base = icingKstMs(p.y, p.mo, p.d, 0, 0);
  const add = p.h >= 12 ? 1 : 0;
  const t = base + add * 86400000;
  const tp = icingKstDateParts(t);
  return { y: tp.y, mo: tp.mo, d: tp.d };
}

function icingTargetToMs(target) { return icingKstMs(target.y, target.mo, target.d, 0, 0); }
function icingTargetIso(target) { return `${target.y}-${icingPad2(target.mo + 1)}-${icingPad2(target.d)}`; }

/* ===================== 보조 계산 (icing_rules.py 포팅) ===================== */
function icingDewpoint(t, rh) {
  if (t === null || t === undefined || rh === null || rh === undefined || rh <= 0) return null;
  const a = 17.62, b = 243.12;
  const g = Math.log(rh / 100.0) + (a * t) / (b + t);
  return (b * g) / (a - g);
}

/* NOAA 근사식에 의한 일출 시각(KST) — icing_rules.py sunrise()와 동일 */
function icingSunrise(targetMs, lat, lon) {
  lat = lat === undefined ? ICING_CONFIG.lat : lat;
  lon = lon === undefined ? ICING_CONFIG.lon : lon;
  const p = icingKstDateParts(targetMs);
  // 해당 날짜 KST 자정의 "진짜 날짜"로 연중 일수(n)를 구함
  const jan1 = Date.UTC(p.y, 0, 1);
  const n = Math.floor((icingKstMs(p.y, p.mo, p.d, 0, 0) - jan1) / 86400000) + 1;
  const g = (2 * Math.PI / 365) * (n - 1);
  const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
             - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const dec = (0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
             - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
             - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g));
  const D = Math.PI / 180.0;
  const ha = (180 / Math.PI) * Math.acos(
    Math.cos(90.833 * D) / (Math.cos(lat * D) * Math.cos(dec)) - Math.tan(lat * D) * Math.tan(dec)
  );
  const m = 720 - 4 * (lon + ha) - eq + 540; // 분 단위, KST 자정 기준 오프셋(기존 식과 동일하게 +540)
  return icingKstMs(p.y, p.mo, p.d, 0, 0) + Math.round(m * 60000);
}

/* Python의 반올림(은행가 반올림, round-half-to-even)을 그대로 재현 —
   JS의 toFixed/Math.round는 .5 경계에서 반올림 방향이 달라 그대로 쓰면 문구가 어긋남 */
function icingPyRoundHalfEven(x, digits) {
  const factor = Math.pow(10, digits);
  const scaled = x * factor;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let roundedAbsScaled;
  if (Math.abs(diff - 0.5) < 1e-9) {
    const evenFloor = (((floor % 2) + 2) % 2 === 0);
    roundedAbsScaled = evenFloor ? floor : floor + 1;
  } else {
    roundedAbsScaled = Math.round(scaled);
  }
  const abs = Math.abs(roundedAbsScaled) / factor;
  return x < 0 ? -abs : abs;
}

/* Python의 f"{x:.Nf}" 문자열 포맷과 동일(음수 0도 "-0"으로 표시) */
function icingPyFixed(x, digits) {
  const rounded = icingPyRoundHalfEven(x, digits);
  // 부호는 "반올림한 결과"를 기준으로 정한다 — 그래야 -0.3℃ 같은 값이 반올림되어 0이 될 때
  // "-0℃"가 아니라 "0℃"로 표시된다(rounded가 -0이면 `rounded < 0`은 false).
  const sign = rounded < 0 ? '-' : '';
  return sign + Math.abs(rounded).toFixed(digits);
}

function icingIsPrecip(h) {
  return (h.pty || 0) > 0 || (h.pcp || 0) > 0;
}

/* 시간순 정렬된 hoursSorted 중 pred를 만족하는 시간이 끊기지 않고(1시간 간격) 이어진 가장 긴
   구간의 길이(시간) — icing_rules.py longest_consecutive_run()과 동일, 재결빙(⑥) 전용. */
function icingLongestConsecutiveRun(hoursSorted, pred) {
  let best = 0, cur = 0, prevDt = null;
  const H = 3600000;
  hoursSorted.forEach(h => {
    if (pred(h)) {
      cur = (prevDt !== null && h.dt === prevDt + H) ? cur + 1 : 1;
      best = Math.max(best, cur);
    } else {
      cur = 0;
    }
    prevDt = h.dt;
  });
  return best;
}

/* Stull(2011) 근사식으로 습구온도 계산 (RH는 5~99%로 제한) — icing_rules.py wetbulb()와 동일 */
function icingWetbulb(t, rh) {
  if (t === null || t === undefined || rh === null || rh === undefined) return null;
  const rhC = Math.min(Math.max(rh, ICING_CONFIG.C3_rh_clamp_min), ICING_CONFIG.C3_rh_clamp_max);
  return t * Math.atan(0.151977 * Math.sqrt(rhC + 8.313659))
    + Math.atan(t + rhC) - Math.atan(rhC - 1.676331)
    + 0.00391838 * Math.pow(rhC, 1.5) * Math.atan(0.023101 * rhC)
    - 4.686035;
}

/* ===================== [ICE-09] AI 지면온도 예측 (icing_rules.py ai_* 포팅) =====================
   model: data/ai-model/ground_temp_v1.json을 그대로 파싱한 객체(호출부가 fetch/fs로 읽어 넘김).
   by/d0/H/sr는 icingJudge 내부에서 이미 만든 값을 그대로 재사용한다. */
function icingAiFeatureRow(variant, hourMs, by, d0, H, sr, prevEveningTs) {
  const h = by[hourMs];
  if (!h || h.T === null || h.T === undefined || h.wsd === null || h.wsd === undefined) return null;
  const ta = h.T;
  const td = h.Td;
  const dep = (td !== null && td !== undefined) ? (ta - td) : 5.0;
  const sky = h.sky;
  const skyClear = sky === 1 ? 1.0 : 0.0;
  const skyOvercast = sky === 4 ? 1.0 : 0.0;
  const precip = icingIsPrecip(h) ? 1.0 : 0.0;
  const prevdayNoon = d0 - 12 * H;
  const vals = [];
  for (let k = 0; k < 7; k++) {
    const t = prevdayNoon + k * H;
    if (by[t] && by[t].T !== null && by[t].T !== undefined) vals.push(by[t].T);
  }
  if (!vals.length) return null;
  const prevdayTmax = Math.max(...vals);
  let rainHours12h = 0;
  for (let k = 1; k <= 12; k++) {
    const ph = by[hourMs - k * H];
    if (ph && icingIsPrecip(ph)) rainHours12h += 1;
  }
  const hoursToSunrise = (sr - hourMs) / 3600000.0;
  const hourOfDay = icingKstDateParts(hourMs).h;
  const row = {
    TA: ta, dep, WS: h.wsd, sky_clear: skyClear, sky_overcast: skyOvercast,
    precip, hour: hourOfDay, prevday_tmax: prevdayTmax,
    rain_hours_12h: rainHours12h, hours_to_sunrise: hoursToSunrise,
    TA_x_clear: ta * skyClear, TA_x_precip: ta * precip,
    prev_evening_ts: (prevEveningTs === null || prevEveningTs === undefined) ? (ta - 3.0) : prevEveningTs,
  };
  return variant.feature_names.map(name => row[name]);
}

function icingAiPredictOne(variant, featRow) {
  const m = variant.model;
  if (m.type === 'linear') {
    const coef = m.coef;
    let v = coef[0];
    for (let i = 0; i < featRow.length; i++) v += coef[i + 1] * featRow[i];
    return v;
  }
  let node = m.tree;
  while (!('leaf' in node)) {
    node = featRow[node.feature] <= node.threshold ? node.left : node.right;
  }
  return node.leaf;
}

/* target일 00~08시 각 시각의 AI 예측 지면온도. 전날 18시 실측이 있으면 with_prev_ts,
   없으면 without_prev_ts로 자동 대체. 반환: {preds: {ms: 예측값}, variant: 이름} */
function icingAiPredictGroundTemps(model, by, d0, H, sr, prevEveningTs) {
  const variantName = (prevEveningTs === null || prevEveningTs === undefined) ? 'without_prev_ts' : 'with_prev_ts';
  const variant = model.models[variantName];
  const preds = {};
  for (let k = 0; k < 9; k++) {
    const hourMs = d0 + k * H;
    const featRow = icingAiFeatureRow(variant, hourMs, by, d0, H, sr, prevEveningTs);
    if (featRow === null) continue;
    preds[hourMs] = icingAiPredictOne(variant, featRow);
  }
  return { preds, variant: variantName };
}

/* v2(24시간) 모델 피처 벡터 — train_ground_model_v2.py의 to_row()와 동일.
   '최근 실측 지면온도'는 by[*].TS에서만 찾는다(운영 중 hours에는 보통 없어 TA-3.0으로 대체). */
function icingAiFeatureRowV2(modelV2, hourMs, by, d0, H, sr) {
  const h = by[hourMs];
  if (!h || h.T === null || h.T === undefined || h.wsd === null || h.wsd === undefined) return null;
  const ta = h.T;
  const td = h.Td;
  const dep = (td !== null && td !== undefined) ? (ta - td) : 5.0;
  const sky = h.sky;
  const skyClear = sky === 1 ? 1.0 : 0.0;
  const skyOvercast = sky === 4 ? 1.0 : 0.0;
  const precip = icingIsPrecip(h) ? 1.0 : 0.0;
  const prevdayNoon = d0 - 12 * H;
  const vals = [];
  for (let k = 0; k < 7; k++) {
    const t = prevdayNoon + k * H;
    if (by[t] && by[t].T !== null && by[t].T !== undefined) vals.push(by[t].T);
  }
  if (!vals.length) return null;
  const prevdayTmax = Math.max(...vals);
  let rainHours12h = 0;
  for (let k = 1; k <= 12; k++) {
    const ph = by[hourMs - k * H];
    if (ph && icingIsPrecip(ph)) rainHours12h += 1;
  }
  const hourOfDay = icingKstDateParts(hourMs).h;
  const hourRad = 2 * Math.PI * hourOfDay / 24.0;
  const ssApprox = sr + 12 * H;
  const hoursToEvent = hourOfDay <= 11 ? (sr - hourMs) / 3600000.0 : (ssApprox - hourMs) / 3600000.0;
  let recentTs = null;
  for (let k = 1; k <= 6; k++) {
    const ph = by[hourMs - k * H];
    if (ph && ph.TS !== null && ph.TS !== undefined) { recentTs = ph.TS; break; }
  }
  const recentTsGapAdj = (recentTs === null) ? (ta - 3.0) : recentTs;
  const row = {
    TA: ta, dep, WS: h.wsd, sky_clear: skyClear, sky_overcast: skyOvercast, precip,
    hour_sin: Math.sin(hourRad), hour_cos: Math.cos(hourRad),
    prevday_tmax: prevdayTmax, rain_hours_12h: rainHours12h,
    hours_to_sunrise_or_sunset: hoursToEvent, TA_x_clear: ta * skyClear, TA_x_precip: ta * precip,
    recent_ts_gap_adj: recentTsGapAdj,
  };
  return modelV2.feature_names.map(name => row[name]);
}

/* 결합 판정(①~⑧)에 필요한 넓은 구간(-12~+9시간)의 AI 예측 지면온도.
   0~8시는 v1(전날 18시 실측 유무로 변형 자동 선택), 그 밖은 v2(24시간)를 쓴다.
   models: {v1: ground_temp_v1.json 또는 null, v2: ground_temp_v2.json 또는 null} */
function icingAiPredictRange(models, by, d0, H, sr, prevEveningTs, offsets) {
  const preds = {};
  const v1 = models && models.v1;
  const v2 = models && models.v2;
  if (v1) {
    const variantName = (prevEveningTs === null || prevEveningTs === undefined) ? 'without_prev_ts' : 'with_prev_ts';
    const variant = v1.models[variantName];
    offsets.forEach(k => {
      if (k < 0 || k > 8) return;
      const hourMs = d0 + k * H;
      const featRow = icingAiFeatureRow(variant, hourMs, by, d0, H, sr, prevEveningTs);
      if (featRow !== null) preds[hourMs] = icingAiPredictOne(variant, featRow);
    });
  }
  if (v2) {
    offsets.forEach(k => {
      if (k >= 0 && k <= 8) return;
      const hourMs = d0 + k * H;
      const featRow = icingAiFeatureRowV2(v2, hourMs, by, d0, H, sr);
      if (featRow !== null) preds[hourMs] = icingAiPredictOne(v2, featRow);
    });
  }
  return preds;
}

/* [windowStart, windowEnd) 안에서 AI 예측 지면온도가 theta 이하인 시간이 k시간 이상이면 충족.
   반환: [충족 여부, 그런 시간 수, 그 시각 목록] */
function icingAiGate(aiPreds, windowStart, windowEnd, theta, k) {
  const below = Object.keys(aiPreds).map(Number)
    .filter(t => t >= windowStart && t < windowEnd && aiPreds[t] <= theta)
    .sort((a, b) => a - b);
  return [below.length >= k, below.length, below];
}

/* ===================== 판정 (icing_rules.py judge() 포팅) =====================
   hours: [{dt: KST epoch ms, T, RH, pty, pcp, wsd, sky, src}, ...]
   target: {y, mo, d}
   aiModels(선택): {v1: ground_temp_v1.json, v2: ground_temp_v2.json} 파싱 객체 — 있으면 AI 노면온도
   보정을 그림자 계산(또는 스위치가 켜져 있으면 실제 반영), 없으면 "판정 불가"로 남는다(기존 판정엔 영향 없음).
   prevEveningTs(선택): 전날 18시 북부산 실측 지면온도(℃) — 있으면 그 변형 모델을 쓴다. */
/* recentGroundTs(선택): 북부산(296) 실측 지면온도를 AI(v2) 입력에 실제로 섞어 넣기 위한 값.
   { byHour: {msTimestamp: TS(℃), ...}, source: "real"|"real_delayed"|"fallback"|"none",
     value: 최근값(℃) 또는 null, ageHours: 그 값의 경과시간 또는 null }
   byHour는 icingAiFeatureRowV2의 기존 6시간 역탐색(by[t].TS)이 그대로 찾아 쓰도록 by에 병합만
   한다(탐색 범위·대체값(TA-3.0) 규칙 자체는 바꾸지 않음 — 학습 때와 동일한 정의 유지).
   source/value/ageHours는 판정 기록에 그대로 남기기 위한 값이고 level/met 계산에는 영향 없음. */
function icingJudge(hours, target, aiModels, prevEveningTs, recentGroundTs) {
  const c = ICING_CONFIG;
  const d0 = icingTargetToMs(target);
  const H = 3600000;

  const by = {};
  hours.forEach(h => {
    if (h.T === null || h.T === undefined) return;
    const Td = icingDewpoint(h.T, h.RH);
    const Tw = icingWetbulb(h.T, h.RH);
    by[h.dt] = Object.assign({}, h, { Td, dep: Td === null ? null : (h.T - Td), Tw });
  });
  if (recentGroundTs && recentGroundTs.byHour) {
    Object.keys(recentGroundTs.byHour).forEach(k => {
      const t = Number(k);
      if (by[t]) by[t].TS = recentGroundTs.byHour[k];
    });
  }

  function rng(a, b) {
    return Object.keys(by).map(Number).filter(t => t >= a && t < b).sort((x, y) => x - y).map(t => by[t]);
  }

  const win = rng(d0 - 12 * H, d0 + 12 * H);
  const eve = rng(d0 - (24 - c.A_rain_window_start) * H, d0 + 6 * H);
  const morning = rng(d0, d0 + 9 * H);
  const night = rng(d0 - 6 * H, d0 + 10 * H);
  const day = rng(d0, d0 + 24 * H);
  const missing = 24 - win.length;
  // 판정에는 전혀 쓰지 않는 표시용 정보 — win(판정 구간) 안에서 자료가 없는 시각을 "05시"처럼 나열한다.
  const missingHourLabels = [];
  for (let t = d0 - 12 * H; t < d0 + 12 * H; t += H) {
    if (!by[t]) missingHourLabels.push(`${icingPad2(icingKstDateParts(t).h)}시`);
  }

  const checks = [];

  // ---- 결빙형
  const eveRain = eve.filter(h => icingIsPrecip(h) && h.dt < d0);
  const rainAfter = eve.filter(h => icingIsPrecip(h));
  const last = rainAfter.length ? rainAfter[rainAfter.length - 1].dt : null;
  const lastHourOk = last !== null && last >= d0 - (24 - c.A_last_rain_hour) * H;
  const freeze = morning.filter(h => h.T <= c.A_freeze_temp && (last === null || h.dt > last));
  const deps = freeze.map(h => h.dep).filter(v => v !== null && v !== undefined);
  const depMin = deps.length ? Math.min(...deps) : null;
  const A = eveRain.length >= c.A_min_rain_hours && lastHourOk && freeze.length > 0
    && depMin !== null && depMin <= c.A_max_dep;
  checks.push({
    type: '결빙형', met: !!A,
    items: [
      ['전날 오후·저녁 비', eveRain.length >= c.A_min_rain_hours,
        `${eveRain.length}시간 (기준 ${c.A_min_rain_hours}시간 이상)`],
      ['비가 늦게 그침', lastHourOk,
        `마지막 강수 ${last !== null ? icingFmtMdH(last) : '없음'} (기준 ${c.A_last_rain_hour}시 이후)`],
      ['새벽 영하', freeze.length > 0,
        morning.length ? `00~08시 최저 ${icingPyFixed(Math.min(...morning.map(h => h.T)), 0)}℃` : '자료 없음'],
      ['결빙 시점 습함', depMin !== null && depMin <= c.A_max_dep,
        depMin !== null
          ? `기온-이슬점 차 ${icingPyFixed(depMin, 1)}℃ (기준 ${c.A_max_dep}℃ 이하) (기온-이슬점 차가 작을수록 공기가 습해 노면이 잘 마르지 않음)`
          : '해당 시간 없음'],
    ],
    // 표시 전용 구조화 수치 — 위 items 문자열과 같은 값을 그대로 담아둔 것일 뿐, 판정(met/level)에는
    // 쓰이지 않는다. 이름이 items의 1열과 같은 항목만 담고(그래서 화면은 문자열 대신 이 숫자를
    // 쓸 수 있음), 시각(時刻) 비교처럼 단순 크기 비교가 아닌 항목은 넣지 않는다.
    metrics: {
      '전날 오후·저녁 비': { cur: eveRain.length, thr: c.A_min_rain_hours, unit: '시간', dir: 'gte' },
      '새벽 영하': { cur: morning.length ? Math.min(...morning.map(h => h.T)) : null, thr: c.A_freeze_temp, unit: '℃', dir: 'lte' },
      '결빙 시점 습함': { cur: depMin, thr: c.A_max_dep, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 강수형
  const tminNight = night.length ? Math.min(...night.map(h => h.T)) : null;
  const coldPr = day.filter(h => icingIsPrecip(h) && h.T <= c.DS_precip_temp);
  const prDeps = coldPr.map(h => h.dep).filter(v => v !== null && v !== undefined);
  const prDep = prDeps.length ? Math.min(...prDeps) : null;
  const DS = tminNight !== null && tminNight <= c.DS_night_min_temp
    && coldPr.length >= c.DS_min_precip_hours
    && prDep !== null && prDep <= c.DS_max_dep;
  const kinds = Array.from(new Set(coldPr.map(h => ICING_PTY_NAME[h.pty || 0] || ''))).filter(Boolean).sort();
  checks.push({
    type: '강수형', met: !!DS,
    items: [
      ['밤사이 노면 냉각', tminNight !== null && tminNight <= c.DS_night_min_temp,
        tminNight !== null ? `전날 18시~09시 최저 ${icingPyFixed(tminNight, 0)}℃ (기준 ${icingPyFixed(c.DS_night_min_temp, 0)}℃ 이하)` : '자료 없음'],
      ['영하 근처 강수 지속', coldPr.length >= c.DS_min_precip_hours,
        `${icingPyFixed(c.DS_precip_temp, 0)}℃ 이하 강수 ${coldPr.length}시간${kinds.length ? ' (' + kinds.join(', ') + ')' : ''} (기준 ${c.DS_min_precip_hours}시간 이상)`],
      ['강수 중 습함', prDep !== null && prDep <= c.DS_max_dep,
        prDep !== null ? `기온-이슬점 차 ${icingPyFixed(prDep, 1)}℃ (기준 ${c.DS_max_dep}℃ 이하)` : '해당 강수 없음'],
    ],
    metrics: {
      '밤사이 노면 냉각': { cur: tminNight, thr: c.DS_night_min_temp, unit: '℃', dir: 'lte' },
      '영하 근처 강수 지속': { cur: coldPr.length, thr: c.DS_min_precip_hours, unit: '시간', dir: 'gte' },
      '강수 중 습함': { cur: prDep, thr: c.DS_max_dep, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 증발냉각(주의) — 기온은 영상이지만 젖은 노면이 마르며 노면 온도를 떨어뜨리는 경우
  const afterLastRainMorning = morning.filter(h => last === null || h.dt > last);
  let wbMinHour = null;
  afterLastRainMorning.forEach(h => {
    if (h.Tw !== null && h.Tw !== undefined && (wbMinHour === null || h.Tw < wbMinHour.Tw)) wbMinHour = h;
  });
  const wbMin = wbMinHour ? wbMinHour.Tw : null;
  const C3 = eveRain.length >= c.A_min_rain_hours && lastHourOk
    && wbMin !== null && wbMin <= c.C3_wetbulb_freeze;
  checks.push({
    type: '증발냉각', met: !!C3,
    items: [
      ['전날 오후·저녁 비', eveRain.length >= c.A_min_rain_hours,
        `${eveRain.length}시간 (기준 ${c.A_min_rain_hours}시간 이상)`],
      ['비가 늦게 그침', lastHourOk,
        `마지막 강수 ${last !== null ? icingFmtMdH(last) : '없음'} (기준 ${c.A_last_rain_hour}시 이후)`],
      ['습구온도 영하', wbMin !== null && wbMin <= c.C3_wetbulb_freeze,
        wbMin !== null ? `00~08시 최저 습구온도 ${icingPyFixed(wbMin, 1)}℃ (기준 ${icingPyFixed(c.C3_wetbulb_freeze, 0)}℃ 이하)` : '해당 시간 없음'],
    ],
    metrics: {
      '전날 오후·저녁 비': { cur: eveRain.length, thr: c.A_min_rain_hours, unit: '시간', dir: 'gte' },
      '습구온도 영하': { cur: wbMin, thr: c.C3_wetbulb_freeze, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 서리(주의) — 맑고 바람 약한 새벽, 기온이 이슬점 가까이 떨어져 생기는 서리
  const frostHours = morning.filter(h => h.sky === c.FROST_sky && h.wsd !== null && h.wsd !== undefined && h.wsd < c.FROST_wind_max
    && h.T <= c.FROST_temp_max && h.Td !== null && h.Td !== undefined && h.Td <= c.FROST_dew_max
    && h.dep !== null && h.dep !== undefined && h.dep <= c.FROST_dep_max);
  const FROST = frostHours.length >= c.FROST_min_hours;
  checks.push({
    type: '서리', met: !!FROST,
    items: [
      ['맑고 바람 약한 새벽', frostHours.length >= c.FROST_min_hours,
        `조건 충족 ${frostHours.length}시간 (기준 ${c.FROST_min_hours}시간 이상)`],
    ],
    metrics: {
      '맑고 바람 약한 새벽': { cur: frostHours.length, thr: c.FROST_min_hours, unit: '시간', dir: 'gte' },
    },
  });

  // ---- 재결빙(주의) — 최근 내린 눈·진눈깨비가 녹지 않고 남았다가 다시 어는 경우
  // [2026-12-22 수정] "48시간 중 눈 2시간 이상"(적설 여부 무관)이던 기준을, 실제로 쌓였을
  // 가능성이 있는 경우로 좁혔다: 24시간 이내에 (가) 눈·진눈깨비가 끊기지 않고 연속
  // RF_min_consecutive_hours시간 이상 이어졌거나, (나) 그 시간 강수량 합이 RF_snow_precip_mm
  // 이상이거나, (다) (실시간 단기예보에만 있는 값) 신적설(sno)이 찍힌 시간이 있으면 — 셋 중
  // 하나만 맞아도 "쌓였을 가능성"으로 본다. sno는 과거 METAR 재현에는 없는 값이라 backtest.py
  // 재현에서는 (다)가 항상 거짓으로 평가된다(사이트·알림의 실제 단기예보 입력은 sno를 그대로 줌).
  // [2026-12-22 추가 수정] (가)·(나)는 기온 ≤ RF_snow_temp_max인 시간만 센다 — 2026-12-21
  // 09시 진눈깨비 1시간(기온 +2.3℃)만으로 강수량 합(나)이 1mm를 채워 헛경보가 났던 사례
  // 대응(과거 METAR는 pcp=0이라 이 조합이 재현 검증에서 걸러지지 못했었다). (다) 신적설은
  // 그대로 기온 조건 없이 본다(실시간 예보값 자체가 "쌓인 눈"을 직접 말해주므로).
  const window24 = rng(d0 - c.RF_window_hours * H, d0);
  const snowHours = window24.filter(h => [2, 3].includes(h.pty || 0));
  const coldSnowPred = h => [2, 3].includes(h.pty || 0) && h.T !== null && h.T !== undefined && h.T <= c.RF_snow_temp_max;
  const coldSnowHours = window24.filter(coldSnowPred);
  const snowDeps = snowHours.map(h => h.dep).filter(v => v !== null && v !== undefined);
  const snowDepMin = snowDeps.length ? Math.min(...snowDeps) : null;
  const snowRunHours = icingLongestConsecutiveRun(window24, coldSnowPred);
  const snowPrecipSum = coldSnowHours.reduce((s, h) => s + (h.pcp || 0), 0);
  const snowSnoSeen = snowHours.some(h => (h.sno || 0) > 0);
  const snowAccumulated = snowRunHours >= c.RF_min_consecutive_hours
    || snowPrecipSum >= c.RF_snow_precip_mm || snowSnoSeen;
  const rfMorningMin = morning.length ? Math.min(...morning.map(h => h.T)) : null;
  const REFREEZE = snowAccumulated && snowDepMin !== null
    && snowDepMin <= c.RF_max_dep && rfMorningMin !== null && rfMorningMin <= c.RF_freeze_temp;
  checks.push({
    type: '재결빙', met: !!REFREEZE,
    items: [
      ['최근 눈·진눈깨비(쌓였을 가능성)', snowAccumulated,
        `최근 ${c.RF_window_hours}시간 중 기온 ${c.RF_snow_temp_max}℃ 이하일 때만 연속 ${snowRunHours}시간`
        + `(기준 ${c.RF_min_consecutive_hours}시간)·강수량 합 ${icingPyFixed(snowPrecipSum, 1)}mm(기준 ${c.RF_snow_precip_mm}mm)`
        + (snowSnoSeen ? '·신적설 관측' : '')],
      ['녹을 만큼 습함', snowDepMin !== null && snowDepMin <= c.RF_max_dep,
        snowDepMin !== null ? `기온-이슬점 차 ${icingPyFixed(snowDepMin, 1)}℃ (기준 ${c.RF_max_dep}℃ 이하)` : '해당 강수 없음'],
      ['새벽 영하', rfMorningMin !== null && rfMorningMin <= c.RF_freeze_temp,
        rfMorningMin !== null ? `00~08시 최저 ${icingPyFixed(rfMorningMin, 0)}℃ (기준 ${icingPyFixed(c.RF_freeze_temp, 0)}℃ 이하)` : '자료 없음'],
    ],
    metrics: {
      '최근 눈·진눈깨비(쌓였을 가능성)': { cur: snowRunHours, thr: c.RF_min_consecutive_hours, unit: '시간', dir: 'gte' },
      '녹을 만큼 습함': { cur: snowDepMin, thr: c.RF_max_dep, unit: '℃', dir: 'lte' },
      '새벽 영하': { cur: rfMorningMin, thr: c.RF_freeze_temp, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 물고임 잔류(주의) — 최근 많은 비가 배수 안 되는 구간에 남아 있다가 어는 경우
  const window36 = rng(d0 - c.PD_window_hours * H, d0);
  const totalPcp = window36.reduce((s, h) => s + (h.pcp || 0), 0);
  const pdMorningMin = morning.length ? Math.min(...morning.map(h => h.T)) : null;
  const PUDDLE = totalPcp >= c.PD_min_mm && pdMorningMin !== null && pdMorningMin <= c.PD_freeze_temp;
  checks.push({
    type: '물고임', met: !!PUDDLE,
    items: [
      ['최근 많은 비', totalPcp >= c.PD_min_mm,
        `최근 ${c.PD_window_hours}시간 누적 ${icingPyFixed(totalPcp, 1)}mm (기준 ${icingPyFixed(c.PD_min_mm, 0)}mm 이상)`],
      ['새벽 영하', pdMorningMin !== null && pdMorningMin <= c.PD_freeze_temp,
        pdMorningMin !== null ? `00~08시 최저 ${icingPyFixed(pdMorningMin, 0)}℃ (기준 ${icingPyFixed(c.PD_freeze_temp, 0)}℃ 이하)` : '자료 없음'],
    ],
    metrics: {
      '최근 많은 비': { cur: totalPcp, thr: c.PD_min_mm, unit: 'mm', dir: 'gte' },
      '새벽 영하': { cur: pdMorningMin, thr: c.PD_freeze_temp, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 기온 영상·노면 영하(주의) — 결빙형(A) 기온 기준만 완화했을 때 충족하는 경우(A 미충족 시만)
  const wsFreeze = morning.filter(h => h.T <= c.WS_freeze_temp && (last === null || h.dt > last));
  const wsDeps = wsFreeze.map(h => h.dep).filter(v => v !== null && v !== undefined);
  const wsDepMin = wsDeps.length ? Math.min(...wsDeps) : null;
  const WARM_SURFACE = !A && eveRain.length >= c.A_min_rain_hours && lastHourOk && wsFreeze.length > 0
    && wsDepMin !== null && wsDepMin <= c.A_max_dep;
  checks.push({
    type: '노면영하', met: !!WARM_SURFACE,
    items: [
      ['기온 1℃ 이하(완화 기준)', wsFreeze.length > 0,
        morning.length ? `00~08시 최저 ${icingPyFixed(Math.min(...morning.map(h => h.T)), 0)}℃ (완화 기준 ${icingPyFixed(c.WS_freeze_temp, 0)}℃ 이하)` : '자료 없음'],
    ],
    metrics: {
      '기온 1℃ 이하(완화 기준)': { cur: morning.length ? Math.min(...morning.map(h => h.T)) : null, thr: c.WS_freeze_temp, unit: '℃', dir: 'lte' },
    },
  });

  // ---- 저녁 결빙(주의) — 00~08시 판정보다 이른, 당일 20~24시 결빙
  const eveRain1220 = eve.filter(h => icingIsPrecip(h) && h.dt >= d0 - 12 * H && h.dt < d0 - 4 * H);
  const eveFreezeHours = eve.filter(h => h.dt >= d0 - 4 * H && h.dt < d0 && h.T <= c.EVE_freeze_temp
    && h.dep !== null && h.dep !== undefined && h.dep <= c.EVE_max_dep);
  const EVENING = eveRain1220.length >= c.EVE_min_rain_hours && eveFreezeHours.length > 0;
  checks.push({
    type: '저녁결빙', met: !!EVENING,
    items: [
      ['저녁 전 비', eveRain1220.length >= c.EVE_min_rain_hours,
        `${eveRain1220.length}시간 (기준 ${c.EVE_min_rain_hours}시간 이상)`],
      ['저녁 영하', eveFreezeHours.length > 0,
        eve.length ? `20~24시 결빙 조건 충족 ${eveFreezeHours.length}시간` : '자료 없음'],
    ],
    metrics: {
      '저녁 전 비': { cur: eveRain1220.length, thr: c.EVE_min_rain_hours, unit: '시간', dir: 'gte' },
    },
  });

  // ---- 단계 결정
  let level = (A || DS) ? 3 : 0;
  const downs = [];
  const downgrade_types = []; // 메시지 조합용 — 판정 자체에는 쓰이지 않는 부가 태그
  const sr = icingSunrise(d0, c.lat, c.lon);
  // 결빙 시간대(freeze) 평균풍속 — 하향 임계값을 넘든 안 넘든 메시지용으로 항상 계산해둔다(판정 분기는 그대로)
  const freezeWinds = freeze.map(h => h.wsd).filter(v => v !== null && v !== undefined);
  const freezeAvgWind = freezeWinds.length ? freezeWinds.reduce((s, v) => s + v, 0) / freezeWinds.length : null;
  if (level === 3) {
    const t09 = by[d0 + 9 * H];
    const skies = [7, 8, 9].map(k => (by[d0 + k * H] || {}).sky).filter(s => s !== undefined);
    const early = icingFmtHm(sr) <= c.early_sunrise;
    const clear = skies.length > 0 && skies.every(s => s === 1);
    const warm = t09 !== undefined && t09.T >= c.recover_temp_09;
    if (early && clear && warm && !DS) {
      level = 2;
      downs.push(`일출 ${icingFmtHm(sr)}로 이르고 07~09시 맑음, 09시 ${icingPyFixed(t09.T, 0)}℃ → 노면 조기 회복 예상`);
      downgrade_types.push('early_recovery');
    }
    if (A && !DS && freezeWinds.length && freezeAvgWind >= c.strong_wind_ms) {
      level = Math.min(level, 2);
      downs.push(`결빙 시간대 평균풍속 ${icingPyFixed(freezeAvgWind, 1)}m/s → 노면 건조 빠름`);
      downgrade_types.push('strong_wind');
    }
  } else if (C3 || FROST || REFREEZE || PUDDLE || WARM_SURFACE || EVENING) {
    level = 2;
  } else {
    const near = tminNight !== null && tminNight <= c.watch_temp
      && eve.concat(day.slice(0, 10)).some(h => icingIsPrecip(h));
    if (near) level = 1;
  }

  // ---- AI 노면온도 보정 결합(추가 기능) — 여기까지의 level 계산(기존 판정)은 전혀 건드리지
  // 않았다. AI 예측은 스위치(AI_RULE_ENABLED)와 무관하게 항상 계산해 기록에 남긴다("그림자 운영").
  // 스위치가 켜져 있고 기존 판정이 정상·관심(0/1)일 때만, 아래 8개 유형 중 하나라도 "AI 보정
  // 온도" 기준으로 새로 충족되면 주의(2)로 올린다 — AI만으로는 '위험'에 절대 도달하지 못한다.
  const ai = {
    available: false, applied: false,
    theta: c.AI_THETA, k_hours: c.AI_K_HOURS,
    model_version_v1: null, model_version_v2: null,
    min_pred_temp: null, min_pred_time: null,
    hours_below_theta_morning: 0, hours_below_theta_night: 0, hours_below_theta_evening: 0,
    corrected_types: [], corrected_detail: {},
    recent_ground_ts_source: (recentGroundTs && recentGroundTs.source) || "none",
    recent_ground_ts_value: (recentGroundTs && recentGroundTs.value !== undefined) ? recentGroundTs.value : null,
    recent_ground_ts_age_hours: (recentGroundTs && recentGroundTs.ageHours !== undefined) ? recentGroundTs.ageHours : null,
    // 그래프 표시 전용(판정에는 안 쓰임) — {ms: 예측 지면온도}
    hourly: null,
  };
  let aiPreds = {};
  if (aiModels) {
    try {
      aiPreds = icingAiPredictRange(aiModels, by, d0, H, sr, prevEveningTs, Array.from({ length: 22 }, (_, i) => i - 12));
    } catch (e) { aiPreds = {}; }
  }
  const aiPredKeys = Object.keys(aiPreds).map(Number);
  if (aiPredKeys.length) {
    ai.available = true;
    ai.hourly = aiPreds;
    if (aiModels.v1) ai.model_version_v1 = aiModels.v1.version || null;
    if (aiModels.v2) ai.model_version_v2 = aiModels.v2.version || null;
    // min_pred_temp/min_pred_time은 기록·표시 전용(판정에는 안 쓰임) — 판정일 새벽
    // (00~08시, gateMorning과 같은 범위)만으로 한정한다. 그 밖의 시간대(전날 저녁 등)
    // 최저값은 "새벽 최저 예측"이라는 표시 라벨과 맞지 않아 혼선을 줬었다.
    const dawnKeys = aiPredKeys.filter(t => t >= d0 && t < d0 + 9 * H);
    if (dawnKeys.length) {
      let minMs = dawnKeys[0];
      dawnKeys.forEach(ms => { if (aiPreds[ms] < aiPreds[minMs]) minMs = ms; });
      ai.min_pred_temp = icingPyRoundHalfEven(aiPreds[minMs], 1);
      ai.min_pred_time = icingFmtMdH(minMs);
    }

    const theta = c.AI_THETA, k = c.AI_K_HOURS;
    const [gateMorning, cntMorning] = icingAiGate(aiPreds, d0, d0 + 9 * H, theta, k);
    const [gateNight, cntNight] = icingAiGate(aiPreds, d0 - 6 * H, d0 + 10 * H, theta, k);
    const kEve = Math.min(k, 3);
    // 저녁결빙(⑧)은 AI 보정 대상에서 제외(2026-12-21) — AI 검증은 새벽(00~08시, v1)
    // 기준만 했고 저녁 20~24시는 v2 예측이라 미검증. hours_below_theta_evening은
    // 기록·그림자 관찰용으로만 남겨둔다(판정에는 더 이상 쓰이지 않음).
    const [, cntEvening] = icingAiGate(aiPreds, d0 - 4 * H, d0, theta, kEve);
    ai.hours_below_theta_morning = cntMorning;
    ai.hours_below_theta_night = cntNight;
    ai.hours_below_theta_evening = cntEvening;

    const A_ai = eveRain.length >= c.A_min_rain_hours && lastHourOk && gateMorning;
    const DS_ai = gateNight && coldPr.length >= c.DS_min_precip_hours
      && prDep !== null && prDep <= c.DS_max_dep;
    const C3_ai = eveRain.length >= c.A_min_rain_hours && lastHourOk && gateMorning;
    const frostAiHours = aiPredKeys.filter(t => t >= d0 && t < d0 + 9 * H && by[t]
      && by[t].sky === c.FROST_sky && by[t].wsd !== null && by[t].wsd !== undefined
      && by[t].wsd < c.FROST_wind_max && aiPreds[t] <= theta
      && by[t].Td !== null && by[t].Td !== undefined && aiPreds[t] <= by[t].Td);
    const FROST_ai = frostAiHours.length >= k;
    const REFREEZE_ai = snowAccumulated && snowDepMin !== null
      && snowDepMin <= c.RF_max_dep && gateMorning;
    const PUDDLE_ai = totalPcp >= c.PD_min_mm && gateMorning;
    const wsAiHours = aiPredKeys.filter(t => t >= d0 && t < d0 + 9 * H && aiPreds[t] <= c.WS_freeze_temp);
    const WARM_SURFACE_ai = !(A || A_ai) && eveRain.length >= c.A_min_rain_hours && lastHourOk
      && wsAiHours.length > 0;

    const aiHits = [
      ['결빙형', A_ai && !A], ['강수형', DS_ai && !DS], ['증발냉각', C3_ai && !C3],
      ['서리', FROST_ai && !FROST], ['재결빙', REFREEZE_ai && !REFREEZE],
      ['물고임', PUDDLE_ai && !PUDDLE], ['노면영하', WARM_SURFACE_ai && !WARM_SURFACE],
      // 저녁결빙(⑧)은 AI 보정 대상 제외 — 위 주석 참고
    ];
    ai.corrected_types = aiHits.filter(([, hit]) => hit).map(([name]) => name);
    // 화면에 "왜 해당인지"(AI 예측 지면온도 θ℃ 이하 n시간, 기준 k시간) 보여주기 위한
    // 유형별 실제 시간 수·기준 — 유형마다 쓰는 게이트가 달라(결빙형 등은 새벽 gateMorning,
    // 강수형은 전날 18시~09시 gateNight, 서리·노면영하는 각자의 시간 목록) 판정에 쓴 바로
    // 그 수치를 그대로 노출한다(판정 로직 자체는 바뀌지 않음, 표시 전용).
    const aiHoursByType = {
      결빙형: cntMorning, 강수형: cntNight, 증발냉각: cntMorning,
      서리: frostAiHours.length, 재결빙: cntMorning, 물고임: cntMorning,
      노면영하: wsAiHours.length,
    };
    const aiThresholdByType = {
      결빙형: k, 강수형: k, 증발냉각: k, 서리: k, 재결빙: k, 물고임: k,
      노면영하: 1, // WARM_SURFACE_ai는 "1시간이라도 있으면" 조건(k와 무관)
    };
    ai.corrected_detail = {};
    ai.corrected_types.forEach(name => {
      ai.corrected_detail[name] = { hours: aiHoursByType[name], threshold: aiThresholdByType[name] };
    });
    if (c.AI_RULE_ENABLED && ai.corrected_types.length && (level === 0 || level === 1)) {
      level = 2;
      ai.applied = true;
    }
  }

  const firstFreeze = (A && freeze.length) ? freeze[0].dt : (DS ? (coldPr.length ? coldPr[0].dt : null) : null);

  // ---- 메시지 작성용 보조 통계(판정 로직에는 영향 없음)
  let morningMinHour = null;
  morning.forEach(h => { if (morningMinHour === null || h.T < morningMinHour.T) morningMinHour = h; });
  let nightMinHour = null;
  night.forEach(h => { if (nightMinHour === null || h.T < nightMinHour.T) nightMinHour = h; });
  const precipTemps = coldPr.map(h => h.T);
  const precipRhs = coldPr.map(h => h.RH).filter(v => v !== null && v !== undefined);
  let frostHour = null;
  frostHours.forEach(h => { if (frostHour === null || h.T < frostHour.T) frostHour = h; });
  let wsFreezeHour = null;
  wsFreeze.forEach(h => { if (wsFreezeHour === null || h.T < wsFreezeHour.T) wsFreezeHour = h; });

  const [name, action] = ICING_LEVELS[level];
  const types = checks.filter(ck => ck.met).map(ck => ck.type);
  return {
    target: icingTargetIso(target),
    level, level_name: name, action,
    types, ai,
    checks, downgrades: downs,
    first_risk_time: firstFreeze !== null ? icingFmtMdH(firstFreeze) : null,
    sunrise: icingFmtHm(sr),
    missing_hours: Math.max(missing, 0),
    missing_hour_labels: missingHourLabels,
    // [그림자 판정용] 이번 판정이 실제로 계산에 쓴 전체 구간(-48h~+24h)의 시간별 자료를
    // ms 키 그대로 노출한다(판정(checks/level)에는 전혀 쓰이지 않는 순수 출력 전용 —
    // 호출부가 같은 실행에서 받은 자료를 재가공해 "그림자" 판정을 한 번 더 돌릴 때,
    // 미래(단기예보) 구간을 다시 조회하지 않고 그대로 재사용할 수 있게 한다).
    hours_by_ms: by,
    hours: win.map(h => ({
      dt: icingFmtDateTime(h.dt), T: h.T, RH: h.RH,
      Td: h.Td === null || h.Td === undefined ? null : icingPyRoundHalfEven(h.Td, 1),
      pty: h.pty || 0,
      // [2026-12-23 추가] pty_frz(어는비, FZRA/FZDZ)는 숫자상 pty=1(비)과 같게 두되 표시만 구분
      // — 판정(icingJudge)에는 전혀 영향 없음(수치 조건은 여전히 pty 값만 봄).
      pty_name: h.pty_frz ? '어는비' : (ICING_PTY_NAME[h.pty || 0] || ''),
      pty_frz: !!h.pty_frz,
      pcp: h.pcp || 0, wsd: h.wsd === undefined ? null : h.wsd,
      sky: h.sky === undefined ? null : h.sky, sky_name: ICING_SKY_NAME[h.sky] || '',
      src: h.src || '',
      // [사상 AWS 보강] 강수형태를 모른 채 강수량만 채운 시간(판정(icingJudge)에는 전혀 영향 없음 —
      // 표시 전용: pty가 그대로 0이라 재결빙 규칙([2,3].includes(pty))·precip_kinds 어디에도 안 잡힘).
      // [2026-12-23 수정] scripts/icing-notify.js의 resolveAws904Pty가 METAR wx·습구온도로
      // pty를 실제로 채우게 되면서, 이 플래그는 "그래도 끝내 못 채운" 시간에만 true로 남는다.
      pty_unknown: !!h.pty_unknown,
      possible_snow: !!(h.pty_unknown && (h.pcp || 0) > 0 && h.T !== null && h.T !== undefined && h.T <= 1),
    })),
    /* ---- 아래부터는 메시지 작성용으로 추가한 항목(판정 로직에는 영향 없음) ---- */
    downgrade_types,
    sunrise_ms: sr,
    last_rain_ms: last,
    last_rain_time: last !== null ? icingFmtMdH(last) : null,
    morning_min_temp: morning.length ? icingPyRoundHalfEven(Math.min(...morning.map(h => h.T)), 0) : null,
    night_min_temp: tminNight === null ? null : icingPyRoundHalfEven(tminNight, 0),
    precip_kinds: kinds,
    freeze_avg_wind: freezeAvgWind === null ? null : icingPyRoundHalfEven(freezeAvgWind, 1),
    freeze_start_time: (A && freeze.length) ? icingFmtMdH(freeze[0].dt) : null,
    precip_start_time: (DS && coldPr.length) ? icingFmtMdH(coldPr[0].dt) : null,
    freeze_start_ms: (A && freeze.length) ? freeze[0].dt : null,
    precip_start_ms: (DS && coldPr.length) ? coldPr[0].dt : null,
    freeze_end_time: (A && freeze.length) ? icingFmtMdH(freeze[freeze.length - 1].dt) : null,
    precip_end_time: (DS && coldPr.length) ? icingFmtMdH(coldPr[coldPr.length - 1].dt) : null,
    rain_start_time: eveRain.length ? icingFmtMdH(eveRain[0].dt) : null,
    rain_start_ms: eveRain.length ? eveRain[0].dt : null,
    eve_rain_hours: eveRain.length,
    morning_min_time: morningMinHour ? icingFmtMdH(morningMinHour.dt) : null,
    morning_min_rh: (morningMinHour && morningMinHour.RH !== null && morningMinHour.RH !== undefined)
      ? icingPyRoundHalfEven(morningMinHour.RH, 0) : null,
    morning_min_sky: (morningMinHour && morningMinHour.sky !== undefined) ? (ICING_SKY_NAME[morningMinHour.sky] || '') : '',
    night_min_time: nightMinHour ? icingFmtMdH(nightMinHour.dt) : null,
    precip_min_temp: precipTemps.length ? icingPyRoundHalfEven(Math.min(...precipTemps), 0) : null,
    precip_max_temp: precipTemps.length ? icingPyRoundHalfEven(Math.max(...precipTemps), 0) : null,
    precip_avg_rh: precipRhs.length ? icingPyRoundHalfEven(precipRhs.reduce((s, v) => s + v, 0) / precipRhs.length, 0) : null,
    c3_min_wetbulb: wbMin === null ? null : icingPyRoundHalfEven(wbMin, 1),
    c3_temp: wbMinHour ? icingPyRoundHalfEven(wbMinHour.T, 0) : null,
    c3_rh: (wbMinHour && wbMinHour.RH !== null && wbMinHour.RH !== undefined)
      ? icingPyRoundHalfEven(wbMinHour.RH, 0) : null,
    c3_wind: (wbMinHour && wbMinHour.wsd !== null && wbMinHour.wsd !== undefined)
      ? icingPyRoundHalfEven(wbMinHour.wsd, 1) : null,
    frost_temp: frostHour ? icingPyRoundHalfEven(frostHour.T, 0) : null,
    frost_rh: (frostHour && frostHour.RH !== null && frostHour.RH !== undefined)
      ? icingPyRoundHalfEven(frostHour.RH, 0) : null,
    frost_wind: (frostHour && frostHour.wsd !== null && frostHour.wsd !== undefined)
      ? icingPyRoundHalfEven(frostHour.wsd, 1) : null,
    snow_start_time: snowHours.length ? icingFmtMdH(snowHours[0].dt) : null,
    snow_end_time: snowHours.length ? icingFmtMdH(snowHours[snowHours.length - 1].dt) : null,
    puddle_total_mm: icingPyRoundHalfEven(totalPcp, 1),
    ws_min_temp: wsFreezeHour ? icingPyRoundHalfEven(wsFreezeHour.T, 0) : null,
    evening_freeze_start_time: eveFreezeHours.length ? icingFmtMdH(eveFreezeHours[0].dt) : null,
  };
}

/* ===================== 초단기실황 지난 시간대 캐시 ===================== */
const ICING_OBS_CACHE_KEY = 'icing_obs_cache';

function icingLoadObsCache() {
  try { return JSON.parse(localStorage.getItem(ICING_OBS_CACHE_KEY) || '{}'); }
  catch (e) { return {}; }
}
function icingSaveObsCache(cache) {
  try { localStorage.setItem(ICING_OBS_CACHE_KEY, JSON.stringify(cache)); } catch (e) {}
}

/* 특정 KST 정시(ms)의 초단기실황 1건 조회 — getUltraSrtNcst 카테고리에는 SKY가 없어 sky는 항상 null */
async function icingFetchObsHour(ms) {
  const p = icingKstDateParts(ms);
  const base_date = `${p.y}${icingPad2(p.mo + 1)}${icingPad2(p.d)}`;
  const base_time = `${icingPad2(p.h)}00`;
  const items = await kmaFetch('getUltraSrtNcst', { base_date, base_time });
  const arr = Array.isArray(items) ? items : [items];
  const v = {};
  arr.forEach(i => { v[i.category] = i.obsrValue; });
  if (v.T1H === undefined) throw new Error('관측값 없음');
  const pcpRaw = v.RN1;
  const pcp = (pcpRaw === undefined || pcpRaw === '강수없음') ? 0
    : pcpRaw === '1mm 미만' ? 0.5
    : parseFloat(pcpRaw) || 0;
  return {
    T: parseFloat(v.T1H),
    RH: v.REH !== undefined ? parseFloat(v.REH) : null,
    pty: parseInt(v.PTY || '0'),
    pcp,
    wsd: v.WSD !== undefined ? parseFloat(v.WSD) : null,
    sky: null,
    src: '실황',
  };
}

/* 판정 구간(대상일 전날 12시 ~ 대상일 24시)의 시간별 자료 모으기.
   이미 지난 정시는 초단기실황(캐시 우선), 나머지는 단기예보. 겹치면 실황 우선.
   onProgress(done, total)은 선택값 — 캐시에 없어 실제로 기상청에 조회해야 하는 시각 수 기준으로
   부른다(알림 스크립트는 넘기지 않으므로 서버 쪽 동작엔 영향 없음, 사이트만 진행 표시에 씀). */
async function icingCollectHours(target, forecastHourlyRows, onProgress) {
  const H = 3600000;
  const d0 = icingTargetToMs(target);
  // 재결빙(24시간, 2026-12-22 48→24 축소)·물고임 잔류(36시간) 판정에 필요한 과거 구간까지 확보 —
  // 둘 중 더 긴 쪽만큼만 거슬러 올라가면 되므로(짧게 잡을수록 아래 초단기실황 재조회 건수도
  // 줄어든다), 하드코딩하지 않고 CONFIG 값으로 계산한다.
  const winStart = d0 - Math.max(ICING_CONFIG.RF_window_hours, ICING_CONFIG.PD_window_hours) * H;
  const winEnd = d0 + 24 * H;
  const nowMs = icingKstNowMs();

  const hours = {};

  // 1) 단기예보로 구간 전체를 우선 채움
  (forecastHourlyRows || []).forEach(r => {
    const ms = icingMsFromLocalDate(r.time);
    if (ms >= winStart && ms < winEnd) {
      // sno(신적설, cm): 재결빙(⑥) 판정에서만 쓰는 실시간 전용 신호 — 과거 실황(초단기실황)
      // 덮어쓰기 단계에는 값이 없으므로 그 시간은 undefined로 남는다(판정 쪽이 falsy로 처리).
      hours[ms] = { dt: ms, T: r.tmp, RH: r.reh, pty: r.pty, pcp: r.pcp, wsd: r.wsd, sky: r.sky, sno: r.sno, src: '예보' };
    }
  });

  // 2) 이미 지난 정시는 초단기실황으로 덮어씀 (겹치면 실황 우선)
  //    캐시에 없는 시각만 모아 최대 6건씩 동시에 조회한다(순차 조회 때보다 훨씨 빠름).
  //    시간초과가 연속 3회면 기상청 자체가 응답 불가 상태로 보고 나머지는 조회하지 않고 중단한다
  //    (캐시가 비어 있는 상태에서 완전 장애가 나면 시간당 15초씩 누적되어 길게는 10분 넘게
  //    기다리게 되는 것을 막기 위함 — 이렇게 끝내면 icingRunJudge를 호출한 쪽이 예외로 받아
  //    "기상청 조회 실패"와 똑같이 처리한다).
  const cache = icingLoadObsCache();
  const pastEnd = Math.min(winEnd, nowMs);
  const needFetch = [];
  for (let ms = winStart; ms < pastEnd; ms += H) {
    const key = String(ms);
    if (cache[key]) {
      hours[ms] = Object.assign({ dt: ms }, cache[key]);
    } else {
      needFetch.push(ms);
    }
  }

  const BATCH = 6;
  let consecutiveTimeouts = 0;
  let done = 0;
  for (let i = 0; i < needFetch.length; i += BATCH) {
    const batch = needFetch.slice(i, i + BATCH);
    // eslint-disable-next-line no-await-in-loop
    const settled = await Promise.allSettled(batch.map(ms => icingFetchObsHour(ms).then(obs => ({ ms, obs }))));
    let abortErr = null;
    settled.forEach((r, idx) => {
      const ms = batch[idx];
      if (r.status === 'fulfilled') {
        cache[String(ms)] = r.value.obs;
        hours[ms] = Object.assign({ dt: ms }, r.value.obs);
        consecutiveTimeouts = 0;
      } else {
        // 실황 조회 실패 — 예보값이 이미 있으면 그대로 두고, 없으면 결측으로 남김(judge()의 missing_hours에 반영됨)
        const e = r.reason;
        if (e && e.kind === 'timeout') {
          consecutiveTimeouts += 1;
          if (consecutiveTimeouts >= 3 && !abortErr) {
            abortErr = new Error('과거 실황 조회 연속 시간초과(3회) — 나머지 구간 조회를 중단합니다');
            abortErr.kind = 'timeout';
          }
        } else {
          consecutiveTimeouts = 0;
        }
      }
      done += 1;
    });
    icingSaveObsCache(cache);
    if (onProgress) onProgress(done, needFetch.length);
    if (abortErr) throw abortErr;
  }

  return Object.keys(hours).map(Number).sort((a, b) => a - b).map(ms => hours[ms]);
}

/* ===================== [그림자] 초단기예보 0~6시간 활용(2026-12-17) =====================
   2026-12-17 그림자 운영 전환(true) — 꺼도 icingRunJudge는 기존과 100% 동일하게 동작하지만
   (초단기예보를 아예 호출하지 않음), 켜진 지금도 실제 판정·알림에는 전혀 반영되지 않는다.
   icingCollectHours가 만든 hours를 그대로 둔 채 "초단기예보로 가까운 6시간을 덮어썼다면
   어떻게 달라졌을까"를 별도로 한 번 더 계산해 res.ultra_shadow에 기록만 한다(scripts/
   icing-notify.js의 appendIcingLog가 ultra_shadow_* 필드로 판정 기록에 남긴다 —
   icing_rules.py의 judge() 자체는 입력이 같으면 결과도 같으므로 이 켜고 끔은 judge() 쪽엔
   손댈 필요가 없다 — Python 포팅 대상 아님). 스위치를 꺼서 되돌리거나, 그림자 기록을 보고
   실제 판정에 반영하려면(= icingCollectHours의 반환값 자체를 덮어쓰려면) 별도 승인 후 진행. */
const ULTRA_SRT_FCST_SHADOW_ENABLED = true;

/* 강수형태(PTY) 결빙 위험도 순위 — 두 예보의 PTY가 다를 때 "결빙에 불리한 쪽"을 고르는 기준.
   0=없음(0) < 1·4·5(비·소나기·빗방울, 1) < 2·6(비/눈 섞임, 2) < 3·7(눈·눈날림, 3) */
const PTY_HAZARD_RANK = { 0: 0, 1: 1, 4: 1, 5: 1, 2: 2, 6: 2, 3: 3, 7: 3 };
function ptyHazardRank(pty) {
  return PTY_HAZARD_RANK[pty] !== undefined ? PTY_HAZARD_RANK[pty] : 0;
}

/* 초단기예보(getUltraSrtFcst) 조회 — 한 번의 호출로 그 시각 기준 가까운 6시간치가 전부 나온다
   (초단기실황처럼 매 정시마다 따로 조회하지 않음). 실패해도 예외를 던지지 않고 빈 배열을
   반환한다(그림자 계산 전용 — 운영 판정에 영향을 주면 안 되므로 조용히 "자료 없음"으로 처리). */
async function icingFetchUltraSrtFcstHours() {
  try {
    const { base_date, base_time } = getNcstBaseTime();
    const items = await kmaFetch('getUltraSrtFcst', { base_date, base_time });
    const arr = Array.isArray(items) ? items : [items];
    const byTime = {};
    arr.forEach(i => {
      const key = `${i.fcstDate}${i.fcstTime}`;
      if (!byTime[key]) byTime[key] = {};
      byTime[key][i.category] = i.fcstValue;
      byTime[key].__fcstDate = i.fcstDate;
      byTime[key].__fcstTime = i.fcstTime;
    });
    return Object.values(byTime).map(v => {
      const y = +v.__fcstDate.slice(0, 4), mo = +v.__fcstDate.slice(4, 6), d = +v.__fcstDate.slice(6, 8);
      const h = +v.__fcstTime.slice(0, 2);
      const dt = icingKstMs(y, mo - 1, d, h, 0);
      const pcpRaw = v.RN1;
      const pcp = (pcpRaw === undefined || pcpRaw === '강수없음') ? 0
        : pcpRaw === '1mm 미만' ? 0.5
        : parseFloat(pcpRaw) || 0;
      return {
        dt,
        T: v.T1H !== undefined ? parseFloat(v.T1H) : null,
        RH: v.REH !== undefined ? parseFloat(v.REH) : null,
        pty: parseInt(v.PTY || '0'),
        pcp,
        wsd: v.WSD !== undefined ? parseFloat(v.WSD) : null,
        sky: v.SKY !== undefined ? parseInt(v.SKY) : null,
        src: '초단기예보',
      };
    });
  } catch (e) {
    return [];
  }
}

/* hours(icingCollectHours 결과)를 복사해, 초단기예보가 있는 가까운 미래 시간대만 그 값으로
   덮어쓴 "그림자" 시간별 배열을 만든다. 이미 지난 시각(src==='실황')은 건드리지 않는다.
   강수형태(pty)가 두 예보 간 다르면 결빙에 더 불리한(위험도 높은) 쪽을 채택하고, 강수량(pcp)도
   그 선택에 맞춰 더 큰 값을 남긴다(덜 위험해 보이게 깎이지 않도록). 기온·습도·풍속·하늘상태는
   초단기예보 값이 있으면 그대로 우선 적용한다. */
function icingBuildUltraShadowHours(hours, ultraHours) {
  const ultraByMs = {};
  (ultraHours || []).forEach(u => { ultraByMs[u.dt] = u; });
  const overrides = [];
  const shadow = hours.map(h => {
    const u = ultraByMs[h.dt];
    if (!u || h.src === '실황') return h;
    const baseRank = ptyHazardRank(h.pty);
    const ultraRank = ptyHazardRank(u.pty);
    const useUltraPty = ultraRank >= baseRank;
    const chosenPty = useUltraPty ? u.pty : h.pty;
    if (chosenPty !== h.pty) {
      overrides.push({ dt: h.dt, base_pty: h.pty, ultra_pty: u.pty, chosen_pty: chosenPty });
    }
    return {
      dt: h.dt,
      T: u.T !== null ? u.T : h.T,
      RH: u.RH !== null ? u.RH : h.RH,
      pty: chosenPty,
      pcp: Math.max(h.pcp || 0, u.pcp || 0),
      wsd: u.wsd !== null ? u.wsd : h.wsd,
      sky: u.sky !== null ? u.sky : h.sky,
      src: '초단기예보(그림자)',
    };
  });
  return { shadow, overrides };
}

/* ===================== [그림자] 지난 시간 METAR 실측 대체 판정(2026-12-21) =====================
   기본 켜짐(그림자만, 실제 판정·발송 미반영) — 12/20~21 헛경보 점검 중 나온 요청: 판정 대상
   시간 중 이미 지난 시간을 공항 METAR 실측(기온·이슬점에서 환산한 습도·강수형태)으로 바꿔
   판정하면 결과가 달라지는지 별도로 기록해 본다. icingCollectHours가 이미 "지난 시각은
   초단기실황으로 덮어씀"을 하고 있지만, 그 실황은 공항이 아닌 격자 기준값이라 공항 METAR와
   다를 수 있다 — 이 그림자는 그 차이를 METAR 기준으로 한 번 더 확인하는 용도.
   metarPastHours: scripts/icing-notify.js가 live_obs.json에서 모아 넘기는 {dt, T, RH, pty, sky}
   배열(Td는 이미 RH로 환산된 값을 넘겨받으므로 여기서는 그대로 쓴다) — Node 전용 입력이라
   icingRunJudge의 opts.metarPastHours로만 들어오고, 브라우저(icing.html)는 넘기지 않으므로
   사이트 화면 동작에는 전혀 영향 없다. icing_rules.py(backtest)는 애초에 METAR 원본으로
   돌리므로 이 그림자가 필요 없어 포팅 대상이 아니다(ultra_shadow와 같은 이유). */
const METAR_PAST_HOURS_SHADOW_ENABLED = true;

function icingBuildMetarPastShadowHours(hours, metarPastHours, nowMs) {
  const metarByMs = {};
  (metarPastHours || []).forEach(m => { metarByMs[m.dt] = m; });
  const overrides = [];
  const shadow = hours.map(h => {
    if (h.dt >= nowMs) return h; // 미래 시각은 METAR가 없으므로 그대로 둔다
    const m = metarByMs[h.dt];
    if (!m || m.T === null || m.T === undefined) return h;
    if (m.T !== h.T || m.pty !== h.pty) {
      overrides.push({ dt: h.dt, base_T: h.T, metar_T: m.T, base_pty: h.pty, metar_pty: m.pty });
    }
    return {
      dt: h.dt,
      T: m.T,
      RH: m.RH !== null && m.RH !== undefined ? m.RH : h.RH,
      pty: m.pty !== null && m.pty !== undefined ? m.pty : h.pty,
      pcp: h.pcp, // METAR는 강수량(mm)을 주지 않으므로 기존 값 유지(강수형태만 METAR 반영)
      wsd: h.wsd,
      sky: m.sky !== null && m.sky !== undefined ? m.sky : h.sky,
      src: 'METAR(그림자)',
    };
  });
  return { shadow, overrides };
}

/* ===================== 메인 진입점 ===================== */
/* "■조치" 문구 — scripts/icing-notify.js의 build1Message()와 같은 결정 트리를 여기 한 곳에만
   둔다(알림 문구와 사이트 화면이 서로 다른 말을 하지 않게). 알림 스크립트는 이 함수를 그대로
   불러써 메시지 전문을 만들고, 사이트는 "■조치" 상자에 같은 문자열을 그대로 보여준다.
   judge()의 level/checks에는 전혀 영향 없는, 결과를 그대로 참조만 하는 순수 함수. */
function icingActionText(res) {
  if (res.level === 3) {
    return '제설제 살포인원 05시 조기출근 → 결빙 취약구간(그늘·물고임·보도) 제설제 사전 살포, 06시 승객 보행 전 완료 후 결과 단톡방 공유';
  }
  if (res.level === 2) {
    if (res.types.includes('저녁결빙')) {
      return '추가 인원 조기출근 없음. 야간 점검자가 취약구간(그늘·물고임·보도) 점검 → 결빙 시 국부 살포·단톡방 보고, 범위가 넓으면 살포인원 호출';
    }
    if (res.types.includes('재결빙') || res.types.includes('물고임')) {
      return '추가 조기출근 없음. 야간 점검자가 05시경 물고임 구간 제수 및 취약구간 점검 → 결빙 시 국부 살포·단톡방 보고, 범위가 넓으면 살포인원 호출';
    }
    return '추가 조기출근 없음. 야간 점검자가 05시경 취약구간(그늘·물고임·보도) 점검 → 결빙 시 국부 살포·단톡방 보고, 범위가 넓으면 살포인원 호출';
  }
  return null;
}

/* target이 없으면 기본 대상일(정오 이후 내일, 그 전 오늘) 사용.
   반환값은 icing_rules.py judge() 결과에 base/grid/now/default_target/criteria를 더한 것
   (app.py api_judge()와 동일한 형태)
   aiModels/prevEveningTs(선택): AI 노면온도 보정 — 있으면 그림자(또는 스위치 켜지면 실제) 계산,
   없으면 "판정 불가"로 남고 기존 판정은 그대로(추가 기능, 기존 호출부는 안 바꿔도 됨).
   opts.bypassCache(선택): true면 fetchWeatherData를 캐시 폴백 없이 완전히 새로 호출한다
   (목업·옛 예보 응답 재조회용 — scripts/icing-notify.js의 1회 재조회 경로에서만 쓴다,
   기본 false는 기존 동작과 100% 동일). */
async function icingRunJudge(target, onProgress, aiModels, prevEveningTs, recentGroundTs, opts) {
  await CONFIG.ready;
  const nowMs = icingKstNowMs();
  target = target || icingDefaultTarget(nowMs);

  const bypassCache = !!(opts && opts.bypassCache);
  const data = await fetchWeatherData('normal', { bypassCache, forIcing: true });
  const hours = await icingCollectHours(target, data.hourlyRows || [], onProgress);
  const res = icingJudge(hours, target, aiModels, prevEveningTs, recentGroundTs);
  res.base = data.baseTimeDisplay || '-';
  res.is_real = !!data.isReal; // 목업/캐시된 옛 예보(stale)는 baseTimeDisplay에 "목업"/"⚠" 접두로도 드러남 — 알림 쪽에서 신선도 판단에 씀
  res.error_kind = data.errorKind || null; // stale일 때만 의미 있음 — timeout/network/http/code (icing.html이 화면에 구분 표시)
  res.error_code = data.errorCode || null; // error_kind==='network'일 때만 의미 있음(ECONNRESET 등 Node 오류 코드)
  res.grid = `${CONFIG.NX},${CONFIG.NY}`;
  res.now = icingFmtDateTime(nowMs);
  res.default_target = icingTargetIso(icingDefaultTarget(nowMs));
  res.criteria = Object.assign({}, ICING_CONFIG);
  delete res.criteria.lat;
  delete res.criteria.lon;

  // [A][격자 9576 비교] 이번에 실제로 받은 단기예보 원본(icingCollectHours가 초단기실황으로
  // 덮어쓰기 전의 값)의 시간별 기온·습도·강수형태·강수량과 그 발표시각. res.hours는 이미 실황으로
  // 덮인 값이라 지난 시간의 "그 시각 예보"를 알 수 없으므로 따로 들고 간다. judge()의 입력·출력
  // 어디에도 관여하지 않는 순수 참조용 데이터이며, 이 발표(base_date/base_time)가 포함하지
  // 못하는(이미 지난) 시각은 여기에 없다 — 호출부가 "그 시각 예보 없음"으로 처리한다.
  res.forecast_hourly = (data.hourlyRows || []).map(r => ({
    dt: icingFmtDateTime(icingMsFromLocalDate(r.time)), T: r.tmp, REH: r.reh, PTY: r.pty, PCP: r.pcp,
    // POP(강수확률)·SNO(신적설)는 judge()에는 전혀 들어가지 않는 참조용 값이다.
    // POP은 판정 기록에만 저장(화면·알림 미반영), SNO는 강설 알림 문구("눈 n cm 예상")에만 쓴다.
    POP: r.pop, SNO: r.sno,
  }));
  res.forecast_base_date = data.base_date || null;
  res.forecast_base_time = data.base_time || null;

  // [그림자] 초단기예보 0~6시간 덮어쓰기(기본 off) — 켜져도 res.level/res.types 등 실제 판정
  // 결과에는 전혀 손대지 않고 res.ultra_shadow에만 별도로 남긴다.
  if (ULTRA_SRT_FCST_SHADOW_ENABLED) {
    try {
      const ultraHours = await icingFetchUltraSrtFcstHours();
      if (ultraHours.length) {
        const { shadow, overrides } = icingBuildUltraShadowHours(hours, ultraHours);
        const shadowRes = icingJudge(shadow, target, aiModels, prevEveningTs, recentGroundTs);
        res.ultra_shadow = {
          available: true,
          window_hours: ultraHours.length,
          level: shadowRes.level,
          level_name: shadowRes.level_name,
          types: shadowRes.types,
          differs: shadowRes.level !== res.level
            || JSON.stringify(shadowRes.types) !== JSON.stringify(res.types),
          pty_overrides: overrides,
        };
      } else {
        res.ultra_shadow = { available: false };
      }
    } catch (e) {
      res.ultra_shadow = { available: false };
    }
  } else {
    res.ultra_shadow = { available: false };
  }

  // [그림자] 지난 시간 METAR 실측 대체 판정(기본 켜짐) — opts.metarPastHours가 있을 때만
  // 계산한다(Node 전용 입력, 브라우저 호출은 그냥 넘어가 available:false로 남음).
  if (METAR_PAST_HOURS_SHADOW_ENABLED && opts && Array.isArray(opts.metarPastHours) && opts.metarPastHours.length) {
    try {
      const { shadow, overrides } = icingBuildMetarPastShadowHours(hours, opts.metarPastHours, nowMs);
      const shadowRes = icingJudge(shadow, target, aiModels, prevEveningTs, recentGroundTs);
      res.metar_shadow = {
        available: true,
        hours_overridden: overrides.length,
        level: shadowRes.level,
        level_name: shadowRes.level_name,
        types: shadowRes.types,
        differs: shadowRes.level !== res.level
          || JSON.stringify(shadowRes.types) !== JSON.stringify(res.types),
        overrides,
      };
    } catch (e) {
      res.metar_shadow = { available: false };
    }
  } else {
    res.metar_shadow = { available: false };
  }

  return res;
}

/* ===================== Node 환경 내보내기 =====================
   브라우저(<script> 태그)에서는 module이 없으므로 이 블록은 실행되지 않는다 —
   사이트(icing.html) 동작에는 아무 영향이 없다. GitHub Actions 등 Node에서
   이 파일을 재사용(판정 로직을 복사/수정하지 않고 그대로)할 때만 쓰인다. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ICING_CONFIG, ICING_LEVELS, ICING_PTY_NAME, ICING_SKY_NAME,
    icingKstNowMs, icingKstMs, icingKstDateParts, icingDefaultTarget, icingMsFromLocalDate,
    icingTargetToMs, icingTargetIso, icingFmtMdH, icingFmtHm, icingFmtDateTime,
    icingDewpoint, icingWetbulb, icingSunrise, icingJudge,
    icingAiFeatureRow, icingAiPredictOne, icingAiPredictGroundTemps,
    icingCollectHours, icingFetchObsHour,
    icingRunJudge, icingActionText,
    ULTRA_SRT_FCST_SHADOW_ENABLED, ptyHazardRank,
    icingFetchUltraSrtFcstHours, icingBuildUltraShadowHours,
    METAR_PAST_HOURS_SHADOW_ENABLED, icingBuildMetarPastShadowHours,
  };
}
