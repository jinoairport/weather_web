/* [특보 지역 매칭 재설계, 2026-12-30] js/api.js matchCityInRegion과 js/overview.js
   aptMatchSpec(_kwInRegion 포함) 모두, 구체 지역이 제외됐거나 괄호 안 목록에 없어도 '부산'·
   '전남' 같은 광역 키가 괄호 앞 이름만 보고 매칭되던 문제를 고쳤다. 공항별로 "소재 키"(실제
   위치한 구·시·군·읍면·예보구역)와 "광역 키"(도·광역시), "참고용 키"(포항의 '경주', 양양의
   '양양산지'처럼 소재는 아니지만 넓게 잡아 둔 인접 지역)를 구분해 제외형/포함형 괄호 문구를
   정확히 처리한다. 두 파일의 결과(해당 여부)가 모든 테스트에서 같아야 한다. 실제 네트워크
   호출 없이 vm으로 전역 로드해 matchCityInRegion·aptMatchSpec을 직접 검증한다. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

const ROOT = path.join(__dirname, '..');
global.__ICING_CLI__ = true;
global.CONFIG = { API_KEY: 'dummy-key-not-used', NX: 96, NY: 76, ready: Promise.resolve() };
const store = {};
global.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
global.window = { addEventListener() {} };
global.document = { getElementById: () => null, querySelectorAll: () => [] };

vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'js', 'data.js'), 'utf8'), { filename: 'js/data.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8'), { filename: 'js/api.js' });
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'js', 'overview.js'), 'utf8'), { filename: 'js/overview.js' });

// eslint-disable-next-line no-undef
const AIRPORTS_ = AIRPORTS;
const pus = AIRPORTS_.find(a => a.code === 'PUS'); // 김해(부산 강서구·부산서부)
const rsu = AIRPORTS_.find(a => a.code === 'RSU'); // 여수(전남)
const hin = AIRPORTS_.find(a => a.code === 'HIN'); // 사천(경남)
const kpo = AIRPORTS_.find(a => a.code === 'KPO'); // 포항경주 — '경주'는 참고용(소재 아님)
const yny = AIRPORTS_.find(a => a.code === 'YNY'); // 양양 — '양양산지'는 참고용(소재 아님)
const usn = AIRPORTS_.find(a => a.code === 'USN'); // 울산(북구·울산동부 둘 다 소재)
const cju = AIRPORTS_.find(a => a.code === 'CJU'); // 제주(제주도북부·제주시 소재, 제주도산지는 무관)

/* api.js matchCityInRegion(keyArr, region) -> {spec, area} / overview.js aptMatchSpec(apt, region) -> spec
   두 함수의 매칭 "해당 여부"가 같은지 함께 확인한다. */
function both(apt, region) {
  // eslint-disable-next-line no-undef
  const a = matchCityInRegion(apt.wrnKeys, region).spec > 0;
  // eslint-disable-next-line no-undef
  const b = aptMatchSpec(apt, region) > 0;
  return { api: a, overview: b, same: a === b };
}
function t(apt, region, expected, label) {
  const r = both(apt, region);
  check(`${label} -> api=${expected}`, r.api === expected, `api=${r.api}`);
  check(`${label} -> overview=${expected}`, r.overview === expected, `overview=${r.overview}`);
  check(`${label} -> api·overview 결과 일치`, r.same, `api=${r.api} overview=${r.overview}`);
}

