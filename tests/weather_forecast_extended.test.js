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

async function fetchWeatherWarningWithT6(t6, opts) {
  const o = opts || {};
  const orig = global.fetch;
  const listCode = o.listCode || '00';
  const msgCode = o.msgCode || '00';
  const listResp = {
    response: {
      header: { resultCode: listCode, resultMsg: 'OK' },
      body: { items: { item: [{ stnId: '159', tmFc: '202612251200' }] } },
    },
  };
  const msgResp = {
    response: {
      header: { resultCode: msgCode, resultMsg: 'OK' },
      body: { items: { item: [{ tmSeq: '1', tmFc: '202612251200', t6 }] } },
    },
  };
  global.fetch = async (url) => {
    if (String(url).includes('getWthrWrnList')) return { ok: true, json: async () => listResp };
    if (String(url).includes('getWthrWrnMsg')) return { ok: true, json: async () => msgResp };
    return { ok: false };
  };
  try {
    // eslint-disable-next-line no-undef
    return await fetchWeatherWarning();
  } finally {
    global.fetch = orig;
  }
}
/* 기상특보 fetch 모킹 헬퍼 — 배열에 listFailed·failedStnIds·explicitClears를 js/api.js의
   실제 반환 모양대로 덧붙인다(JSON.stringify는 인덱스 요소만 직렬화하므로 저장 자료에는
   영향 없음, 기존 코드와 동일). wrnTitle 항목에 stnId를 넣어 두면(부산 stnId='159' 가정)
   checkWeatherWarningAlert가 "그 특보를 낸 stnId" 신뢰성 판단에 쓴다. */
