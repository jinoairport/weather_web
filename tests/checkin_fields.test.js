// 점검 결과 입력(icing.html) 필드 보완 확인 — 이 프로젝트엔 jsdom 등 브라우저 자동화 도구가
// 없어(이전 라운드에서도 확인됨) 실제 DOM 클릭·제출 동작까지는 재현하지 못한다. 대신 화면
// 소스에 필요한 항목·payload 키·로직이 실제로 들어 있는지 정적으로 확인한다(구조 검증).
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');

let failed = false;
function check(name, cond) {
  console.log((cond ? 'OK' : 'FAIL') + ': ' + name);
  if (!cond) failed = true;
}

// 1) 결빙 여부에 "확인 못 함" 옵션 추가
check('ci-ice에 "확인 못 함" 옵션 존재', /id="ci-ice"[\s\S]*?data-val="확인 못 함"/.test(html));

// 2) 조치 요약(없음/부분 살포/전면 살포) 단일 선택 그룹 추가
check('ci-action-summary 그룹 존재', html.includes('id="ci-action-summary"'));
check('조치 요약에 없음/부분 살포/전면 살포 전부 존재',
  /id="ci-action-summary"[\s\S]*?data-val="없음"[\s\S]*?data-val="부분 살포"[\s\S]*?data-val="전면 살포"/.test(html));
check('조치 요약 미선택 시 제출 막음(필수 검증 메시지 존재)',
  html.includes('조치 요약을 선택하세요(필수)'));

// 3) payload에 level(판정 단계)과 ai_only(AI 보정 단독 여부)가 함께 저장되는지
check('payload에 level 포함', /payload\s*=\s*\{[\s\S]*?\blevel\b/.test(html));
check('payload에 ai_only 포함(currentJudge.ai.applied 기반)',
  html.includes('currentJudge.ai.applied') && /payload\s*=\s*\{[\s\S]*?ai_only/.test(html));
check('payload에 action_summary 포함', /payload\s*=\s*\{[\s\S]*?action_summary/.test(html));

// 4) 미입력 상태를 "-"가 아니라 명시적으로 "미입력"으로 표시
check('판정 기록 표에서 점검결과 미매칭 시 "미입력" 표시',
  html.includes('checkinText = "미입력";'));

// 5) 기존 항목(위치 칩, 결빙 3단계, 조치 상세 칩) 보존 확인 — 회귀 방지
check('기존 결빙 여부(없음/일부 결빙/넓은 결빙) 보존',
  html.includes('data-val="없음"') && html.includes('data-val="일부 결빙"') && html.includes('data-val="넓은 결빙"'));
check('기존 위치 칩(그늘/물고임/보도/구내도로/계류장/기타) 보존',
  ['그늘', '물고임', '보도', '구내도로', '계류장', '기타'].every(v => html.includes(`data-val="${v}"`)));
check('기존 조치(상세) 칩 보존', html.includes('id="ci-action"') && html.includes('data-val="제수"'));

console.log(failed ? '\n점검 결과 입력 구조 확인: FAIL' : '\n점검 결과 입력 구조 확인: PASS');
process.exit(failed ? 1 : 0);