// ===== 1. 김해(PUS) — 사용자 지정 테스트 전체 =====
t(pus, '부산', true, '1a. 부산');
t(pus, '부산서부', true, '1b. 부산서부');
t(pus, '부산(부산서부)', true, '1c. 부산(부산서부)');
t(pus, '부산(강서구)', true, '1d. 부산(강서구)');
t(pus, '부산(부산동부 제외)', true, '1e. 부산(부산동부 제외)');
t(pus, '부산(중구 제외)', true, '1f. 부산(중구 제외)');
t(pus, '부산(부산서부 제외)', false, '1g. 부산(부산서부 제외)');
t(pus, '부산(강서구 제외)', false, '1h. 부산(강서구 제외)');
t(pus, '부산(부산서부, 부산중부 제외)', false, '1i. 부산(부산서부, 부산중부 제외)');
t(pus, '부산(부산중부, 부산동부)', false, '1j. 부산(부산중부, 부산동부)');
t(pus, '부산중부, 부산동부', false, '1k. 부산중부, 부산동부');
t(pus, '경상남도(양산, 김해)', false, '1l. 경상남도(양산, 김해)');

// ===== 2. 여수(RSU)·사천(HIN) — 다른 공항 테스트 =====
t(rsu, '전라남도(여수 제외)', false, '2a. 여수 전라남도(여수 제외)');
t(rsu, '전라남도(무안, 목포)', false, '2b. 여수 전라남도(무안, 목포)');
t(rsu, '전라남도(여수, 광양)', true, '2c. 여수 전라남도(여수, 광양)');
t(hin, '경상남도(사천 제외)', false, '2d. 사천 경상남도(사천 제외)');
t(hin, '경상남도(양산, 김해)', false, '2e. 사천 경상남도(양산, 김해)');

// ===== 3. 참고용 키(소재 아님) — 포항경주 '경주', 양양 '양양산지' =====
{
  // 참고용 키가 제외돼도 소재(동해면·포항)는 그대로이므로 해당 유지
  t(kpo, '경상북도(경주 제외)', true, '3a. 포항경주 경상북도(경주 제외) -> 소재 아니므로 해당 유지');
  // 참고용 키 자체가 포함 목록에 있으면 해당(광역이 아닌 키이므로 인정)
  t(kpo, '경상북도(경주)', true, '3b. 포항경주 경상북도(경주) -> 참고용 키도 포함형 매칭 인정');
  // 실제 소재(동해면)가 제외되면 해당 없음
  t(kpo, '경상북도(동해면 제외)', false, '3c. 포항경주 경상북도(동해면 제외) -> 소재 제외되면 해당 없음');

  // [광역 별칭 보완, 2026-12-29] '강원'이 _REGION_GROUPS에 추가돼 부산·전남·경남과 같은
  // 방식으로 소재/참고용 구분 제외 판정이 정확히 동작한다.
  t(yny, '강원(양양산지 제외)', true, '3d. 양양 강원(양양산지 제외) -> 해당(참고용 키 제외는 소재에 영향 없음)');
  t(yny, '강원(양양산지)', true, '3e. 양양 강원(양양산지) -> 해당(참고용 키도 포함형 매칭 인정)');
  t(yny, '강원(양양평지 제외)', false, '3f. 양양 강원(양양평지 제외) -> 해당 없음(소재 키 제외)');
}

// ===== 4. 울산(USN) — 소재 키가 여러 개([구,광역시] 쌍 + 별도 예보구역)일 때 =====
{
  t(usn, '울산(북구 제외)', false, '4a. 울산(북구 제외) -> 소재 제외');
  // 울산동부도 USN 자신의 소재 키(예보구역)이므로 제외되면 마찬가지로 해당 없음
  t(usn, '울산(울산동부 제외)', false, '4b. 울산(울산동부 제외) -> 소재 제외(예보구역도 소재로 인정)');
  // 아예 무관한 다른 예보구역이 제외된 경우는 해당 유지
  t(usn, '울산(울산서부 제외)', true, '4c. 울산(울산서부 제외) -> 무관 지역 제외, 해당 유지');
}

// ===== 5. 제외 문구 없는 기존 경우(회귀 없음) =====
{
  t(pus, '부산', true, '5a. 부산(제외 없음)');
  t(usn, '울산', true, '5b. 울산(제외 없음)');
  t(pus, '경상남도', false, '5c. 경상남도(무관 지역)');
}

