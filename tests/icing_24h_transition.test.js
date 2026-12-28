/* ===================================================
   [24시간 감시 전환 준비 -> 2026-12-16 운영 전환 완료] isInMonitorWindow·alreadyRanThisHour·
   detectExecutionGap은 monitor24hEnabled/halfHourGranularity 인자로 true/false 양쪽을 각각
   직접 넘겨 검증한다(실제 플래그 값과 무관하게 두 분기 모두 회귀 없이 계속 통과해야 함).
   MONITOR_24H_ENABLED 자체는 2026-12-16 운영 전환으로 true가 됐다(Apps Script 트리거가
   30분마다·전 시간대 mode=judge로 바뀌어야 실제 효과가 나며, 바뀌기 전까지는 05~15시가
   여전히 mode=collect로 호출돼 무해하게 대기한다).
   실행: node tests/icing_24h_transition.test.js
   =================================================== */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const mod = require(path.join(ROOT, 'scripts', 'icing-notify.js'));
const {
  isInMonitorWindow, alreadyRanThisHour, detectExecutionGap, MONITOR_24H_ENABLED,
  decideAlertKind, loadIcingModule, loadFixtureRes,
} = mod;

const icing = loadIcingModule('dummy-key-for-test');

let allPass = true;
function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) allPass = false;
  console.log(`${ok ? 'OK' : 'FAIL'}: ${name}${detail ? ` -> ${detail}` : ''}`);
}

check('0. 실제 운영 플래그 MONITOR_24H_ENABLED는 true(2026-12-16 운영 전환 완료)', MONITOR_24H_ENABLED === true);

// ---- [1] isInMonitorWindow: false면 기존 16~04시 그대로, true면 0~23시 전체 열림(11~16시 포함) ----
{
  const falseExpected = [];
  const trueAllOpen = [];
  for (let h = 0; h < 24; h++) {
    const oldWindow = h >= 16 || h < 5; // 기존(변경 전) 16~04시 공식 그대로 재현
    if (isInMonitorWindow(false, h) !== oldWindow) falseExpected.push(h);
    if (isInMonitorWindow(true, h) !== true) trueAllOpen.push(h);
  }
  check('1a. monitor24hEnabled=false -> 기존 16~04시 공식과 100% 동일(회귀 없음)', falseExpected.length === 0, `어긋난 시각=${falseExpected}`);
  check('1b. monitor24hEnabled=true -> 0~23시 전체 열림(11~16시 포함, 버그 수정 확인)', trueAllOpen.length === 0, `안 열린 시각=${trueAllOpen}`);
  // 수정 전 버그 직접 재현: 11~15시가 닫혀 있던 공식과 비교
  const oldBuggyFormula = (h) => (h >= 16 || h < 11);
  const wasClosedBefore = [11, 12, 13, 14, 15].filter(h => !oldBuggyFormula(h));
  check('1c. 수정 전 공식은 11~15시가 닫혀 있었음(버그 재현 확인용)', wasClosedBefore.length === 5, `${wasClosedBefore}`);
}

// ---- [2] alreadyRanThisHour: false(기본)는 기존 1시간 단위, true는 30분 구간 단위 ----
{
  const log = [
    { is_manual: false, level: 2, executed_at: '2026-12-16 14:10' },
  ];
  // 기존(1시간 단위) 동작 — halfHourGranularity 생략/false
  check('2a. 같은 시(14:xx) 내 다른 분(14:40) -> 1시간 단위로는 중복 처리', alreadyRanThisHour(log, '2026-12-16 14:40') === true);
  check('2b. 다른 시(15:10) -> 1시간 단위로는 비중복', alreadyRanThisHour(log, '2026-12-16 15:10') === false);
  check('2c. halfHourGranularity 생략 시 기존과 동일(명시 false와 같음)', alreadyRanThisHour(log, '2026-12-16 14:40') === alreadyRanThisHour(log, '2026-12-16 14:40', false));

  // 30분 단위(halfHourGranularity:true) — 14:10 기록 후 14:40(다음 30분 구간)은 "새 실행"이어야 함
  check('2d. 30분 단위: 같은 구간(14:00~29) 내 14:25 -> 중복', alreadyRanThisHour(log, '2026-12-16 14:25', true) === true);
  check('2e. 30분 단위: 다음 구간(14:30~59) 14:40 -> 비중복(수정 목적대로 새 실행 허용)', alreadyRanThisHour(log, '2026-12-16 14:40', true) === false);
  check('2f. 30분 단위: 경계값 14:30 정각 -> 비중복', alreadyRanThisHour(log, '2026-12-16 14:30', true) === false);
  check('2g. 30분 단위: 경계값 14:29 -> 중복', alreadyRanThisHour(log, '2026-12-16 14:29', true) === true);
}

