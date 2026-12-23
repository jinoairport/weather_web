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
check('CHECKIN_TOKEN 재사용(별도 토큰 없음)', /payload\s*=\s*\{[\s\S]*?kind:\s*"surface_temp"[\s\S]*?token:\s*CHECKIN_TOKEN/.test(html));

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

console.log('\n노면온도 입력 화면 구조 확인: ' + (failed ? 'FAIL' : 'PASS'));
if (failed) process.exit(1);
