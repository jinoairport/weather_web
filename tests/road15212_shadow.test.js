/* ===================================================
   [덕천종점(15212) 도로기상·도로 살얼음 그림자, 2026-12-23] road_stn_obs.php(노면온도·노면상태)·
   road_file_down.php(B_ICE) 자료를 판정·알림과 완전히 분리해 기록만 하는 기능을 검증한다.
   판정 로직(icingJudge/CONFIG)은 전혀 건드리지 않음 — 이 테스트도 appendIcingLog가 추가한
   필드만 확인한다. 실제 data/obs-cache 경로는 건드리지 않고, fs.readFileSync/writeFileSync를
   이 프로세스 안에서만 잠깐 가로채 합성 자료를 주입한다(실제 data/ 경로 사용 금지 원칙 준수).
   실행: node tests/road15212_shadow.test.js
   =================================================== */
const fs = require('fs');
const zlib = require('zlib');
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

const icing = n.loadIcingModule('dummy-key-for-test');
const H = 3600000;

async function withMockFiles(files, fn) {
  const origRead = fs.readFileSync;
  const origWrite = fs.writeFileSync;
  const store = { ...files };
  fs.readFileSync = (p, ...rest) => {
    if (Object.prototype.hasOwnProperty.call(store, p)) return store[p];
    return origRead(p, ...rest);
  };
  fs.writeFileSync = (p, data, ...rest) => {
    if (Object.prototype.hasOwnProperty.call(store, p)) { store[p] = data; return; }
    return origWrite(p, data, ...rest);
  };
  try {
    return await fn(store);
  } finally {
    fs.readFileSync = origRead;
    fs.writeFileSync = origWrite;
  }
}

async function withMockFetch(responder, fn) {
  const orig = global.fetch;
  global.fetch = async (url) => responder(url);
  try {
    return await fn();
  } finally {
    global.fetch = orig;
  }
}

function buildMinimalZip(entryName, content) {
  const data = Buffer.from(content, 'utf8');
  const compressed = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from(entryName, 'utf8');
  const crc = 0; // 이 파서는 CRC를 검증하지 않으므로 0으로 둬도 충분

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // method=deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const localOffset = 0;
  const localPart = Buffer.concat([localHeader, nameBuf, compressed]);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(localOffset, 42);
  const centralPart = Buffer.concat([centralHeader, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localPart, centralPart, eocd]);
}

