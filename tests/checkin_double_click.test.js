// [중복 저장 방지, 2026-12-29] 점검 결과 저장 버튼을 누른 즉시(대상일 단계 조회 전에)
// 버튼을 비활성화하고 "저장 중…" 표시, 성공·실패와 관계없이 끝나면 다시 활성화하는지,
// 빠르게 두 번 눌러도 1건만 저장되는지 확인한다. jsdom이 없어(다른 checkin_*.test.js와
// 같은 한계) ci-submit 클릭 핸들러를 소스에서 그대로 추출해, 최소한의 가짜 DOM/의존 함수를
// 주입한 vm에서 실제로 두 번 "클릭"해 본다.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');

let failed = false;
function check(name, cond, detail) {
  console.log((cond ? 'OK' : 'FAIL') + ': ' + name + (detail !== undefined ? ` -> ${detail}` : ''));
  if (!cond) failed = true;
}

// ci-submit 클릭 리스너 본문만 추출해 독립 함수로 감싼다.
const m = html.match(/document\.getElementById\("ci-submit"\)\.addEventListener\("click",\s*async \(\) => \{([\s\S]*?)\n\}\);/);
if (!m) throw new Error('ci-submit 클릭 핸들러를 찾지 못함');
const handlerBody = m[1];

check('0. 클릭 즉시(조회 전) 버튼 비활성화 코드가 try 바깥·가장 앞쪽에 있음',
  /if \(btn\.disabled\) return;\s*btn\.disabled = true;\s*result\.className = "ci-result";\s*result\.textContent = "저장 중…";\s*try \{/.test(handlerBody));
check('0b. finally에서 항상 재활성화', /\} finally \{\s*btn\.disabled = false;\s*\}/.test(handlerBody));

function makeEl(initial) {
  return Object.assign({ value: '', textContent: '', className: '', disabled: false }, initial);
}

async function runTwoClicksTest({ postDelayMs }) {
  const els = {
    'ci-submit': makeEl({ disabled: false }),
    'ci-result': makeEl({}),
    'ci-date': makeEl({ value: '2026-12-20' }),
    'ci-memo': makeEl({ value: '' }),
    'ci-name': makeEl({ value: '' }),
  };
  let postCount = 0;
  const sandbox = {
    console,
    document: { getElementById: id => els[id] },
    replayDateParam: () => null,
    ciSelected: { ice: '없음', loc: new Set(), action: new Set(), actionSummary: '없음' },
    ciEnsureToken: () => 'tok-1',
    currentJudge: { level: 1, ai: { applied: false } },
    ciLevelInfoForDate: async () => ({ level: 2, aiOnly: false }),
    postCheckin: async () => { postCount++; await new Promise(r => setTimeout(r, postDelayMs)); return { ok: true }; },
    ciLastSavedKey: null,
    localStorage: { setItem: () => {}, getItem: () => null },
    CI_LEVEL_NAME: ['정상', '관심', '주의', '위험'],
    ciClassifyError: () => '오류',
    ciIsTokenError: () => false,
    ciSetStoredToken: () => {},
    JSON, Array, Set, Promise, setTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(`async function __ciSubmit() {${handlerBody}\n}`, sandbox);

  // 빠르게 두 번 "클릭" — 첫 호출이 끝나길 기다리지 않고 바로 두 번째 호출
  const p1 = vm.runInContext('__ciSubmit()', sandbox);
  const p2 = vm.runInContext('__ciSubmit()', sandbox);
  await Promise.all([p1, p2]);
  return { postCount, finalDisabled: els['ci-submit'].disabled, finalResultText: els['ci-result'].textContent };
}

async function run() {
  const r1 = await runTwoClicksTest({ postDelayMs: 20 });
  check('1. 빠른 두 번 클릭 -> postCheckin 1회만 호출', r1.postCount === 1, `postCount=${r1.postCount}`);
  check('2. 끝난 뒤 버튼 다시 활성화', r1.finalDisabled === false);
  check('3. 저장 완료 문구 표시', /저장 완료/.test(r1.finalResultText), r1.finalResultText);

  // postCheckin이 실패해도 버튼은 다시 활성화돼야 함
  const els2 = {
    'ci-submit': makeEl({ disabled: false }),
    'ci-result': makeEl({}),
    'ci-date': makeEl({ value: '2026-12-20' }),
    'ci-memo': makeEl({ value: '' }),
    'ci-name': makeEl({ value: '' }),
  };
  const sandbox2 = {
    console,
    document: { getElementById: id => els2[id] },
    replayDateParam: () => null,
    ciSelected: { ice: '없음', loc: new Set(), action: new Set(), actionSummary: '없음' },
    ciEnsureToken: () => 'tok-1',
    currentJudge: { level: 1, ai: { applied: false } },
    ciLevelInfoForDate: async () => ({ level: 2, aiOnly: false }),
    postCheckin: async () => { throw new Error('HTTP 500'); },
    ciLastSavedKey: null,
    localStorage: { setItem: () => {}, getItem: () => null },
    CI_LEVEL_NAME: ['정상', '관심', '주의', '위험'],
    ciClassifyError: () => 'HTTP 오류',
    ciIsTokenError: () => false,
    ciSetStoredToken: () => {},
    JSON, Array, Set, Promise, setTimeout,
  };
  vm.createContext(sandbox2);
  vm.runInContext(`async function __ciSubmit() {${handlerBody}\n}`, sandbox2);
  await vm.runInContext('__ciSubmit()', sandbox2);
  check('4. 저장 실패해도 버튼 다시 활성화', els2['ci-submit'].disabled === false);
  check('5. 저장 실패 문구 표시', /저장 실패/.test(els2['ci-result'].textContent), els2['ci-result'].textContent);

  console.log(failed ? '\n점검 결과 저장 중복 방지 확인: FAIL' : '\n점검 결과 저장 중복 방지 확인: PASS');
  if (failed) process.exit(1);
}

run().catch(e => { console.error(e); process.exit(1); });
