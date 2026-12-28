/* ===================================================
   [24시간 감시 확대] scripts/icing-notify.js의 decideAlertKind·sixHourSnowOrFreezingRainUpgrade·
   메시지 빌더(buildMorningPersistMessage/buildResolvedMessage/buildDaytimeSnowMessage)를
   MONITOR_24H_ENABLED 실제 플래그는 건드리지 않고(인자로만 monitor24hEnabled:true를 넘겨)
   검증한다 — 운영 중인 실제 동작(플래그 꺼짐)에는 전혀 영향 없음.
   실행: node tests/icing_24h_monitor.test.js
   =================================================== */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const mod = require(path.join(ROOT, 'scripts', 'icing-notify.js'));
const {
  loadIcingModule, loadFixtureRes, decideAlertKind, sixHourSnowOrFreezingRainUpgrade,
  buildMorningPersistMessage, buildResolvedMessage, buildDaytimeSnowMessage,
  buildAiCorrectedMessage, DAYTIME_SNOW_REALERT_GAP_MS, decideTodayLateResolve,
} = mod;

const icing = loadIcingModule('dummy-key-for-test');

let allPass = true;
function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) allPass = false;
  console.log(`${ok ? 'OK' : 'FAIL'}: ${name}${detail ? ` -> ${detail}` : ''}`);
}

// ---- 1) 아침 결빙 지속(morning-persist): 간밤 주의 이상 알렸고, 지금(METAR 기준)도 여전히 주의 이상
{
  const res = loadFixtureRes(icing, '2026-02-11'); // 주의·증발냉각 fixture
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 7, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('1. morning-persist', kind === 'morning_persist', `kind=${kind}`);
  if (kind === 'morning_persist') {
    const msg = buildMorningPersistMessage(res, '07:12', icing);
    check('1b. 지속 메시지에 "결빙 지속" 포함', msg.includes('결빙 지속'));
  }
}

// ---- 2) 결빙 해소(morning-resolved): 간밤 주의 이상 알렸는데, 지금은 정상(level<2)이고
//        실측 지면온도도 real 신선도로 영상 — 해소로 판단
{
  const res = loadFixtureRes(icing, '2026-02-11');
  res.level = 0; res.level_name = '정상'; // 지금은 해소된 상태를 시뮬레이션
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentGroundTs = { source: 'real', value: 1.5, ageHours: 1.0 };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 8, maxAlerted: 2, recentGroundTs,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('2. morning-resolved', kind === 'morning_resolved', `kind=${kind}`);
  if (kind === 'morning_resolved') {
    const msg = buildResolvedMessage(res, '08:05');
    check('2b. 해소 메시지에 "결빙 해소" 포함', msg.includes('결빙 해소'));
  }
}

// ---- 3) 주간 강설 시작(daytime-snow-start): 전 시간대 공통, 6시간 내 눈 예보 최초 포착
{
  const res = loadFixtureRes(icing, '2025-12-14');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = []; // 아직 아무것도 안 보낸 날
  const nowMs = icing.icingKstMs(2025, 11, 14, 13, 0);
  const forecastHourly = [
    { dt: '2025-12-14 14:00', T: -1, REH: 90, PTY: 3, PCP: 0 }, // 눈
    { dt: '2025-12-14 15:00', T: -1, REH: 90, PTY: 3, PCP: 0 },
  ];
  const snowHit = sixHourSnowOrFreezingRainUpgrade(forecastHourly, nowMs, icing);
  check('3. 6시간 내 눈 예보 trigger=true', snowHit.trigger === true, JSON.stringify(snowHit));
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 13, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit,
  });
  check('3b. daytime-snow kind', kind === 'daytime_snow', `kind=${kind}`);
  if (kind === 'daytime_snow') {
    const msg = buildDaytimeSnowMessage(snowHit, '13:00');
    check('3c. 강설 메시지에 시작~종료 시각 포함', msg.includes('14:00') && msg.includes('15:00'));
  }
}

// ---- 3d) [강설 재알림] 같은 대상일에 이미 daytime_snow를 1회 보냈고(앞 구간 14~15시),
//          그 구간이 끝난 지 정확히 3시간 지난 뒤(18시) 새 강설 구간이 다시 잡히면 1회 더 보낸다.
{
  const res = loadFixtureRes(icing, '2025-12-14');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{
    target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow',
    snow_window_start: '2025-12-14 14:00', snow_window_end: '2025-12-14 15:00',
  }];
  const nowMs = icing.icingKstMs(2025, 11, 14, 18, 0); // 15시 종료 + 정확히 3시간
  const snowHit2 = { trigger: true, startTime: '2025-12-14 18:00', endTime: '2025-12-14 19:00', reason: '재탐지' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 18, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3d. 앞 구간 종료 후 정확히 3시간 지나 새 구간 -> daytime_snow 재알림', kind === 'daytime_snow', `kind=${kind}`);
}

