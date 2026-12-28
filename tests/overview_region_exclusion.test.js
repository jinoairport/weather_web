/* [overview.js aptMatchSpec '제외' 문구 수정, 2026-12-29] js/api.js의 matchCityInRegion과
   같은 문제(광역시급·예보구역 키가 isExcl을 무시해 "부산(강서구 제외)"에도 매칭되던 버그)가
   js/overview.js의 _kwInRegion/aptMatchSpec(여러 공항 특보 매칭)에도 독립적으로 있었음을
   수정 확인. 실제 네트워크 호출 없이 overview.js를 vm으로 전역 로드해 aptMatchSpec을 직접
   검증한다(icing-notify.js의 loadIcingModule과 동일한 전역 세팅 방식). */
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
const pus = AIRPORTS.find(a => a.code === 'PUS'); // 김해(부산 강서구)
// eslint-disable-next-line no-undef
const usn = AIRPORTS.find(a => a.code === 'USN'); // 울산(울산 북구) — 다른 광역시 공항

// ===== 1. 김해(부산 강서구) =====
{
  // eslint-disable-next-line no-undef
  const excludedAirport = aptMatchSpec(pus, '부산(강서구 제외)');
  check('1a. 부산(강서구 제외) -> 해당 없음(spec 0)', excludedAirport === 0, `spec=${excludedAirport}`);

  // eslint-disable-next-line no-undef
  const excludedOther = aptMatchSpec(pus, '부산(부산동부 제외)');
  check('1b. 부산(부산동부 제외) -> 해당(강서구는 제외 안 됨)', excludedOther > 0, `spec=${excludedOther}`);
}

// ===== 2. 다른 광역시 공항(울산, 북구) =====
{
  // eslint-disable-next-line no-undef
  const excludedAirport = aptMatchSpec(usn, '울산(북구 제외)');
  check('2a. 울산(북구 제외) -> 해당 없음(spec 0)', excludedAirport === 0, `spec=${excludedAirport}`);

  // eslint-disable-next-line no-undef
  const excludedOther = aptMatchSpec(usn, '울산(울산동부 제외)');
  check('2b. 울산(울산동부 제외) -> 해당(북구는 제외 안 됨)', excludedOther > 0, `spec=${excludedOther}`);
}

// ===== 3. 제외 문구 없는 기존 경우(회귀 없음) =====
{
  // eslint-disable-next-line no-undef
  const plainPus = aptMatchSpec(pus, '부산');
  check('3a. 부산(제외 없음) -> 기존대로 매칭', plainPus > 0, `spec=${plainPus}`);

  // eslint-disable-next-line no-undef
  const plainUsn = aptMatchSpec(usn, '울산');
  check('3b. 울산(제외 없음) -> 기존대로 매칭', plainUsn > 0, `spec=${plainUsn}`);

  // eslint-disable-next-line no-undef
  const noMatch = aptMatchSpec(pus, '경상남도');
  check('3c. 경상남도(무관 지역) -> 여전히 불일치', noMatch === 0, `spec=${noMatch}`);
}

console.log(`합계: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail > 0 ? 1 : 0;
