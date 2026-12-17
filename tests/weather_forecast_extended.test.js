/* [기상청 예보 활용 확대] SNO(신적설)·POP(강수확률) 파싱·전달, 강설 알림 문구, 기상특보
   알림(대설·한파) 경계 시험. 실제 KMA·카카오 네트워크 호출은 전혀 하지 않는다(모두 주입한
   가짜 함수로 대체). data/ 경로를 실제로 읽거나 쓰지 않도록 opts로 경로·fetch 함수를 주입한다. */
const n = require('../scripts/icing-notify.js');
const icing = n.loadIcingModule('dummy-key-not-used');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

// ===== 1. parseVilageFcst가 SNO·POP을 파싱하는지(api.js는 vm으로 전역에 로드되어 있음) =====
{
  // eslint-disable-next-line no-undef
  const items = [
    { fcstDate: '20261217', fcstTime: '0300', category: 'TMP', fcstValue: '-2' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'SKY', fcstValue: '4' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'PTY', fcstValue: '3' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'PCP', fcstValue: '1mm 미만' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'SNO', fcstValue: '3.0' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'POP', fcstValue: '80' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'REH', fcstValue: '90' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'WSD', fcstValue: '2.1' },
    { fcstDate: '20261217', fcstTime: '0300', category: 'VEC', fcstValue: '270' },
  ];
  // eslint-disable-next-line no-undef
  const { hourlyRows } = parseVilageFcst(items);
  const r = hourlyRows[0];
  check('1a. SNO 3.0 파싱', r.sno === 3.0, `sno=${r.sno}`);
  check('1b. POP 80 파싱', r.pop === 80, `pop=${r.pop}`);
}
{
  // eslint-disable-next-line no-undef
  const items = [
    { fcstDate: '20261217', fcstTime: '0600', category: 'TMP', fcstValue: '-1' },
    { fcstDate: '20261217', fcstTime: '0600', category: 'SKY', fcstValue: '4' },
    { fcstDate: '20261217', fcstTime: '0600', category: 'PTY', fcstValue: '3' },
    { fcstDate: '20261217', fcstTime: '0600', category: 'PCP', fcstValue: '강수없음' },
    { fcstDate: '20261217', fcstTime: '0600', category: 'SNO', fcstValue: '적설없음' },
    { fcstDate: '20261217', fcstTime: '0600', category: 'POP', fcstValue: '0' },
  ];
  // eslint-disable-next-line no-undef
  const { hourlyRows } = parseVilageFcst(items);
  check('1c. "적설없음" -> sno=0', hourlyRows[0].sno === 0);
}

// ===== 2. sixHourSnowOrFreezingRainUpgrade — SNO 포함 시 눈 깊이 표시용 snoCm 산출 =====
{
  const nowMs = icing.icingKstMs(2026, 11, 17, 10, 0);
  const forecastHourly = [
    { dt: icing.icingFmtDateTime(icing.icingKstMs(2026, 11, 17, 12, 0)), T: -1, REH: 90, PTY: 3, PCP: 1, POP: 90, SNO: 2.0 },
    { dt: icing.icingFmtDateTime(icing.icingKstMs(2026, 11, 17, 13, 0)), T: -1, REH: 90, PTY: 3, PCP: 1, POP: 90, SNO: 3.5 },
  ];
  const hit = n.sixHourSnowOrFreezingRainUpgrade(forecastHourly, nowMs, icing);
  check('2a. 눈 예보 감지', hit.trigger && hit.isSnow);
  check('2b. 최대 적설(3.5cm) snoCm에 반영', hit.snoCm === 3.5, `snoCm=${hit.snoCm}`);
  const msg = n.buildDaytimeSnowMessage(hit, '10:05');
  check('2c. 메시지에 "눈 3.5cm 예상" 포함', msg.includes('눈 3.5cm 예상'), msg);
}
{
  // SNO 없음(0 또는 미제공)이면 문구에 추가하지 않음
  const nowMs = icing.icingKstMs(2026, 11, 17, 10, 0);
  const forecastHourly = [
    { dt: icing.icingFmtDateTime(icing.icingKstMs(2026, 11, 17, 12, 0)), T: -1, REH: 90, PTY: 3, PCP: 1, POP: 90, SNO: 0 },
  ];
  const hit = n.sixHourSnowOrFreezingRainUpgrade(forecastHourly, nowMs, icing);
  const msg = n.buildDaytimeSnowMessage(hit, '10:05');
  check('2d. 적설 0이면 문구에 "cm 예상" 없음', !msg.includes('cm 예상'));
}
{
  // 비(눈 아님) 트리거는 isSnow=false라 SNO가 있어도 문구에 안 붙음(규칙: 강설일 때만)
  const nowMs = icing.icingKstMs(2026, 11, 17, 10, 0);
  const forecastHourly = [
    { dt: icing.icingFmtDateTime(icing.icingKstMs(2026, 11, 17, 12, 0)), T: 0.5, REH: 90, PTY: 1, PCP: 1, POP: 90, SNO: 1.0 },
  ];
  const hit = n.sixHourSnowOrFreezingRainUpgrade(forecastHourly, nowMs, icing);
  check('2e. 1℃ 이하 비 트리거(눈 아님)', hit.trigger && !hit.isSnow);
  check('2f. 눈이 아니므로 snoCm=null', hit.snoCm === null);
}

