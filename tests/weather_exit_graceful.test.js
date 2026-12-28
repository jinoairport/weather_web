/* GitHub 실패 메일 정리(2026-12-17) — 기상청 일시 장애는 fail()(실패 메일)로 끝내지
   않고 정상 종료(exit 0)해야 한다. main()은 실제 env·네트워크에 의존해 직접 호출하기
   어려우므로, 두 실패 경로(즉시 예외 / 재조회 소진)의 소스 블록을 구조적으로 검사해
   - appendFetchFailureLog·sendAnomalyAlert·collectLiveObsWithFailureCheck 순서가
     그대로 유지되고(판정 기록·이상 알림·METAR 수집은 그대로),
   - 그 블록 안에 fail(가 더는 없고 return으로 정상 종료하는지,
   를 확인한다. 나머지 fail() 호출(시크릿 누락·카카오 토큰 갱신·카카오 발송 실패·
   예기치 못한 예외)은 그대로 남아 있어야 한다(실패 메일 유지 대상). */
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'icing-notify.js'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

function extractBlock(startMarker, endMarker) {
  const s = SRC.indexOf(startMarker);
  if (s < 0) return null;
  const e = SRC.indexOf(endMarker, s);
  if (e < 0) return null;
  return SRC.slice(s, e + endMarker.length);
}

// 코드만 보고 "fail( 호출이 없다"를 판단해야 하므로, 설명용 줄 주석(// ...)은 제외하고 본다
// (이 작업 자체가 "왜 fail()을 안 쓰는지" 설명하는 주석을 남기므로, 주석 속 글자는 무시).
function stripLineComments(block) {
  return block.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
}

// 1) 즉시 예외(icingRunJudge 1차 호출 자체가 throw) 경로
const immediateBlock = extractBlock(
  "res = await icing.icingRunJudge(target, undefined, aiModel, prevEveningGroundTs, recentGroundTs, { metarPastHours });\n  } catch (e) {",
  "console.log('기상청 자료 조회 실패 — 정상 종료(기록·이상 알림 완료)');\n    return;\n  }"
);
check('즉시 예외 블록 추출', !!immediateBlock);
if (immediateBlock) {
  check('즉시 예외: appendFetchFailureLog 호출 유지', immediateBlock.includes('appendFetchFailureLog('));
  check('즉시 예외: sendAnomalyAlert 호출 유지(이상 알림)', immediateBlock.includes("sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '기상청 조회 실패'"));
  check('즉시 예외: collectLiveObsWithFailureCheck 호출 유지(METAR 수집)', immediateBlock.includes('collectLiveObsWithFailureCheck('));
  check('즉시 예외: fail( 호출 없음(정상 종료)', !stripLineComments(immediateBlock).includes('fail('));
  check('즉시 예외: return으로 종료', /return;\s*\n\s*\}\s*$/.test(immediateBlock));
}

// 2) 재조회(최대 3회) 전부 실패한 경로
const retryExhaustedBlock = extractBlock(
  'if (!recovered) {',
  "— 정상 종료(기록·이상 알림 완료)`);\n      return;\n    }"
);
check('재조회 소진 블록 추출', !!retryExhaustedBlock);
if (retryExhaustedBlock) {
  check('재조회 소진: appendFetchFailureLog 호출 유지', retryExhaustedBlock.includes('appendFetchFailureLog('));
  check('재조회 소진: sendAnomalyAlert 호출 유지(이상 알림)', retryExhaustedBlock.includes("sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '기상청 조회 실패'"));
  check('재조회 소진: collectLiveObsWithFailureCheck 호출 유지(METAR 수집)', retryExhaustedBlock.includes('collectLiveObsWithFailureCheck('));
  check('재조회 소진: fail( 호출 없음(정상 종료)', !stripLineComments(retryExhaustedBlock).includes('fail('));
  check('재조회 소진: return으로 종료', /return;\s*\n\s*\}\s*$/.test(retryExhaustedBlock));
  check('재조회 소진: 재조회 횟수가 메시지에 남음', retryExhaustedBlock.includes('재조회 ${weatherRetryAttempts}회 실패'));
}

