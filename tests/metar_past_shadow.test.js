/* [그림자] 지난 시간 METAR 실측 대체 판정(2026-12-21, 기본 켜짐) 경계 시험.
   icingBuildMetarPastShadowHours는 순수 함수라 네트워크·파일 접근이 전혀 없다.
   METAR_PAST_HOURS_SHADOW_ENABLED가 켜져 있어도 res.metar_shadow 기록 전용이고 judge()
   호출(level/types) 자체에는 손대지 않으므로, 이 플래그 값과 무관하게 아래 순수 함수
   시험들은 항상 같은 결과를 내야 한다(회귀 없음 보증). */
const icing = require('../js/icing.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

check('0. 그림자 운영 스위치는 기본 켜짐(2026-12-21, 판정·알림엔 여전히 미반영 — icingRunJudge의 res.metar_shadow 기록 전용)',
  icing.METAR_PAST_HOURS_SHADOW_ENABLED === true);

const nowMs = 10000;

// 1. 이미 지난 시각에 METAR가 있으면 기온·습도·강수형태를 METAR 값으로 덮어씀
{
  const hours = [{ dt: 1000, T: 2, RH: 70, pty: 0, pcp: 0, wsd: 1, sky: 1, src: '예보' }];
  const metarPastHours = [{ dt: 1000, T: 2.0, RH: 87, pty: 0, sky: 4 }]; // T는 우연히 같지만 pty/RH는 다름
  const { shadow, overrides } = icing.icingBuildMetarPastShadowHours(hours, metarPastHours, nowMs);
  check('1a. 습도·하늘상태는 METAR 값으로 교체', shadow[0].RH === 87 && shadow[0].sky === 4);
  check('1b. 강수량(mm)은 METAR가 안 주므로 기존 값 유지', shadow[0].pcp === 0);
}

// 2. 기온·강수형태가 METAR와 달라진 경우 overrides에 기록
{
  const hours = [{ dt: 2000, T: 2, RH: 70, pty: 0, pcp: 0, wsd: 1, sky: 1, src: '예보' }];
  const metarPastHours = [{ dt: 2000, T: -0.5, RH: 96, pty: 1, sky: 4 }];
  const { shadow, overrides } = icing.icingBuildMetarPastShadowHours(hours, metarPastHours, nowMs);
  check('2a. 기온이 METAR 값으로 교체', shadow[0].T === -0.5);
  check('2b. overrides에 1건 기록(기온·강수형태 변경)',
    overrides.length === 1 && overrides[0].base_T === 2 && overrides[0].metar_T === -0.5);
}

// 3. 미래 시각(dt >= nowMs)은 METAR가 있어도 건드리지 않음 — 미래는 METAR가 존재할 수 없음
{
  const hours = [{ dt: 20000, T: 2, RH: 70, pty: 0, pcp: 0, wsd: 1, sky: 1, src: '예보' }];
  const metarPastHours = [{ dt: 20000, T: -5, RH: 99, pty: 3, sky: 4 }]; // 테스트용 비정상 입력(실제로는 발생 안 함)
  const { shadow, overrides } = icing.icingBuildMetarPastShadowHours(hours, metarPastHours, nowMs);
  check('3. 미래 시각은 그대로 유지', shadow[0].T === 2 && shadow[0].src === '예보' && overrides.length === 0);
}

// 4. 해당 시각 METAR 자료가 없으면 원래 값 그대로
{
  const hours = [{ dt: 3000, T: 2, RH: 70, pty: 0, pcp: 0, wsd: 1, sky: 1, src: '실황' }];
  const { shadow, overrides } = icing.icingBuildMetarPastShadowHours(hours, [], nowMs);
  check('4. METAR 자료 없음 -> 원래 값 그대로, overrides 없음',
    shadow[0].T === 2 && shadow[0].src === '실황' && overrides.length === 0);
}

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
