// 입력 토큰(CHECKIN_TOKEN) 하드코딩 제거 확인 — jsdom 등이 없어 실제 DOM까지는 재현하지
// 못한다(기존 checkin_fields.test.js와 같은 한계). (1) 소스에 토큰 상수가 남아 있지 않은지
// 정적으로 확인하고, (2) 토큰 저장·요청·오류 시 삭제 로직(ciGetStoredToken/ciSetStoredToken/
// ciEnsureToken/ciIsTokenError)을 소스에서 추출해 실제로 실행해 본다(node vm, localStorage는
// 간단한 Map으로 대체).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');

let failed = false;
function check(name, cond) {
  console.log((cond ? 'OK' : 'FAIL') + ': ' + name);
  if (!cond) failed = true;
}

// 1) 하드코딩된 토큰 상수가 소스 어디에도 남아 있지 않은지
check('하드코딩된 토큰 상수(CHECKIN_TOKEN) 없음', !/CHECKIN_TOKEN\s*=\s*["']/.test(html));
check('세 저장 지점 모두 공용 변수(checkinToken) 사용',
  (html.match(/token:\s*checkinToken/g) || []).length === 3);

// 2) 토큰 저장·요청·오류 처리 함수를 추출해 실행
function extractFn(name) {
  const re = new RegExp(`function ${name}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`);
  const m = html.match(re);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
}

const store = new Map();
const fakeLocalStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};

let promptReturn = null;
const sandbox = {
  localStorage: fakeLocalStorage,
  window: { prompt: () => promptReturn },
  console,
};
function extractConst(name) {
  const re = new RegExp(`const ${name}\\s*=\\s*[^;\\n]+;?`);
  const m = html.match(re);
  if (!m) throw new Error(`${name} not found`);
  return m[0];
}

vm.createContext(sandbox);
vm.runInContext(
  extractConst('CHECKIN_TOKEN_KEY') + '\n' +
  extractFn('ciGetStoredToken') + '\n' +
  extractFn('ciSetStoredToken') + '\n' +
  extractFn('ciEnsureToken') + '\n' +
  extractFn('ciIsTokenError') + '\n',
  sandbox
);

// 2a) 저장된 토큰이 없으면 prompt로 물어보고 기억한다
store.clear();
promptReturn = '  my-token-1  ';
const t1 = vm.runInContext('ciEnsureToken()', sandbox);
check('토큰 없을 때 prompt로 물어보고 trim 후 반환', t1 === 'my-token-1');
check('물어본 토큰을 localStorage에 기억', store.get('checkin_token') === 'my-token-1');

// 2b) 이미 기억된 토큰이 있으면 다시 묻지 않는다
promptReturn = 'should-not-be-used';
const t2 = vm.runInContext('ciEnsureToken()', sandbox);
check('기억된 토큰이 있으면 재질문 없이 그대로 반환', t2 === 'my-token-1');

// 2c) 사용자가 prompt를 취소(빈 값)하면 null, 저장도 안 됨
store.clear();
promptReturn = '';
const t3 = vm.runInContext('ciEnsureToken()', sandbox);
check('prompt 취소(빈 값) 시 null 반환', t3 === null);
check('취소 시 localStorage에 남기지 않음', !store.has('checkin_token'));

// 2d) 토큰 오류 판별 — Apps Script 오류 코드/메시지에 token이 들어간 경우
check("ciIsTokenError: e.code==='token' -> true", vm.runInContext("ciIsTokenError({code:'token'})", sandbox) === true);
check("ciIsTokenError: 메시지에 'Token' 포함 -> true", vm.runInContext("ciIsTokenError({message:'Invalid Token'})", sandbox) === true);
check("ciIsTokenError: 무관한 오류(HTTP 500) -> false", vm.runInContext("ciIsTokenError({message:'HTTP 500'})", sandbox) === false);

// 2e) 토큰 오류 후 ciSetStoredToken(null)로 지우면 ciEnsureToken이 다시 물어본다
store.set('checkin_token', 'bad-token');
vm.runInContext("ciSetStoredToken(null)", sandbox);
check('오류 후 clear로 localStorage에서 제거', !store.has('checkin_token'));
promptReturn = 'new-token-2';
const t4 = vm.runInContext('ciEnsureToken()', sandbox);
check('제거 후 ciEnsureToken이 다시 prompt로 물어봄', t4 === 'new-token-2');

console.log(failed ? '일부 실패' : '모두 통과');
process.exit(failed ? 1 : 0);