// ---- 3e) 앞 구간이 끝난 지 2시간만 지났으면(3시간 미달) 같은 구간의 연장·재탐지로 보고
//          재발송하지 않는다.
{
  const res = loadFixtureRes(icing, '2025-12-14');
  res.level = 0; res.level_name = '정상'; // daytime_snow 분기만 따로 보기 위해 다른 분기(initial 등)를 비활성화
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{
    target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow',
    snow_window_start: '2025-12-14 14:00', snow_window_end: '2025-12-14 15:00',
  }];
  const nowMs = icing.icingKstMs(2025, 11, 14, 17, 0); // 15시 종료 + 2시간
  const snowHit2 = { trigger: true, startTime: '2025-12-14 17:00', endTime: '2025-12-14 18:00', reason: '재탐지' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 17, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3e. 앞 구간 종료 후 2시간만 경과 -> 재발송 안 함(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 3f) 앞선 daytime_snow 기록에 snow_window_end가 없는 구버전 로그라면(안전하게) 재알림을
//          허용하지 않는다 — lastDaytimeSnowWindowEndMs가 null을 돌려주는 경우의 회귀 확인.
{
  const res = loadFixtureRes(icing, '2025-12-14');
  res.level = 0; res.level_name = '정상';
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow' }]; // snow_window_end 없음
  const nowMs = icing.icingKstMs(2025, 11, 15, 12, 0); // 하루 뒤, 시간상 충분히 지났어도
  const snowHit2 = { trigger: true, startTime: '2025-12-15 12:00', endTime: '2025-12-15 13:00', reason: '재탐지' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 12, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3f. 앞 기록에 구간 종료 시각 없음 -> 재알림 안 함(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 3g) [2026-12-22 수정 확인] 같은 강설이 끊기지 않고 이어지는 중, 실행 시각이 흐르면서
//          예보 구간이 1~2시간 밀리거나 늘어나는 경우 — 현재 시각 기준이었다면(수정 전) 실행
//          시각이 나중일수록 "경과 3시간"을 넘겨 오경보성 재발송이 났겠지만, 새 구간 시작을
//          기준으로 보면 앞 구간 종료(15시)와 새 구간 시작(16시) 사이가 1시간뿐이라 재발송 안 함.
{
  const res = loadFixtureRes(icing, '2025-12-14');
  res.level = 0; res.level_name = '정상';
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{
    target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow',
    snow_window_start: '2025-12-14 14:00', snow_window_end: '2025-12-14 15:00',
  }];
  // 실제 실행 시각(nowMs)은 앞 구간 종료로부터 5시간 넘게 지났지만(수정 전 기준이면 재발송
  // 조건을 만족), 새 구간 시작은 16시(앞 구간 종료 1시간 뒤)뿐이라 아직 같은 강설로 본다.
  const nowMs = icing.icingKstMs(2025, 11, 14, 20, 30);
  const snowHit2 = { trigger: true, startTime: '2025-12-14 16:00', endTime: '2025-12-14 21:00', reason: '재탐지(구간 밀림·연장)' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 20, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3g. 구간이 밀리거나 늘어나도(새 구간 시작-앞 구간 종료 <3h) 추가 발송 없음(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 3h) 같은 구간이 그대로 다시 판정됨(새 강설 없이 매 실행 반복 탐지) -> 추가 발송 없음
{
  const res = loadFixtureRes(icing, '2025-12-14');
  res.level = 0; res.level_name = '정상';
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{
    target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow',
    snow_window_start: '2025-12-14 14:00', snow_window_end: '2025-12-14 15:00',
  }];
  const nowMs = icing.icingKstMs(2025, 11, 14, 14, 30);
  const snowHit2 = { trigger: true, startTime: '2025-12-14 14:00', endTime: '2025-12-14 15:00', reason: '같은 구간 반복 판정' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 14, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3h. 같은 구간 반복 판정 -> 추가 발송 없음(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 3i) 앞 구간이 끝난 뒤 실제로 그쳤다가(강설 없는 공백) 3시간 뒤 새 구간이 시작되면
//          1회 재발송한다 — 새 구간을 실행 시각보다 한참 뒤(18시 30분)에 포착해도, 비교는
//          "새 구간 시작 − 앞 구간 종료"이므로 실행 시각과 무관하게 정상 작동해야 한다.
{
  const res = loadFixtureRes(icing, '2025-12-14');
  res.level = 0; res.level_name = '정상';
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{
    target: targetIso, sent: true, is_manual: false, alert_kind: 'daytime_snow',
    snow_window_start: '2025-12-14 14:00', snow_window_end: '2025-12-14 15:00',
  }];
  const nowMs = icing.icingKstMs(2025, 11, 14, 18, 30); // 실행 시각은 구간 시작보다 늦음(이미 진행 중 포착)
  const snowHit2 = { trigger: true, startTime: '2025-12-14 18:00', endTime: '2025-12-14 20:00', reason: '그쳤다 다시 시작' };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 18, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: snowHit2, icing, nowMs,
  });
  check('3i. 실제로 그쳤다가 3시간 뒤 새 구간 시작 -> 1회 재발송', kind === 'daytime_snow', `kind=${kind}`);
}

// ---- 4) 같은 상태 반복(same-state-repeat): 이미 morning_persist를 보낸 날 — 다시 보내면 안 됨
//      (2026-12-28부터 morning_persist는 main()에서 실제로 카톡을 보내지 않지만, 이 가드
//       자체는 과거 로그 호환을 위해 그대로 둔다 — 영향 없음)
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'morning_persist' },
  ];
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('4. 같은 상태 반복 -> 발송 안 함(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 5) 실측 자료 전혀 없음(no-observation-available): recentGroundTs·recentMetar 둘 다
//         없으면 예보 판정(res.level>=2)으로 대체(오류 없이 동작)
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentGroundTs = { byHour: {}, source: 'none', value: null, ageHours: null };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 6, maxAlerted: 2, recentGroundTs,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5. 실측 없음(예보 판정으로 대체) -> morning_persist', kind === 'morning_persist', `kind=${kind}`);
}

// ---- 5b) [2026-12-21 헛경보 재현] 예보 판정은 아직 '주의'(res.level>=2)인데, 실측(북부산
//          지면 3.4℃·METAR 기온 2℃/이슬점 0℃ → 습구온도 약 +0.8℃)은 둘 다 영상 — 실측만으로
//          판단하면 '지속'이 아니라 '해소'여야 한다(수정 전 코드는 res.level>=2만으로
//          morning_persist를 냈던 실제 헛경보 사례).
{
  const res = loadFixtureRes(icing, '2026-02-11'); // res.level=2('주의') 그대로 둔다
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentGroundTs = { source: 'real', value: 3.4, ageHours: 0.5 };
  const recentMetar = { source: 'real', value: { T: 2, RH: 87 }, ageHours: 0.5 }; // Td=0℃ 상당 RH
  // [알림 발송 시간 규칙, 2026-12-29] 이 테스트의 취지는 지면·습구 실측 우선순위 판단이지
  // 발송 시각 규칙이 아니므로, 야간 보류(22:00~07:59)·08시대 조건과 겹치지 않는 09시로 확인.
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2, recentGroundTs, recentMetar,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5b. 예보=주의지만 실측(지면·습구) 둘 다 영상 -> morning_resolved', kind === 'morning_resolved', `kind=${kind}`);
}

// ---- 5c) 지면 실측 없이 METAR 습구온도만으로 '지속' 판단(예보 판정은 오히려 '해소'로 뒤집어
//          실측 단독 근거임을 확인) — T=-0.5℃·Td=-1℃ → 습구온도 약 -0.96℃
{
  const res = loadFixtureRes(icing, '2026-02-11');
  res.level = 0; res.level_name = '정상'; // 예보 판정만 보면 '해소'일 상황
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentGroundTs = { byHour: {}, source: 'none', value: null, ageHours: null };
  const recentMetar = { source: 'real', value: { T: -0.5, RH: 96 }, ageHours: 0.3 };
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2, recentGroundTs, recentMetar,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5c. 예보=해소지만 METAR 습구온도 영하 -> morning_persist', kind === 'morning_persist', `kind=${kind}`);
}

// ---- 5d) [2026-12-21 2차 헛경보 재현] 지면 실측은 영상(3.1℃)인데 METAR 습구온도만 영하
//          (-0.14℃, 정수 T=2/Td=-2 조합) — 1차 수정(OR 결합)은 이 경우 '지속'으로 뒤집혔다.
//          지면 실측이 있으면 METAR보다 우선해야 하므로 '해소'가 나와야 한다.
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentGroundTs = { source: 'real', value: 3.1, ageHours: 0.5 };
  const recentMetar = { source: 'real', value: { T: 2, RH: 74.8 }, ageHours: 0.5 }; // Tw≈-0.14℃
  // [알림 발송 시간 규칙, 2026-12-29] 야간 보류(22:00~07:59)와 겹치지 않는 09시로 확인(취지는
  // 지면 우선순위 판단).
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2, recentGroundTs, recentMetar,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5d. 지면 영상인데 METAR 습구만 영하 -> 지면 우선, morning_resolved', kind === 'morning_resolved', `kind=${kind}`);
}

