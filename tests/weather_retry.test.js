/* 기상청 조회 재시도 보강(2026-12-17) 경계 시험.
   appendIcingLog는 실제 data/icing-log/*.json에 쓰므로, 합성 시험은 fs.writeFileSync·
   fs.mkdirSync·fs.readFileSync를 이 프로세스 안에서만 잠깐 가로채 실제 파일을 전혀
   건드리지 않고 기록될 내용만 캡처한다(실제 data/ 경로 사용 금지 원칙 준수). */
const fs = require('fs');
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

function withCapturedWrite(fn) {
  const origWrite = fs.writeFileSync;
  const origMkdir = fs.mkdirSync;
  const origRead = fs.readFileSync;
  let captured = null;
  fs.mkdirSync = () => {};
  fs.readFileSync = () => '[]';
  fs.writeFileSync = (file, content) => { captured = JSON.parse(content); };
  try {
    fn();
  } finally {
    fs.writeFileSync = origWrite;
    fs.mkdirSync = origMkdir;
    fs.readFileSync = origRead;
  }
  return captured;
}

const baseRes = {
  target: '2026-12-18', level: 0, level_name: '정상', types: [], downgrade_types: [],
  base: '2026-12-17 20:00', morning_min_temp: 3, night_min_temp: 5,
};

// 1. weatherRetry 없이 호출(기존 호출부 호환) -> count=0, recovered=null
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null);
  });
  const e = log[log.length - 1];
  check('1. weatherRetry 생략 -> weather_retry_count=0, weather_retry_recovered=null',
    e.weather_retry_count === 0 && e.weather_retry_recovered === null,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

// 2. 재조회 2회 후 성공 — 시도별 상세(최초 실패 + 1회차 실패, API 이름·오류 종류 포함)도 그대로 기록
{
  const details2 = [
    { attempt: 0, api: 'getVilageFcst', kind: 'timeout' },
    { attempt: 1, api: 'getVilageFcst', kind: 'network' },
  ];
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 2, recovered: true, details: details2 });
  });
  const e = log[log.length - 1];
  check('2. 재조회 2회 후 성공 -> count=2, recovered=true',
    e.weather_retry_count === 2 && e.weather_retry_recovered === true,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
  check('2b. 시도별 상세 기록(API 이름·오류 종류·시도 번호) 그대로 저장됨',
    JSON.stringify(e.weather_retry_details) === JSON.stringify(details2),
    JSON.stringify(e.weather_retry_details));
}

// 3. 재조회 3회(확장된 전체 단계: 90초·3분·5분) 모두 실패 — 4건(최초+3회차) 상세 전부 기록
{
  const details3 = [
    { attempt: 0, api: 'getVilageFcst', kind: 'http' },
    { attempt: 1, api: 'getVilageFcst', kind: 'http' },
    { attempt: 2, api: 'getVilageFcst', kind: 'code' },
    { attempt: 3, api: 'getVilageFcst', kind: 'critical_missing_no_error' },
  ];
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 3, recovered: false, details: details3 });
  });
  const e = log[log.length - 1];
  check('3. 재조회 3회 모두 실패 -> count=3, recovered=false',
    e.weather_retry_count === 3 && e.weather_retry_recovered === false,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
  check('3b. 4건(최초+재조회 3회) 상세 전부 기록, 몇 번째 시도인지 포함',
    e.weather_retry_details.length === 4 && e.weather_retry_details[3].attempt === 3,
    JSON.stringify(e.weather_retry_details));
  check('3c. 상세 기록에 키·토큰·URL 패턴이 전혀 없음(허용된 분류값만)',
    !/https?:\/\/|serviceKey|token|secret/i.test(JSON.stringify(e.weather_retry_details)),
    JSON.stringify(e.weather_retry_details));
}

// 3d. weatherRetry.details 자체가 없을 때(details 미전달)도 빈 배열로 안전하게 기본값 처리
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 1, recovered: true });
  });
  const e = log[log.length - 1];
  check('3d. details 미전달 -> weather_retry_details=[](회귀 없음)',
    Array.isArray(e.weather_retry_details) && e.weather_retry_details.length === 0,
    JSON.stringify(e.weather_retry_details));
}

