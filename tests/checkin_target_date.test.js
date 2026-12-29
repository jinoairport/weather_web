// [점검 결과 입력 — 대상일 기준 판정단계 저장, 2026-12-29] icing.html의 점검 결과 입력이
// 화면에 떠 있는 판정(currentJudge, 보통 "다음 판정" 대상)이 아니라 사용자가 고른 대상일에
// 실제 발송된 알림의 최고 단계를 저장하는지, 대상일 기본값이 judge()의 target(정오 이후
// 내일로 바뀜)이 아니라 항상 오늘로 고정됐는지 확인한다. jsdom이 없어 실제 DOM까지는
// 재현하지 못한다(다른 checkin_*.test.js와 같은 한계) — 순수 함수(ciMaxAlertedInfo 등)는
// vm으로 추출해 실행하고, 날짜 기본값·리스너는 소스 정적 확인으로 검증한다.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');

let failed = false;
function check(name, cond, detail) {
  console.log((cond ? 'OK' : 'FAIL') + ': ' + name + (detail !== undefined ? ` -> ${detail}` : ''));
  if (!cond) failed = true;
}

function extractFn(name) {
  const re = new RegExp(`(?:async )?function ${name}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`);
  const m = html.match(re);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
}

// ===== 1. 정적 확인: 대상일 기본값이 judge target이 아니라 오늘 KST로 고정 =====
check('1a. ci-date 기본값에 judge target 사용 안 함', !/ci-date"\)\.value\s*=\s*target/.test(html));
check('1b. ci-date 기본값이 icingKstNowMs 기준(항상 오늘)', /ci-date"\)\.value\s*=\s*icingFmtDateTime\(icingKstNowMs\(\)\)\.slice\(0,10\)/.test(html));
check('1c. ci-date change 리스너로 판정단계 표시 갱신', /ci-date"\)\.addEventListener\("change"/.test(html) && html.includes('ciUpdateLevelDisplay'));

// ===== 2. 저장 payload가 currentJudge가 아니라 대상일 기준 조회(ciLevelInfoForDate) 사용 =====
check('2a. 제출 시 ciLevelInfoForDate(date)로 대상일 기준 조회', /const dateInfo\s*=\s*await ciLevelInfoForDate\(date\)/.test(html));
check('2b. 조회 성공 시 dateInfo 기준, 실패 시 fallback(currentJudge) 사용',
  /const level\s*=\s*dateInfo\s*\?\s*dateInfo\.level\s*:\s*fallbackLevel/.test(html) &&
  /const aiOnly\s*=\s*dateInfo\s*\?\s*dateInfo\.aiOnly\s*:\s*fallbackAiOnly/.test(html));

// ===== 3. ciMaxAlertedInfo 순수 함수 실행 검증 — 대상일별로 다른 단계가 나오는지 =====
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(extractFn('ciMaxAlertedInfo'), sandbox);

const TODAY = '2026-12-16';
const YESTERDAY = '2026-12-15';
const log = [
  { target: YESTERDAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial', ai_applied: false },
  { target: TODAY, sent: true, is_manual: false, level: 1, alert_kind: 'initial', ai_applied: false },
  { target: TODAY, sent: true, is_manual: false, level: 3, alert_kind: 'escalate', ai_applied: true },
];
sandbox.log = log;

const todayInfo = vm.runInContext(`ciMaxAlertedInfo(log, ${JSON.stringify(TODAY)})`, sandbox);
check('3a. 전날 날짜를 골라 조회하면 전날 단계로(당일과 다름)',
  JSON.stringify(vm.runInContext(`ciMaxAlertedInfo(log, ${JSON.stringify(YESTERDAY)})`, sandbox)) === JSON.stringify({ level: 2, aiOnly: false }),
  JSON.stringify(vm.runInContext(`ciMaxAlertedInfo(log, ${JSON.stringify(YESTERDAY)})`, sandbox)));
check('3b. 당일 최고 단계(3)와 그 단계의 ai_applied(true)를 가져옴',
  JSON.stringify(todayInfo) === JSON.stringify({ level: 3, aiOnly: true }), JSON.stringify(todayInfo));

sandbox.log = [];
const noneInfo = vm.runInContext(`ciMaxAlertedInfo(log, '2099-01-01')`, sandbox);
check('3c. 그날 발송 기록 없으면 0/false', JSON.stringify(noneInfo) === JSON.stringify({ level: 0, aiOnly: false }), JSON.stringify(noneInfo));

// is_manual·sent:false는 집계 제외(기존 maxAlertedLevel과 같은 규칙)
sandbox.log = [
  { target: TODAY, sent: true, is_manual: true, level: 3, alert_kind: 'initial', ai_applied: false }, // 수동 — 제외
  { target: TODAY, sent: false, is_manual: false, level: 3, alert_kind: 'initial', ai_applied: false }, // 미발송 — 제외
  { target: TODAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial', ai_applied: false },
];
const noisyInfo = vm.runInContext(`ciMaxAlertedInfo(log, ${JSON.stringify(TODAY)})`, sandbox);
check('3d. 수동·미발송 기록은 집계에서 제외', JSON.stringify(noisyInfo) === JSON.stringify({ level: 2, aiOnly: false }), JSON.stringify(noisyInfo));

console.log(failed ? '\n점검 결과 입력 — 대상일 기준 저장 확인: FAIL' : '\n점검 결과 입력 — 대상일 기준 저장 확인: PASS');
process.exit(failed ? 1 : 0);