// ---- 5e) 정상 순서 '지속 → 해소'는 둘 다 발송된다(각자 하루 한 번) — 상호 배타 가드가
//          반대 방향(해소 → 지속)에만 걸려야 하고, 정상적인 지속→해소 전환은 막으면 안 된다.
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  let seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const recentMetarIcy = { source: 'real', value: { T: -0.5, RH: 96 }, ageHours: 0.5 }; // Tw≈-0.96℃
  const kind1 = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 5, maxAlerted: 2,
    recentGroundTs: { byHour: {}, source: 'none', value: null, ageHours: null }, recentMetar: recentMetarIcy,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5e-1. 지속 → 해소 순서: 먼저 지속 발송', kind1 === 'morning_persist', `kind1=${kind1}`);
  seasonLog = seasonLog.concat([{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: kind1 }]);
  // [알림 발송 시간 규칙, 2026-12-29] 08시대는 res.level(판정)이 여전히 '주의'라 추가 조건
  // (held_morning8)에 걸리므로, 이 테스트의 취지(지속→해소 순서 자체)와 무관한 09시로 확인.
  const kind2 = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2,
    recentGroundTs: { source: 'real', value: 2.5, ageHours: 0.5 },
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5e-2. 지속 → 해소 순서: 지면 영상 회복 후 해소도 발송', kind2 === 'morning_resolved', `kind2=${kind2}`);
}

// ---- 5f) '해소 → 지속'은 보통 막되(METAR만 영하인 번복), 북부산 실측 지면온도가 실제로
//          ≤0℃로 내려간 경우(-0.5℃)는 진짜 재결빙으로 보고 1회 허용한다.
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'morning_resolved' },
  ];
  const recentGroundTs = { source: 'real', value: -0.5, ageHours: 0.5 }; // 지면 실측이 실제로 영하
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 8, maxAlerted: 2, recentGroundTs,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5f. 해소 후 지면 실측 -0.5℃ -> 진짜 재결빙(morning_reicing)으로 1회 허용', kind === 'morning_reicing', `kind=${kind}`);
}

// ---- 5f-2) [알림 줄이기, 2026-12-28] morning_reicing은 kind 이름이 바뀌었어도 하루 1회만
//            허용되어야 한다 — 이미 한 번 발송된 뒤 같은 조건이 반복되면 재발송하지 않음.
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'morning_resolved' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'morning_reicing' },
  ];
  const recentGroundTs = { source: 'real', value: -0.3, ageHours: 0.2 }; // 여전히 영하
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 9, maxAlerted: 2, recentGroundTs,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5f-2. morning_reicing 이미 발송됨 -> 같은 조건 반복돼도 재발송 안 함(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 5g) '해소 → 지속'이 METAR만으로 다시 영하가 된 경우(지면은 실측이 없거나 영상)는
//          여전히 막혀야 한다(5e의 원래 취지 — 건조화 등으로 인한 번복 방지).
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    { target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'morning_resolved' },
  ];
  const recentGroundTs = { byHour: {}, source: 'none', value: null, ageHours: null };
  const recentMetar = { source: 'real', value: { T: 2, RH: 74.8 }, ageHours: 0.5 }; // Tw≈-0.14℃(METAR만 영하)
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 8, maxAlerted: 2, recentGroundTs, recentMetar,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing,
  });
  check('5g. 해소 후 METAR만 영하(지면 실측 없음) -> 재발송 안 함(kind=null)', kind === null, `kind=${kind}`);
}

// ---- 12/21 새벽 실제 재현: 05~09시 각 실행에서 지면 실측(real)이 매번 영상(4·3.4·3.1·2.4℃)
//      이었으므로, METAR 습구온도가 07시부터 영하로 떨어져도 지면이 우선해 전부 '해소' 판단을
//      유지해야 한다. [알림 발송 시간 규칙, 2026-12-29] 05~07시는 야간 보류(기록만), 08시는
//      판정이 아직 '주의'(res.level=2, fixture 그대로)라 08시대 조건도 미충족(기록만) — 그 뒤
//      보류로 인해 실제 해소(morning_resolved)가 한 번도 발송되지 못한 채, 09시엔 지면 실측이
//      없어 METAR 습구온도(RH 64.5%로 더 건조해져 Tw≈-0.87℃)로 대체 판단한 결과 다시 '지속'
//      (morning_persist, 미발송)으로 돌아간다 — 발송되지 않은 보류 기록은 sent=false로 쌓이므로
//      (main() 동작 그대로 재현) maxAlerted·resolvedSent에 반영되지 않는다. 이 5시간 구간에서는
//      실제로 카톡이 단 한 통도 나가지 않는다(지속·해소 전부 보류·미발송 — 야간 보류가 끝나기
//      전에 METAR 추세가 다시 영하로 기운 경우라 이번 재현에서는 공교롭게 그렇다).
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const UNSENT_KINDS = new Set(['morning_persist', 'suppressed_after_morning', 'held_daytime', 'held_night', 'held_morning8']);
  let seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const hourly = [
    { h: 5, ground: 4, metarT: 2, metarRH: 86.6 },
    { h: 6, ground: 3.4, metarT: 2, metarRH: 86.6 },
    { h: 7, ground: 3.1, metarT: 2, metarRH: 74.8 }, // Tw≈-0.14℃(METAR만 영하)
    { h: 8, ground: 2.4, metarT: 2, metarRH: 74.8 },
    { h: 9, ground: null, metarT: 2, metarRH: 64.5 }, // 지면 실측 없음 -> 이 시각만 METAR로 판단
  ];
  const allKinds = [];
  const sentKinds = [];
  hourly.forEach(row => {
    const recentGroundTs = row.ground === null
      ? { byHour: {}, source: 'none', value: null, ageHours: null }
      : { source: 'real', value: row.ground, ageHours: 0.5 };
    const recentMetar = { source: 'real', value: { T: row.metarT, RH: row.metarRH }, ageHours: 0.5 };
    const kind = decideAlertKind({
      res, seasonLog, targetIso, kstHour: row.h, maxAlerted: 2, recentGroundTs, recentMetar,
      monitor24hEnabled: true, snowHit: { trigger: false }, icing,
    });
    if (kind) {
      allKinds.push({ h: row.h, kind });
      const reallySent = !UNSENT_KINDS.has(kind);
      if (reallySent) sentKinds.push({ h: row.h, kind });
      seasonLog = seasonLog.concat([{ target: targetIso, sent: reallySent, is_manual: false, level: 2, alert_kind: kind }]);
    }
  });
  check('12/21 재현: 05~07시 야간 보류·08시 조건 미충족·09시 지속 재판정 — 실제 발송 0건',
    sentKinds.length === 0
      && allKinds.filter(x => x.kind === 'held_night').length === 3
      && allKinds.some(x => x.h === 8 && x.kind === 'held_morning8')
      && allKinds.some(x => x.h === 9 && x.kind === 'morning_persist'),
    JSON.stringify(allKinds));
}

