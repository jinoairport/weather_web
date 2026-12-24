// 노면온도 입력(icing.html) 화면 구조 확인 — jsdom 등이 없어 실제 DOM 클릭·제출까지는
// 재현하지 못한다(기존 checkin_fields.test.js와 같은 한계). 화면 소스에 필요한 항목·payload
// 키·로직이 실제로 들어 있는지 정적으로 확인한다(구조 검증).
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');

let failed = false;
function check(name, cond) {
  console.log((cond ? 'OK' : 'FAIL') + ': ' + name);
  if (!cond) failed = true;
}

// 1) 섹션·토글 존재, 점검 결과 입력과 같은 토큰 재사용
check('노면온도 입력 섹션 존재', html.includes('id="st-form"') && html.includes('id="st-toggle"'));
check('점검 결과 입력과 같은 토큰 공유(별도 토큰 없음, 하드코딩 금지)',
  !/CHECKIN_TOKEN\s*=\s*["']/.test(html) &&
  /payload\s*=\s*\{[\s\S]*?kind:\s*"surface_temp"[\s\S]*?token:\s*checkinToken/.test(html));

// 2) 묶음 선택(이동지역/보도동선)
check('측정 구간(이동지역/보도동선) 버튼 존재',
  /id="st-bundle"[\s\S]*?data-val="이동지역"[\s\S]*?data-val="보도동선"/.test(html));
check('묶음별 라벨 전환 로직 존재(콘크리트·아스콘/보도·아스콘)',
  html.includes('ST_BUNDLE_LABELS') && html.includes('콘크리트') && html.includes('보도)'));

// 3) 온도 2칸, 부호 토글(음수 입력)
check('온도1 입력칸(st-t1) 존재', html.includes('id="st-t1"'));
check('온도2 입력칸(st-t2) 존재', html.includes('id="st-t2"'));
check('부호 토글 그룹(st-t1-sign/st-t2-sign) 존재',
  html.includes('id="st-t1-sign"') && html.includes('id="st-t2-sign"'));
check('부호 반영 함수(stSignedValue) 존재', html.includes('function stSignedValue'));
check('둘 중 하나만 입력해도 되는 검증(t1===null && t2===null만 막음)',
  /t1 === null && t2 === null/.test(html));

// 4) 노면 상태(건조/젖음/서리/결빙/눈)
check('노면 상태 5종 전부 존재',
  /id="st-state"[\s\S]*?data-val="건조"[\s\S]*?data-val="젖음"[\s\S]*?data-val="서리"[\s\S]*?data-val="결빙"[\s\S]*?data-val="눈"/.test(html));

// 5) 측정 시각 기본값(지금, 수정 가능) — datetime-local + icingFmtDateTime로 채움
check('측정 시각 input(datetime-local) 존재', /id="st-time"[\s\S]{0,40}type="datetime-local"/.test(html) || /type="datetime-local"[\s\S]{0,60}id="st-time"/.test(html));
check('측정 시각 기본값을 지금(icingKstNowMs)으로 채움',
  html.includes('icingFmtDateTime(icingKstNowMs())'));

// 6) 필수 검증 메시지
check('구간 미선택 시 저장 막음', html.includes('측정 구간을 선택하세요(필수)'));
check('상태 미선택 시 저장 막음', html.includes('노면 상태를 선택하세요(필수)'));

// 7) 저장 성공/실패 표시(st-result), postCheckin 재사용
check('저장 결과 표시 영역(st-result) 존재', html.includes('id="st-result"'));
check('postCheckin() 재사용(새 POST 로직 중복 작성 안 함)',
  /st-submit[\s\S]{0,2000}await postCheckin\(payload\)/.test(html));

// 8) 비교표(최근 30건) — 엔리치된 파일을 읽어와 렌더링
check('비교표 컨테이너(st-compare) 존재', html.includes('id="st-compare"'));
check('data/surface-temp 파일을 raw.githubusercontent에서 읽어옴',
  html.includes('data/surface-temp/') && html.includes('raw.githubusercontent.com'));
check('최근 30건으로 자름', /slice\(0,\s*30\)/.test(html));
check('덕천·북부산·METAR 비교 열 렌더링 함수 존재', html.includes('function renderSurfaceTempCompare'));

// 9) 재현 모드(과거 사례)에서는 숨김·저장 차단
check('재현 모드에서 checkin-section 전부 숨김(점검+노면온도 둘 다)',
  html.includes('document.querySelectorAll(".checkin-section").forEach'));
check('재현 모드에서 노면온도 저장 차단 메시지 존재',
  html.includes('과거 사례 재현 화면에서는 노면온도를 저장할 수 없습니다'));

// 10) ?v= 캐시버스팅(icingFmtDateTime 등 js/icing.js 신규 함수 의존 없음 — 기존 버전 재사용 확인)
check('js/icing.js 스크립트 태그 존재(버전 포함)', /<script src="js\/icing\.js\?v=\d+\w*"><\/script>/.test(html));

// 11) 임시저장(localStorage 대기열) — 버튼·목록 컨테이너
check('임시저장 버튼 존재', html.includes('id="st-draft-save"'));
check('임시저장 버튼 라벨', /id="st-draft-save"[^>]*>임시저장\(휴대폰에만\)/.test(html));
check('바로 보내기 버튼 라벨 유지', /id="st-submit"[^>]*>저장\(바로 보내기\)/.test(html));
check('대기열 목록 컨테이너(st-draft-list) 존재', html.includes('id="st-draft-list"'));
check('localStorage 키(st_drafts) 사용', html.includes('ST_DRAFTS_KEY = "st_drafts"'));
check('localStorage try/catch 저장 보호', /function stSaveDrafts[\s\S]{0,200}try\{/.test(html));

// 12) 임시저장 — 클릭 순간 시각을 measured_at으로(화면 st-time 입력값 무시)
check('임시저장 클릭 핸들러가 st-time 필드를 읽지 않고 icingKstNowMs()로 시각 고정',
  /st-draft-save[\s\S]{0,2000}icingFmtDateTime\(icingKstNowMs\(\)\)/.test(html));

// 13) 목록 렌더링 — "보내지 않은 측정 N건" + 측정시각·묶음·온도·상태
check('렌더 함수(stRenderDrafts) 존재', html.includes('function stRenderDrafts'));
check('"보내지 않은 측정 N건" 문구', html.includes('보내지 않은 측정 ${drafts.length}건'));
check('목록 항목에 측정시각·묶음·온도·상태 표시', /d\.measured_at[\s\S]{0,40}d\.bundle[\s\S]{0,60}stFmtC\(d\.t1\)[\s\S]{0,60}stFmtC\(d\.t2\)[\s\S]{0,40}d\.state/.test(html));

// 14) 건별 수정·삭제
check('수정 함수(stEditDraft) 존재', html.includes('function stEditDraft'));
check('수정 시 폼에 값 채우기(온도·구간·상태·메모·시각)', /function stEditDraft[\s\S]{0,2500}st-memo[\s\S]{0,300}st-time/.test(html));
check('삭제 함수(stDeleteDraft) 존재', html.includes('function stDeleteDraft'));

// 15) 모두 보내기 — 순서대로 POST, 성공만 제거, 실패는 유지
check('모두 보내기 함수(stSendAllDrafts) 존재', html.includes('function stSendAllDrafts'));
check('모두 보내기가 postCheckin 재사용', /function stSendAllDrafts[\s\S]{0,1200}await postCheckin\(payload\)/.test(html));
check('성공 건만 대기열에서 제거(실패 건은 남김)',
  /okCount \+= 1;\s*stSaveDrafts\(stLoadDrafts\(\)\.filter/.test(html) && /catch \(e\) \{\s*fails\.push/.test(html));
check('전송 결과 요약(성공/실패 건수) 표시', html.includes('전송 완료 — 성공'));

// 16) 기존 [저장](바로 보내기) 경로 유지 + 수정 중이던 항목은 전송 성공 시 대기열에서 제거
check('바로 보내기 핸들러가 여전히 st-submit에 연결', html.includes('document.getElementById("st-submit").addEventListener("click"'));
check('수정 중 항목을 바로 보내기로 전송 성공 시 대기열에서 제거',
  /await postCheckin\(payload\);[\s\S]{0,300}stEditingDraftId !== null[\s\S]{0,100}stDeleteDraft\(stEditingDraftId\)/.test(html));

// 17) 재현 모드에서는 임시저장도 차단
check('재현 모드에서 임시저장도 차단',
  /st-draft-save[\s\S]{0,400}replayDateParam\(\)/.test(html));

// 18) [버그 수정] 모두 보내기 결과 문구가 stRenderDrafts()에 지워지지 않도록 — 대기열 목록
//     밖의 고정 요소(st-draft-sendall-status)에 쓰고, stRenderDrafts() 호출 뒤에 써야 한다.
check('모두 보내기 상태 표시용 고정 요소(st-draft-list 밖)가 HTML에 존재',
  /<div id="st-draft-list"><\/div>\s*<div id="st-draft-sendall-status"/.test(html));
check('stRenderDrafts 템플릿에 더 이상 상태 div를 중복 생성하지 않음(렌더마다 지워지던 버그 제거)',
  !/id="st-draft-status"><\/div>`;/.test(html));
check('stSendAllDrafts가 stRenderDrafts() 호출 뒤에 상태 문구를 씀(순서 보장)',
  /stRenderDrafts\(\);\s*if \(statusEl\) \{/.test(html));
check('모두 보내기 실패 시 건별 이유(측정시각·구간·상태·온도 + 분류된 오류) 기록',
  /fails\.push\(`\$\{label\} — \$\{ciClassifyError\(e\)\}`\)/.test(html));

// 19) 오류 분류 함수(ciClassifyError) — 토큰/HTTP/네트워크/Apps Script 값 구분, 점검·노면온도 공통 사용
check('오류 분류 함수(ciClassifyError) 존재', html.includes('function ciClassifyError'));
check('점검 결과 입력도 ciClassifyError 사용(저장 실패 이유 통일)',
  (html.match(/const reason = ciClassifyError\(e\);/g) || []).length === 2);

console.log('\n노면온도 입력 화면 구조 확인: ' + (failed ? 'FAIL' : 'PASS'));
if (failed) process.exit(1);