// 3) 그 외 fail() 호출(실패 메일 유지 대상)은 그대로 남아 있어야 한다
check('시크릿 누락(KMA)은 여전히 fail()', SRC.includes("if (!kmaKey) fail('KMA_SERVICE_KEY 시크릿이 없습니다.');"));
check('시크릿 누락(카카오)은 여전히 fail()', SRC.includes("fail('KAKAO_REST_KEY / KAKAO_CLIENT_SECRET / KAKAO_REFRESH_TOKEN 시크릿을 확인하세요.');"));
check('카카오 재시도 래퍼 전체 실패는 여전히 fail()', SRC.includes('fail(`${label} 실패 — 발송하지 않고 종료합니다.`);'));
check('카카오 토큰 갱신 실패는 여전히 fail()', SRC.includes('fail(`카카오 토큰 갱신 실패: ${e.message}`);'));
// [늦은 해소 알림 보완 3차, 2026-12-28] 내일 판정·오늘 늦은 해소 그룹이 서로 독립적으로
// 발송·기록되도록 바뀌면서, "나에게"·친구 전체 실패도 그룹별로 각자 자기 결과(tomorrowResult·
// todayResolveResult)만 보고 라벨(내일 판정/오늘 늦은 해소)을 붙여 fail()한다(한쪽 실패가
// 다른 쪽 발송 성공 여부를 가리지 않게).
check('카카오 "나에게" 발송 실패(내일 판정)는 여전히 fail()', SRC.includes('fail(`카카오 메시지 전송 실패("나에게", 내일 판정): ${tomorrowResult.meError ? tomorrowResult.meError.message : \'unknown\'}`);'));
check('카카오 "나에게" 발송 실패(오늘 늦은 해소)는 여전히 fail()', SRC.includes('fail(`카카오 메시지 전송 실패("나에게", 오늘 늦은 해소): ${todayResolveResult.meError ? todayResolveResult.meError.message : \'unknown\'}`);'));
check('친구 발송 전체 실패(내일 판정)는 여전히 fail()', SRC.includes('fail(`친구 발송 전체 실패(내일 판정, ${tomorrowResult.friendsSent.failCount}명, 코드 ${codes})`);'));
check('친구 발송 전체 실패(오늘 늦은 해소)는 여전히 fail()', SRC.includes('fail(`친구 발송 전체 실패(오늘 늦은 해소, ${todayResolveResult.friendsSent.failCount}명, 코드 ${codes})`);'));
check('main() 예기치 못한 예외는 여전히 fail()', SRC.includes('main().catch(e => fail(e && e.message ? e.message : String(e)));'));

// 4) 실제 fail( 호출(주석 제외) 개수가 위 7건 + 정의부 1건(함수 선언)으로 정확히 맞아떨어지는지
//    (새 fail() 호출이 몰래 추가되거나 기존 것이 빠지는 회귀를 감지). 파일 전체에서 범용
//    주석 제거는 URL의 "//" 등과 충돌할 수 있어, "왜 fail()을 안 쓰는지" 설명하는 이번
//    작업의 주석 문구 3건만 정확히 빼고 센다(새 주석이 "fail()" 글자를 포함하게 되면
//    이 테스트가 깨져 알아챌 수 있다).
const KNOWN_FAIL_COMMENT_MENTIONS = [
  '이게 실패해도 fail()로 실행 자체는 끝맺는다',
  '기상청 쪽 일시적 장애는 GitHub 저장소 소유자에게 실패 메일이 가는 fail()로 끝내지',
  '재조회까지 모두 실패해도 일시적 기상청 장애는 fail()(실패 메일)로 끝내지 않는다',
];
const totalFailMentions = (SRC.match(/\bfail\(/g) || []).length;
const failCallCount = totalFailMentions - KNOWN_FAIL_COMMENT_MENTIONS.length;
check('주석 속 fail() 언급이 정확히 3건(새 주석 추가 시 알아채기 위함)',
  KNOWN_FAIL_COMMENT_MENTIONS.every(s => SRC.includes(s)));
// [늦은 해소 알림 보완 3차, 2026-12-28] 내일 판정·오늘 늦은 해소의 "나에게"·친구 전체 실패가
// 각자 2건씩(총 4건)으로 나뉘면서 실제 호출이 7 -> 9건으로 늘었다(기존 공유 2건 -> 그룹별 4건,
// 순증가 +2).
check('실제 fail( 호출 횟수가 예상(10 = 함수 선언 1 + 실제 호출 9)과 일치(주석 제외)', failCallCount === 10, `실제=${failCallCount}`);

// 5) ran 출력은 icingRunJudge 호출 이전에 이미 true로 설정돼 있어 — 기상청 실패로 조기 return해도
//    커밋 단계(always() && ran=='true')가 판정 기록·실황 캐시를 그대로 집어간다.
const setRanTrueIdx = SRC.indexOf("setRanOutput('true'); // live_obs.json");
const judgeCallIdx = SRC.indexOf('res = await icing.icingRunJudge(target, undefined, aiModel, prevEveningGroundTs, recentGroundTs, { metarPastHours });');
check('ran=true 설정이 기상청 판정 호출보다 앞선다(조기 return에도 기록 커밋됨)', setRanTrueIdx > 0 && judgeCallIdx > setRanTrueIdx);

console.log(`\n합계: ${pass} 통과, ${fail} 실패`);
process.exit(fail > 0 ? 1 : 0);