// ===== 7. 광역 별칭(약어=정식명칭=개정 명칭) 인식 =====
{
  const gmp = AIRPORTS_.find(a => a.code === 'GMP'); // 김포(서울)
  const dae = AIRPORTS_.find(a => a.code === 'TAE'); // 대구
  const kwj = AIRPORTS_.find(a => a.code === 'KWJ'); // 광주
  const kuv = AIRPORTS_.find(a => a.code === 'KUV'); // 군산(전북)

  t(pus, '부산광역시', true, '7a. 부산광역시 -> 김해 해당');
  t(pus, '부산광역시(부산서부 제외)', false, '7b. 부산광역시(부산서부 제외) -> 김해 해당 없음');
  t(pus, '부산광역시(부산동부 제외)', true, '7c. 부산광역시(부산동부 제외) -> 김해 해당');

  t(gmp, '서울특별시', true, '7d. 서울특별시 -> 김포 해당');
  t(dae, '대구광역시', true, '7e. 대구광역시 -> 대구 해당');
  t(kwj, '광주광역시', true, '7f. 광주광역시 -> 광주 해당');
  t(usn, '울산광역시', true, '7g. 울산광역시 -> 울산 해당');

  t(kuv, '전북자치도', true, '7h. 전북자치도 -> 군산 해당');
  t(kuv, '전북특별자치도', true, '7i. 전북특별자치도 -> 군산 해당');
  t(kuv, '전북자치도(남원 제외)', true, '7j. 전북자치도(남원 제외) -> 군산 해당(무관 지역 제외)');
  t(kuv, '전북자치도(군산 제외)', false, '7k. 전북자치도(군산 제외) -> 군산 해당 없음(소재 제외)');

  // ===== 8. 다른 광역의 동명 구 혼동 방지 =====
  t(pus, '서울(강서구)', false, '8a. 서울(강서구) -> 김해 해당 없음(서울 강서구는 김해 소재 아님)');
  t(gmp, '부산(강서구)', false, '8b. 부산(강서구) -> 김포 해당 없음(부산 강서구는 김포 소재 아님)');
  t(gmp, '부산 강서구', false, '8c. 부산 강서구 -> 김포 해당 없음(부산 강서구는 김포 소재 아님)');
  t(pus, '부산(강서구)', true, '8d. 부산(강서구) -> 김해 해당(자기 소재 — 혼동 방지로 과도 차단되면 안 됨)');
  t(gmp, '서울(강서구)', true, '8e. 서울(강서구) -> 김포 해당(자기 소재)');
}

// ===== 9. 제주(CJU) — 실제 제주 특보구역 이름('제주도북부') 소재 키 추가 =====
{
  t(cju, '제주도북부', true, '9a. 제주도북부 -> 해당(소재)');
  t(cju, '제주도(제주도북부)', true, '9b. 제주도(제주도북부) -> 해당');
  t(cju, '제주도(제주도북부, 제주도동부)', true, '9c. 제주도(제주도북부, 제주도동부) -> 해당');
  t(cju, '제주도', true, '9d. 제주도 -> 해당');
  t(cju, '제주특별자치도', true, '9e. 제주특별자치도 -> 해당');
  t(cju, '제주도(제주도산지)', false, '9f. 제주도(제주도산지) -> 해당 없음(무관 지역)');
  t(cju, '제주도산지', false, '9g. 제주도산지 -> 해당 없음(무관 지역)');
  t(cju, '제주도(제주도북부 제외)', false, '9h. 제주도(제주도북부 제외) -> 해당 없음(소재 제외)');
}

// ===== 6. 나머지 공항 — 광역명만 있을 때 기존처럼 매칭되는지 =====
{
  AIRPORTS_.forEach(apt => {
    const r = both(apt, apt.wrnCity);
    check(`6. ${apt.code} 광역명(${apt.wrnCity}) 단독 -> 해당`, r.api === true && r.overview === true,
      `api=${r.api} overview=${r.overview}`);
  });
}

console.log(`합계: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail > 0 ? 1 : 0;
