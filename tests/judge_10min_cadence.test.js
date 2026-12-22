/* ===================================================
   [10분 간격 전환, 2026-12-22] Apps Script 트리거 30분 → 10분 대응:
   ① 같은 30분 구간에 성공 판정이 없으면 실행(실패 구간은 다음 10분 신호가 자동 재시도)
   ② 성공 판정이 있어도 그 뒤 새 단기예보(02·05·08·11·14·17·20·23시+15분)가 공개됐으면 실행
   ③ appendFetchFailureLog가 같은 구간 반복 실패를 1건으로 병합(이상 알림 과다 발송 방지)
   실행: node tests/judge_10min_cadence.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const n = require(path.join(ROOT, 'scripts', 'icing-notify.js'));
const {
  shouldSkipDuplicateJudge, findLatestSuccessInWindow, latestPublishedForecastBaseTime,
  hasNewerForecastPublished, appendFetchFailureLog, loadIcingModule,
  WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD,
} = n;

const icing = loadIcingModule('dummy-key-for-test');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

function kstEpoch(y, mo, d, h, mi) {
  return Date.UTC(y, mo - 1, d, h, mi || 0);
}

function entry(executedAt, overrides) {
  return Object.assign({
    executed_at: executedAt, is_manual: false, target: '2026-12-18',
    level: 1, level_name: '정상', sent: false,
    forecast_base_date: '20261217', forecast_base_time: '1400',
  }, overrides || {});
}

// ---- 1. 구간 미성공(이번 구간엔 실패 기록만 있음) -> 실행(skip=false, rerun=false) ----
{
  const log = [
    entry('2026-12-17 14:00', { level: null, level_name: '조회 실패' }),
  ];
  const nowMs = kstEpoch(2026, 12, 17, 14, 10);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:10', nowMs, icing, true);
  check('1. 구간 미성공(실패만 있음) -> 실행', d.skip === false && d.rerun === false, JSON.stringify(d));
}

// ---- 1b. 이번 구간 자체에 기록이 전혀 없음(하루 첫 실행 등) -> 실행 ----
{
  const nowMs = kstEpoch(2026, 12, 17, 14, 10);
  const d = shouldSkipDuplicateJudge([], '2026-12-17 14:10', nowMs, icing, true);
  check('1b. 구간에 기록 자체가 없음 -> 실행', d.skip === false && d.rerun === false, JSON.stringify(d));
}

// ---- 2. 성공 + 새 발표 없음 -> 건너뜀 ----
//     같은 구간(14:00~14:29) 14:06에 성공 판정이 이미 1400 발표를 씀(실제 조회 5분 버퍼로
//     14:06부터 1400 수신 가능). 지금 14:20(totalMin 860, 15분 버퍼 기준 최신도 1400)도
//     여전히 1400이 최신 공개분(다음 발표 1700은 멀었음) -> 새 발표 없음 -> 건너뜀.
{
  const log = [entry('2026-12-17 14:06', { forecast_base_date: '20261217', forecast_base_time: '1400' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 20);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:20', nowMs, icing, true);
  check('2. 성공 + 새 발표 없음 -> 건너뜀', d.skip === true, JSON.stringify(d));
}

// ---- 3. 성공 + 새 발표 공개(15분 경과) -> 실행(재판정) ----
//     같은 구간 14:02에 성공 판정이 1100 발표를 씀(그때는 아직 1400이 안 나왔던 상황 —
//     실제 조회 5분 버퍼로도 14:02엔 1100뿐). 지금 14:16(totalMin 856, 15분 버퍼 경과) ->
//     1400이 새로 공개됨 -> 재판정.
{
  const log = [entry('2026-12-17 14:02', { forecast_base_date: '20261217', forecast_base_time: '1100' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 16);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:16', nowMs, icing, true);
  check('3. 성공 + 새 발표 공개(15분 경과) -> 실행(재판정)', d.skip === false && d.rerun === true,
    JSON.stringify(d));
  check('3b. latestBase가 새로 공개된 1400을 가리킴', d.latestBase && d.latestBase.base_time === '1400',
    JSON.stringify(d.latestBase));
}

// ---- 4. 발표 후 15분 이전 -> 건너뜀(아직 "공개됐다"고 보지 않음) ----
//     같은 구간 14:07에 성공 판정이 이미 1400을 씀(실제 조회는 5분 버퍼라 14:05부터
//     1400을 받을 수 있음). 지금 14:10(여기 판단용 15분 버퍼 기준으로는 아직 1400이
//     "공개"로 간주되지 않아 latest는 여전히 1100) -> prevKey(1400) > latestKey(1100)
//     이므로 "새 발표 없음" -> 건너뜀(이미 더 최신 자료를 쓴 판정을 보수적 추정 때문에
//     불필요하게 또 돌리지 않음).
{
  const log = [entry('2026-12-17 14:07', { forecast_base_date: '20261217', forecast_base_time: '1400' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 10);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:10', nowMs, icing, true);
  check('4. 발표 후 15분 이전 -> 건너뜀', d.skip === true, JSON.stringify(d));
}

// ---- 5. 경계값: 발표+15분 정각(14:15) -> 공개됨(실행) ----
{
  const log = [entry('2026-12-17 14:02', { forecast_base_date: '20261217', forecast_base_time: '1100' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 15);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:15', nowMs, icing, true);
  check('5. 경계값 14:15(발표+15분 정각) -> 실행(재판정)', d.skip === false && d.rerun === true, JSON.stringify(d));
}

// ---- 5b. 경계값: 발표+14분(14:14) -> 아직 미공개 ----
{
  const log = [entry('2026-12-17 14:02', { forecast_base_date: '20261217', forecast_base_time: '1100' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 14);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:14', nowMs, icing, true);
  check('5b. 경계값 14:14(발표+14분) -> 건너뜀', d.skip === true, JSON.stringify(d));
}

// ---- 6. 수동 실행은 main()에서 이 함수 자체를 호출하지 않음(항상 실행) — 호출 가드를 직접 재현 ----
{
  const isManual = true;
  const log = [entry('2026-12-17 14:06', { forecast_base_date: '20261217', forecast_base_time: '1400' })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 20); // 2번과 동일 조건(일반 실행이면 건너뜀)
  // main()의 실제 분기: if (!isManual) { const decision = shouldSkipDuplicateJudge(...); ... }
  const wouldSkip = !isManual && shouldSkipDuplicateJudge(log, '2026-12-17 14:20', nowMs, icing, true).skip;
  check('6. 수동 실행 -> 판단 함수 자체를 거치지 않고 항상 실행', wouldSkip === false, `wouldSkip=${wouldSkip}`);
}

// ---- 7. 과거 기록(forecast_base_date/time 없음)에는 안전하게 "새 발표 없음" -> 건너뜀(과도한 재실행 방지) ----
{
  const log = [entry('2026-12-17 14:06', { forecast_base_date: null, forecast_base_time: null })];
  const nowMs = kstEpoch(2026, 12, 17, 14, 20);
  const d = shouldSkipDuplicateJudge(log, '2026-12-17 14:20', nowMs, icing, true);
  check('7. 구조화 필드 없는 과거 기록 -> 안전하게 건너뜀', d.skip === true, JSON.stringify(d));
}

// ---- 8. findLatestSuccessInWindow: 같은 구간 여러 건 중 가장 나중 것(배열 뒤쪽) 사용 ----
{
  const log = [
    entry('2026-12-17 14:02', { forecast_base_date: '20261217', forecast_base_time: '1100' }),
    entry('2026-12-17 14:11', { forecast_base_date: '20261217', forecast_base_time: '1100' }),
  ];
  const best = findLatestSuccessInWindow(log, '2026-12-17 14:20', true);
  check('8. 같은 구간 여러 성공 중 가장 나중 것 선택', best && best.executed_at === '2026-12-17 14:11',
    JSON.stringify(best));
}

// ---- 9. hasNewerForecastPublished: prevEntry 자체가 null -> false(안전하게 건너뜀 쪽) ----
{
  check('9. prevEntry=null -> false', hasNewerForecastPublished(null, kstEpoch(2026, 12, 17, 14, 20), icing) === false);
}

// ==================== appendFetchFailureLog 병합(③) ====================
function withCapturedFile(fn) {
  const origWrite = fs.writeFileSync;
  const origMkdir = fs.mkdirSync;
  const origRead = fs.readFileSync;
  let captured = null;
  let store = '[]';
  fs.mkdirSync = () => {};
  fs.readFileSync = () => store;
  fs.writeFileSync = (file, content) => { store = content; captured = JSON.parse(content); };
  try {
    fn();
  } finally {
    fs.writeFileSync = origWrite;
    fs.mkdirSync = origMkdir;
    fs.readFileSync = origRead;
  }
  return captured;
}

// ---- 10. 같은 30분 구간 안에서 반복 실패 -> 1건으로 병합(재시도 횟수 누적) ----
{
  const log = withCapturedFile(() => {
    appendFetchFailureLog('2026-12-18', '조회 실패: 최초', '2026-12-17 14:02', true);
    appendFetchFailureLog('2026-12-18', '조회 실패: 2번째', '2026-12-17 14:12', true);
    appendFetchFailureLog('2026-12-18', '조회 실패: 3번째', '2026-12-17 14:22', true);
  });
  check('10a. 같은 구간 3회 실패 -> 기록은 1건으로 병합', log.length === 1, `length=${log.length}`);
  check('10b. 병합된 기록의 executed_at은 가장 최근 시도', log[0].executed_at === '2026-12-17 14:22', JSON.stringify(log[0]));
  check('10c. 병합된 기록의 reason은 가장 최근 사유', log[0].reason === '조회 실패: 3번째', log[0].reason);
  check('10d. retry_count_this_window=3으로 누적', log[0].retry_count_this_window === 3, `count=${log[0].retry_count_this_window}`);
}

// ---- 11. 다음 30분 구간으로 넘어가면 새 항목(병합 안 됨) ----
{
  const log = withCapturedFile(() => {
    appendFetchFailureLog('2026-12-18', '조회 실패: A', '2026-12-17 14:02', true);
    appendFetchFailureLog('2026-12-18', '조회 실패: B', '2026-12-17 14:32', true); // 다음 구간(:30~:59)
  });
  check('11. 구간이 바뀌면 새 항목 추가(병합 안 됨)', log.length === 2, `length=${log.length}`);
}

// ---- 12. 성공 판정이 실패 기록 사이에 끼면 병합 체인이 끊김(마지막 항목이 성공이므로 push) ----
{
  const log = withCapturedFile(() => {
    appendFetchFailureLog('2026-12-18', '조회 실패: A', '2026-12-17 14:02', true);
  });
  log.push({ executed_at: '2026-12-17 14:08', is_manual: false, level: 1, level_name: '정상' });
  // 그 다음 실패가 들어오면(성공 뒤의 새 실패) 마지막 항목이 '조회 실패'가 아니므로 새로 push돼야 함
  const origWrite = fs.writeFileSync, origMkdir = fs.mkdirSync, origRead = fs.readFileSync;
  let store = JSON.stringify(log);
  fs.mkdirSync = () => {};
  fs.readFileSync = () => store;
  fs.writeFileSync = (file, content) => { store = content; };
  try {
    appendFetchFailureLog('2026-12-18', '조회 실패: C', '2026-12-17 14:20', true);
  } finally {
    fs.writeFileSync = origWrite; fs.mkdirSync = origMkdir; fs.readFileSync = origRead;
  }
  const finalLog = JSON.parse(store);
  check('12. 성공 판정 뒤의 새 실패는 별도 항목으로 추가', finalLog.length === 3, `length=${finalLog.length}`);
}

// ---- 13. 회귀 안전장치: 병합으로 "기록 1건=구간 1개"가 유지되므로 임계값(4)은 그대로 2시간 의미 ----
check('13. WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD는 그대로 4(병합 덕분에 재조정 불필요)',
  WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD === 4, `threshold=${WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD}`);

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
