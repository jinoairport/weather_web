/* ===================================================
   [노면온도 측정 입력·비교, 2026-12-23] 현장 측정값(Apps Script kind=surface_temp)을
   덕천(15212)·북부산(296)·공항 METAR와 맞대어 data/surface-temp/에 기록하는 기능 검증.
   판정 로직(icingJudge/CONFIG)과 완전히 무관 — 참고자료 기록만 확인한다. 실제 data/ 경로는
   건드리지 않고 fs.readFileSync/writeFileSync/mkdirSync를 이 프로세스 안에서만 잠깐
   가로채 합성 자료를 주입한다. 전역 global.fetch를 바꿔치기하는 구간들이 서로 겹치면
   안 되므로(섹션들이 동시에 실행되면 fetch 모의가 서로 덮어씀) 전부 순서대로 await한다.
   실행: node tests/surface_temp.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');
const n = require('../scripts/icing-notify.js');
const LIVE_OBS_PATH = path.join(__dirname, '..', 'data', 'obs-cache', 'live_obs.json');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

const icing = n.loadIcingModule('dummy-key-for-test');

async function withMockFiles(files, fn) {
  const origRead = fs.readFileSync;
  const origWrite = fs.writeFileSync;
  const origMkdir = fs.mkdirSync;
  const store = { ...files };
  fs.readFileSync = (p, ...rest) => {
    if (Object.prototype.hasOwnProperty.call(store, p)) return store[p];
    return origRead(p, ...rest);
  };
  fs.writeFileSync = (p, data, ...rest) => {
    if (Object.prototype.hasOwnProperty.call(store, p)) { store[p] = data; return; }
    return origWrite(p, data, ...rest);
  };
  fs.mkdirSync = () => undefined; // 실제 data/ 경로에 디렉터리를 만들지 않는다
  try {
    return await fn(store);
  } finally {
    fs.readFileSync = origRead;
    fs.writeFileSync = origWrite;
    fs.mkdirSync = origMkdir;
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

function textResp(body) {
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
}

async function main() {
  // ===================== 1) parseSurfaceTempMeasuredAtMs =====================
  {
    const ms1 = n.parseSurfaceTempMeasuredAtMs('2026-12-23 14:30', icing);
    check('측정시각 "yyyy-MM-dd HH:mm" 정상 파싱', ms1 !== null && icing.icingFmtDateTime(ms1) === '2026-12-23 14:30');

    const ms2 = n.parseSurfaceTempMeasuredAtMs('Wed Dec 23 2026 14:30:00 GMT+0900 (한국 표준시)', icing);
    check('측정시각 Date.toString() 형식도 대체 파싱', ms2 !== null && icing.icingFmtDateTime(ms2) === '2026-12-23 14:30');

    const ms3 = n.parseSurfaceTempMeasuredAtMs('이상한값', icing);
    check('측정시각 파싱 불가 시 null', ms3 === null);

    const ms4 = n.parseSurfaceTempMeasuredAtMs('', icing);
    check('측정시각 빈 문자열이면 null', ms4 === null);
  }

  // ===================== 2) fetchRoad15212AtTime — ±2분 창 안에서 가장 가까운 행 선택 =====================
  {
    const centerMs = icing.icingKstMs(2026, 11, 23, 14, 30);
    const csv = [
      '202612231428,15212,덕천,남해선,1,35.2109,128.9776,10,1,2.0,100,50,0,0,1.5,0,0,0,0,1000,0,0,0,0',
      '202612231430,15212,덕천,남해선,1,35.2109,128.9776,10,1,3.3,100,50,0,0,2.2,0,0,0,0,1000,0,0,0,0',
      '202612231431,15212,덕천,남해선,1,35.2109,128.9776,10,1,3.5,100,50,0,0,2.3,0,0,0,0,1000,0,0,0,0',
    ].join('\n');
    await withMockFetch(() => textResp(csv), async () => {
      const r = await n.fetchRoad15212AtTime('k', centerMs, icing);
      check('가장 가까운 행(14:30) 선택', r && r.obs_time === '202612231430', JSON.stringify(r));
      check('TR1 값 반영', r && r.tr1_raw === 3.3);
    });

    await withMockFetch(() => textResp(''), async () => {
      const r = await n.fetchRoad15212AtTime('k', centerMs, icing);
      check('자료 없음이면 null', r === null);
    });

    const csvSentinel = '202612231430,15212,덕천,남해선,1,35.2109,128.9776,10,1,-999,100,50,0,0,-9.0,0,0,0,0,1000,0,0,0,0';
    await withMockFetch(() => textResp(csvSentinel), async () => {
      const r = await n.fetchRoad15212AtTime('k', centerMs, icing);
      check('TR1 결측(-999) -> null로 필터링', r && r.tr1_raw === null);
      check('TA 결측(-9.0) -> null로 필터링', r && r.ta_raw === null);
    });
  }

  // ===================== 3) collectSurfaceTempMatches — 통합 동작 =====================
  {
    const nowMs = icing.icingKstMs(2026, 11, 23, 15, 0);
    const file = n.surfaceTempFilePath('2026-12-23');
    const H = 3600000;
    const hourMs = icing.icingKstMs(2026, 11, 23, 14, 0);

    const rawRecords = [
      { at: 'save-1', measured_at: '2026-12-23 14:30', bundle: '이동지역', mat1: '콘크리트', t1: 1.5, mat2: '아스콘', t2: 2.1, state: '서리' },
      { at: 'save-2', measured_at: '2026-12-23 14:45', bundle: '보도동선', mat1: '보도', t1: -0.3, mat2: '아스콘', t2: null, state: '결빙' },
    ];

    await withMockFiles({
      [LIVE_OBS_PATH]: JSON.stringify({ [String(hourMs)]: { metar: { T: 1.2, Td: -1.0, obs_time_utc: '2026-12-23T05:00:00Z' } } }),
      [file]: '[]',
    }, async (store) => {
      await withMockFetch((url) => {
        if (String(url).includes('road_stn_obs.php')) {
          return textResp('202612231430,15212,덕천,남해선,1,35.2109,128.9776,10,1,2.5,100,50,0,0,1.8,0,0,0,0,1000,0,0,0,0');
        }
        if (String(url).includes('kma_sfctm2.php')) {
          const m = String(url).match(/tm=(\d{12})/);
          return textResp(JSON.stringify([{ TM: m[1], TS: 0.5, TA: 1.0 }]));
        }
        return textResp('{"ok":false}');
      }, async () => {
        await n.collectSurfaceTempMatches(icing, nowMs, {
          fetchRecords: async () => rawRecords,
          apiHubKey: 'test-key',
        });
      });

      const saved = JSON.parse(store[file]);
      check('신규 측정 2건 모두 기록', saved.length === 2, `len=${saved.length}`);
      check('덕천 노면온도(TR1) 매칭', saved[0].road15212 && saved[0].road15212.tr1 === 2.5);
      check('북부산 지면온도 매칭', saved[0].bukbusan && saved[0].bukbusan.TS === 0.5);
      check('METAR 기온·이슬점 매칭', saved[0].metar && saved[0].metar.T === 1.2 && saved[0].metar.Td === -1.0);
      check('t2가 null인 레코드도 그대로 보존', saved[1].t2 === null);
      check('source_at으로 원본 레코드 식별 가능', saved.map(x => x.source_at).includes('save-1') && saved.map(x => x.source_at).includes('save-2'));

      // 재실행 — 이미 처리한 건(source_at 동일)은 재조회·재추가하지 않는다.
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs + H, {
          fetchRecords: async () => rawRecords,
          apiHubKey: 'test-key',
        });
      });
      const saved2 = JSON.parse(store[file]);
      check('이미 처리한 건 재조회해도 중복 추가되지 않음', saved2.length === 2, `len=${saved2.length}`);

      // 같은 분(at)에 두 묶음(이동지역/보도동선)을 연달아 저장한 경우 — at만으로 구분하면
      // 하나로 뭉개질 수 있어 bundle·measured_at·t1·t2까지 합쳐 구분해야 둘 다 처리된다.
      const sameMinuteTwoBundles = [
        { at: 'save-same-minute', measured_at: '2026-12-23 16:00', bundle: '이동지역', mat1: '콘크리트', t1: 0.5, mat2: '아스콘', t2: 0.8, state: '건조' },
        { at: 'save-same-minute', measured_at: '2026-12-23 16:00', bundle: '보도동선', mat1: '보도', t1: -0.1, mat2: '아스콘', t2: 0.2, state: '젖음' },
      ];
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs + 2 * H, {
          fetchRecords: async () => sameMinuteTwoBundles,
          apiHubKey: 'test-key',
        });
      });
      const saved3 = JSON.parse(store[file]);
      check('같은 at(저장 시각)이라도 서로 다른 묶음 2건 모두 처리됨', saved3.length === 4, `len=${saved3.length}`);
      check('이동지역 묶음 기록 확인', saved3.some(r => r.source_at === 'save-same-minute' && r.bundle === '이동지역' && r.t1 === 0.5));
      check('보도동선 묶음 기록 확인', saved3.some(r => r.source_at === 'save-same-minute' && r.bundle === '보도동선' && r.t1 === -0.1));

      // 같은 at·같은 묶음·같은 값으로 다시 조회되면(진짜 중복) 재추가하지 않는다.
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs + 3 * H, {
          fetchRecords: async () => sameMinuteTwoBundles,
          apiHubKey: 'test-key',
        });
      });
      const saved4 = JSON.parse(store[file]);
      check('완전히 같은 내용은 재조회해도 중복 추가되지 않음', saved4.length === 4, `len=${saved4.length}`);
    });
  }

  // ===================== 4) 부분 실패(그림자 원칙) — 한쪽이 실패해도 나머지는 기록 =====================
  {
    const nowMs = icing.icingKstMs(2026, 11, 24, 15, 0);
    const file = n.surfaceTempFilePath('2026-12-24');
    await withMockFiles({ [file]: '[]' }, async (store) => {
      await withMockFetch((url) => {
        if (String(url).includes('road_stn_obs.php')) throw new Error('network down');
        if (String(url).includes('kma_sfctm2.php')) return textResp('[]');
        return textResp('{"ok":false}');
      }, async () => {
        await n.collectSurfaceTempMatches(icing, nowMs, {
          fetchRecords: async () => [{ at: 'save-3', measured_at: '2026-12-24 09:00', bundle: '이동지역', t1: 0.2, t2: 0.4, state: '건조' }],
          apiHubKey: 'test-key',
        });
      });
      const saved = JSON.parse(store[file] || '[]');
      check('일부 조회 실패해도 레코드 자체는 기록됨(그림자 원칙)', saved.length === 1);
      check('실패한 자료는 null로 degrade', saved[0] && saved[0].road15212 === null);
    });
  }

  // ===================== 5) KMA_APIHUB_KEY 없음 — 조용히 건너뜀 =====================
  {
    const nowMs = icing.icingKstMs(2026, 11, 25, 15, 0);
    let fetchCalled = false;
    await withMockFetch(() => { fetchCalled = true; return textResp('{}'); }, async () => {
      await n.collectSurfaceTempMatches(icing, nowMs, { apiHubKey: '' });
    });
    check('API허브 키 없으면 아무 것도 호출하지 않음', fetchCalled === false);
  }

  // ===================== 6) 영구 제외 목록(SURFACE_TEMP_EXCLUDE_FILE) — 시트에 남아 있어도 무시 =====================
  // [2026-12-24] 시험 전송을 시트에서 지웠는데도(삭제가 반영 안 됨) 다음 판정 때 다시 수집되는
  // 사고가 있었다 — data/surface-temp/<season>.json에서만 지우면 중복판별(dedupe)이 "이미
  // 처리한 기록" 기준이라 시트에 남은 건을 다시 끌어온다. 영구 제외 목록이 이를 막는지 확인.
  {
    const nowMs = icing.icingKstMs(2026, 11, 24, 16, 0);
    const file = n.surfaceTempFilePath('2026-12-24');
    const excludeFile = n.SURFACE_TEMP_EXCLUDE_FILE;
    const excludedRec = { at: 'test-send', measured_at: '2026-12-24 13:25', bundle: '이동지역', t1: 0, t2: 0, state: '건조' };
    const excludeList = [
      { source_at: 'test-send', bundle: '이동지역', measured_at: '2026-12-24 13:25', t1: 0, t2: 0 },
    ];
    await withMockFiles({ [file]: '[]', [excludeFile]: JSON.stringify(excludeList) }, async (store) => {
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs, {
          fetchRecords: async () => [excludedRec],
          apiHubKey: 'test-key',
        });
      });
      const saved = JSON.parse(store[file] || '[]');
      check('제외 목록에 있는 건은 시트에 남아 있어도 기록되지 않음', saved.length === 0, `len=${saved.length}`);
    });

    // 제외 목록에 없는 다른 건은 평소대로 기록됨(제외 목록이 전체를 막아버리는 게 아님을 확인)
    await withMockFiles({ [file]: '[]', [excludeFile]: JSON.stringify(excludeList) }, async (store) => {
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs, {
          fetchRecords: async () => [{ at: 'different-send', measured_at: '2026-12-24 13:25', bundle: '이동지역', t1: 0, t2: 0, state: '건조' }],
          apiHubKey: 'test-key',
        });
      });
      const saved = JSON.parse(store[file] || '[]');
      check('제외 목록에 없는 다른 건은 정상 기록됨', saved.length === 1, `len=${saved.length}`);
    });

    // 제외 목록 파일이 없을 때(일반 상황)는 오류 없이 빈 집합으로 처리
    await withMockFiles({ [file]: '[]' }, async (store) => {
      await withMockFetch(() => textResp('no data'), async () => {
        await n.collectSurfaceTempMatches(icing, nowMs, {
          fetchRecords: async () => [excludedRec],
          apiHubKey: 'test-key',
        });
      });
      const saved = JSON.parse(store[file] || '[]');
      check('제외 목록 파일이 없으면 오류 없이 정상 기록(빈 집합 취급)', saved.length === 1, `len=${saved.length}`);
    });
  }

  console.log(`\n노면온도 측정 입력·비교: ${pass}/${pass + fail} 통과`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
