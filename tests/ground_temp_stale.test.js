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

// [2026-12-23 보완] fn이 비동기(fetchBukbusanGround처럼 await 뒤에 loadLiveObs를 부르는 경우)일
// 수 있어, fn()의 결과(프로미스 포함)를 끝까지 기다린 뒤에만 가로채기를 원복한다 — 동기 함수를
// 넘기는 기존 호출부는 그대로 두되, 호출하는 쪽에서 await로 받으면 된다.
async function withMockLiveObs(obsObj, fn) {
  const orig = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === LIVE_OBS_PATH) return JSON.stringify(obsObj);
    return orig(p, ...rest);
  };
  try {
    return await fn();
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

  // 1e. [2026-12-23 추가] TS/TA가 정확히 -9.0(기상청 ASOS 결측 표기), 직전 정상값·METAR 등
  //     비교 대상이 전혀 없음 -> null로 결측 처리(실제 live_obs.json은 건드리지 않게 빈 obs로 고정)
  await withMockFetch(() => jsonResponse([{ TM: '202612230800', TS: '-9', TA: '-9.0' }]), async () => {
    const targetMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = await withMockLiveObs({}, () => n.fetchBukbusanGround('dummy', targetMs, icing));
    check('1e. TS=-9(정확히), 비교 대상 없음 -> null(결측)', r.TS === null, JSON.stringify(r));
    check('1e-2. TA=-9.0(정확히), 비교 대상 없음 -> null(결측)', r.TA === null, JSON.stringify(r));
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
    const r = await withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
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
    const r = await withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3d. 값이 정상적으로 변화 -> source=real(회귀, 오탐 없음)', r.source === 'real' && r.value === 1.0, JSON.stringify(r));
  }

  // 3e. 신선도는 슬롯 키가 아니라 실제 obs_time 기준 — obs_time이 슬롯 키보다 오래됐으면
  //     그만큼 더 "오래된" 것으로 잡혀야 한다(과거엔 슬롯 키만 봐서 항상 "방금"으로 오판했음).
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0); // 슬롯 키는 "지금"
    const obs = { [String(hourMs)]: { ground: { TS: 2.0, TA: 1, obs_time: '2026-12-23 03:00' } } }; // 실제 관측은 5시간 전
    const r = await withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3e. obs_time이 슬롯 키보다 오래됨 -> ageHours가 그만큼 큼(fallback)',
      r.source === 'fallback' && r.ageHours === 5, JSON.stringify(r));
  }

  // 3f. obs_time 파싱 실패(옛 기록 등) -> 슬롯 키로 대체(회귀 안전장치)
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const hourMs = nowMs;
    const obs = { [String(hourMs)]: { ground: { TS: 2.0, TA: 1, obs_time: undefined } } };
    const r = await withMockLiveObs(obs, () => n.buildRecentGroundTs(nowMs, icing));
    check('3f. obs_time 없음 -> 슬롯 키로 대체(real)', r.source === 'real' && r.value === 2.0, JSON.stringify(r));
  }

  // ==================== 4) resolveAsosGroundReading — 문맥 기반 -9.0 판정 ====================

  {
    // 4a. TS 직전 정상값(+6, 1시간 전) 대비 -9.0은 차이 15℃ -> null
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const obs = { [String(hourMs - H)]: { ground: { TS: 6, TA: 5 } } };
    const r = n.resolveAsosGroundReading(-9.0, 5, hourMs, obs);
    check('4a. TS 직전 +6, raw -9.0(차이 15℃>3) -> TS null', r.TS === null, JSON.stringify(r));
  }
  {
    // 4b. TS 직전 정상값(-8.2, 1시간 전) 대비 -9.0은 차이 0.8℃ -> 유지
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const obs = { [String(hourMs - H)]: { ground: { TS: -8.2, TA: -8 } } };
    const r = n.resolveAsosGroundReading(-9.0, -8, hourMs, obs);
    check('4b. TS 직전 -8.2, raw -9.0(차이 0.8℃≤3) -> TS 유지(-9.0)', r.TS === -9.0, JSON.stringify(r));
  }
  {
    // 4c. TA 직전 정상값 없음, 같은 시각 METAR -8℃ 대비 -9.0은 차이 1℃ -> 유지
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const obs = { [String(hourMs)]: { metar: { T: -8 } } };
    const r = n.resolveAsosGroundReading(5, -9.0, hourMs, obs);
    check('4c. TA 직전 없음, METAR -8℃(차이 1℃≤5) -> TA 유지(-9.0)', r.TA === -9.0, JSON.stringify(r));
  }
  {
    // 4d. TA 직전 정상값도 METAR도 없음 -> 비교 대상 없어 null
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = n.resolveAsosGroundReading(5, -9.0, hourMs, {});
    check('4d. TA 직전·METAR 모두 없음 -> null', r.TA === null, JSON.stringify(r));
  }
  {
    // 4e. TS 직전 정상값 없음, 같은 시각 TA(정상값) 2℃ 대비 -9.0은 차이 11℃ -> null
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = n.resolveAsosGroundReading(-9.0, 2, hourMs, {});
    check('4e. TS 직전 없음, TA 2℃(차이 11℃>8) -> TS null', r.TS === null && r.TA === 2, JSON.stringify(r));
  }
  {
    // 4f. TS 직전 정상값 없음, 같은 시각 TA(정상값) -3℃ 대비 -9.0은 차이 6℃ -> 유지
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = n.resolveAsosGroundReading(-9.0, -3, hourMs, {});
    check('4f. TS 직전 없음, TA -3℃(차이 6℃≤8) -> TS 유지(-9.0)', r.TS === -9.0 && r.TA === -3, JSON.stringify(r));
  }
  {
    // 4g. -50℃ 이하는 문맥과 무관하게 항상 결측(직전 정상값이 있어도)
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const obs = { [String(hourMs - H)]: { ground: { TS: -98, TA: -998 } } };
    const r = n.resolveAsosGroundReading(-99, -999, hourMs, obs);
    check('4g. -99/-999는 직전값과 무관하게 항상 null', r.TS === null && r.TA === null, JSON.stringify(r));
  }
  {
    // 4h. -9.0이 아닌 값(-9.5)은 문맥과 무관하게 그대로 유지
    const hourMs = icing.icingKstMs(2026, 11, 23, 8, 0);
    const r = n.resolveAsosGroundReading(-9.5, -9.5, hourMs, {});
    check('4h. -9.5(정확히 -9.0 아님) -> 비교 없이도 그대로 유지', r.TS === -9.5 && r.TA === -9.5, JSON.stringify(r));
  }

  // ==================== 5) 2023-11-23~2023-12-08 실제 아카이브(TS=-9.0 366시간) 재현 ====================
  // tools/data/stn296/2023.json(실제 수집 원자료)을 시간 순서대로 resolveAsosGroundReading에
  // 흘려보내며(매 시각 결과 + raw_TS/raw_TA를 obs에 쌓아 다음 시각의 "직전 정상값"·"직전 raw가
  // -9.0이었는지" 탐색에 쓰이게) 전체 구간이 전부 null로 처리되는지 확인한다 — 이 아카이브는
  // 읽기 전용으로만 쓰고 수정하지 않는다.
  {
    const archivePath = path.join(__dirname, '..', 'tools', 'data', 'stn296', '2023.json');
    const archive = JSON.parse(fs.readFileSync(archivePath, 'utf-8'));
    const hoursData = archive.hours;
    function parseArchiveKey(k) {
      return {
        y: Number(k.slice(0, 4)), mo: Number(k.slice(4, 6)) - 1,
        d: Number(k.slice(6, 8)), h: Number(k.slice(8, 10)),
      };
    }
    // 실제 장애(11-23 10시 ~ 12-08 15시) 전 1주일부터 흘려보내 직전 정상값 흐름을 실제처럼 쌓는다
    const keys = Object.keys(hoursData).filter(k => k >= '202311160000' && k <= '202312081600').sort();
    const RUN_START = '202311231000';
    const RUN_END = '202312081500';
    const obs = {};
    const runResults = {};
    keys.forEach(k => {
      const p = parseArchiveKey(k);
      const hourMs = icing.icingKstMs(p.y, p.mo, p.d, p.h, 0);
      const rawTS = (typeof hoursData[k].TS === 'number') ? hoursData[k].TS : null;
      const rawTA = (typeof hoursData[k].TA === 'number') ? hoursData[k].TA : null;
      const { TS, TA, raw_TS, raw_TA } = n.resolveAsosGroundReading(rawTS, rawTA, hourMs, obs);
      obs[String(hourMs)] = { ground: { TS, TA, raw_TS, raw_TA } };
      if (k >= RUN_START && k <= RUN_END) runResults[k] = TS;
    });
    const runKeys = Object.keys(runResults);
    const allNull = runKeys.every(k => runResults[k] === null);
    const notNullSample = runKeys.filter(k => runResults[k] !== null).slice(0, 5);
    // [2026-12-23 보완2] 연쇄 오염 차단(직전 정상값에서 -9.0 제외) + 2시간 연속 raw -9.0 강제
    // 결측 규칙 적용 후에는 366시간 전부(첫 시각 포함) null로 처리된다 — 첫 시각(11-23 10시)은
    // 새 규칙이 아니라 기존 교차비교만으로도 이미 null(직전 정상값 14.3℃와 차이 23.3℃>3)이었다.
    check(`5. 2023-11-23~12-08 TS=-9.0 ${runKeys.length}시간 구간 전부 null 처리`,
      runKeys.length > 300 && allNull, `null 아닌 시각 예시: ${JSON.stringify(notNullSample)}`);
    // 장애 직전(11-23 09시)·직후(12-08 16시)는 정상값이므로 그대로 유지돼야 한다(회귀 안전장치)
    const beforeKey = '202311230900';
    const afterKey = '202312081600';
    check('5b. 장애 직전(11-23 09시) 실측은 그대로 유지', obs[String(icing.icingKstMs(2023, 10, 23, 9, 0))].ground.TS === hoursData[beforeKey].TS);
    check('5c. 장애 직후(12-08 16시) 실측은 그대로 유지', obs[String(icing.icingKstMs(2023, 11, 8, 16, 0))].ground.TS === hoursData[afterKey].TS);
  }

  // ==================== 6) 2시간 이상 연속 raw -9.0 강제 결측 + 고립된 1시간 -9.0 교차비교 ====================

  {
    // 6a. 2시간 연속 raw -9.0: 1시간째는 기존 교차비교(직전 정상값 -8.5, 차이 0.5℃≤3 -> 유지),
    //     2시간째는 직전 raw도 -9.0이므로 교차비교 결과와 무관하게 강제 결측
    const h0 = icing.icingKstMs(2026, 11, 23, 6, 0);
    const h1 = h0 + H;
    const h2 = h0 + 2 * H;
    const obs = {};
    const r0 = n.resolveAsosGroundReading(-8.5, -8.5, h0, obs);
    obs[String(h0)] = { ground: { TS: r0.TS, TA: r0.TA, raw_TS: r0.raw_TS, raw_TA: r0.raw_TA } };
    const r1 = n.resolveAsosGroundReading(-9.0, -8.5, h1, obs); // 직전 정상값 -8.5(1시간 전), 차이 0.5
    obs[String(h1)] = { ground: { TS: r1.TS, TA: r1.TA, raw_TS: r1.raw_TS, raw_TA: r1.raw_TA } };
    check('6a-1. 2연속 중 1시간째(교차비교로 유지 조건 만족) -> 유지(-9.0)', r1.TS === -9.0, JSON.stringify(r1));
    const r2 = n.resolveAsosGroundReading(-9.0, -8.5, h2, obs); // 직전 raw(h1)도 -9.0 -> 강제 결측
    check('6a-2. 2연속 중 2시간째(직전 raw도 -9.0) -> 조건과 무관하게 강제 null', r2.TS === null, JSON.stringify(r2));
  }
  {
    // 6b. 고립된 1시간 -9.0(앞뒤 모두 -9.0 아님) -> 교차비교로 유지, 다음 시각이 -9.3(정확히
    //     -9.0 아님)이면 이 규칙과 무관하게 그대로 유지
    const h0 = icing.icingKstMs(2026, 11, 23, 6, 0);
    const h1 = h0 + H;
    const h2 = h0 + 2 * H;
    const obs = {};
    const r0 = n.resolveAsosGroundReading(-8.2, -8.2, h0, obs); // 정상값
    obs[String(h0)] = { ground: { TS: r0.TS, TA: r0.TA, raw_TS: r0.raw_TS, raw_TA: r0.raw_TA } };
    const r1 = n.resolveAsosGroundReading(-9.0, -8.2, h1, obs); // 고립된 1시간, 직전 정상값과 차이 0.8
    obs[String(h1)] = { ground: { TS: r1.TS, TA: r1.TA, raw_TS: r1.raw_TS, raw_TA: r1.raw_TA } };
    check('6b-1. 고립된 1시간 -9.0, 교차비교 조건 만족 -> 유지', r1.TS === -9.0, JSON.stringify(r1));
    const r2 = n.resolveAsosGroundReading(-9.3, -8.2, h2, obs); // -9.3은 -9.0이 아니므로 그대로
    check('6b-2. 다음 시각 -9.3(정확히 -9.0 아님) -> 강제 결측 규칙과 무관하게 그대로 유지', r2.TS === -9.3, JSON.stringify(r2));
  }

  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})();
