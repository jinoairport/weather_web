/* ===================================================
   js/api.js fetchWeatherData(mode, opts)의 opts.forIcing 플래그 검증.
   목적: 2026-12-22 결빙 판정 전용 호출 생략(backfillPcpLedger/fetchUltraNcst/
   fetchWeatherWarning)이 (1) forIcing:true일 때만 적용되고 (2) index.html(js/app.js)이
   쓰는 기본(플래그 없음) 경로는 100% 기존과 동일(회귀 없음)한지 호출 횟수로 확인한다.
   실행: node tests/weather_data_for_icing.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; console.log('OK:', label); }
  else { fail++; console.error('FAIL:', label); }
}

function makeSandbox() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.console = console;
  sandbox.URL = URL;
  sandbox.AbortController = AbortController;
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  sandbox.Promise = Promise;
  sandbox.Date = Date;
  sandbox.Array = Array;
  sandbox.Object = Object;
  sandbox.JSON = JSON;
  sandbox.isNaN = isNaN;
  sandbox.parseFloat = parseFloat;
  sandbox.String = String;
  sandbox.Math = Math;

  // 메모리 localStorage 폴리필(실제 결빙 판정 Node 실행과 동일 패턴, OBS_CACHE_PATH 같은
  // 파일 연동은 여기서 쓰지 않음 — 이 테스트는 호출 횟수만 본다)
  const store = {};
  sandbox.localStorage = {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
  };

  const calls = []; // { endpoint, url }
  sandbox.fetch = async (url) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, url: u.toString() });
    if (u.pathname.endsWith('/getVilageFcst')) {
      return {
        ok: true,
        json: async () => ({ response: { header: { resultCode: '00' }, body: { items: { item: [
          { category: 'TMP', fcstDate: '20261222', fcstTime: '0000', fcstValue: '0' },
        ] } } } }),
      };
    }
    if (u.pathname.endsWith('/getUltraSrtFcst')) {
      return {
        ok: true,
        json: async () => ({ response: { header: { resultCode: '00' }, body: { items: { item: [
          { category: 'T1H', fcstTime: '0000', fcstValue: '0' },
        ] } } } }),
      };
    }
    if (u.pathname.endsWith('/getUltraSrtNcst')) {
      return {
        ok: true,
        json: async () => ({ response: { header: { resultCode: '00' }, body: { items: { item: [
          { category: 'RN1', obsrValue: '강수없음' },
        ] } } } }),
      };
    }
    if (u.pathname.endsWith('/getWthrWrnList')) {
      return { ok: true, json: async () => ({ response: { body: { items: { item: [] } } } }) };
    }
    return { ok: true, json: async () => ({ response: { body: { items: { item: [] } } } }) };
  };

  const src = fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8');
  const vm = require('vm');
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  sandbox.CONFIG = { API_KEY: 'test-key', NX: 96, NY: 76 };
  return { sandbox, calls };
}

(async () => {
  // 1) 기본 경로(플래그 없음, index.html/js/app.js가 쓰는 방식 그대로) — 기존 호출 전부 발생
  {
    const { sandbox, calls } = makeSandbox();
    const result = await sandbox.fetchWeatherData('normal');
    const ultraSrtFcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtFcst')).length;
    const wrnListCalls = calls.filter(c => c.path.endsWith('/getWthrWrnList')).length;
    const ultraSrtNcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtNcst')).length;
    check('1a. 기본 경로: fetchUltraNcst(getUltraSrtFcst) 호출됨(회귀 없음)', ultraSrtFcstCalls === 1);
    check('1b. 기본 경로: fetchWeatherWarning(getWthrWrnList) 호출됨(회귀 없음)', wrnListCalls === 1);
    check('1c. 기본 경로: backfillPcpLedger(getUltraSrtNcst) 호출 시도됨(회귀 없음)', ultraSrtNcstCalls >= 1);
    check('1d. 기본 경로: ncstData가 채워짐', result.ncstData && typeof result.ncstData === 'object');
    check('1e. 기본 경로: weatherWarnings가 배열로 채워짐(빈 배열이어도 정상 경로를 거쳤음)', Array.isArray(result.weatherWarnings));
  }

  // 2) forIcing:true — 결빙 판정 전용 생략 3종 모두 건너뜀, getVilageFcst만 호출
  {
    const { sandbox, calls } = makeSandbox();
    const result = await sandbox.fetchWeatherData('normal', { forIcing: true });
    const vilageCalls = calls.filter(c => c.path.endsWith('/getVilageFcst')).length;
    const ultraSrtFcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtFcst')).length;
    const wrnListCalls = calls.filter(c => c.path.endsWith('/getWthrWrnList')).length;
    const ultraSrtNcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtNcst')).length;
    check('2a. forIcing: getVilageFcst만 호출(판정에 필요한 유일한 호출)', vilageCalls === 1);
    check('2b. forIcing: fetchUltraNcst(getUltraSrtFcst) 생략', ultraSrtFcstCalls === 0);
    check('2c. forIcing: fetchWeatherWarning(getWthrWrnList) 생략', wrnListCalls === 0);
    check('2d. forIcing: backfillPcpLedger(getUltraSrtNcst) 생략', ultraSrtNcstCalls === 0);
    check('2e. forIcing: ncstData는 null 플레이스홀더', result.ncstData === null);
    check('2f. forIcing: weatherWarnings는 빈 배열 플레이스홀더', Array.isArray(result.weatherWarnings) && result.weatherWarnings.length === 0);
    check('2g. forIcing: 호출 총량이 기본 경로보다 적음(절감 확인)', (vilageCalls + ultraSrtFcstCalls + wrnListCalls + ultraSrtNcstCalls) === 1);
  }

  // 3) bypassCache:true (forIcing 없이, grid9576 수정 전 기존 동작과 동일 의미) — 백필만 생략, 나머지는 그대로
  {
    const { sandbox, calls } = makeSandbox();
    await sandbox.fetchWeatherData('normal', { bypassCache: true });
    const ultraSrtFcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtFcst')).length;
    const wrnListCalls = calls.filter(c => c.path.endsWith('/getWthrWrnList')).length;
    const ultraSrtNcstCalls = calls.filter(c => c.path.endsWith('/getUltraSrtNcst')).length;
    check('3a. bypassCache만: fetchUltraNcst 여전히 호출(회귀 없음)', ultraSrtFcstCalls === 1);
    check('3b. bypassCache만: fetchWeatherWarning 여전히 호출(회귀 없음)', wrnListCalls === 1);
    check('3c. bypassCache만: backfillPcpLedger는 생략(기존 동작 그대로, forIcing과 무관)', ultraSrtNcstCalls === 0);
  }

  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
