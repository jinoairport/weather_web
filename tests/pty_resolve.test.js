/* ===================================================
   [실시간 pty_unknown 보완, 2026-12-23] 사상 AWS로 메운 시간의 강수형태(pty)를 같은 시각 METAR
   wx 코드 또는 습구온도로 보강하는 resolveAws904Pty·metarWxAtHour, 어는비(FZRA/FZDZ) 그림자
   기록용 detectMetarFreezingRain을 검증한다. 전부 순수 함수라 실제 data/ 경로를 건드리지 않음.
   실행: node tests/pty_resolve.test.js
   =================================================== */
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

const icing = n.loadIcingModule('dummy-key-for-test');

// ==================== 1) metarWxToPty ====================
check('1a. RA -> 비(1)', n.metarWxToPty('RA') === 1);
check('1b. SN -> 눈(3)', n.metarWxToPty('SN') === 3);
check('1c. RA SN(섞임) -> 비/눈(2)', n.metarWxToPty('RA SN') === 2);
check('1d. 코드 없음 -> 0', n.metarWxToPty('') === 0);
check('1e. FZRA도 RA 포함이라 비(1)로 분류(숫자는 그대로, frz만 별도)', n.metarWxToPty('FZRA') === 1);

// ==================== 2) metarWxAtHour ====================
{
  const obs = { '1000': { metar: { wx: ['RA', 'BR'] } } };
  check('2a. 해당 시각에 metar.wx 있음 -> 그대로', JSON.stringify(n.metarWxAtHour(obs, 1000)) === JSON.stringify(['RA', 'BR']));
  check('2b. 해당 시각 없음 -> null', n.metarWxAtHour(obs, 2000) === null);
  check('2c. metar는 있는데 wx가 빈 배열 -> null', n.metarWxAtHour({ '3000': { metar: { wx: [] } } }, 3000) === null);
  check('2d. metar 자체가 없음 -> null', n.metarWxAtHour({ '4000': {} }, 4000) === null);
}

// ==================== 3) resolveAws904Pty ====================
{
  // 3a. METAR wx 있음(RA) -> pty=1, frz=false, pty_unknown=false
  const r = n.resolveAws904Pty(['RA'], 1.2, 0.5, 90, icing);
  check('3a. METAR wx=RA -> pty=1,frz=false,unknown=false', r.pty === 1 && r.pty_frz === false && r.pty_unknown === false, JSON.stringify(r));
}
{
  // 3b. METAR wx 있음(SN) -> pty=3
  const r = n.resolveAws904Pty(['SN'], 0.5, -1, 90, icing);
  check('3b. METAR wx=SN -> pty=3', r.pty === 3 && r.pty_frz === false, JSON.stringify(r));
}
{
  // 3c. METAR wx 있음(RA+SN 섞임) -> pty=2(진눈깨비)
  const r = n.resolveAws904Pty(['RA', 'SN'], 0.8, 0, 95, icing);
  check('3c. METAR wx=RA+SN -> pty=2', r.pty === 2, JSON.stringify(r));
}
{
  // 3d. METAR wx=FZRA -> pty=1(비와 동일 수치), frz=true로 표시만 구분
  const r = n.resolveAws904Pty(['FZRA'], 0.3, -0.5, 95, icing);
  check('3d. METAR wx=FZRA -> pty=1,frz=true', r.pty === 1 && r.pty_frz === true, JSON.stringify(r));
}
{
  // 3e. METAR wx=FZDZ -> pty=1, frz=true
  const r = n.resolveAws904Pty(['FZDZ'], 0.1, -1, 95, icing);
  check('3e. METAR wx=FZDZ -> pty=1,frz=true', r.pty === 1 && r.pty_frz === true, JSON.stringify(r));
}
{
  // 3f. METAR wx 없음, pcp>0, 습구 <=1(한랭·고습) -> pty=3(눈·진눈깨비)
  const r = n.resolveAws904Pty(null, 1.0, -2, 95, icing);
  check('3f. wx 없음·pcp>0·습구<=1 -> pty=3', r.pty === 3 && r.pty_unknown === false, JSON.stringify(r));
}
{
  // 3g. METAR wx 없음, pcp>0, 습구 >1(따뜻) -> pty=1(비)
  const r = n.resolveAws904Pty(null, 1.0, 10, 60, icing);
  check('3g. wx 없음·pcp>0·습구>1 -> pty=1', r.pty === 1 && r.pty_unknown === false, JSON.stringify(r));
}
{
  // 3h. METAR wx 없음, pcp>0, 습구 계산 불가(RH 없음) -> 기존처럼 pty=0, pty_unknown=true
  const r = n.resolveAws904Pty(null, 1.0, 5, null, icing);
  check('3h. wx 없음·습구 계산 불가 -> pty=0,unknown=true(회귀)', r.pty === 0 && r.pty_unknown === true, JSON.stringify(r));
}
{
  // 3i. METAR wx 없음, pcp=0 -> 강수 자체가 없으므로 pty=0, pty_unknown=false
  const r = n.resolveAws904Pty(null, 0, 3, 80, icing);
  check('3i. wx 없음·pcp=0 -> pty=0,unknown=false', r.pty === 0 && r.pty_unknown === false, JSON.stringify(r));
}

// ==================== 4) detectMetarFreezingRain ====================
{
  const r = n.detectMetarFreezingRain({ metar: { wx: ['FZRA'], obs_time_utc: '2026-12-23T00:00Z' } });
  check('4a. wx에 FZRA -> flag=true, obs_time_utc 그대로', r.flag === true && r.obsTimeUtc === '2026-12-23T00:00Z', JSON.stringify(r));
}
{
  const r = n.detectMetarFreezingRain({ metar: { wx: ['RA'], obs_time_utc: '2026-12-23T00:00Z' } });
  check('4b. wx에 RA만(어는비 아님) -> flag=false, obsTimeUtc=null', r.flag === false && r.obsTimeUtc === null, JSON.stringify(r));
}
{
  const r = n.detectMetarFreezingRain(null);
  check('4c. liveObs 자체가 null -> flag=false', r.flag === false && r.obsTimeUtc === null, JSON.stringify(r));
}
{
  const r = n.detectMetarFreezingRain({ metar: { wx: null } });
  check('4d. wx가 null -> flag=false(안전)', r.flag === false, JSON.stringify(r));
}

console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