// ---- [2b] 11~16시 구간 실행 시뮬레이션: 30분 간격으로 연달아 들어오는 실행 기록이
//      alreadyRanThisHour(true)로 정확히 분리되는지(11:00,11:30,12:00,...,15:30 총 10회) ----
{
  const slots = [];
  for (let h = 11; h <= 15; h++) slots.push(`${String(h).padStart(2, '0')}:00`, `${String(h).padStart(2, '0')}:30`);
  const log = [];
  let dupCount = 0;
  slots.forEach(hm => {
    const nowDisplay = `2026-12-16 ${hm}`;
    if (alreadyRanThisHour(log, nowDisplay, true)) { dupCount++; return; }
    log.push({ is_manual: false, level: 1, executed_at: nowDisplay });
  });
  check('2h. 11~16시 30분 간격 10회 실행 시뮬레이션 -> 전부 비중복(10건 기록)', dupCount === 0 && log.length === 10, `dup=${dupCount}, logged=${log.length}`);
}

// ---- [3] detectExecutionGap: false(기존)는 16~04시 안에서만, true는 시간대 제한 없이 2시간 기준 ----
{
  const kstMs = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi); // executed_at과 같은 KST 벽시계 규칙(icingKstMs와 동일 패턴)
  // 3a. false 모드 회귀 — 기존처럼 16~04시 밖(예: 10시)이면 공백 감지 안 함
  {
    const log = [{ is_manual: false, executed_at: '2026-12-16 02:00' }];
    const now = kstMs(2026, 12, 16, 10, 0); // 05~15시, inWindow 아님
    const r = detectExecutionGap(log, now, 10, false);
    check('3a. false 모드: 16~04시 밖이면 공백 감지 안 함(회귀 없음)', r === null);
  }
  // 3b. false 모드 회귀 — 16~04시 안에서 2시간 넘는 공백은 그대로 감지
  {
    const log = [{ is_manual: false, executed_at: '2026-12-16 17:00' }];
    const now = kstMs(2026, 12, 16, 20, 0); // 3시간 공백
    const r = detectExecutionGap(log, now, 20, false);
    check('3b. false 모드: 16~04시 안 3시간 공백 -> 감지(회귀 없음)', typeof r === 'string' && r.includes('3.0시간'), r);
  }
  // 3c. true 모드 — 05~15시(기존엔 창 밖이라 감지 안 됐을 시간대)에서도 2시간 넘는 공백 감지
  {
    const log = [{ is_manual: false, executed_at: '2026-12-16 11:00' }];
    const now = kstMs(2026, 12, 16, 13, 30); // 2.5시간 공백, kstHour=13(기존 창 밖)
    const r = detectExecutionGap(log, now, 13, true);
    check('3c. true 모드: 11~16시 구간(기존 창 밖)에서도 2.5시간 공백 감지', typeof r === 'string' && r.includes('2.5시간'), r);
  }
  // 3d. true 모드 — 30분 정상 간격이면 공백 아님
  {
    const log = [{ is_manual: false, executed_at: '2026-12-16 13:30' }];
    const now = kstMs(2026, 12, 16, 14, 0); // 30분 간격, 정상
    const r = detectExecutionGap(log, now, 14, true);
    check('3d. true 모드: 정상 30분 간격 -> 공백 아님', r === null);
  }
  // 3e. true 모드 — 과거 "04시->16시 정상 공백" 특례는 더 이상 쓰이지 않음(시간대 제한 자체가 없으므로
  //     같은 공백이면 true 모드에서는 그냥 그대로 긴 공백으로 잡힌다 — 24시간 상시 운영이라 당연함)
  {
    const log = [{ is_manual: false, executed_at: '2026-12-16 04:30' }];
    const now = kstMs(2026, 12, 16, 16, 30); // 12시간 공백
    const r = detectExecutionGap(log, now, 16, true);
    check('3e. true 모드: 04:30->16:30 같은 공백도(24시간 상시라 예외 없음) 감지됨', typeof r === 'string' && r.includes('12.0시간'), r);
  }
}

