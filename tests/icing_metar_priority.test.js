/* ===================================================
   [METAR 수집 우선순위 분리] judge 모드의 참고자료 수집 중 obs-cache(공항 METAR)만
   grid9576·그림자 METAR와 분리해, 네트워크 문제가 있었던 실행이라도 시간 예산이 허락하면
   항상 시도하도록 한 변경을 검증한다. 실제 네트워크 호출 없이 순수 결정 함수
   (shouldAttemptMetarCollection·shouldAttemptLowPriorityReferenceData)만 단위 테스트한다
   — main()은 이 두 함수의 반환값을 그대로 따른다(코드 리뷰로 확인, scripts/icing-notify.js의
   maybeCollectReferenceData 참고).
   실행: node tests/icing_metar_priority.test.js
   =================================================== */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const mod = require(path.join(ROOT, 'scripts', 'icing-notify.js'));
const {
  shouldAttemptMetarCollection, shouldAttemptLowPriorityReferenceData,
  METAR_MIN_BUDGET_MS, REFERENCE_DATA_MIN_BUDGET_MS,
} = mod;

let allPass = true;
function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) allPass = false;
  console.log(`${ok ? 'OK' : 'FAIL'}: ${name}${detail ? ` -> ${detail}` : ''}`);
}

check('0. METAR_MIN_BUDGET_MS(90초) < REFERENCE_DATA_MIN_BUDGET_MS(2분) — METAR가 더 관대한 기준',
  METAR_MIN_BUDGET_MS === 90 * 1000 && REFERENCE_DATA_MIN_BUDGET_MS === 2 * 60 * 1000 && METAR_MIN_BUDGET_MS < REFERENCE_DATA_MIN_BUDGET_MS);

// ---- [1] METAR 수집: 네트워크 문제 여부와 무관, 시간 예산만 본다(핵심 변경) ----
check('1a. 네트워크 문제 있어도 예산 충분(5분)하면 METAR 시도 O',
  shouldAttemptMetarCollection(5 * 60 * 1000) === true);
check('1b. 예산이 METAR 기준(90초) 미만이면 METAR도 생략',
  shouldAttemptMetarCollection(60 * 1000) === false);
check('1c. 예산이 정확히 METAR 기준(90초)이면 시도 O(경계값, 이상)',
  shouldAttemptMetarCollection(90 * 1000) === true);
check('1d. 예산이 METAR 기준보다 1ms 적으면 생략(경계값)',
  shouldAttemptMetarCollection(90 * 1000 - 1) === false);
check('1e. 예산이 저우선 기준(2분)보다는 적지만 METAR 기준(90초)보다는 많으면 METAR만 시도 O',
  shouldAttemptMetarCollection(100 * 1000) === true);

// ---- [2] 저우선 참고자료(grid9576·그림자 METAR): 기존처럼 네트워크 문제 또는 예산 부족이면 생략 ----
check('2a. 네트워크 문제 있으면 예산과 무관하게 생략',
  shouldAttemptLowPriorityReferenceData(true, 10 * 60 * 1000) === false);
check('2b. 네트워크 문제 없고 예산 충분(5분)하면 시도 O',
  shouldAttemptLowPriorityReferenceData(false, 5 * 60 * 1000) === true);
check('2c. 네트워크 문제 없어도 예산(2분) 미만이면 생략',
  shouldAttemptLowPriorityReferenceData(false, 100 * 1000) === false);
check('2d. 예산이 정확히 기준(2분)이면 시도 O(경계값)',
  shouldAttemptLowPriorityReferenceData(false, 2 * 60 * 1000) === true);

// ---- [3] 핵심 시나리오: 네트워크 문제 있고 예산 100초(METAR는 되지만 저우선은 안 되는 구간) ----
{
  const remaining = 100 * 1000; // METAR_MIN_BUDGET_MS(90초) < 100초 < REFERENCE_DATA_MIN_BUDGET_MS(120초)
  const metarOk = shouldAttemptMetarCollection(remaining);
  const lowPriorityOk = shouldAttemptLowPriorityReferenceData(true, remaining);
  check('3. 네트워크 문제+예산 100초: METAR는 시도, grid9576/shadowMetar는 생략(기존 버그 수정 확인)',
    metarOk === true && lowPriorityOk === false, `metarOk=${metarOk} lowPriorityOk=${lowPriorityOk}`);
}

// ---- [4] 회귀: 네트워크 문제 없고 예산도 충분하면(정상 상황) 둘 다 시도 — 기존 동작과 동일 ----
{
  const remaining = 10 * 60 * 1000;
  const metarOk = shouldAttemptMetarCollection(remaining);
  const lowPriorityOk = shouldAttemptLowPriorityReferenceData(false, remaining);
  check('4. 정상 상황(네트워크 문제 없음, 예산 충분) -> METAR·저우선 모두 시도(회귀 없음)',
    metarOk === true && lowPriorityOk === true);
}

console.log('');
console.log(allPass ? '합계: 전부 PASS' : '합계: 실패 있음');
process.exitCode = allPass ? 0 : 1;
