/* ===================================================
   [북부산 지면온도 멈춤 대책, 2026-12-23] fetchBukbusanGround의 obs_time을 요청 시각이 아니라
   응답 TM으로 결정하도록 고친 것, 같은 값이 연속되면(센서·상류 API 이상 의심) 'stale'로
   강등하는 detectStaleGroundStreak·buildRecentGroundTs를 검증한다.
   실제 data/obs-cache/live_obs.json은 건드리지 않고, fs.readFileSync를 이 프로세스 안에서만
   잠깐 가로채 합성 obs를 주입한다(실제 data/ 경로 사용 금지 원칙 준수).
   실행: node tests/ground_temp_stale.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

const icing = n.loadIcingModule('dummy-key-for-test');
const H = 3600000;
const LIVE_OBS_PATH = path.join(__dirname, '..', 'data', 'obs-cache', 'live_obs.json');

function withMockLiveObs(obsObj, fn) {
  const orig = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === LIVE_OBS_PATH) return JSON.stringify(obsObj);
    return orig(p, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = orig;
  }
}

// ==================== 1) fetchBukbusanGround — 응답 TM 기반 obs_time ====================

function withMockFetch(responder, fn) {
  const orig = global.fetch;
  global.fetch = async (url) => responder(url);
  try {
    return fn();
  } finally {
    global.fetch = orig;
  }
}

function jsonResponse(rows) {
  return { ok: true, status: 200, json: async () => rows };
}

(async () => {
  // 1a. 응답 TM == 요청 tm -> obs_time은 응답 TM 기반, TS/TA 그대로
  await withMockFetch(() => jsonResponse([{ TM: '202612230800', TS: '.9', TA: '.1' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0); // 2026-12-23 08:00 KST
    const r = await n.fetchBukbusanGround('dummy', targetMs, icing);
    check('1a. 응답 TM 일치 -> obs_time=응답 TM 기반', r.obs_time === '2026-12-23 08:00', JSON.stringify(r));
    check('1a-2. TS/TA 정상 파싱', r.TS === 0.9 && r.TA === 0.1, JSON.stringify(r));
  });

  // 1b. 응답 TM != 요청 tm -> 결측 처리(예외)
  await withMockFetch(() => jsonResponse([{ TM: '202612230700', TS: '.9', TA: '.1' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    let threw = false;
    try {
      await n.fetchBukbusanGround('dummy', targetMs, icing);
    } catch (e) {
      threw = /시각 불일치/.test(e.message);
    }
    check('1b. 응답 TM 불일치 -> 결측(예외) 처리', threw);
  });

  // 1c. 응답 자체가 비어있음(행 없음) -> 기존처럼 결측 처리
  await withMockFetch(() => jsonResponse([]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    let threw = false;
    try {
      await n.fetchBukbusanGround('dummy', targetMs, icing);
    } catch (e) {
      threw = /응답 비어있음/.test(e.message);
    }
    check('1c. 응답 행 없음 -> 결측(예외) 처리(회귀)', threw);
  });

  // 1d. 응답 TM 형식이 이상함(자릿수 안 맞음) -> 결측 처리
  await withMockFetch(() => jsonResponse([{ TM: 'garbage', TS: '.9', TA: '.1' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    let threw = false;
    try {
      await n.fetchBukbusanGround('dummy', targetMs, icing);
    } catch (e) {
      threw = true;
    }
    check('1d. 응답 TM 형식 이상 -> 결측(예외) 처리', threw);
  });

  // 1e. [2026-12-23 추가] TS/TA가 정확히 -9.0(기상청 ASOS 결측 표기) -> null로 결측 처리
  //     (2023-11-23~2023-12-08 366시간이 TS=-9.0 그대로 수집됐던 문제 재발 방지)
  await withMockFetch(() => jsonResponse([{ TM: '202612230800', TS: '-9', TA: '-9.0' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = await n.fetchBukbusanGround('dummy', targetMs, icing);
    check('1e. TS=-9(정확히) -> null(결측)', r.TS === null, JSON.stringify(r));
    check('1e-2. TA=-9.0(정확히) -> null(결측)', r.TA === null, JSON.stringify(r));
  });

  // 1f. [2026-12-23 보완] -9.0이 아닌 -9 근방 실제 혹한 관측값은 결측 표기와 구분해 그대로 둔다
  await withMockFetch(() => jsonResponse([{ TM: '202612230800', TS: '-8.9', TA: '-9.5' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = await n.fetchBukbusanGround('dummy', targetMs, icing);
    check('1f. TS=-8.9(-9.0 아님) -> 실측 그대로 유지', r.TS === -8.9, JSON.stringify(r));
    check('1f-2. TA=-9.5(-9.0 아님) -> 실측 그대로 유지', r.TA === -9.5, JSON.stringify(r));
  });

  // 1g. [2026-12-23 보완] -50℃ 이하(-99·-999 등 다른 결측 표기)는 여전히 결측 처리
  await withMockFetch(() => jsonResponse([{ TM: '202612230800', TS: '-99', TA: '-999' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = await n.fetchBukbusanGround('dummy', targetMs, icing);
    check('1g. TS=-99 -> null(결측, -50 이하)', r.TS === null, JSON.stringify(r));
    check('1g-2. TA=-999 -> null(결측, -50 이하)', r.TA === null, JSON.stringify(r));
  });

  // ==================== 2) detectStaleGroundStreak ====================

  function mkObs(seriesByHourBack, nowMs) {
    // seriesByHourBack: { 0: {TS, TA}, 1: {TS, TA}, ... } back=0이 가장 최근. TS/TA 숫자만
    // 줘도 되고({0: 0.9}) TS만 지정하면 TA는 기본값 0(2a~2d는 streak 판정 자체만 보므로
    // TA는 별도 테스트(2e/2f)에서만 신경 쓴다).
    const obs = {};
    Object.keys(seriesByHourBack).forEach(backStr => {
      const back = Number(backStr);
      const v = seriesByHourBack[back];
      const hourMs = Math.floor(nowMs / H) * H - back * H;
      if (v === null || v === undefined) return;
      const rec = (typeof v === 'object') ? v : { TS: v, TA: 0 };
      obs[String(hourMs)] = { ground: { TS: rec.TS, TA: rec.TA, obs_time: 'x' } };
    });
    return obs;
  }

  {
    // TA도 거의 그대로(range<1.5) -> streak은 3이지만 TA 변화 없음, 기온 변화 조건 함께
    // 확인해야 하므로 이 케이스만으론 stale 아님 (실제 조건 조합은 2e에서 확인)
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({ 0: { TS: 0.9, TA: -1.6 }, 1: { TS: 0.9, TA: -1.3 }, 2: { TS: 0.9, TA: -1.0 }, 3: { TS: 1.3, TA: -0.9 } }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2a. 같은 값 3시간 연속 + TA도 변화(1.6→1.0, 0.6℃ 폭) -> TA 폭 1.5℃ 미만이라 stale 아님',
      r.stale === false && r.streakHours === 3, JSON.stringify(r));
  }
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({ 0: 0.9, 1: 0.9, 2: 1.0 }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2b. 같은 값 2시간뿐 -> stale 아님', r.stale === false && r.streakHours === 2, JSON.stringify(r));
  }
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    // 결측 칸(back=1)이 끼면 그 전후를 별개 구간으로 본다 -> 최신 1시간만 streak
    const obs = mkObs({ 0: 0.9, 2: 0.9, 3: 0.9 }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2c. 중간 결측 -> 연속 끊김(streak=1)', r.stale === false && r.streakHours === 1, JSON.stringify(r));
  }
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({}, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2d. 지면 실측 자체가 없음 -> stale 아님(streak=0)', r.stale === false && r.streakHours === 0, JSON.stringify(r));
  }
  {
    // [2026-12-23 보완] 2026-12-23 00~08시 실제 사례(TS=0.9 고정, TA는 -1.6~0.6로 정상 변동,
    // 폭 2.2℃) -> TA 폭 조건까지 만족해 stale
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({
      0: { TS: 0.9, TA: 0.6 }, 1: { TS: 0.9, TA: 0.4 }, 2: { TS: 0.9, TA: -0.7 },
      3: { TS: 0.9, TA: -0.1 }, 4: { TS: 0.9, TA: -1.5 }, 5: { TS: 0.9, TA: -1.0 },
      6: { TS: 0.9, TA: -1.3 }, 7: { TS: 0.9, TA: -1.6 },
    }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2e. 2026-12-23 실제 사례(TA 폭 2.2℃) -> stale', r.stale === true && r.streakHours === 8, JSON.stringify(r));
  }
  {
    // 0℃ 부근 잠열 정체 — TS·TA 둘 다 거의 일정(눈·서리가 녹는 동안의 정상 현상) -> 실측 유지
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({
      0: { TS: 0.1, TA: 0.3 }, 1: { TS: 0.1, TA: 0.2 }, 2: { TS: 0.1, TA: 0.1 }, 3: { TS: 0.1, TA: 0.3 },
    }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2f. 0℃ 부근 잠열 정체(TS·TA 모두 거의 일정) -> stale 아님(정상 현상으로 유지)',
      r.stale === false && r.streakHours === 4, JSON.stringify(r));
  }
  {
    // TA 자료가 아예 결측이면 판단 근거 부족 -> 보수적으로 stale 아님
    const nowMs = icing.icingKstMs(2026, 11, 23, 9, 0);
    const obs = mkObs({ 0: { TS: 0.9, TA: null }, 1: { TS: 0.9, TA: null }, 2: { TS: 0.9, TA: null } }, nowMs);
    const r = n.detectStaleGroundStreak(obs, nowMs, 3);
    check('2g. 같은 구간 TA 전부 결측 -> 판단 근거 부족, stale 아님(보수적)',
      r.stale === false && r.ta_range === null, JSON.stringify(r));
  }

  // ==================== 3) buildRecentGroundTs — 2026-12-23 00~08시 실제 사례 재현 ====================

  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 37); // 2026-12-23 08:37 KST(실제 장애 시각대)
    const obs = {};
    // 2026-12-22 23:00 ~ 2026-12-23 08:00 모두 TS=0.9(실제 사례)
    for (let h = 23; h <= 23; h++) {
      const ms = icing.icingKstMs(2026, 11, 22, h, 0);
      obs[String(ms)] = { ground: { TS: 0.9, TA: -0.7, obs_time: '2026-12-22 23:00' } };
    }
    for (let h = 0; h <= 8; h++) {
      const ms = icing.icingKstMs(2026, 11, 23, h, 0);
      obs[String(ms)] = { ground: { TS: 0.9, TA: h, obs_time: `2026-12-23 ${String(h).padStart(2, '0')}:00` } };
    }
    const r = withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3a. 9시간 연속 0.9 재현 -> source=stale(실측으로 안 믿음)', r.source === 'stale', JSON.stringify(r));
    check('3b. stale이면 value/ageHours는 null(지면 없음과 동일 취급)', r.value === null && r.ageHours === null, JSON.stringify(r));
    check('3c. stale 진단 정보(연속 시간·값)는 기록용으로 남아있음', r.stale_streak_hours >= 3 && r.stale_value === 0.9, JSON.stringify(r));
  }

  // 3d. 정상 변화(연속 반복 아님) -> source=real 유지(회귀 — 기존 동작 안 바뀜)
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 37);
    const obs = {};
    const vals = [8.8, 8.1, 6.8, 5.2, 3.7, 2.8, 1.9, 1.3, 1.0];
    for (let h = 0; h <= 8; h++) {
      const ms = icing.icingKstMs(2026, 11, 23, h, 0);
      obs[String(ms)] = { ground: { TS: vals[h], TA: h, obs_time: `2026-12-23 ${String(h).padStart(2, '0')}:00` } };
    }
    const r = withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3d. 값이 정상적으로 변화 -> source=real(회귀, 오탐 없음)', r.source === 'real' && r.value === 1.0, JSON.stringify(r));
  }

  // 3e. 신선도는 슬롯 키가 아니라 실제 obs_time 기준 — obs_time이 슬롯 키보다 오래됐으면
  //     그만큼 더 "오래된" 것으로 잡혀야 한다(과거엔 슬롯 키만 봐서 항상 "방금"으로 오판했음).
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0); // 슬롯 키는 "지금"
    const obs = { [String(hourMs)]: { ground: { TS: 2.0, TA: 1, obs_time: '2026-12-23 03:00' } } }; // 실제 관측은 5시간 전
    const r = withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3e. obs_time이 슬롯 키보다 오래됨 -> ageHours가 그만큼 큼(fallback)',
      r.source === 'fallback' && r.ageHours === 5, JSON.stringify(r));
  }

  // 3f. obs_time 파싱 실패(옛 기록 등) -> 슬롯 키로 대체(회귀 안전장치)
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const hourMs = nowMs;
    const obs = { [String(hourMs)]: { ground: { TS: 2.0, TA: 1, obs_time: undefined } } };
    const r = withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3f. obs_time 없음 -> 슬롯 키로 대체(real)', r.source === 'real' && r.value === 2.0, JSON.stringify(r));
  }

  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})();
