/* [그림자] 초단기예보 0~6시간 활용(2026-12-17) 경계 시험.
   icingBuildUltraShadowHours/ptyHazardRank는 순수 함수라 네트워크·파일 접근이 전혀 없다.
   icingRunJudge 안의 스위치(ULTRA_SRT_FCST_SHADOW_ENABLED) 기본값이 false인지도 확인한다 —
   꺼져 있으면 운영 판정·알림에는 이 기능이 전혀 관여하지 않는다(회귀 없음 보증). */
const icing = require('../js/icing.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

check('0. 기본 스위치는 off(운영 판정·알림 무관)', icing.ULTRA_SRT_FCST_SHADOW_ENABLED === false);

// 1. PTY 위험도 순위: 없음 < 비류 < 비/눈 섞임 < 눈류
check('1a. 없음(0) < 비(1)', icing.ptyHazardRank(0) < icing.ptyHazardRank(1));
check('1b. 비(1) < 비/눈(2)', icing.ptyHazardRank(1) < icing.ptyHazardRank(2));
check('1c. 비/눈(2) < 눈(3)', icing.ptyHazardRank(2) < icing.ptyHazardRank(3));
check('1d. 소나기(4)·빗방울(5)는 비(1)와 동급', icing.ptyHazardRank(4) === icing.ptyHazardRank(1) && icing.ptyHazardRank(5) === icing.ptyHazardRank(1));
check('1e. 빗방울눈날림(6)은 비/눈(2)과 동급, 눈날림(7)은 눈(3)과 동급',
  icing.ptyHazardRank(6) === icing.ptyHazardRank(2) && icing.ptyHazardRank(7) === icing.ptyHazardRank(3));

// 2. 초단기예보가 더 위험한 강수형태를 예보하면 그쪽 채택, 기온 등은 초단기예보 우선
{
  const hours = [{ dt: 1000, T: 1, RH: 80, pty: 0, pcp: 0, wsd: 2, sky: 1, src: '예보' }];
  const ultra = [{ dt: 1000, T: 0.2, RH: 88, pty: 3, pcp: 1.5, wsd: 1.5, sky: 4, src: '초단기예보' }];
  const { shadow, overrides } = icing.icingBuildUltraShadowHours(hours, ultra);
  check('2a. 단기예보(없음) vs 초단기예보(눈) -> 더 위험한 눈(3) 채택', shadow[0].pty === 3, `pty=${shadow[0].pty}`);
  check('2b. 기온은 초단기예보 값으로 교체', shadow[0].T === 0.2, `T=${shadow[0].T}`);
  check('2c. 교체 내역(overrides)에 1건 기록', overrides.length === 1 && overrides[0].chosen_pty === 3);
}

// 3. 반대로 단기예보가 더 위험하면(초단기예보가 더 약하게 예보) 단기예보 쪽 유지
{
  const hours = [{ dt: 2000, T: -3, RH: 90, pty: 3, pcp: 2, wsd: 1, sky: 4, src: '예보' }];
  const ultra = [{ dt: 2000, T: -1, RH: 85, pty: 0, pcp: 0, wsd: 2, sky: 1, src: '초단기예보' }];
  const { shadow, overrides } = icing.icingBuildUltraShadowHours(hours, ultra);
  check('3a. 단기예보(눈) vs 초단기예보(없음) -> 더 위험한 단기예보 눈(3) 유지', shadow[0].pty === 3, `pty=${shadow[0].pty}`);
  check('3b. 강수량도 더 큰 쪽(단기예보 2mm) 유지', shadow[0].pcp === 2, `pcp=${shadow[0].pcp}`);
  check('3c. 기온은 그래도 초단기예보 값 적용(강수형태와 별개 규칙)', shadow[0].T === -1);
  check('3d. 강수형태가 바뀌지 않았으므로 overrides 없음', overrides.length === 0);
}

// 4. 이미 지난 시각(실황)은 초단기예보가 있어도 건드리지 않음
{
  const hours = [{ dt: 3000, T: -5, RH: 95, pty: 1, pcp: 0, wsd: 1, sky: 4, src: '실황' }];
  const ultra = [{ dt: 3000, T: 10, RH: 10, pty: 0, pcp: 0, wsd: 10, sky: 1, src: '초단기예보' }];
  const { shadow } = icing.icingBuildUltraShadowHours(hours, ultra);
  check('4. 실황 시각은 초단기예보로 덮어쓰지 않음', shadow[0].T === -5 && shadow[0].src === '실황');
}

// 5. 초단기예보 자료가 없는 시각(6시간 밖)은 원래 값 그대로
{
  const hours = [{ dt: 4000, T: 2, RH: 70, pty: 0, pcp: 0, wsd: 2, sky: 1, src: '예보' }];
  const { shadow, overrides } = icing.icingBuildUltraShadowHours(hours, []);
  check('5. 초단기예보 자료 없음 -> 원래 단기예보 값 그대로, overrides 없음',
    shadow[0].T === 2 && shadow[0].src === '예보' && overrides.length === 0);
}

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