function fakeWarnings(list, opts) {
  const o = opts || {};
  const r = (list || []).slice();
  r.listFailed = !!o.listFailed;
  r.failedStnIds = o.failedStnIds || [];
  r.explicitClears = o.explicitClears || [];
  return r;
}
function tmpStatePath() {
  return require('path').join(require('os').tmpdir(), `__test_wrn_state_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
}

async function runWeatherWarningScenarios() {
  const MIN = 60 * 1000;
  const base = Date.now();

  // ===== 4g. [②] 명시적 해제(explicitClears)는 부산(공항 wrnKeys) 매칭 지역에만 적용 =====
  // fetchWrnList/fetchWeatherWarning(js/api.js, vm 전역 로드됨)의 실제 지역 매칭 경로를
  // 그대로 태워 검증 — getWthrWrnList·getWthrWrnMsg만 global.fetch로 모킹.
  {
    const r1 = await fetchWeatherWarningWithT6('o 한파주의보해제 : 경상남도, 울산광역시');
    check('4g. 경남·울산만 해제 -> 부산과 무관, explicitClears 비어있음', (r1.explicitClears || []).length === 0, JSON.stringify(r1.explicitClears));

    const r2 = await fetchWeatherWarningWithT6('o 한파주의보해제 : 부산');
    check('4g. 부산 전체 해제 -> explicitClears에 한파 포함', (r2.explicitClears || []).some(c => c.type === '한파'));
  }

  // ===== 4g-2. [matchCityInRegion 제외 문구 수정, 2026-12-30] 광역시급 키('부산')가 isExcl을
  //      무시해 "강서구 제외"에서도 매칭되던 버그 수정 — 발표·해제 둘 다 확인
  {
    // 강서구(공항 소재 구) 제외 -> 해당 없음(발표도 explicitClears에 안 잡혀야 함 — 매칭 자체가 0)
    const rExclAirport = await fetchWeatherWarningWithT6('o 한파주의보 : 부산(강서구 제외)');
    check('4g-2a. 부산(강서구 제외) 발표 -> 해당 없음(매칭 0)', rExclAirport.length === 0, JSON.stringify(rExclAirport));

    // 다른 구(부산동부)만 제외 -> 강서구는 그대로 포함되므로 해당(매칭됨)
    const rExclOther = await fetchWeatherWarningWithT6('o 한파주의보 : 부산(부산동부 제외)');
    check('4g-2b. 부산(부산동부 제외) 발표 -> 해당(강서구는 제외 안 됨)', rExclOther.some(w => w.wrnTitle === '한파주의보'), JSON.stringify(rExclOther));

    // 해제도 동일 — 강서구 제외된 해제 문구는 애초에 우리 지역 해제가 아님(explicitClears 비어있음)
    const rClearExclAirport = await fetchWeatherWarningWithT6('o 한파주의보해제 : 부산(강서구 제외)');
    check('4g-2c. 부산(강서구 제외) 해제 -> explicitClears 비어있음(해당 없음)', (rClearExclAirport.explicitClears || []).length === 0, JSON.stringify(rClearExclAirport.explicitClears));

    // 다른 구만 제외된 해제는 여전히 우리 지역 해제로 잡힘
    const rClearExclOther = await fetchWeatherWarningWithT6('o 한파주의보해제 : 부산(부산동부 제외)');
    check('4g-2d. 부산(부산동부 제외) 해제 -> explicitClears에 한파 포함(해당)', (rClearExclOther.explicitClears || []).some(c => c.type === '한파'), JSON.stringify(rClearExclOther.explicitClears));
  }

  // ===== 4h. [조회실패 판정 보강, 2026-12-28] HTTP 200이어도 resultCode로 실패·정상자료없음을
  //      구분한다(fetchWrnList/fetchWeatherWarning 실제 pipeline, getWthrWrnList·getWthrWrnMsg 모킹) =====
  {
    // 목록(getWthrWrnList) resultCode가 정상(00)도 자료없음(03)도 아니면 — 조회 실패(listFailed)
    const rListErr = await fetchWeatherWarningWithT6('o 한파주의보 : 부산', { listCode: '22' }); // 22=한도초과 예시
    check('4h-1. 목록 resultCode=22(오류) -> listFailed=true', rListErr.listFailed === true, `listFailed=${rListErr.listFailed}`);
    check('4h-1b. 목록 조회 실패 -> items 비어있음(해제로 오판 금지)', rListErr.length === 0);

    // 목록 resultCode=03(정상, 전국에 특보 없음) -> 실패 아님, 그냥 빈 목록
    const rListNoData = await fetchWeatherWarningWithT6('o 한파주의보 : 부산', { listCode: '03' });
    check('4h-2. 목록 resultCode=03(정상 자료없음) -> listFailed=false', rListNoData.listFailed === false, `listFailed=${rListNoData.listFailed}`);
    check('4h-2b. resultCode=03 -> items도 비어있음(정상)', rListNoData.length === 0);

    // 목록 resultCode=00인데 items가 없음(예상 밖) -> 조회 실패로 처리
    const orig = global.fetch;
    global.fetch = async (url) => {
      if (String(url).includes('getWthrWrnList')) {
        return { ok: true, json: async () => ({ response: { header: { resultCode: '00' }, body: { items: {} } } }) };
      }
      return { ok: false };
    };
    let rEmptyOk;
    try {
      // eslint-disable-next-line no-undef
      rEmptyOk = await fetchWeatherWarning();
    } finally {
      global.fetch = orig;
    }
    check('4h-3. 목록 resultCode=00인데 items 없음(예상 밖) -> listFailed=true', rEmptyOk.listFailed === true, `listFailed=${rEmptyOk.listFailed}`);

    // 통보문(getWthrWrnMsg) resultCode가 정상도 자료없음도 아니면 -> 그 stnId만 failedStnIds
    const rMsgErr = await fetchWeatherWarningWithT6('o 한파주의보 : 부산', { msgCode: '99' });
    check('4h-4. 통보문 resultCode=99(오류) -> failedStnIds에 159 포함', (rMsgErr.failedStnIds || []).includes('159'), JSON.stringify(rMsgErr.failedStnIds));

    // 통보문 resultCode=03(정상, 이 지점 통보문 없음) -> 실패 아님
    const rMsgNoData = await fetchWeatherWarningWithT6('o 한파주의보 : 부산', { msgCode: '03' });
    check('4h-5. 통보문 resultCode=03(정상 자료없음) -> failedStnIds 비어있음', (rMsgNoData.failedStnIds || []).length === 0, JSON.stringify(rMsgNoData.failedStnIds));
    check('4h-5b. 통보문 자료없음 -> items도 비어있음(이 지점 특보 없음, 실패 아님)', rMsgNoData.length === 0);

    // 정상(00/00) 경로는 기존처럼 특보가 그대로 파싱됨(회귀)
    const rOk = await fetchWeatherWarningWithT6('o 한파주의보 : 부산');
    check('4h-6. 회귀: resultCode 둘 다 00 -> 정상 파싱(한파주의보 포함)', rOk.some(w => w.wrnTitle === '한파주의보'), JSON.stringify(rOk));
  }

  // ===== 5. checkWeatherWarningAlert 통합 — 발표 1회·반복 없음 =====
  {
    const calls = { friend: 0, me: 0 };
    const fakeRefresh = async () => 'tok';
    const fakeFriend = async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; };
    const fakeMemo = async () => { calls.me++; };
    const fakeFetch = async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't9' }]);
    const statePath = tmpStatePath();
    await n.checkWeatherWarningAlert('10:05', base, false, 'k', 's', 't', 10, {
      fetchWeatherWarning: fakeFetch, statePath,
      refreshKakaoToken: fakeRefresh, sendKakaoFriendMessage: fakeFriend, sendKakaoMemo: fakeMemo,
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('5a. 발표 시 친구·나에게 모두 발송 시도', calls.friend === 1 && calls.me === 1);
    check('5b. 성공 후 상태 파일에 한파 기록됨', saved['한파'] && saved['한파'].wrnTitle === '한파주의보');
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // ===== 6. 거짓 해제 방지 =====
  // 6a. 목록 조회(getWthrWrnList) 자체가 실패 — 상태·알림 모두 변경 없음
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    await n.checkWeatherWarningAlert('10:05', base, false, 'k', 's', 't', 10, {
      fetchWeatherWarning: async () => fakeWarnings([], { listFailed: true }), statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6a. 목록 조회 실패 -> 알림 없음', calls.friend === 0 && calls.me === 0);
    check('6a. 목록 조회 실패 -> 상태 그대로(한파 유지, 거짓 해제 아님)', saved['한파'] && saved['한파'].wrnTitle === '한파주의보');
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6a-2. [①] 일부 통보문 조회만 실패해도, 성공한 통보문에 부산 특보가 있으면 즉시 발표
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    await n.checkWeatherWarningAlert('10:05', base, false, 'k', 's', 't', 10, {
      fetchWeatherWarning: async () => fakeWarnings(
        [{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }],
        { failedStnIds: ['108'] }, // 서울 등 무관 지역 stnId만 실패
      ),
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6a-2. 무관 지역 통보문 실패해도 부산 특보는 즉시 발표', calls.friend === 1 && calls.me === 1);
    check('6a-2. 상태에 부산 stnId 기록됨', saved['한파'] && saved['한파'].stnId === '159');
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6a-3. [①] 부산을 낸 stnId 자체가 실패하면 "특보 없음"을 신뢰하지 않고 보류만 유지
  //        (무관 지역 stnId가 계속 실패해도 부산 해제가 계속 막히지 않는지도 함께 확인)
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } }, statePath);
    const opts = {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    // 부산(159) 통보문 조회 자체가 실패 -> 이번 "특보 없음"은 무시(미확인 횟수 증가 없음)
    await n.checkWeatherWarningAlert('10:30', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { failedStnIds: ['159'] }),
    });
    let saved = n.loadWeatherWarningState(statePath);
    check('6a-3. 관련 stnId 실패 -> 미확인 횟수 증가 없음(보류 없음)', !saved.__clearPending || !saved.__clearPending['한파']);
    check('6a-3. 관련 stnId 실패 -> 알림 없음, 상태 유지', calls.friend === 0 && calls.me === 0 && saved['한파']);
    // 무관 지역(108) stnId가 반복 실패해도, 이후 부산(159)이 정상 조회되면 해제가 그대로 진행
    await n.checkWeatherWarningAlert('11:00', base + 10 * 60 * 1000, false, 'k', 's', 't', 11, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { failedStnIds: ['108'] }),
    });
    await n.checkWeatherWarningAlert('12:20', base + 80 * 60 * 1000, false, 'k', 's', 't', 12, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { failedStnIds: ['108'] }),
    });
    saved = n.loadWeatherWarningState(statePath);
    check('6a-3. 무관 stnId(108) 반복 실패는 부산 해제를 막지 않음(2회+60분 경과로 해제)', !saved['한파']);
    check('6a-3. 해제 알림 1회 발송됨', calls.friend === 1 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6b. 1회 미확인 후 복귀 — 해제 알림 없음, 재발표 알림도 없음(같은 통보 유지)
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    const opts = {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    await n.checkWeatherWarningAlert('11:00', base, false, 'k', 's', 't', 11, { ...opts, fetchWeatherWarning: async () => fakeWarnings([]) });
    await n.checkWeatherWarningAlert('11:30', base + 30 * MIN, false, 'k', 's', 't', 11, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1' }]),
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6b. 1회 미확인 후 복귀 -> 알림 없음(해제·재발표 모두 없음)', calls.friend === 0 && calls.me === 0);
    check('6b. 복귀 후 보류 상태 정리됨', !saved.__clearPending || !saved.__clearPending['한파']);
    check('6b. 한파 상태 그대로 유지', saved['한파'] && saved['한파'].wrnTitle === '한파주의보');
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6c. 2회 연속 미확인이지만 60분 미경과 -> 아직 해제 안 함
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    const opts = {
      statePath, fetchWeatherWarning: async () => fakeWarnings([]),
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    await n.checkWeatherWarningAlert('12:00', base, false, 'k', 's', 't', 12, opts); // miss 1
    await n.checkWeatherWarningAlert('12:20', base + 20 * MIN, false, 'k', 's', 't', 12, opts); // miss 2, 경과 20분
    const saved = n.loadWeatherWarningState(statePath);
    check('6c. 2회 연속 미확인+60분 미경과 -> 아직 해제 보류', calls.friend === 0 && calls.me === 0 && saved['한파']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6d. 2회 연속 미확인 + 60분 이상 경과 -> 해제 확정(1회만)
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    const opts = {
      statePath, fetchWeatherWarning: async () => fakeWarnings([]),
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    await n.checkWeatherWarningAlert('13:00', base, false, 'k', 's', 't', 13, opts); // miss 1
    await n.checkWeatherWarningAlert('14:10', base + 70 * MIN, false, 'k', 's', 't', 14, opts); // miss 2, 경과 70분 -> 해제
    const saved = n.loadWeatherWarningState(statePath);
    check('6d. 2회+60분 경과 -> 해제 알림 1회', calls.friend === 1 && calls.me === 1);
    check('6d. 해제 후 상태에서 한파 제거됨', !saved['한파']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6e. 통보문에 해제가 명시되면("제외" 없이 "부산" 전체) 1회 미확인만으로도 즉시 해제
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    await n.checkWeatherWarningAlert('15:00', base, false, 'k', 's', 't', 15, {
      statePath, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산' }] }),
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6e. 통보문 명시 해제("부산" 전체, 제외 없음) -> 1회 미확인만으로 즉시 해제', calls.friend === 1 && calls.me === 1 && !saved['한파']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6e-2. [③, 지시 2026-12-28] 해제 문구에 "제외"가 있으면 즉시 해제하지 않고 일반 조건으로
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1' } }, statePath);
    const opts = {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    // 1회차 — "부산(강서구 제외) 해제" 명시, 하지만 "제외" 포함 -> 즉시 해제하지 않음
    await n.checkWeatherWarningAlert('16:00', base, false, 'k', 's', 't', 16, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산(강서구 제외)' }] }),
    });
    let saved = n.loadWeatherWarningState(statePath);
    check('6e-2. "강서구 제외" 해제 문구 -> 즉시 해제하지 않음(일반 조건으로 보류)', calls.friend === 0 && calls.me === 0 && saved['한파']);
    check('6e-2. 보류(__clearPending) 생성됨(일반 조건 진입)', saved.__clearPending && saved.__clearPending['한파'] && saved.__clearPending['한파'].misses === 1);
    // 2회차 — 같은 "제외" 해제가 반복되고 60분 경과 -> 일반 조건(2회+60분) 충족 -> 그제서야 해제
    await n.checkWeatherWarningAlert('17:10', base + 70 * MIN, false, 'k', 's', 't', 17, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산(강서구 제외)' }] }),
    });
    saved = n.loadWeatherWarningState(statePath);
    check('6e-2. 이후 일반 조건(2회+60분) 충족 시에는 해제됨', !saved['한파'] && calls.friend === 1 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6e-3. [③] "부산서부 제외" 해제 문구도 동일하게 즉시 해제하지 않음
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 대설: { wrnTitle: '대설주의보', area: '부산서부', tmFc: 't1' } }, statePath);
    await n.checkWeatherWarningAlert('09:00', base, false, 'k', 's', 't', 9, {
      statePath, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '대설', region: '부산(부산서부 제외)' }] }),
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6e-3. "부산서부 제외" 해제 문구 -> 즉시 해제하지 않음', calls.friend === 0 && calls.me === 0 && saved['대설']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6e-4. [②] 해제 문구와 함께 같은 조회에 부산의 같은 특보가 "유효"로 남아 있으면 해제 안 함
  // (명시 해제 유무와 무관하게, diffWeatherWarnings 자체가 이벤트를 만들지 않음 — 기존 보장 재확인)
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } }, statePath);
    await n.checkWeatherWarningAlert('18:00', base, false, 'k', 's', 't', 18, {
      statePath,
      fetchWeatherWarning: async () => fakeWarnings(
        [{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }], // 같은 통보 그대로 유효
        { explicitClears: [{ type: '한파', region: '부산(강서구 제외)' }] }, // 다른 하위지역은 해제 문구
      ),
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    });
    const saved = n.loadWeatherWarningState(statePath);
    check('6e-4. 같은 조회에 유효 특보 남아 있으면 해제 안 함(알림 없음)', calls.friend === 0 && calls.me === 0);
    check('6e-4. 상태도 그대로 유지(한파 활성)', saved['한파'] && saved['한파'].wrnTitle === '한파주의보');
    check('6e-4. 보류 상태도 생성되지 않음', !saved.__clearPending || !saved.__clearPending['한파']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // 6f. 2026-12-25~26 재현: 발표 1회 -> 중간 미확인 6회(해제 미확정) -> 실제 해제 1회
  // 카톡 발송 총합이 발표 1회분+해제 1회분(친구·나에게 각 1회씩, 총 2+2)만 나가야 함.
  {
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
    };
    // 발표
    await n.checkWeatherWarningAlert('09:00', base, false, 'k', 's', 't', 9, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1' }]),
    });
    check('6f. 발표 1회 발송', calls.friend === 1 && calls.me === 1);
    // 중간 미확인 6회(12분 간격 — 마지막 회차에서 misses=6, 경과=60분으로 해제 조건 충족)
    for (let i = 1; i <= 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await n.checkWeatherWarningAlert(`09:${12 * i}`, base + 12 * i * MIN, false, 'k', 's', 't', 9, {
        ...opts, fetchWeatherWarning: async () => fakeWarnings([]),
      });
    }
    const saved = n.loadWeatherWarningState(statePath);
    check('6f. 발표+해제 각 1회씩만 발송(친구)', calls.friend === 2, `friend=${calls.friend}`);
    check('6f. 발표+해제 각 1회씩만 발송(나에게)', calls.me === 2, `me=${calls.me}`);
    check('6f. 최종 상태 — 한파 해제됨', !saved['한파']);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }

  // ===== 7. 야간 보류 — 추적 상태 vs 알린 상태 비교(2026-12-30 재설계) =====
  // 한파(발표·해제·변경 전부)·대설 해제는 야간(22:00~07:59)에 비교·발송을 미루고 08시 이후
  // 재비교해 그때도 다르면 유형별 1통만 보낸다. 대설 발표(격상 포함)는 시간과 무관하게 즉시.
  function makeOpts(calls, statePath, extra) {
    return {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { calls.me++; },
      ...extra,
    };
  }
  {
    // 7a. 한파주의보 알림(주간) -> 23시 경보 격상(보류) -> 06시 해제(보류) -> 08시 해제 1통만
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('10:00', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7a. 10시 발표 즉시 발송', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('23:00', base + 13 * 60 * MIN, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파경보', area: '부산', tmFc: 't2', stnId: '159' }]),
    });
    check('7a. 23시 경보 격상 -> 보류(미발송)', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('06:00', base + 20 * 60 * MIN, false, 'k', 's', 't', 6, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산' }] }),
    });
    check('7a. 06시 해제도 보류(미발송)', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('08:00', base + 22 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([]),
    });
    check('7a. 08시 해제 1통만(누적 2)', calls.friend === 2 && calls.me === 2);
    await n.checkWeatherWarningAlert('09:00', base + 23 * 60 * MIN, false, 'k', 's', 't', 9, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([]),
    });
    check('7a. 09시 반복 없음', calls.friend === 2 && calls.me === 2);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7b. 한파주의보 알림 -> 23시 해제(보류) -> 05시 한파경보(보류) -> 08시 한파경보 발표 1통만
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('10:00', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    await n.checkWeatherWarningAlert('23:00', base + 13 * 60 * MIN, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산' }] }),
    });
    await n.checkWeatherWarningAlert('05:00', base + 19 * 60 * MIN, false, 'k', 's', 't', 5, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파경보', area: '부산', tmFc: 't2', stnId: '159' }]),
    });
    check('7b. 23시 해제·05시 격상 모두 보류(미발송)', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('08:00', base + 22 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파경보', area: '부산', tmFc: 't2', stnId: '159' }]),
    });
    check('7b. 08시 한파경보 발표 1통만(누적 2)', calls.friend === 2 && calls.me === 2);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7c. 한파주의보 알림 -> 23시 해제(보류) -> 05시 같은 한파주의보 재발표(보류)
    //     -> 08시 최종 1통 이하, 해제 알림은 없음
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('10:00', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7c. 10시 발표 1통', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('23:00', base + 13 * 60 * MIN, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산' }] }),
    });
    await n.checkWeatherWarningAlert('05:00', base + 19 * 60 * MIN, false, 'k', 's', 't', 5, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't3', stnId: '159' }]),
    });
    await n.checkWeatherWarningAlert('08:00', base + 22 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't3', stnId: '159' }]),
    });
    check('7c. 최종 1통 이하(해제 알림 없이 10시 발표만 유지)', calls.friend === 1 && calls.me === 1, `friend=${calls.friend}`);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7d. 대설주의보 알림 -> 23시 해제(보류) -> 05시 재발표(즉시) -> 08시 해제 없음
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('10:00', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '대설주의보', area: '부산서부', tmFc: 't1', stnId: '159' }]),
    });
    check('7d. 10시 발표 1통', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('23:00', base + 13 * 60 * MIN, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '대설', region: '부산서부' }] }),
    });
    check('7d. 23시 해제는 보류(미발송)', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('05:00', base + 19 * 60 * MIN, false, 'k', 's', 't', 5, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '대설주의보', area: '부산서부', tmFc: 't3', stnId: '159' }]),
    });
    check('7d. 05시 재발표 즉시 1통(누적 2)', calls.friend === 2 && calls.me === 2);
    await n.checkWeatherWarningAlert('08:00', base + 22 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '대설주의보', area: '부산서부', tmFc: 't3', stnId: '159' }]),
    });
    check('7d. 08시 해제 없음(추가 발송 없음)', calls.friend === 2 && calls.me === 2);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7e. 23시 한파주의보 발표(보류) -> 08시 첫 실행에서 이미 해제 -> 발송 없음(둘 다 안 알림)
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('23:00', base, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    await n.checkWeatherWarningAlert('08:00', base + 9 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([], { explicitClears: [{ type: '한파', region: '부산' }] }),
    });
    check('7e. 23시 발표 -> 08시 첫 실행서 이미 해제 -> 발송 없음', calls.friend === 0 && calls.me === 0);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7f. 23시 한파주의보 발표(보류) -> 08시 유효 -> 발표 1통, 09시 반복 없음
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('23:00', base, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7f. 23시 발표 보류(미발송)', calls.friend === 0 && calls.me === 0);
    await n.checkWeatherWarningAlert('08:00', base + 9 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7f. 08시 유효 -> 발표 1통', calls.friend === 1 && calls.me === 1);
    await n.checkWeatherWarningAlert('09:00', base + 10 * 60 * MIN, false, 'k', 's', 't', 9, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7f. 09시 반복 없음', calls.friend === 1 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7g. 03시 한파 해제(일반 조건, 명시 해제 없이) -> 08시 해제 1통
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    n.saveWeatherWarningState({ __notified: { 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } }, 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } }, statePath);
    await n.checkWeatherWarningAlert('03:00', base, false, 'k', 's', 't', 3, { ...opts, fetchWeatherWarning: async () => fakeWarnings([]) }); // miss 1
    await n.checkWeatherWarningAlert('04:10', base + 70 * MIN, false, 'k', 's', 't', 4, { ...opts, fetchWeatherWarning: async () => fakeWarnings([]) }); // miss 2, 70분 -> 확정
    check('7g. 03~04시 해제 확정돼도 야간 보류(미발송)', calls.friend === 0 && calls.me === 0);
    await n.checkWeatherWarningAlert('08:00', base + 9 * 60 * MIN, false, 'k', 's', 't', 8, { ...opts, fetchWeatherWarning: async () => fakeWarnings([]) });
    check('7g. 08시 해제 1통', calls.friend === 1 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7h. 08시 발송 실패 -> 다음 실행에서 1통(알린 상태는 성공 때만 갱신)
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    let fail = true;
    const opts = {
      statePath,
      refreshKakaoToken: async () => 'tok',
      sendKakaoFriendMessage: async () => { calls.friend++; return { total: 1, successCount: 1, failCount: 0, failCodes: [] }; },
      sendKakaoMemo: async () => { if (fail) throw new Error('일시 오류'); calls.me++; },
    };
    await n.checkWeatherWarningAlert('23:00', base, false, 'k', 's', 't', 23, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    await n.checkWeatherWarningAlert('08:00', base + 9 * 60 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7h. 08시 발송 실패 -> 알린 상태 갱신 안 됨', calls.friend === 1 && calls.me === 0);
    fail = false;
    await n.checkWeatherWarningAlert('08:10', base + 9 * 60 * MIN + 10 * MIN, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7h. 다음 실행에서 1통 성공', calls.friend === 2 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7i. 기존 형식 상태 파일(__notified 없음)로 첫 실행 -> 중복 발송 없음
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    n.saveWeatherWarningState({ 한파: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } }, statePath);
    await n.checkWeatherWarningAlert('10:00', base, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7i. 구버전 상태 파일 첫 실행 -> 중복 발송 없음', calls.friend === 0 && calls.me === 0);
    // 이번 실행은 추적·알린 상태가 이미 같아(마이그레이션으로 동기화) 아무것도 바뀌지 않으므로
    // 상태 파일을 다시 쓰지 않는다 — 다음에 실제 변화(해제 등)가 생기면 그때 저장되며, 그래도
    // 중복 발송이 없다는 점을 추가로 확인한다.
    await n.checkWeatherWarningAlert('10:30', base + 30 * MIN, false, 'k', 's', 't', 10, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7i. 같은 내용 재확인해도 반복 발송 없음', calls.friend === 0 && calls.me === 0);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7j. 기존 형식 상태 파일 + 남은 __heldWarnings(해제 보류 중) -> 유실 없이 이전돼 해제가 나감
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    // 구버전에서는 보류 중에도 추적 상태(state[type])가 이미 삭제돼 있었다(한파 자체가 없음).
    n.saveWeatherWarningState({
      __heldWarnings: { 한파: { kind: 'cleared', data: { wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' } } },
    }, statePath);
    await n.checkWeatherWarningAlert('08:00', base, false, 'k', 's', 't', 8, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([]),
    });
    check('7j. 남은 보류(해제)가 유실 없이 이전돼 08시에 해제 1통', calls.friend === 1 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
  {
    // 7k. 수동 실행은 야간에도 보류 없이 즉시 발송
    const calls = { friend: 0, me: 0 };
    const statePath = tmpStatePath();
    const opts = makeOpts(calls, statePath);
    await n.checkWeatherWarningAlert('03:00', base, true, 'k', 's', 't', 3, {
      ...opts, fetchWeatherWarning: async () => fakeWarnings([{ wrnTitle: '한파주의보', area: '부산', tmFc: 't1', stnId: '159' }]),
    });
    check('7k. 수동 실행 -> 야간에도 즉시 발송(me만, 친구 미발송)', calls.friend === 0 && calls.me === 1);
    try { require('fs').unlinkSync(statePath); } catch (e) { /* 무시 */ }
  }
}

runWeatherWarningScenarios()
  .then(() => {
    console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
    process.exit(fail > 0 ? 1 : 0);
  })
  .catch(e => {
    fail++;
    console.log('FAIL: 기상특보 알림 시험 중 예외 -> ' + (e && e.stack ? e.stack : e));
    console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
    process.exit(1);
  });