// 4. 예산 부족으로 중간(2회)에 포기한 경우도 실제 시도 횟수 그대로 기록(4가 아니라 2)
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 2, recovered: false });
  });
  const e = log[log.length - 1];
  check('4. 예산 부족으로 2회만 시도 후 포기 -> count=2(4로 과대 기록 안 됨), recovered=false',
    e.weather_retry_count === 2 && e.weather_retry_recovered === false,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

// 5. [2026-12-29 축소] 같은 실행 안의 재조회를 90초·3분·5분 3단계에서 30초 1단계로 줄였다 —
//    12/22~28 기록 62건에서 같은 실행 안의 재조회로 회복된 경우가 0건이고 다음 실행에서는
//    대부분 회복됐기 때문(배경은 scripts/icing-notify.js 해당 주석 참고). 시간 예산 시뮬레이션:
//    WEATHER_RETRY_DELAYS_MS(30초) 1단계가 RUN_BUDGET_MS(15분) 안에서 최악의 경우(초기 소모
//    60초, 재조회 호출 30초 worst-case)에도 항상 시도되고, 워크플로 job timeout(20분)보다
//    충분히 여유 있게 끝나는지 확인. (WEATHER_RETRY_DELAYS_MS·RUN_BUDGET_MS 자체는 모듈에서
//    export하지 않으므로, 실제 운영 값과 다시 벌어지지 않도록 여기서 같은 상수를 그대로
//    재선언해 둔다 — 값이 바뀌면 이 시험도 같이 고쳐야 한다는 뜻으로 일부러 중복시켰다.)
{
  const RUN_BUDGET_MS = n.RUN_BUDGET_MS; // 실제 export된 값 사용(15분)
  const WEATHER_RETRY_DELAYS_MS = [30 * 1000]; // scripts/icing-notify.js와 동일해야 함
  const WEATHER_CALL_CAP_MS = 30 * 1000;
  const JOB_TIMEOUT_MS = 20 * 60 * 1000; // dist/.github/workflows/icing-notify.yml timeout-minutes

  function simulate(initialMs, callCostMs) {
    let remaining = RUN_BUDGET_MS - initialMs;
    let attempts = 0;
    let elapsedMs = initialMs;
    for (const d of WEATHER_RETRY_DELAYS_MS) {
      if (remaining < d + WEATHER_CALL_CAP_MS) break;
      attempts++;
      remaining -= (d + callCostMs);
      elapsedMs += (d + callCostMs);
    }
    return { attempts, elapsedMs };
  }

  const worst = simulate(60 * 1000, WEATHER_CALL_CAP_MS); // 초기 소모 60초 + 매 호출 CAP 전체 소모 가정
  check('5a. 최악의 경우에도 1단계(30초) 시도됨',
    worst.attempts === WEATHER_RETRY_DELAYS_MS.length,
    `attempts=${worst.attempts}/${WEATHER_RETRY_DELAYS_MS.length}`);
  check('5b. 1회 재조회까지 실패해도(최초+1회) job timeout(20분)보다 훨씬 여유 있게 끝남',
    worst.elapsedMs < JOB_TIMEOUT_MS - 5 * 60 * 1000, // 뒤 단계(hit_summary·커밋)용으로 최소 5분 여유
    `elapsed=${(worst.elapsedMs / 60000).toFixed(1)}분, timeout=${JOB_TIMEOUT_MS / 60000}분`);
}

// 5d~5g. [새 실행 자동 요청] shouldRequestAutoRetryRun — 같은 실행 안의 재조회까지 실패했을 때
//        자동 실행(수동 제외)에 한해 워크플로가 새 실행을 요청할지 판단하는 순수 함수.
//        연속 자동 요청은 AUTO_RETRY_MAX_DEPTH(2)회로 제한, 이후는 기존 10분 신호에 맡긴다.
{
  check('5d. 수동 실행 -> 요청 안 함(깊이 0이어도)',
    n.shouldRequestAutoRetryRun(true, 0).request === false,
    JSON.stringify(n.shouldRequestAutoRetryRun(true, 0)));
  check('5e. 자동 실행, 깊이 0(최초) -> 요청(다음 깊이 1)',
    n.shouldRequestAutoRetryRun(false, 0).request === true && n.shouldRequestAutoRetryRun(false, 0).nextDepth === 1,
    JSON.stringify(n.shouldRequestAutoRetryRun(false, 0)));
  check('5f. 자동 실행, 깊이 1(이미 1회 자동 재요청됨) -> 요청(다음 깊이 2, 한도 도달 전 마지막)',
    n.shouldRequestAutoRetryRun(false, 1).request === true && n.shouldRequestAutoRetryRun(false, 1).nextDepth === 2,
    JSON.stringify(n.shouldRequestAutoRetryRun(false, 1)));
  check('5g. 자동 실행, 깊이 2(한도 도달) -> 요청 안 함(무한 반복 방지, 이후는 10분 신호)',
    n.shouldRequestAutoRetryRun(false, 2).request === false,
    JSON.stringify(n.shouldRequestAutoRetryRun(false, 2)));
  check('5h. AUTO_RETRY_MAX_DEPTH는 2',
    n.AUTO_RETRY_MAX_DEPTH === 2, `AUTO_RETRY_MAX_DEPTH=${n.AUTO_RETRY_MAX_DEPTH}`);
}

// 5i~5k. requestAutoRetryRun — 요청 자체가 실패하거나(gh 명령 실패·GITHUB_TOKEN 미설정)
//        건너뛰어도(수동·한도 도달) main()에 예외를 던지지 않아야 한다(기록 저장·커밋은
//        이 함수와 무관하게 끝까지 진행돼야 하므로). 실제 gh CLI는 호출하지 않는다(네트워크
//        없이, GITHUB_TOKEN을 일부러 비워 "미설정" 경로로 검증).
{
  const savedToken = process.env.GITHUB_TOKEN;
  const savedRepo = process.env.GITHUB_REPOSITORY;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_REPOSITORY;
  let threw = false;
  try {
    n.requestAutoRetryRun(false, 0, '테스트');
    n.requestAutoRetryRun(true, 0, '테스트(수동)');
    n.requestAutoRetryRun(false, 2, '테스트(한도 도달)');
  } catch (e) {
    threw = true;
  }
  check('5i. GITHUB_TOKEN 미설정·수동·한도 도달 각각 호출해도 예외 없음(정상 종료 경로 유지)',
    !threw);
  if (savedToken !== undefined) process.env.GITHUB_TOKEN = savedToken;
  if (savedRepo !== undefined) process.env.GITHUB_REPOSITORY = savedRepo;
}

// ---- 6) weatherErrorKind 필드명 버그 수정 확인(2026-12-23) — res.error_kind(언더스코어)를
//      읽어야 하는데 r.errorKind(언더스코어 없음)를 읽어 timeout/network/http/code가 전부
//      'stale_no_error_kind'로 뭉개지던 버그.
{
  check('6a. error_kind 있음(stale) -> 그 값 그대로',
    n.weatherErrorKind({ error_kind: 'timeout' }, true) === 'timeout');
  check('6b. error_kind 있음(critical_missing) -> 그 값 그대로',
    n.weatherErrorKind({ error_kind: 'network' }, false) === 'network');
  check('6c. error_kind 없음 + stale=true -> stale_no_error_kind',
    n.weatherErrorKind({}, true) === 'stale_no_error_kind');
  check('6d. error_kind 없음 + stale=false -> critical_missing_no_error',
    n.weatherErrorKind({}, false) === 'critical_missing_no_error');
  check('6e. res 자체가 null/undefined여도 안전(stale)',
    n.weatherErrorKind(null, true) === 'stale_no_error_kind');
  check('6f. (회귀) errorKind(언더스코어 없음)만 있는 옛 모양은 더 이상 쓰지 않음 — error_kind 없으면 무시',
    n.weatherErrorKind({ errorKind: 'http' }, true) === 'stale_no_error_kind');
}

// ---- 7) weatherErrorCode — error_kind==='network'일 때 세부 오류 코드(ECONNRESET 등)를
//      weather_retry_details에 같이 남기기 위한 분류 함수(2026-12-24 추가, 15/57회 실패 중
//      14건이 구간 첫 실행에 몰린 원인을 세부 코드 수준에서 구분하려는 목적).
{
  check('7a. error_code 있으면 그 값 그대로', n.weatherErrorCode({ error_code: 'ECONNRESET' }) === 'ECONNRESET');
  check('7b. error_code 없으면 null', n.weatherErrorCode({ error_kind: 'timeout' }) === null);
  check('7c. res 자체가 null/undefined여도 안전', n.weatherErrorCode(null) === null && n.weatherErrorCode(undefined) === null);
}

// ---- 8) shouldSendWeatherFailureAlert — '기상청 조회 실패' 발송 기준을 "연속 실패 60분
//      이상"으로 바꾼 것(2026-12-24). 기존 '실행 공백'(2시간, checkWeatherOutageAlert)과는
//      완전히 별개 함수.
{
  const nowMs = Date.UTC(2026, 11, 24, 10, 0); // 2026-12-24 10:00(KST 숫자를 그대로 쓰는 전역 관례)
  function logWithLastSuccessMinutesAgo(minutesAgo) {
    const lastMs = nowMs - minutesAgo * 60000;
    const d = new Date(lastMs);
    const pad2 = x => String(x).padStart(2, '0');
    const executedAt = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    return [{ executed_at: executedAt, is_manual: false, level_name: '정상' }];
  }
  check('8a. 마지막 성공이 20분 전(60분 미만) -> 보내지 않음',
    n.shouldSendWeatherFailureAlert(logWithLastSuccessMinutesAgo(20), nowMs) === false);
  check('8b. 마지막 성공이 정확히 60분 전 -> 보냄(경계 포함)',
    n.shouldSendWeatherFailureAlert(logWithLastSuccessMinutesAgo(60), nowMs) === true);
  check('8c. 마지막 성공이 90분 전(60분 이상) -> 보냄',
    n.shouldSendWeatherFailureAlert(logWithLastSuccessMinutesAgo(90), nowMs) === true);
  check('8d. 성공 기록이 아예 없음(비교 불가) -> 안전하게 바로 보냄',
    n.shouldSendWeatherFailureAlert([], nowMs) === true);
  check('8e. 성공 기록이 아예 없음(null) -> 안전하게 바로 보냄',
    n.shouldSendWeatherFailureAlert(null, nowMs) === true);
  check('8f. 수동(is_manual) 실행만 있으면 자동 실행 성공 기록 없음으로 취급 -> 바로 보냄',
    n.shouldSendWeatherFailureAlert([{ executed_at: '2026-12-24 09:55', is_manual: true, level_name: '정상' }], nowMs) === true);
}

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
