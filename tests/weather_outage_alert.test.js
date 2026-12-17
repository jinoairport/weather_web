/* 기상청 조회 연속 실패(장애 지속) 알림 — 2026-12-17 보완 작업 시험.
   - 1시간(=consecutive 2, hoursSince 1h) 실패 후 회복: 추가 알림 없음
   - 2시간(=consecutive 4 또는 hoursSince 2h) 실패: "연속 실패" 1회만(반복 호출해도 재전송 없음)
   - 그 뒤 회복: "판정 재개" 1회만(반복 호출해도 재전송 없음)
   실제 data/ 경로는 쓰지 않는다 — statePath를 os.tmpdir() 아래 시험 전용 파일로 지정하고
   끝나면 지운다(project 관례: tests/weather_forecast_extended.test.js의 checkWeatherWarningAlert
   시험과 같은 방식). */
const fs = require('fs');
const path = require('path');
const os = require('os');
const n = require('../scripts/icing-notify.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`OK: ${name}${extra ? ' -> ' + extra : ''}`); }
  else { fail++; console.log(`FAIL: ${name}${extra ? ' -> ' + extra : ''}`); }
}

function kstEpoch(y, m, d, h, mi) {
  return Date.UTC(y, m - 1, d, h, mi);
}

function entry(executedAt, levelName) {
  return { executed_at: executedAt, is_manual: false, level_name: levelName };
}

async function run() {
  // ===== 0. 순수 함수 =====
  {
    const log = [
      entry('2026-12-17 09:00', '정상'),
      entry('2026-12-17 09:30', '조회 실패'),
      entry('2026-12-17 10:00', '조회 실패'),
    ];
    check('0a. 연속 실패 횟수(끝에서부터 2건)', n.countConsecutiveWeatherFailures(log) === 2);
    const hrs = n.hoursSinceLastSuccessfulJudge(log, kstEpoch(2026, 12, 17, 11, 0));
    check('0b. 마지막 정상 판정(09:00) 이후 2시간', Math.abs(hrs - 2) < 1e-9, `실제=${hrs}`);
    check('0c. 정상 판정 기록이 전혀 없으면 null', n.hoursSinceLastSuccessfulJudge([entry('2026-12-17 09:00', '조회 실패')], kstEpoch(2026, 12, 17, 11, 0)) === null);
    // is_manual(수동 시험) 기록은 연속 실패·정상 판정 판단 모두에서 제외돼야 한다
    const logWithManual = [
      entry('2026-12-17 09:00', '정상'),
      { executed_at: '2026-12-17 09:15', is_manual: true, level_name: '조회 실패' },
      entry('2026-12-17 09:30', '조회 실패'),
    ];
    check('0d. 수동 기록은 연속 횟수에서 제외(1건만)', n.countConsecutiveWeatherFailures(logWithManual) === 1);
  }

  const tmpStatePath = path.join(os.tmpdir(), `__test_weather_outage_state_${Date.now()}.json`);
  try {
    // ===== 1. 1시간 실패 후 회복 =====
    {
      const calls = { me: 0 };
      const fakeRefresh = async () => 'tok';
      const fakeMemo = async (accessToken, text) => { calls.me++; check('1z. 메시지 본문은 보고에 노출 안 함(테스트 내부에서만 사용)', typeof text === 'string'); };
      const seasonLog = [
        entry('2026-12-17 09:00', '정상'),
        entry('2026-12-17 09:30', '조회 실패'),
      ];
      const now = kstEpoch(2026, 12, 17, 10, 0); // 이번 실패까지 포함하면 consecutive=2, hoursSince=1h
      await n.checkWeatherOutageAlert(seasonLog, now, '2026-12-17 10:00', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('1a. 1시간째(임계 미달)는 연속 실패 알림 미발송', calls.me === 0);
      const stateAfter = n.loadWeatherOutageState(tmpStatePath);
      check('1b. 상태도 in_outage=false 그대로(파일 생성 안 됨 또는 false)', !stateAfter.in_outage);

      // 그 뒤 회복(정상 판정) — 애초에 장애 알림을 보낸 적 없으므로 재개 알림도 없어야 함
      await n.checkWeatherOutageRecovered('2026-12-17 10:30', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('1c. 장애 알림이 없었으면 회복 시에도 재개 알림 미발송', calls.me === 0);
    }
    try { fs.unlinkSync(tmpStatePath); } catch (e) { /* 없으면 무시 */ }

    // ===== 2. 2시간 실패 — 1회만(반복 호출해도 재전송 없음) =====
    {
      const calls = { me: 0, texts: [] };
      const fakeRefresh = async () => 'tok';
      const fakeMemo = async (accessToken, text) => { calls.me++; calls.texts.push(text); };
      const seasonLog = [
        entry('2026-12-17 09:00', '정상'),
        entry('2026-12-17 09:30', '조회 실패'),
        entry('2026-12-17 10:00', '조회 실패'),
        entry('2026-12-17 10:30', '조회 실패'),
      ];
      const now = kstEpoch(2026, 12, 17, 11, 0); // 이번 실패 포함 consecutive=4, hoursSince=2h
      await n.checkWeatherOutageAlert(seasonLog, now, '2026-12-17 11:00', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('2a. 2시간째(임계 도달)는 연속 실패 알림 1회 발송', calls.me === 1);
      check('2b. 문구에 경과 시간이 숫자로 들어감', /2\.0시간째/.test(calls.texts[0] || ''), calls.texts[0]);
      const stateAfter1 = n.loadWeatherOutageState(tmpStatePath);
      check('2c. 발송 후 in_outage=true로 저장됨', stateAfter1.in_outage === true);

      // 같은 장애가 계속돼 다음 실행(11:30)에서도 또 실패 — 반복 발송 금지
      const seasonLog2 = seasonLog.concat([entry('2026-12-17 11:00', '조회 실패')]);
      await n.checkWeatherOutageAlert(seasonLog2, kstEpoch(2026, 12, 17, 11, 30), '2026-12-17 11:30', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('2d. 같은 장애 지속 중엔 추가 발송 없음(여전히 1회)', calls.me === 1);

      // ===== 3. 회복 — "판정 재개" 1회만 =====
      await n.checkWeatherOutageRecovered('2026-12-17 12:00', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('3a. 회복 시 재개 알림 1회 발송(누적 2회: 장애+재개)', calls.me === 2);
      check('3b. 재개 문구 확인', /재개/.test(calls.texts[1] || ''), calls.texts[1]);
      const stateAfter2 = n.loadWeatherOutageState(tmpStatePath);
      check('3c. 회복 후 in_outage=false로 복귀', stateAfter2.in_outage === false);

      // 그 다음 실행도 정상이면(장애 아니었으므로) 재개 알림이 또 나가면 안 됨
      await n.checkWeatherOutageRecovered('2026-12-17 12:30', 'k', 's', 't', {
        statePath: tmpStatePath, refreshKakaoToken: fakeRefresh, sendKakaoMemo: fakeMemo,
      });
      check('3d. 이미 회복된 상태에서 또 정상이어도 재개 알림 반복 없음', calls.me === 2);
    }
  } finally {
    try { fs.unlinkSync(tmpStatePath); } catch (e) { /* 무시 */ }
  }

  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch(e => {
  fail++;
  console.log('FAIL: 시험 실행 중 예외 -> ' + (e && e.message ? e.message : e));
  console.log(`\n합계: ${pass} PASS, ${fail} FAIL`);
  process.exit(1);
});