// ===== 3. computeCorePeriodMaxPop — 판정 기록 전용, judge() 미반영 =====
{
  const target = '2026-12-18';
  const d0 = icing.icingKstMs(2026, 11, 18, 0, 0);
  const H = 3600000;
  const res = {
    target,
    forecast_hourly: [
      { dt: icing.icingFmtDateTime(d0 - 20 * H), T: 5, REH: 50, PTY: 0, PCP: 0, POP: 99 }, // 핵심 구간(전날 12시~) 밖
      { dt: icing.icingFmtDateTime(d0 - 10 * H), T: 2, REH: 70, PTY: 0, PCP: 0, POP: 40 },
      { dt: icing.icingFmtDateTime(d0 + 3 * H), T: 0, REH: 90, PTY: 1, PCP: 1, POP: 70 },
      { dt: icing.icingFmtDateTime(d0 + 15 * H), T: 5, REH: 50, PTY: 0, PCP: 0, POP: 95 }, // 핵심 구간 밖
    ],
  };
  const maxPop = n.computeCorePeriodMaxPop(res, icing);
  check('3a. 핵심 구간(전날 12시~당일 09시) 안의 최대 POP만 반영(70)', maxPop === 70, `maxPop=${maxPop}`);
}
{
  const res = { target: '2026-12-18', forecast_hourly: [] };
  check('3b. forecast_hourly 없음 -> null', n.computeCorePeriodMaxPop(res, icing) === null);
}

// ===== 3c. res.ultra_shadow가 appendIcingLog의 ultra_shadow_* 필드로 그대로 기록되는지 =====
// appendIcingLog는 실제 data/icing-log/*.json에 쓰므로, fs.writeFileSync·mkdirSync·readFileSync를
// 이 프로세스 안에서만 잠깐 가로채 실제 파일을 전혀 건드리지 않고 기록될 내용만 캡처한다.
{
  const fs = require('fs');
  function withCapturedWrite(fn) {
    const origWrite = fs.writeFileSync, origMkdir = fs.mkdirSync, origRead = fs.readFileSync;
    let captured = null;
    fs.mkdirSync = () => {};
    fs.readFileSync = () => '[]';
    fs.writeFileSync = (file, content) => { captured = JSON.parse(content); };
    try { fn(); } finally {
      fs.writeFileSync = origWrite; fs.mkdirSync = origMkdir; fs.readFileSync = origRead;
    }
    return captured;
  }
  const baseRes = {
    target: '2026-12-18', level: 0, level_name: '정상', types: [], downgrade_types: [],
    base: '2026-12-17 20:00', morning_min_temp: 3, night_min_temp: 5,
  };

  // 스위치 꺼짐(또는 그림자 계산이 자료 부족으로 실패)일 때의 모양 — available:false
  {
    const res = Object.assign({}, baseRes, { ultra_shadow: { available: false } });
    const log = withCapturedWrite(() => { n.appendIcingLog(res, false, null, false, '2026-12-17 20:21', null, null, icing); });
    const e = log[log.length - 1];
    check('3c. ultra_shadow 미가용 -> ultra_shadow_available=false, level/types는 null/[]',
      e.ultra_shadow_available === false && e.ultra_shadow_level === null && JSON.stringify(e.ultra_shadow_types) === '[]');
  }

  // 켜져 있고 그림자 판정이 실제 판정과 달라진 경우
  {
    const res = Object.assign({}, baseRes, {
      ultra_shadow: {
        available: true, window_hours: 6, level: 2, level_name: '주의', types: ['서리'],
        differs: true, pty_overrides: [{ dt: 123, base_pty: 0, ultra_pty: 3, chosen_pty: 3 }],
      },
    });
    const log = withCapturedWrite(() => { n.appendIcingLog(res, false, null, false, '2026-12-17 20:21', null, null, icing); });
    const e = log[log.length - 1];
    check('3d. ultra_shadow 가용 + 실제 판정과 다름 -> 필드 그대로 기록',
      e.ultra_shadow_available === true && e.ultra_shadow_level === 2 && e.ultra_shadow_level_name === '주의'
      && JSON.stringify(e.ultra_shadow_types) === JSON.stringify(['서리']) && e.ultra_shadow_differs === true
      && e.ultra_shadow_pty_overrides.length === 1);
    // 판정 기록의 실제 level(res.level=0)은 그림자 값(2)과 다르게 그대로 유지되는지(미반영 확인)
    check('3e. 실제 판정(level=0)은 그림자 값에 영향받지 않음', e.level === 0 && e.level_name === '정상');
  }
}

