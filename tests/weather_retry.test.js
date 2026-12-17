/* 기상청 조회 재시도 보강(2026-12-17) 경계 시험.
   appendIcingLog는 실제 data/icing-log/*.json에 쓰므로, 합성 시험은 fs.writeFileSync·
   fs.mkdirSync·fs.readFileSync를 이 프로세스 안에서만 잠깐 가로채 실제 파일을 전혀
   건드리지 않고 기록될 내용만 캡처한다(실제 data/ 경로 사용 금지 원칙 준수). */
const fs = require('fs');
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

function withCapturedWrite(fn) {
  const origWrite = fs.writeFileSync;
  const origMkdir = fs.mkdirSync;
  const origRead = fs.readFileSync;
  let captured = null;
  fs.mkdirSync = () => {};
  fs.readFileSync = () => '[]';
  fs.writeFileSync = (file, content) => { captured = JSON.parse(content); };
  try {
    fn();
  } finally {
    fs.writeFileSync = origWrite;
    fs.mkdirSync = origMkdir;
    fs.readFileSync = origRead;
  }
  return captured;
}

const baseRes = {
  target: '2026-12-18', level: 0, level_name: '정상', types: [], downgrade_types: [],
  base: '2026-12-17 20:00', morning_min_temp: 3, night_min_temp: 5,
};

// 1. weatherRetry 없이 호출(기존 호출부 호환) -> count=0, recovered=null
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null);
  });
  const e = log[log.length - 1];
  check('1. weatherRetry 생략 -> weather_retry_count=0, weather_retry_recovered=null',
    e.weather_retry_count === 0 && e.weather_retry_recovered === null,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

// 2. 재조회 2회 후 성공
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 2, recovered: true });
  });
  const e = log[log.length - 1];
  check('2. 재조회 2회 후 성공 -> count=2, recovered=true',
    e.weather_retry_count === 2 && e.weather_retry_recovered === true,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

// 3. 재조회 4회(확장된 전체 단계) 모두 실패
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 4, recovered: false });
  });
  const e = log[log.length - 1];
  check('3. 재조회 4회 모두 실패 -> count=4, recovered=false',
    e.weather_retry_count === 4 && e.weather_retry_recovered === false,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

// 4. 예산 부족으로 중간(2회)에 포기한 경우도 실제 시도 횟수 그대로 기록(4가 아니라 2)
{
  const log = withCapturedWrite(() => {
    n.appendIcingLog(baseRes, false, null, false, '2026-12-17 20:21', null, null, null, undefined,
      { attempts: 2, recovered: false });
  });
  const e = log[log.length - 1];
  check('4. 예산 부족으로 2회만 시도 후 포기 -> count=2(4로 과대 기록 안 됨), recovered=false',
    e.weather_retry_count === 2 && e.weather_retry_recovered === false,
    `count=${e.weather_retry_count} recovered=${e.weather_retry_recovered}`);
}

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