// ---- 회귀: MONITOR_24H_ENABLED=false(실제 운영값)과 동등한 monitor24hEnabled:false를 주면
//      05~11시 분기·강설 상향 모두 비활성 — 기존 initial/escalate/cleanup 동작만 남는다.
{
  const res = loadFixtureRes(icing, '2025-01-06'); // 위험 fixture
  const targetIso = icing.icingTargetIso(res.target);
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 7, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: false, snowHit: { trigger: true }, // 꺼져 있으면 snowHit도 무시돼야 함
  });
  check('회귀: monitor24hEnabled=false -> 기존 initial 로직만(위험=initial)', kind === 'initial', `kind=${kind}`);
}

// ---- 7) [B] AI 보정 전용 메시지(스위치 꺼짐과 무관하게 함수 자체만 검증 — 실제로는
//        AI_RULE_ENABLED가 켜진 뒤 res.ai.applied===true일 때만 호출되는 문구)
{
  const res = loadFixtureRes(icing, '2026-02-11');
  res.ai = { applied: true, min_pred_temp: -1.2, min_pred_time: '02/11 03시', corrected_types: ['서리'] };
  const msg = buildAiCorrectedMessage(res);
  check('7. AI 보정 메시지 레벨 표시', msg.includes('「주의·AI 예측(시범)」'));
  check('7b. AI 보정 메시지 근거에 예측값 포함', msg.includes('-1.2℃') && msg.includes('기온 예보보다 낮음'));
  check('7c. AI 보정 메시지 조치 문구(조기출근 없음)', msg.includes('조기출근 없음') && msg.includes('다음 날 점검 결과'));
  check('7d. 200자 제한 준수', msg.length <= 200, `len=${msg.length}`);
}

// ---- 8) [아침 창 지난 뒤 경보 억제, 2026-12-22] 2026-12-22 09:23 재결빙 initial 헛경보 재현
{
  const res = { level: 2, level_name: '주의', types: ['재결빙'] };
  const targetIso = '2026-12-22';
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 9, maxAlerted: 0, recentGroundTs: null, recentMetar: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: '2026-12-22',
  });
  check('8. 09:23 재결빙 initial 재현 -> 억제', kind === 'suppressed_after_morning', `kind=${kind}`);
}

// ---- 8b) 같은 상황, 07시(아침 창 안)라면 그대로 initial 발송
{
  const res = { level: 2, level_name: '주의', types: ['재결빙'] };
  const targetIso = '2026-12-22';
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 7, maxAlerted: 0, recentGroundTs: null, recentMetar: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: '2026-12-22',
  });
  check('8b. 07시 첫 주의 -> 발송(initial)', kind === 'initial', `kind=${kind}`);
}

// ---- 8c) 09시 이후라도 ⑧저녁결빙이 섞여 있으면 시각 무관하게 기존대로 발송
{
  const res = { level: 2, level_name: '주의', types: ['저녁결빙'] };
  const targetIso = '2026-12-22';
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 10, maxAlerted: 0, recentGroundTs: null, recentMetar: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: '2026-12-22',
  });
  check('8c. 10시 저녁결빙 -> 발송(initial, 억제 안 됨)', kind === 'initial', `kind=${kind}`);
}

// ---- 8d) 대상일이 "내일"(정오 이후 computeTarget이 넘어간 경우)이면 09시 이후라도 억제하지 않음
{
  const res = { level: 2, level_name: '주의', types: ['재결빙'] };
  const targetIso = '2026-12-23'; // 오늘(todayIso)과 다름 -> 이미 다음날을 보는 판정
  // [알림 발송 시간 규칙, 2026-12-29] 이 테스트의 취지는 pastMorningWindowToday 억제가
  // targetIso!==todayIso일 때 적용 안 됨을 보는 것 — 12:00~15:59 낮 보류(별개 기능, held_daytime)와
  // 겹치지 않는 17시로 확인.
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 17, maxAlerted: 0, recentGroundTs: null, recentMetar: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: '2026-12-22',
  });
  check('8d. 대상일=내일이면 09시 이후라도 발송(initial)', kind === 'initial', `kind=${kind}`);
}

// ---- 8e) 단계 상향(escalate)도 같은 조건이면 억제(아침 창 05~11시 밖, 11~16시 구간에서 확인 —
//      05~11시는 maxAlerted>=2면 지속·해소 분기가 먼저 걸려 escalate 자체가 안 나온다)
{
  const res = { level: 3, level_name: '위험', types: ['재결빙', '결빙형'] };
  const targetIso = '2026-12-22';
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 14, maxAlerted: 2, recentGroundTs: null, recentMetar: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, todayIso: '2026-12-22',
  });
  check('8e. 09시 이후 단계 상향 -> 억제', kind === 'suppressed_after_morning', `kind=${kind}`);
}

// ---- 8f) todayIso를 넘기지 않는 기존 호출 방식(레거시 테스트)은 영향받지 않음(회귀)
{
  const res = loadFixtureRes(icing, '2025-01-06'); // 위험 fixture
  const targetIso = icing.icingTargetIso(res.target);
  const kind = decideAlertKind({
    res, seasonLog: [], targetIso, kstHour: 10, maxAlerted: 0, recentGroundTs: null,
    monitor24hEnabled: true, snowHit: { trigger: false }, icing, // todayIso 생략
  });
  check('8f. todayIso 생략 -> 억제 조건(targetIso===todayIso) 성립 안 해 기존대로 initial', kind === 'initial', `kind=${kind}`);
}