// ===== 4. 기상특보(대설·한파) 알림 — 발표 1회·반복 없음·해제 1회 =====
{
  check('4a. 유형 필터링: 대설경보 -> 대설', n.diffWeatherWarnings({}, n.pickWeatherWarningsOfInterest([{ wrnTitle: '대설경보', area: '부산서부', tmFc: 't1' }])).length === 1);
  check('4b. 무관 유형(안개)은 무시', Object.keys(n.pickWeatherWarningsOfInterest([{ wrnTitle: '안개경보', area: '부산', tmFc: 't1' }])).length === 0);
}
{
  const state = {};
  const now1 = n.pickWeatherWarningsOfInterest([{ wrnTitle: '대설주의보', area: '부산서부', tmFc: 't1' }]);
  const ev1 = n.diffWeatherWarnings(state, now1);
  check('4c. 첫 발표 -> new 이벤트 1건', ev1.length === 1 && ev1[0].kind === 'new');

  // 같은 특보가 이어지면(반영된 state로 비교) 이벤트 없음(반복 발송 금지)
  state['대설'] = { wrnTitle: '대설주의보', area: '부산서부', tmFc: 't1' };
  const ev2 = n.diffWeatherWarnings(state, now1);
  check('4d. 같은 특보 유지 -> 이벤트 없음(반복 발송 금지)', ev2.length === 0);

  // 경보로 격상 -> 새 통보로 보고 다시 1회
  const now2 = n.pickWeatherWarningsOfInterest([{ wrnTitle: '대설경보', area: '부산서부', tmFc: 't2' }]);
  const ev3 = n.diffWeatherWarnings(state, now2);
  check('4e. 주의보 -> 경보 격상 -> new 이벤트(다시 1회)', ev3.length === 1 && ev3[0].kind === 'new' && ev3[0].w.wrnTitle === '대설경보');

  // 해제 -> cleared 이벤트
  state['대설'] = { wrnTitle: '대설경보', area: '부산서부', tmFc: 't2' };
  const ev4 = n.diffWeatherWarnings(state, {});
  check('4f. 특보 해제 -> cleared 이벤트 1건', ev4.length === 1 && ev4[0].kind === 'cleared');
}
{
  // checkWeatherWarningAlert 통합 — 실제 네트워크·카카오 호출 없이 주입 함수로 검증
  // 실제 data/ 경로 금지 원칙 준수: statePath를 테스트 전용 경로로 지정(실제로는 쓰지 않음 —
  // saveKakao를 모킹해 stateChanged일 때만 저장 로직이 타는지 메모리상에서 확인)
  const calls = { friend: 0, me: 0 };
  const fakeRefresh = async () => 'tok';
  const fakeFriend = async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; };
  const fakeMemo = async () => { calls.me++; };
  const fakeFetch = async () => [{ wrnTitle: '한파주의보', area: '부산', tmFc: 't9' }];
  // 상태 로딩은 빈 state(최초)로 시작 — loadWeatherWarningState(statePath)가 실제 파일을 읽으려
  // 하므로 존재하지 않는 임시 경로를 줘서 항상 {}로 시작하게 한다(실제 data/ 미사용).
  const tmpStatePath = require('path').join(require('os').tmpdir(), `__test_wrn_state_${Date.now()}.json`);
  n.checkWeatherWarningAlert('10:05', false, 'k', 's', 't', {
    fetchWeatherWarning: fakeFetch, statePath: tmpStatePath,
    refreshKakaoToken: fakeRefresh, sendKakaoFriendMessage: fakeFriend, sendKakaoMemo: fakeMemo,
  })
    .then(() => {
      const saved = n.loadWeatherWarningState(tmpStatePath);
      check('5a. 발표 시 친구·나에게 모두 발송 시도', calls.friend === 1 && calls.me === 1);
      check('5b. 성공 후 상태 파일에 한파 기록됨', saved['한파'] && saved['한파'].wrnTitle === '한파주의보');
      try { require('fs').unlinkSync(tmpStatePath); } catch (e) { /* 무시 */ }
      console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
      process.exit(fail > 0 ? 1 : 0);
    })
    .catch(e => {
      fail++;
      console.log('FAIL: 5. checkWeatherWarningAlert 통합 시험 중 예외 -> ' + (e && e.message ? e.message : e));
      console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
      process.exit(1);
    });
}