(async () => {
  // ==================== 1) road15212ValueOrNull ====================
  check('1a. 정상값(9.0) 유지', n.road15212ValueOrNull(9.0) === 9.0);
  check('1b. -999 -> null(이 API의 결측 표기)', n.road15212ValueOrNull(-999.0) === null);
  check('1c. -99 -> null', n.road15212ValueOrNull(-99) === null);
  check('1d. 정확히 -9.0 -> null(사용자 지시)', n.road15212ValueOrNull(-9.0) === null);
  check('1e. -9.5(실제 혹한값일 수 있음) -> 유지', n.road15212ValueOrNull(-9.5) === -9.5);
  check(
    '1f. null/undefined/NaN -> null',
    n.road15212ValueOrNull(null) === null && n.road15212ValueOrNull(undefined) === null && n.road15212ValueOrNull(NaN) === null,
  );

  // ==================== 2) detectRoad15212StaleStreak ====================
  {
    const cache = {};
    const t0 = 10 * H;
    for (let i = 0; i <= 3; i += 1) cache[String(t0 - i * H)] = { tr1_raw: 1.5, ta_raw: 0.9 + i * 0.1 };
    const r = n.detectRoad15212StaleStreak(cache, t0, 1.5);
    check('2a. TR1 정체 + TA도 조용 -> stale 아님(정상 정체)', r.stale === false, JSON.stringify(r));
  }
  {
    const cache = {};
    const t0 = 10 * H;
    const tas = [0.5, 3.0, 5.0, 7.0];
    for (let i = 0; i <= 3; i += 1) cache[String(t0 - i * H)] = { tr1_raw: 1.5, ta_raw: tas[i] };
    const r = n.detectRoad15212StaleStreak(cache, t0, 1.5);
    check('2b. TR1 정체 + TA는 변함 -> stale(센서 멈춤 의심)', r.stale === true, JSON.stringify(r));
  }
  {
    const cache = {};
    const t0 = 10 * H;
    cache[String(t0)] = { tr1_raw: 1.5, ta_raw: 0.5 };
    cache[String(t0 - H)] = { tr1_raw: 1.5, ta_raw: 3.0 };
    const r = n.detectRoad15212StaleStreak(cache, t0, 1.5);
    check('2c. 2시간만 반복 -> stale 아님(임계 3시간 미만)', r.stale === false, JSON.stringify(r));
  }
  {
    const cache = {};
    const t0 = 10 * H;
    cache[String(t0)] = { tr1_raw: 1.5, ta_raw: 0.5 };
    cache[String(t0 - H)] = { tr1_raw: -999, ta_raw: -999 }; // 결측 -> 연속이 끊김
    const r = n.detectRoad15212StaleStreak(cache, t0, 1.5);
    check('2d. 직전이 결측(-999) -> 1시간 폭이라 stale 아님', r.stale === false && r.spanHours === 0, JSON.stringify(r));
  }

  // ==================== 3) fetchRoad15212Recent ====================
  {
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const row = '202612231300, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, 1, 10.0, 10988, 55.2, 0.0, -999.0, 7.7, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999';
    await withMockFetch(
      async () => ({ text: async () => `#START7777\n${header}\n${row}\n#7777END\n` }),
      async () => {
        const r = await n.fetchRoad15212Recent('dummy-key', 10 * H, icing);
        check(
          '3a. 정상 응답 파싱(TR1=10.0, SFS=1, TA=7.7)',
          r.ok === true && r.tr1_raw === 10.0 && r.sfs_raw === 1 && r.ta_raw === 7.7 && r.obs_time === '202612231300',
          JSON.stringify(r),
        );
      },
    );
  }
  {
    await withMockFetch(
      async () => ({ text: async () => '#START7777\n#header only\n#7777END\n' }),
      async () => {
        const r = await n.fetchRoad15212Recent('dummy-key', 10 * H, icing);
        check('3b. 데이터 행 없음 -> ok:false', r.ok === false && r.error === 'no_data', JSON.stringify(r));
      },
    );
  }
  {
    // [2026-12-24 수정 검증] tm2(지금)까지 자료가 아직 안 와서 끝에 TM="0" 결측 패딩 행이
    // 붙는 실측 패턴(평상시에도 매번 나타남) — "마지막 줄"이 아니라 12자리 TM을 가진
    // 진짜 마지막 유효 행을 골라야 한다.
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const validRow = '202612231334, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, 1, 9.3, 10988, 55.2, 0.0, -999.0, 6.1, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999';
    const padRow1 = '0, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, -999, -999.0, -999, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999, -999, -999, -999, -999';
    const padRow2 = padRow1;
    await withMockFetch(
      async () => ({ text: async () => `#START7777\n${header}\n${validRow}\n${padRow1}\n${padRow2}\n#7777END\n` }),
      async () => {
        const r = await n.fetchRoad15212Recent('dummy-key', 10 * H, icing);
        check(
          '3c. 끝의 TM="0" 패딩 행을 건너뛰고 진짜 마지막 유효 행 사용(TR1=9.3)',
          r.ok === true && r.tr1_raw === 9.3 && r.obs_time === '202612231334',
          JSON.stringify(r),
        );
      },
    );
  }
  {
    // 패딩 행만 있고 유효 행이 전혀 없으면(자료가 완전히 끊긴 경우) ok:false
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const padRow = '0, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, -999, -999.0, -999, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999.0, -999, -999, -999, -999, -999';
    await withMockFetch(
      async () => ({ text: async () => `#START7777\n${header}\n${padRow}\n${padRow}\n#7777END\n` }),
      async () => {
        const r = await n.fetchRoad15212Recent('dummy-key', 10 * H, icing);
        check('3d. 패딩 행만 있으면 ok:false(no_data)', r.ok === false && r.error === 'no_data', JSON.stringify(r));
      },
    );
  }
  {
    // 조회 구간이 30분 -> 60분으로 넓어졌는지(tm1이 nowMs-60분) 확인
    let capturedUrl = null;
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const row = '202612231300, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, 1, 10.0, 10988, 55.2, 0.0, -999.0, 7.7, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999';
    await withMockFetch(
      async (url) => { capturedUrl = url; return { text: async () => `#START7777\n${header}\n${row}\n#7777END\n` }; },
      async () => { await n.fetchRoad15212Recent('dummy-key', 10 * H, icing); },
    );
    const m = capturedUrl && capturedUrl.match(/tm1=(\d{12})&tm2=(\d{12})/);
    const tm1Ms = m ? icing.icingKstMs(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8), +m[1].slice(8, 10), +m[1].slice(10, 12)) : null;
    const tm2Ms = m ? icing.icingKstMs(+m[2].slice(0, 4), +m[2].slice(4, 6) - 1, +m[2].slice(6, 8), +m[2].slice(8, 10), +m[2].slice(10, 12)) : null;
    check('3e. 조회 구간이 60분(tm2-tm1=60분)', tm2Ms - tm1Ms === 60 * 60000, JSON.stringify({ tm1Ms, tm2Ms }));
  }

  // ==================== 4) unzipFindEntryBySuffix(의존성 없는 zip 파서) ====================
  {
    const csv = 'LINK_ID,F_NODE,T_NODE,F_LON,F_LAT,T_LON,T_LAT,B_ICE\n1410203502,1,2,128.93,35.22,128.94,35.22,0\n';
    const zipBuf = buildMinimalZip('RWS/PRODUCT/FRG/202612/23/R010_LINK_FRG_202612230520.csv', csv);
    const entry = n.unzipFindEntryBySuffix(zipBuf, 'LINK_FRG_202612230520.csv');
    check('4a. 합성 zip에서 엔트리 추출', !!entry && entry.data.toString('utf8') === csv, entry ? entry.name : '(none)');
    const miss = n.unzipFindEntryBySuffix(zipBuf, 'NOT_THERE.csv');
    check('4b. 없는 suffix -> null', miss === null);
  }

  // ==================== 5) collectRoad15212Shadow — 전체 묶음(캐시·상태 파일 모의) ====================
  {
    const CACHE_PATH = n.ROAD15212_CACHE_PATH;
    const DAILY_PATH = n.ROAD15212_DAILY_PATH;
    const ICE_STATE_PATH = n.ROAD_ICE_STATE_PATH;
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const morningMs = Date.UTC(2026, 11, 23, 3, 0); // icingKstDateParts는 UTC getter를 그대로 쓰는
    // 전역 관례(js/icing.js)를 따르므로, 이 ms 값 자체를 "KST 2026-12-23 03:00"으로 취급한다.
    const row = `202612230300, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, 3, 1.8, 10988, 55.2, 0.0, -999.0, 2.0, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999`;

    process.env.KMA_APIHUB_KEY = 'dummy-key-for-test';
    const r = await withMockFiles({ [CACHE_PATH]: '{}', [DAILY_PATH]: '{}', [ICE_STATE_PATH]: '{}' }, () => withMockFetch(
      async (url) => {
        if (String(url).includes('road_stn_obs.php')) {
          return { text: async () => `#START7777\n${header}\n${row}\n#7777END\n` };
        }
        return { arrayBuffer: async () => Buffer.from('# file not exist (x)') };
      },
      () => n.collectRoad15212Shadow(icing, morningMs),
    ));
    delete process.env.KMA_APIHUB_KEY;

    check(
      '5a. tr1_result 정상 파싱(노면온도 1.8, SFS=3)',
      r.tr1_result && r.tr1_result.tr1 === 1.8 && r.tr1_result.sfs === 3,
      JSON.stringify(r.tr1_result),
    );
    check(
      '5b. ice_result 실패 기록(file not exist, 1시간 미경과였어도 상태 비어 있어 최초 1회는 시도)',
      r.ice_result && typeof r.ice_result.error === 'string',
      JSON.stringify(r.ice_result),
    );
  }

  // ==================== 6) road15212LogFields — appendIcingLog가 읽는 쪽 ====================
  {
    const CACHE_PATH = n.ROAD15212_CACHE_PATH;
    const DAILY_PATH = n.ROAD15212_DAILY_PATH;
    const ICE_STATE_PATH = n.ROAD_ICE_STATE_PATH;
    const morningMs = Date.UTC(2026, 11, 23, 3, 0);
    const cacheObj = {};
    cacheObj[String(morningMs)] = { tr1_raw: 1.8, ta_raw: 2.0, sfs_raw: 3, obs_time: '202612230300' };
    const dailyObj = { '2026-12-23': { morning_min_tr1: 1.8, morning_min_time: '202612230300', morning_adverse_sfs: true } };
    const iceObj = { b_ice: 0, obs_time_utc: '202612230500' };

    await withMockFiles(
      { [CACHE_PATH]: JSON.stringify(cacheObj), [DAILY_PATH]: JSON.stringify(dailyObj), [ICE_STATE_PATH]: JSON.stringify(iceObj) },
      () => {
        const fields = n.road15212LogFields(icing, '2026-12-23');
        check('6a. road15212_tr1 최신값 반영', fields.road15212_tr1 === 1.8, JSON.stringify(fields));
        check('6b. road15212_sfs 최신값 반영', fields.road15212_sfs === 3, JSON.stringify(fields));
        check(
          '6c. 00~08시 요약(최저·나쁜 코드) 반영',
          fields.road15212_morning_min_tr1 === 1.8 && fields.road15212_morning_adverse_sfs === true,
          JSON.stringify(fields),
        );
        check(
          '6d. 도로 살얼음(B_ICE) 마지막 상태 반영',
          fields.road_ice_level === 0 && fields.road_ice_obs_time_utc === '202612230500',
          JSON.stringify(fields),
        );
      },
    );
  }
  {
    // 6e. 캐시 자체가 비어 있으면(조회 실패 등) 전부 null/false로 안전하게 반환
    const CACHE_PATH = n.ROAD15212_CACHE_PATH;
    const DAILY_PATH = n.ROAD15212_DAILY_PATH;
    const ICE_STATE_PATH = n.ROAD_ICE_STATE_PATH;
    await withMockFiles({ [CACHE_PATH]: '{}', [DAILY_PATH]: '{}', [ICE_STATE_PATH]: '{}' }, () => {
      const fields = n.road15212LogFields(icing, '2026-12-23');
      check(
        '6e. 빈 캐시 -> 전부 null/false(예외 없이 안전)',
        fields.road15212_tr1 === null && fields.road15212_sfs === null && fields.road_ice_level === null
          && fields.road15212_morning_adverse_sfs === false,
        JSON.stringify(fields),
      );
    });
  }

  // ==================== 7) 09시 이후 1회 전체 재조회(summarizeRoad15212Morning·
  //    maybeFetchRoad15212MorningSummary) — 실행 시점 샘플이 아니라 00~08:59 전체를 한 번에 집계 ====================
  {
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const mkRow = (tm, sfs, tr1) => `${tm}, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, ${sfs}, ${tr1}, 10988, 55.2, 0.0, -999.0, 2.0, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999`;
    const lines = [
      header,
      mkRow('202612230000', 1, 5.0),
      mkRow('202612230300', 1, 0.8), // 최저
      mkRow('202612230301', 3, -999), // SFS=눈(나쁜 코드), TR1은 결측
      mkRow('202612230859', 1, 3.2),
    ];
    const text = `#START7777\n${lines.join('\n')}\n#7777END\n`;

    const summary = n.summarizeRoad15212Morning(text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')));
    check(
      '7a. summarizeRoad15212Morning: 최저 0.8·시각 반영, 나쁜 SFS(3) 감지',
      summary.morning_min_tr1 === 0.8 && summary.morning_min_time === '202612230300' && summary.morning_adverse_sfs === true && summary.complete === true,
      JSON.stringify(summary),
    );
  }
  {
    // 7b. maybeFetchRoad15212MorningSummary: 09시 이전에는 호출 자체를 안 함
    const beforeNine = Date.UTC(2026, 11, 23, 8, 30);
    let fetchCalled = false;
    await withMockFetch(
      async () => { fetchCalled = true; return { text: async () => '#START7777\n#7777END\n' }; },
      () => withMockFiles({ [n.ROAD15212_DAILY_PATH]: '{}' }, () => n.maybeFetchRoad15212MorningSummary('dummy-key', icing, beforeNine)),
    );
    check('7b. 09시 이전 -> 전체 재조회 호출 안 함', fetchCalled === false);
  }
  {
    // 7c. 09시 이후 첫 실행 -> 전체 재조회해 daily에 complete:true로 저장
    const afterNine = Date.UTC(2026, 11, 23, 9, 5);
    const header = '#TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,WD1,WS1,WD_INS,WS_INS,PS,CH1,CH2,CH3,CA';
    const row = '202612230200, 15212, 덕천종점(도), 남해선, 기본, 35.2191, 128.9776, 9, 1, -1.2, 10988, 55.2, 0.0, -999.0, -2.0, 218.3, 0.7, 240.0, 1.1, 1027, -999, -999, -999, -999';
    const DAILY_PATH = n.ROAD15212_DAILY_PATH;
    let fetchCalled = false;
    let savedRaw = null;
    await withMockFiles({ [DAILY_PATH]: '{}' }, () => withMockFetch(
      async () => { fetchCalled = true; return { text: async () => `#START7777\n${header}\n${row}\n#7777END\n` }; },
      async () => {
        await n.maybeFetchRoad15212MorningSummary('dummy-key', icing, afterNine);
        savedRaw = fs.readFileSync(DAILY_PATH, 'utf8'); // 가로챈 fs가 아직 걸려 있는 동안 읽어야 함
      },
    ));
    check('7c. 09시 이후 첫 실행 -> 전체 재조회 호출함', fetchCalled === true);
    const saved = JSON.parse(savedRaw);
    check(
      '7c-2. daily에 그날 요약이 complete:true로 저장됨',
      saved['2026-12-23'] && saved['2026-12-23'].complete === true && saved['2026-12-23'].morning_min_tr1 === -1.2,
      JSON.stringify(saved),
    );
  }
  {
    // 7d. 이미 complete:true인 날은 다시 재조회하지 않음(하루 1회)
    const afterNineAgain = Date.UTC(2026, 11, 23, 10, 0);
    let fetchCalled = false;
    const DAILY_PATH = n.ROAD15212_DAILY_PATH;
    const already = JSON.stringify({ '2026-12-23': { morning_min_tr1: -1.2, morning_min_time: '202612230200', morning_adverse_sfs: false, complete: true } });
    await withMockFiles({ [DAILY_PATH]: already }, () => withMockFetch(
      async () => { fetchCalled = true; return { text: async () => '#START7777\n#7777END\n' }; },
      () => n.maybeFetchRoad15212MorningSummary('dummy-key', icing, afterNineAgain),
    ));
    check('7d. 이미 complete인 날 -> 재조회 안 함(하루 1회)', fetchCalled === false);
  }

  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
})();