// ---- [9] [늦은 해소 알림, 2026-12-28] 아침 창(05~11시) 안에 안 녹아 해소를 못 보낸 날,
//      11~14시대에 지면 실측이 0℃ 초과면 1회 더 확인해 보낸다
{
  const res = loadFixtureRes(icing, '2026-02-11');
  res.level = 0; res.level_name = '정상';
  const targetIso = icing.icingTargetIso(res.target);
  const seasonLog = [{ target: targetIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];

  // 9a. 11시, 지면 실측 영상 -> 늦은 해소 발송(morning_resolved kind 재사용)
  const kindLate = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 11, maxAlerted: 2, recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.5 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9a. 11시, 지면 실측 영상 -> 늦은 해소(morning_resolved)', kindLate === 'morning_resolved', `kind=${kindLate}`);
  if (kindLate === 'morning_resolved') {
    const msg = buildResolvedMessage(res, '11:07', { late: true });
    check('9a-2. 늦은 해소 메시지 -> "오늘 아침 결빙 해소" 포함(다음날 새벽과 구분)', msg.includes('오늘 아침 결빙 해소'), msg);
  }

  // 9b. 14시(창 끝)도 여전히 적용
  const kindAt14 = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 14, maxAlerted: 2, recentGroundTs: { source: 'real', value: 0.3, ageHours: 0.3 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9b. 14시도 늦은 해소 적용', kindAt14 === 'morning_resolved', `kind=${kindAt14}`);

  // 9c. 15시(창 밖)는 더 이상 적용 안 됨 -> 09시 이후 억제 규칙으로 넘어감(발송 없음, level<2라 initial 대상도 아님)
  const kindAt15 = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 15, maxAlerted: 2, recentGroundTs: { source: 'real', value: 0.3, ageHours: 0.3 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9c. 15시(창 밖)는 늦은 해소 적용 안 됨', kindAt15 === null, `kind=${kindAt15}`);

  // 9c-2. [긴급 수정, 2026-12-28] 정오 이후 computeTarget이 대상일을 "내일"로 넘긴 뒤라
  //       targetIso!==todayIso면, kstHour가 11~14라도 늦은 해소를 적용하지 않는다(내일 아침이
  //       오지도 않았는데 내일 대상으로 '결빙 해소'가 나가던 사고 재현 방지)
  const kindTomorrowTarget = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: { source: 'real', value: 1.5, ageHours: 0.3 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: '2000-01-01', // targetIso와 다른 날(오늘이 아님)
  });
  check('9c-2. 긴급수정: 대상일이 오늘이 아니면(=내일 판정) 늦은 해소 적용 안 됨', kindTomorrowTarget === null, `kind=${kindTomorrowTarget}`);

  // 9d. 지면 실측이 없음(source:'none') -> 보내지 않음
  const kindNoObs = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: { source: 'none', value: null, ageHours: null },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9d. 지면 실측 없음 -> 늦은 해소 보내지 않음(kind=null)', kindNoObs === null, `kind=${kindNoObs}`);

  // 9e. 지면 실측이 멈춤(source:'stale') -> 보내지 않음
  const kindStale = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: { source: 'stale', value: 0.5, ageHours: 1.0 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9e. 지면 실측 멈춤(stale) -> 늦은 해소 보내지 않음(kind=null)', kindStale === null, `kind=${kindStale}`);

  // 9f. 지면이 아직 영하(0℃ 이하) -> 해소 아님, 보내지 않음
  const kindStillIcy = decideAlertKind({
    res, seasonLog, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: { source: 'real', value: -0.2, ageHours: 0.5 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9f. 지면 아직 영하 -> 늦은 해소 보내지 않음(kind=null)', kindStillIcy === null, `kind=${kindStillIcy}`);

  // 9g. 이미 아침 창(05~11시) 안에서 정상적으로 해소를 보냈다면, 11~14시대에 중복 발송 없음
  const seasonLogResolved = seasonLog.concat([{ target: targetIso, sent: true, is_manual: false, level: 0, alert_kind: 'morning_resolved' }]);
  const kindAlreadyResolved = decideAlertKind({
    res, seasonLog: seasonLogResolved, targetIso, kstHour: 12, maxAlerted: 2, recentGroundTs: { source: 'real', value: 1.0, ageHours: 0.5 },
    monitor24hEnabled: true, snowHit: { trigger: false }, todayIso: targetIso,
  });
  check('9g. 이미 해소를 보냈으면 11~14시대 중복 발송 없음(kind=null)', kindAlreadyResolved === null, `kind=${kindAlreadyResolved}`);

  // 9h. 일반 해소 메시지(opts 없음·late:false)는 기존 문구 그대로("오늘 아침" 없이)
  const msgNormal = buildResolvedMessage(res, '08:05');
  check('9h. 일반(아침 창 내) 해소 메시지는 "오늘 아침" 문구 없음(회귀)', !msgNormal.includes('오늘 아침 결빙 해소') && msgNormal.includes('결빙 해소'), msgNormal);
}

// ---- [10] [늦은 해소 알림 보완, 2026-12-28] decideTodayLateResolve — 정오를 넘겨 targetIso가
//      "내일"이 된 뒤에도 "오늘" 아침 경보의 해소를 독립적으로 판단(res·kind는 내일 기준 그대로)
{
  const todayIso = '2026-12-28';
  const tomorrowIso = '2026-12-29';
  const seasonLog = [{ target: todayIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];

  // 10a. 정오 이후(대상=내일), 오늘 경보 있고 해소 안 보냄, 지면 실측 영상 -> 오늘 치 해소 돌려줌
  const r1 = decideTodayLateResolve({
    isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
    seasonLog, recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.3 },
  });
  check('10a. 대상=내일, 오늘 미해소+지면 영상 -> 오늘 날짜로 해소 반환', !!r1 && r1.target === todayIso && r1.level === 0 && r1.level_name === '정상', JSON.stringify(r1));

  // 10b. 메시지 문구가 내일 판정 단계가 아니라 항상 "정상"으로 고정되는지
  if (r1) {
    const msg = buildResolvedMessage(r1, '12:07', { late: true });
    check('10b. 메시지에 "정상" 표시(내일 판정 단계 아님), "오늘 아침" 포함', msg.includes('「정상」') && msg.includes('오늘 아침 결빙 해소'), msg);
  }

  // 10c. targetIso===todayIso(아직 정오 전)면 decideAlertKind 쪽이 처리하므로 여기서는 null
  const r2 = decideTodayLateResolve({
    isManual: false, monitor24hEnabled: true, targetIso: todayIso, todayIso, kstHour: 12,
    seasonLog, recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.3 },
  });
  check('10c. targetIso===todayIso -> null(중복 방지, decideAlertKind가 처리)', r2 === null, `r2=${r2}`);

  // 10d. 수동 실행(isManual=true)이면 적용 안 됨
  const r3 = decideTodayLateResolve({
    isManual: true, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
    seasonLog, recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.3 },
  });
  check('10d. 수동 실행 -> 적용 안 됨(null)', r3 === null, `r3=${r3}`);

  // 10e. 오늘 이미 해소를 보냈으면 중복 없음
  const seasonLogResolved = seasonLog.concat([{ target: todayIso, sent: true, is_manual: false, level: 0, alert_kind: 'morning_resolved' }]);
  const r4 = decideTodayLateResolve({
    isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
    seasonLog: seasonLogResolved, recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.3 },
  });
  check('10e. 오늘 이미 해소 보냈으면 중복 없음(null)', r4 === null, `r4=${r4}`);

  // 10f. 오늘 경보 자체가 없었으면(maxAlerted<2) 적용 안 됨
  const r5 = decideTodayLateResolve({
    isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
    seasonLog: [], recentGroundTs: { source: 'real', value: 0.8, ageHours: 0.3 },
  });
  check('10f. 오늘 경보 없음 -> 적용 안 됨(null)', r5 === null, `r5=${r5}`);
}

// ---- [11] [알림 줄이기 보완 3차, 2026-12-28] 늦은 해소(오늘)·내일 판정의 발송 결과가 서로
//      독립적으로 기록되는지 — main()은 각 그룹을 appendIcingLog에 자기 자신의 sent로만 남기므로,
//      다음 실행이 decideAlertKind·decideTodayLateResolve로 그 로그를 다시 읽었을 때 "실패한
//      쪽만" 재발송 대상이 되고 "성공한 쪽"은 재발송 대상에서 빠지는지를 로그 상태로 직접 검증한다
//      (main() 자체는 export되지 않아 직접 호출할 수 없으므로, main()이 appendIcingLog에 쓸
//      것과 동일한 모양의 로그를 구성해 "다음 실행"을 재현하는 방식으로 확인한다).
{
  const todayIso = '2026-12-28';
  const tomorrowIso = '2026-12-29';
  const resTomorrow = { level: 2, level_name: '주의', types: ['증발냉각'], downgrade_types: [], target: tomorrowIso, ai: { applied: false } };
  const groundRealWarm = { source: 'real', value: 0.8, ageHours: 0.3 };

  // 11a. 해소(오늘) 성공 + 내일 경보(initial) 실패(sent:false)로 기록된 상태 ->
  //      다음 실행: 내일 경보는 재발송(initial), 오늘 해소는 재발송 없음(null)
  {
    const seasonLog = [
      { target: todayIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }, // 오늘 아침 경보(이전에 이미 보냈던 전제)
      { target: todayIso, sent: true, is_manual: false, level: 0, alert_kind: 'morning_resolved', is_supplementary: true }, // 늦은 해소 성공
      { target: tomorrowIso, sent: false, is_manual: false, level: 2, alert_kind: 'initial' }, // 내일 경보 발송 실패
    ];
    const maxAlertedTomorrow = 0; // sent:false라 maxAlertedLevel 계산 시 반영 안 됨(재발송 대상)
    // [알림 발송 시간 규칙, 2026-12-29] decideAlertKind 쪽은 이 섹션의 취지(그룹별 독립 재시도)와
    // 무관한 낮 보류(12:00~15:59)와 겹치지 않는 17시로 확인(decideTodayLateResolve는 11~14시
    // 창이 필요하므로 아래는 그대로 12시 유지).
    const kindTomorrow = decideAlertKind({
      res: resTomorrow, seasonLog, targetIso: tomorrowIso, kstHour: 17, maxAlerted: maxAlertedTomorrow,
      recentGroundTs: groundRealWarm, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('11a-1. 내일 경보 실패 기록 -> 다음 실행 재발송(initial)', kindTomorrow === 'initial', `kind=${kindTomorrow}`);

    const resolveToday = decideTodayLateResolve({
      isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
      seasonLog, recentGroundTs: groundRealWarm,
    });
    check('11a-2. 오늘 해소 성공 기록 -> 재발송 없음(null)', resolveToday === null, `resolveToday=${JSON.stringify(resolveToday)}`);
  }

  // 11b. 반대: 내일 경보 성공(sent:true) + 오늘 해소 실패(sent:false)로 기록된 상태 ->
  //      다음 실행: 내일 경보는 재발송 없음(이미 그 단계 도달), 오늘 해소는 재발송(지면 영상 유지 시)
  {
    const seasonLog = [
      { target: todayIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
      { target: todayIso, sent: false, is_manual: false, level: 0, alert_kind: 'morning_resolved', is_supplementary: true }, // 늦은 해소 실패
      { target: tomorrowIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }, // 내일 경보 성공
    ];
    const maxAlertedTomorrow = 2; // sent:true라 이미 2로 반영됨 -> 같은 단계면 재발송 없음
    const kindTomorrow = decideAlertKind({
      res: resTomorrow, seasonLog, targetIso: tomorrowIso, kstHour: 12, maxAlerted: maxAlertedTomorrow,
      recentGroundTs: groundRealWarm, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('11b-1. 내일 경보 성공 기록 -> 같은 단계, 재발송 없음(null)', kindTomorrow === null, `kind=${kindTomorrow}`);

    const resolveToday = decideTodayLateResolve({
      isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
      seasonLog, recentGroundTs: groundRealWarm,
    });
    check('11b-2. 오늘 해소 실패 기록 -> 다음 실행 재발송(해소 반환)', !!resolveToday && resolveToday.target === todayIso, `resolveToday=${JSON.stringify(resolveToday)}`);
  }

  // 11c. 늦은 해소만 보낸 실행(내일은 보낼 내용 자체가 없음, 이미 정상) -> 내일 판정 로그는
  //      sent:false로 남고(요청 3), 오늘 해소는 sent:true로 독립 기록 -> 다음 실행에서 내일은
  //      여전히 아무것도 안 보내고(정상 유지), 오늘 해소는 재발송 없음
  {
    const seasonLog = [
      { target: todayIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
      { target: todayIso, sent: true, is_manual: false, level: 0, alert_kind: 'morning_resolved', is_supplementary: true },
      { target: tomorrowIso, sent: false, is_manual: false, level: 1, alert_kind: null }, // 내일은 정상(보낼 것 없음), sent:false로 기록됨
    ];
    const resTomorrowNormal = { level: 1, level_name: '정상', types: [], downgrade_types: [], target: tomorrowIso, ai: { applied: false } };
    const kindTomorrow = decideAlertKind({
      res: resTomorrowNormal, seasonLog, targetIso: tomorrowIso, kstHour: 12, maxAlerted: 0,
      recentGroundTs: groundRealWarm, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('11c-1. 내일 정상(보낼 것 없음) -> 다음도 null', kindTomorrow === null, `kind=${kindTomorrow}`);

    const resolveToday = decideTodayLateResolve({
      isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
      seasonLog, recentGroundTs: groundRealWarm,
    });
    check('11c-2. 오늘 해소 이미 성공 -> 재발송 없음(null)', resolveToday === null, `resolveToday=${JSON.stringify(resolveToday)}`);
  }

  // 11d. 둘 다 성공 -> 다음 실행에서 둘 다 재발송 없음
  {
    const seasonLog = [
      { target: todayIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
      { target: todayIso, sent: true, is_manual: false, level: 0, alert_kind: 'morning_resolved', is_supplementary: true },
      { target: tomorrowIso, sent: true, is_manual: false, level: 2, alert_kind: 'initial' },
    ];
    const kindTomorrow = decideAlertKind({
      res: resTomorrow, seasonLog, targetIso: tomorrowIso, kstHour: 12, maxAlerted: 2,
      recentGroundTs: groundRealWarm, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('11d-1. 둘 다 성공 -> 내일 재발송 없음(null)', kindTomorrow === null, `kind=${kindTomorrow}`);

    const resolveToday = decideTodayLateResolve({
      isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
      seasonLog, recentGroundTs: groundRealWarm,
    });
    check('11d-2. 둘 다 성공 -> 오늘 해소 재발송 없음(null)', resolveToday === null, `resolveToday=${JSON.stringify(resolveToday)}`);
  }
}

// ---- [12] [05~08시 상향 누락 / 해제 뒤 해소 중복 / 강설 알림 뒤 재상향 중복 수정, 2026-12-28]
{
  const targetIso = '2026-12-29';
  const todayIso = targetIso; // 05~11시 아침 창은 targetIso===todayIso 전제로 동작
  const mk = (level, alertKind, overrides) => Object.assign(
    { target: targetIso, sent: true, is_manual: false, level, alert_kind: alertKind }, overrides || {},
  );

  // 12a. 주의 발송 → 06시 위험: escalate 1회, 다음 실행은 발송 없음(기존 05~08시 상향 누락 버그)
  {
    const seasonLog1 = [mk(2, 'initial')];
    const res3 = { level: 3, level_name: '위험', types: ['증발냉각'], downgrade_types: [] };
    const k1 = decideAlertKind({
      res: res3, seasonLog: seasonLog1, targetIso, kstHour: 6, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12a-1. 주의 발송 뒤 06시 위험 -> escalate 1회', k1 === 'escalate', `kind=${k1}`);

    const seasonLog2 = seasonLog1.concat([mk(3, 'escalate')]);
    const k2 = decideAlertKind({
      res: res3, seasonLog: seasonLog2, targetIso, kstHour: 7, maxAlerted: 3,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12a-2. escalate 발송 뒤 같은 단계 -> 다음 실행 발송 없음', k2 === 'morning_persist' || k2 === null, `kind=${k2}`);
  }

  // 12b. 주의 → 해제(cleanup, 정상) → 06시 주의: re_escalate 1회, 다음 실행은 발송 없음
  {
    const seasonLog1 = [mk(2, 'initial'), mk(1, 'cleanup')];
    const res2 = { level: 2, level_name: '주의', types: ['증발냉각'], downgrade_types: [] };
    const k1 = decideAlertKind({
      res: res2, seasonLog: seasonLog1, targetIso, kstHour: 6, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12b-1. 주의->해제->06시 주의 -> re_escalate 1회', k1 === 're_escalate', `kind=${k1}`);

    const seasonLog2 = seasonLog1.concat([mk(2, 're_escalate')]);
    const k2 = decideAlertKind({
      res: res2, seasonLog: seasonLog2, targetIso, kstHour: 7, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12b-2. re_escalate 발송 뒤 같은 단계 -> 다음 실행 발송 없음', k2 === 'morning_persist' || k2 === null, `kind=${k2}`);
  }

  // 12c. 위험 → 주의 하향(cleanup) → 06시 위험: re_escalate 1회
  {
    const seasonLog1 = [mk(3, 'initial'), mk(2, 'cleanup')];
    const res3 = { level: 3, level_name: '위험', types: ['증발냉각'], downgrade_types: [] };
    const k1 = decideAlertKind({
      res: res3, seasonLog: seasonLog1, targetIso, kstHour: 6, maxAlerted: 3,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12c-1. 위험->주의 하향->06시 위험 -> re_escalate 1회', k1 === 're_escalate', `kind=${k1}`);
  }

  // 12d. 위 세 경우 모두 09시 이후 첫 발생이면 발송 없음(기존 pastMorningWindowToday 억제 유지)
  //      05~08시(kstHour<9)는 아침 창(inMorningWindow, 5~11시) 안에서 escalate/re_escalate를
  //      직접 반환하지만, 09~10시는 여전히 아침 창 안이라 그 즉시 반환 전 단계(morning_persist,
  //      기록만)로 빠진다(미발송) — 09시 이후 쪽을 더 분명히 보려면 아침 창을 벗어난 11시로
  //      확인해 기존 pastMorningWindowToday 억제(suppressed_after_morning)가 그대로 작동하는지 본다.
  {
    const seasonLogEscalate = [mk(2, 'initial')];
    const res3 = { level: 3, level_name: '위험', types: ['증발냉각'], downgrade_types: [] };
    const kE9 = decideAlertKind({
      res: res3, seasonLog: seasonLogEscalate, targetIso, kstHour: 9, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12d-1a. 09시(아침 창 안) 첫 상향 -> 미발송(morning_persist, 기록만)', kE9 === 'morning_persist', `kind=${kE9}`);
    const kE11 = decideAlertKind({
      res: res3, seasonLog: seasonLogEscalate, targetIso, kstHour: 11, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12d-1b. 11시(아침 창 밖) 첫 상향 -> 발송 없음(suppressed)', kE11 === 'suppressed_after_morning', `kind=${kE11}`);

    const seasonLogReescalate1 = [mk(2, 'initial'), mk(1, 'cleanup')];
    const res2 = { level: 2, level_name: '주의', types: ['증발냉각'], downgrade_types: [] };
    const kR1_9 = decideAlertKind({
      res: res2, seasonLog: seasonLogReescalate1, targetIso, kstHour: 9, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12d-2a. 09시(아침 창 안) 첫 재상향(해제 뒤) -> 미발송(morning_persist, 기록만)', kR1_9 === 'morning_persist', `kind=${kR1_9}`);
    const kR1_11 = decideAlertKind({
      res: res2, seasonLog: seasonLogReescalate1, targetIso, kstHour: 11, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12d-2b. 11시(아침 창 밖) 첫 재상향(해제 뒤) -> 발송 없음(suppressed)', kR1_11 === 'suppressed_after_morning', `kind=${kR1_11}`);

    const seasonLogReescalate2 = [mk(3, 'initial'), mk(2, 'cleanup')];
    const kR2_11 = decideAlertKind({
      res: res3, seasonLog: seasonLogReescalate2, targetIso, kstHour: 11, maxAlerted: 3,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12d-3. 11시(아침 창 밖) 첫 재상향(하향 뒤) -> 발송 없음(suppressed)', kR2_11 === 'suppressed_after_morning', `kind=${kR2_11}`);
  }

  // 12e. 05~08시 같은 단계 유지 -> 발송 없음, 기록만(morning_persist, 카톡 미발송)
  {
    const seasonLog = [mk(2, 'initial')];
    const res2 = { level: 2, level_name: '주의', types: ['증발냉각'], downgrade_types: [] };
    const k = decideAlertKind({
      res: res2, seasonLog, targetIso, kstHour: 7, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12e. 05~08시 같은 단계 유지 -> 기록만(morning_persist)', k === 'morning_persist', `kind=${k}`);
  }

  // 12f. 해제(cleanup, 완전 해제) 발송 뒤 07시·12시 지면 영상 -> 해소 없음(이미 해제를 알렸으므로 중복 방지)
  {
    const seasonLog = [mk(2, 'initial'), mk(1, 'cleanup')];
    const resNormal = { level: 1, level_name: '정상', types: [], downgrade_types: [] };
    const groundWarm = { source: 'real', value: 1.2, ageHours: 0.3 };
    const k07 = decideAlertKind({
      res: resNormal, seasonLog, targetIso, kstHour: 7, maxAlerted: 2,
      recentGroundTs: groundWarm, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12f-1. 해제 뒤 07시 지면 영상 -> 해소 없음(중복 방지)', k07 === null, `kind=${k07}`);

    const k12 = decideAlertKind({
      res: resNormal, seasonLog, targetIso, kstHour: 12, maxAlerted: 2,
      recentGroundTs: groundWarm, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12f-2. 해제 뒤 12시(늦은 해소 창) 지면 영상 -> 해소 없음(중복 방지)', k12 === null, `kind=${k12}`);

    // decideTodayLateResolve(정오 넘어 targetIso가 내일이 된 경우)도 동일하게 막혀야 함
    const tomorrowIso = '2026-12-30';
    const r = decideTodayLateResolve({
      isManual: false, monitor24hEnabled: true, targetIso: tomorrowIso, todayIso, kstHour: 12,
      seasonLog, recentGroundTs: groundWarm,
    });
    check('12f-3. decideTodayLateResolve도 해제 뒤 중복 방지(null)', r === null, `r=${JSON.stringify(r)}`);
  }

  // 12g. 경보(initial)만 보낸 뒤(해제 없음) 07시·12시 지면 영상
  // [알림 발송 시간 규칙, 2026-12-29] 07시는 야간 보류(22:00~07:59) 대상이라 held_night(기록만) —
  // 실제 해소는 더 이상 나지 않고 08시 이후 재계산을 기다린다(자세한 시간대별 동작은 섹션 [13] 참고).
  {
    const seasonLog = [mk(2, 'initial')];
    const resNormal = { level: 1, level_name: '정상', types: [], downgrade_types: [] };
    const groundWarm = { source: 'real', value: 1.2, ageHours: 0.3 };
    const k07 = decideAlertKind({
      res: resNormal, seasonLog, targetIso, kstHour: 7, maxAlerted: 2,
      recentGroundTs: groundWarm, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12g-1. 경보만 보낸 뒤 07시 지면 영상 -> 야간 보류(기록만)', k07 === 'held_night', `kind=${k07}`);

    const k12 = decideAlertKind({
      res: resNormal, seasonLog, targetIso, kstHour: 12, maxAlerted: 2,
      recentGroundTs: groundWarm, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12g-2. 경보만 보낸 뒤 12시(늦은 해소) 지면 영상 -> 해소 1회', k12 === 'morning_resolved', `kind=${k12}`);
  }

  // 12h. 강설 알림(주의) 뒤 같은 주의 -> 발송 없음. 이후 위험 -> 1회(escalate). 아침 지면 영상 -> 해소 1회
  {
    const seasonLog1 = [mk(2, 'daytime_snow', { snow_window_end: '2026-12-29 13:00' })];
    const res2 = { level: 2, level_name: '주의', types: ['강설'], downgrade_types: [] };
    const kSame = decideAlertKind({
      res: res2, seasonLog: seasonLog1, targetIso, kstHour: 14, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12h-1. 강설 알림(주의) 뒤 같은 주의 -> 발송 없음(re_escalate 중복 방지)', kSame === null, `kind=${kSame}`);

    // [09시 이후 억제와의 상호작용] pastMorningWindowToday 억제는 이번 세 가지 수정과 무관한
    // 기존 규칙(대상일=오늘, 09시 이후면 아침 유형 상향도 억제)이라, todayIso를 그대로 주면
    // 15시 escalate도 "오늘 지나간 아침 경보"로 억제된다(기존 동작, 회귀 아님). 강설 알림 자체가
    // 아침 유형이 아니므로 그 상호작용은 이 수정의 검증 대상이 아니다 — todayIso를 생략해(8f와
    // 같은 방식) 그 억제 조건이 성립하지 않게 하고 순수한 "강설 뒤 escalate" 동작만 본다.
    // [알림 발송 시간 규칙, 2026-12-29] 15시는 낮 보류(12:00~15:59)와도 겹치므로, 이 테스트의
    // 취지(강설 뒤 escalate 자체)와 무관한 17시로 확인.
    const res3 = { level: 3, level_name: '위험', types: ['증발냉각'], downgrade_types: [] };
    const kUp = decideAlertKind({
      res: res3, seasonLog: seasonLog1, targetIso, kstHour: 17, maxAlerted: 2,
      recentGroundTs: null, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false },
    });
    check('12h-2. 강설 알림 뒤 위험 -> 1회(escalate)', kUp === 'escalate', `kind=${kUp}`);

    // [알림 발송 시간 규칙, 2026-12-29] 07시는 야간 보류 대상이므로, 이 테스트의 취지(강설 뒤
    // escalate 이후에도 해소가 정상 작동함)와 무관한 09시로 확인.
    const seasonLog2 = seasonLog1.concat([mk(3, 'escalate')]);
    const resNormal = { level: 1, level_name: '정상', types: [], downgrade_types: [] };
    const groundWarm = { source: 'real', value: 1.2, ageHours: 0.3 };
    const kResolve = decideAlertKind({
      res: resNormal, seasonLog: seasonLog2, targetIso, kstHour: 9, maxAlerted: 3,
      recentGroundTs: groundWarm, recentMetar: null, monitor24hEnabled: true, snowHit: { trigger: false }, todayIso,
    });
    check('12h-3. 다음날 아침 지면 영상 -> 해소 1회', kResolve === 'morning_resolved', `kind=${kResolve}`);
  }
}

// ---- [13] 2026-12-30 버그 수정: 08시대 morning8GateOk는 주의(2)에만 적용, 위험(3)은 무조건 발송
{
  const res = loadFixtureRes(icing, '2026-02-11');
  const targetIso = icing.icingTargetIso(res.target);
  const groundWarm = { source: 'real', value: 1.5, ageHours: 0.5 }; // 지면 영상 -> morningStillIcyFromObs=false
  // 13a. 08시 첫 위험(3) + 지면 영상 -> morning8GateOk 조건과 무관하게 즉시 발송(initial)
  const res3 = { ...res, level: 3, level_name: '위험' };
  const kDanger = decideAlertKind({
    res: res3, seasonLog: [], targetIso, kstHour: 8, maxAlerted: 0, recentGroundTs: groundWarm,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('13a. 08시 첫 위험 + 지면 영상 -> 즉시 발송(initial)', kDanger === 'initial', `kind=${kDanger}`);

  // 13b. 08시 첫 주의(2) + 지면 영상 -> 기존대로 보류(held_morning8, 회귀 확인)
  const res2 = { ...res, level: 2, level_name: '주의' };
  const kCaution = decideAlertKind({
    res: res2, seasonLog: [], targetIso, kstHour: 8, maxAlerted: 0, recentGroundTs: groundWarm,
    monitor24hEnabled: true, snowHit: { trigger: false },
  });
  check('13b. 08시 첫 주의 + 지면 영상 -> 발송 없음(held_morning8, 회귀 확인)', kCaution === 'held_morning8', `kind=${kCaution}`);
}

console.log(`\n합계: ${allPass ? '전부 PASS' : '일부 FAIL'}`);
process.exit(allPass ? 0 : 1);
