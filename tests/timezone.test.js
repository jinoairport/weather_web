/* ===================================================
   js/api.js의 getBaseTime()/getPrevBaseTime()/getNcstBaseTime()과
   js/icing.js의 icingDefaultTarget()이 실행 환경의 시스템 시간대와 무관하게
   항상 KST(UTC+9) 기준으로 동작하는지 검증한다.

   방법: 같은 KST 순간(예: 2026-06-15 13:59 KST)에 대해, 자식 Node 프로세스를
   TZ=UTC 한 번, TZ=Asia/Seoul 한 번씩 띄워 getBaseTime() 등을 호출해보고
   두 결과가 완전히 같은지 비교한다. 자식 프로세스 안에서는 전역 Date를
   "그 순간에 멈춘 가짜 시계"로 바꿔치기해, new Date()/Date.now()를 호출하는
   어떤 코드든 그 순간을 "지금"으로 보게 만든다(실제 시스템 시계와 무관).
   =================================================== */

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

/* "KST 2026-06-15 13:59" 같은 벽시계 값을 진짜 UTC epoch(ms)로 바꾼다
   (icing.js 전체가 쓰는 관례와 반대 방향 변환 — KST 벽시계 숫자를 UTC로 보고 만든
   epoch에서 9시간을 빼면 실제 UTC epoch가 된다). */
function kstToRealEpoch(y, mo, d, h, mi) {
  return Date.UTC(y, mo - 1, d, h, mi) - 9 * 3600000;
}

const INSTANTS = [
  { label: 'KST 03:35', y: 2026, mo: 6, d: 15, h: 3, mi: 35, expectBase: '0200' },
  { label: 'KST 13:59', y: 2026, mo: 6, d: 15, h: 13, mi: 59, expectBase: '1100' },
  { label: 'KST 16:30', y: 2026, mo: 6, d: 15, h: 16, mi: 30, expectBase: '1400' },
  { label: 'KST 23:15', y: 2026, mo: 6, d: 15, h: 23, mi: 15, expectBase: '2300' },
  { label: 'KST 23:59(자정 직전)', y: 2026, mo: 6, d: 15, h: 23, mi: 59, expectBase: '2300' },
  { label: 'KST 00:01(자정 직후)', y: 2026, mo: 6, d: 16, h: 0, mi: 1, expectBase: '2300' },
];

/* 자식 프로세스에서 실행할 스크립트 — 전역 Date를 고정시킨 뒤
   getBaseTime()/getPrevBaseTime()/getNcstBaseTime()/icingDefaultTarget()을 호출해 JSON으로 출력한다. */
function buildChildScript(fixedMs) {
  return `
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) { super(${fixedMs}); } else { super(...args); }
      }
      static now() { return ${fixedMs}; }
    }
    global.Date = FixedDate;

    const mod = require(${JSON.stringify(path.join(ROOT, 'scripts', 'icing-notify.js'))});
    const icing = mod.loadIcingModule(null);

    const bt = global.getBaseTime();
    const prevBt = global.getPrevBaseTime(bt);
    const nbt = global.getNcstBaseTime();
    const nowMs = icing.icingKstNowMs();
    const target = icing.icingDefaultTarget(nowMs);

    console.log(JSON.stringify({ bt, prevBt, nbt, target, nowKst: icing.icingFmtDateTime(nowMs) }));
  `;
}

function runWithTz(tz, fixedMs) {
  const script = buildChildScript(fixedMs);
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { TZ: tz }),
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`자식 프로세스 실패(TZ=${tz}): ${r.stderr}`);
  }
  return JSON.parse(r.stdout.trim());
}

let allPass = true;
console.log('시각(KST)             | TZ=UTC·TZ=Asia/Seoul 일치 | getBaseTime | 기대값 | 일치');
console.log('----------------------|---------------------------|-------------|--------|------');

for (const inst of INSTANTS) {
  const fixedMs = kstToRealEpoch(inst.y, inst.mo, inst.d, inst.h, inst.mi);
  const rUtc = runWithTz('UTC', fixedMs);
  const rSeoul = runWithTz('Asia/Seoul', fixedMs);

  const sameAcrossTz = JSON.stringify(rUtc) === JSON.stringify(rSeoul);
  const baseMatch = rUtc.bt.base_time === inst.expectBase;
  const ok = sameAcrossTz && baseMatch;
  if (!ok) allPass = false;

  console.log(
    `${inst.label.padEnd(22)} | ${String(sameAcrossTz).padEnd(27)} | ${rUtc.bt.base_date}${rUtc.bt.base_time}`.padEnd(0) +
    ` | ${inst.expectBase.padEnd(6)} | ${ok ? 'O' : 'X'}`
  );
  if (!sameAcrossTz) {
    console.log('   !! TZ=UTC와 TZ=Asia/Seoul 결과가 다름:', JSON.stringify(rUtc), 'vs', JSON.stringify(rSeoul));
  }
  if (!baseMatch) {
    console.log(`   !! getBaseTime() 기대값과 다름: 실제=${rUtc.bt.base_time}, 기대=${inst.expectBase}`);
  }
}

console.log();
console.log('TZ=UTC/TZ=Asia/Seoul 동일 결과 + 기대 발표시각 전부 일치:', allPass ? 'PASS' : 'FAIL');

if (!allPass) process.exit(1);