// ---- [4] cleanup 중복 발송 방지: 30분 2회 실행(21:00, 21:30) 모두 kstHour===21을 만족해도
//      두 번째 호출은 alertKindSentForTarget('cleanup')에 막혀 중복 발송되지 않아야 한다 ----
{
  const res = loadFixtureRes(icing, '2025-01-06'); // 위험(level=3) fixture
  res.level = 2; res.level_name = '주의'; // 정리 시점엔 내려간 상태를 시뮬레이션
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLogBefore = [{ target: targetIso, sent: true, is_manual: false, level: 3, alert_kind: 'initial' }];
  const kind1 = decideAlertKind({
    res, seasonLog: seasonLogBefore, targetIso, kstHour: 21, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4a. 21:00 실행(첫 번째) -> cleanup 발송', kind1 === 'cleanup', `kind=${kind1}`);

  const seasonLogAfter = seasonLogBefore.concat([
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'cleanup' },
  ]);
  const kind2 = decideAlertKind({
    res, seasonLog: seasonLogAfter, targetIso, kstHour: 21, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4b. 21:30 실행(두 번째, 같은 시 21) -> cleanup 이미 보냈으므로 재발송 안 함(수정 확인)', kind2 === null, `kind=${kind2}`);

  // 회귀: monitor24hEnabled=false(매시간 1회)에서도 동작은 그대로(첫 호출만 cleanup)
  const kind3 = decideAlertKind({
    res, seasonLog: seasonLogBefore, targetIso, kstHour: 21, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: false, snowHit: { trigger: false },
  });
  check('4c. 회귀: monitor24hEnabled=false에서도 cleanup 동작 그대로', kind3 === 'cleanup', `kind=${kind3}`);
}

// ---- [4d] [알림 줄이기, 2026-12-28] 21시 재판정 — 단계가 그대로(res.level===maxAlerted)면
//      보낼 내용이 없으므로 cleanup을 보내지 않는다(기록만 남김, kind=null)
{
  const res = loadFixtureRes(icing, '2025-01-06');
  res.level = 2; res.level_name = '주의'; // maxAlerted와 동일 — 변화 없음
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 21, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4d. 21시, 단계 그대로(주의=주의) -> cleanup 보내지 않음(kind=null)', kind === null, `kind=${kind}`);
}

// ---- [4e] [알림 줄이기 보완, 2026-12-28] 하향·해제 뒤 재상향(re_escalate) ----
// 시나리오: 주의(initial) -> 21시 해제(cleanup, level 0) -> 02시 다시 주의(1회 재알림) ->
//           정상(변화 없음, 발송 없음) -> 다시 주의(추가 발송 없음, 같은 날 1회 캡)
{
  const res = loadFixtureRes(icing, '2025-01-06');
  const targetIso = icing.icingTargetIso(res.target);

  // 21시: 해제(cleanup, level 0)까지 보낸 상태로 세팅(그 전에 주의로 initial이 있었다고 가정)
  const resClear = loadFixtureRes(icing, '2025-01-06');
  resClear.level = 0; resClear.level_name = '정상';
  const seasonAfterCleanup = [
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 0, alert_kind: 'cleanup' },
  ];

  // 02시: 다시 '주의' -> re_escalate 1회
  const res2 = loadFixtureRes(icing, '2025-01-06');
  res2.level = 2; res2.level_name = '주의';
  const kindReEscalate = decideAlertKind({
    res: res2, seasonLog: seasonAfterCleanup, targetIso, kstHour: 2, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4e-2. 해제 뒤 다시 주의 -> re_escalate 1회 발송', kindReEscalate === 're_escalate', `kind=${kindReEscalate}`);

  const seasonAfterReEscalate = seasonAfterCleanup.concat([
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 're_escalate' },
  ]);

  // 정상으로 다시 떨어짐 -> (아침 창·21시 어디에도 안 걸리는 15시) 자동 발송 없음
  const res3 = loadFixtureRes(icing, '2025-01-06');
  res3.level = 0; res3.level_name = '정상';
  const kindBackToCalm = decideAlertKind({
    res: res3, seasonLog: seasonAfterReEscalate, targetIso, kstHour: 15, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4e-3. 재상향 뒤 다시 정상(아침 창·21시 아님) -> 발송 없음', kindBackToCalm === null, `kind=${kindBackToCalm}`);

  // 다시 주의 -> 이미 그날 re_escalate를 보냈으므로 추가 발송 없음
  const res4 = loadFixtureRes(icing, '2025-01-06');
  res4.level = 2; res4.level_name = '주의';
  const kindNoMore = decideAlertKind({
    res: res4, seasonLog: seasonAfterReEscalate, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4e-4. 같은 대상일, 두 번째 재상향 -> 추가 발송 없음(1회 캡)', kindNoMore === null, `kind=${kindNoMore}`);

  // 회귀: 역대 최고보다 "더 높이" 올라가는 경우는 기존 escalate로 그대로 처리(겹치지 않음)
  const res5 = loadFixtureRes(icing, '2025-01-06');
  res5.level = 3; res5.level_name = '위험';
  const kindHigherThanEver = decideAlertKind({
    res: res5, seasonLog: seasonAfterCleanup, targetIso, kstHour: 3, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4e-5. 회귀: 역대 최고(2)보다 높은 위험(3)은 기존 escalate로 처리(re_escalate 아님)', kindHigherThanEver === 'escalate', `kind=${kindHigherThanEver}`);
}

// ---- [4f] [알림 줄이기 보완 2차, 2026-12-28] 위험(3) -> 하향(cleanup, 주의=2) -> 다시 위험(3)도
//      재상향 1회 발송한다(기존엔 currentLevel<2만 봐서 "<2가 아닌" 이 경우가 안 나갔던 버그)
{
  const res = loadFixtureRes(icing, '2025-01-06');
  const targetIso = icing.icingTargetIso(res.target);

  // 위험(initial, level3) -> 21시 하향(cleanup, level2) 상태로 세팅
  const seasonAfterDowngrade = [
    { target: targetIso, sent: true, is_manual: false, level: 3, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'cleanup' },
  ];

  // 02시: 다시 위험(3) -> re_escalate 1회(새벽, 09시 이전이라 억제 안 됨)
  const res2 = loadFixtureRes(icing, '2025-01-06');
  res2.level = 3; res2.level_name = '위험';
  const kindReEscalateDanger = decideAlertKind({
    res: res2, seasonLog: seasonAfterDowngrade, targetIso, kstHour: 2, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4f-1. 위험->하향(주의)->다시 위험 -> re_escalate 1회 발송', kindReEscalateDanger === 're_escalate', `kind=${kindReEscalateDanger}`);

  // ---- [4g] 09시 이후에는 re_escalate도 지난 아침 경보로 보고 억제(저녁결빙 제외) ----
  const res3 = loadFixtureRes(icing, '2025-01-06');
  res3.level = 3; res3.level_name = '위험'; res3.types = ['재결빙'];
  const kindSuppressedReEscalate = decideAlertKind({
    res: res3, seasonLog: seasonAfterDowngrade, targetIso, kstHour: 11, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: targetIso,
  });
  check('4g-1. 09시 이후 re_escalate 대상 -> suppressed_after_morning으로 억제', kindSuppressedReEscalate === 'suppressed_after_morning', `kind=${kindSuppressedReEscalate}`);

  // 저녁결빙이 섞여 있으면 09시 이후라도 억제하지 않고 정상 발송(기존 규칙 그대로)
  const res4 = loadFixtureRes(icing, '2025-01-06');
  res4.level = 3; res4.level_name = '위험'; res4.types = ['저녁결빙'];
  const kindEveningNotSuppressed = decideAlertKind({
    res: res4, seasonLog: seasonAfterDowngrade, targetIso, kstHour: 11, maxAlerted: 3, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: targetIso,
  });
  check('4g-2. 09시 이후라도 저녁결빙 섞이면 re_escalate 그대로 발송(억제 안 됨)', kindEveningNotSuppressed === 're_escalate', `kind=${kindEveningNotSuppressed}`);
}

console.log(`\n합계: ${allPass ? '전부 PASS' : '일부 FAIL'}`);
process.exit(allPass ? 0 : 1);
