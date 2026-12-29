/* ===================================================
   [점검 결과 미입력 알림] checkFieldCheckReminder 검증.
   [기준일 전날->당일 전환, 2026-12-29] 기준일이 "전날"에서 "당일"로 바뀌어, 오늘 10시 실행이
   오늘 날짜(대상일) 기준으로만 판단한다. data/ 아래 실제 파일은 전혀 건드리지 않는다 —
   임시 폴더(os.tmpdir())에 reminderLogPath를 돌려 쓰고, doGet 조회는 fetchRecords로
   주입한다(실제 CHECKIN_URL 호출 없음).
   실행: node tests/checkin_reminder.test.js
   =================================================== */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const mod = require(path.join(ROOT, 'scripts', 'icing-notify.js'));
const { checkFieldCheckReminder, loadIcingModule } = mod;

const icing = loadIcingModule('dummy-key-for-test');

let allPass = true;
function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) allPass = false;
  console.log(`${ok ? 'OK' : 'FAIL'}: ${name}${detail ? ` -> ${detail}` : ''}`);
}

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-reminder-test-'));
const NOW_MS = icing.icingKstMs(2026, 11, 16, 10, 5); // 2026-12-16 10:05 KST 실행
const TODAY = '2026-12-16';
const YESTERDAY = '2026-12-15';

let sentCount = 0;
let sentText = null;
const kakaoRestKey = 'x', kakaoClientSecret = 'x', kakaoRefreshToken = 'x';

// refreshKakaoToken/sendKakaoMemo는 실제 네트워크를 타므로, global.fetch를 모킹해 가로챈다.
const realFetch = global.fetch;
function mockFetch(handler) { global.fetch = handler; }
function restoreFetch() { global.fetch = realFetch; }

async function run() {
  // ---- 1) 당일 주의·미입력 -> 발송
  {
    const logPath = path.join(TMP_DIR, 'case1.json');
    const seasonLog = [{ target: TODAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
    mockFetch(async (url, opts) => {
      if (String(url).includes('kauth.kakao.com')) {
        return { ok: true, json: async () => ({ access_token: 'tok' }) };
      }
      if (String(url).includes('kapi.kakao.com')) {
        sentCount++;
        const body = String((opts && opts.body) || '');
        const m = decodeURIComponent(body.replace(/\+/g, '%20')).match(/"text":"([^"]*)"/);
        sentText = m ? m[1] : null;
        return { ok: true, json: async () => ({ result_code: 0 }) };
      }
      return { ok: true, json: async () => ({ ok: true, records: [] }) };
    });
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => [{ date: '2026-12-10', ice: '없음' }], // 오늘(12-16) 기록 없음
    });
    restoreFetch();
    check('1. 당일 주의·미입력 -> 발송', sentCount === 1, `sentCount=${sentCount}`);
    check('1b. 문구 맨 앞에 "오늘" + 날짜·단계 포함', !!sentText && sentText.startsWith('[점검 결과 미입력] 오늘(') && sentText.includes('12/16') && sentText.includes('새벽') && sentText.includes('주의'), sentText);
    const log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    check('1c. 발송 기록 저장됨', log.some(e => e.target === TODAY));
  }

  // ---- 2) 당일 입력 있음 -> 미발송
  {
    sentCount = 0; sentText = null;
    const logPath = path.join(TMP_DIR, 'case2.json');
    const seasonLog = [{ target: TODAY, sent: true, is_manual: false, level: 3, alert_kind: 'initial' }];
    mockFetch(async () => ({ ok: true, json: async () => ({ result_code: 0, access_token: 'tok' }) }));
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => [{ date: TODAY, ice: '일부 결빙' }],
    });
    restoreFetch();
    check('2. 당일 입력 있음 -> 미발송', sentCount === 0, `sentCount=${sentCount}`);
  }

  // ---- 3) 같은 날 두 번째 실행(이미 발송함) -> 재발송 안 함
  {
    sentCount = 0; sentText = null;
    const logPath = path.join(TMP_DIR, 'case3.json');
    fs.writeFileSync(logPath, JSON.stringify([{ target: TODAY, sent_at: '2026-12-16 10:05', level: 2 }]), 'utf8');
    const seasonLog = [{ target: TODAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
    let fetchCalled = false;
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => { fetchCalled = true; return []; },
    });
    check('3. 같은 날 두 번째 실행 -> 재발송 안 함(doGet도 다시 안 부름)', sentCount === 0 && !fetchCalled, `sentCount=${sentCount} fetchCalled=${fetchCalled}`);
  }

  // ---- 4) 조회 실패 -> 미발송 + 로그만
  {
    sentCount = 0; sentText = null;
    const logPath = path.join(TMP_DIR, 'case4.json');
    const seasonLog = [{ target: TODAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }];
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => { throw new Error('네트워크 오류(시험)'); },
    });
    check('4. 조회 실패 -> 미발송', sentCount === 0, `sentCount=${sentCount}`);
    check('4b. 발송 기록 파일 자체가 생기지 않음(다음 실행에서 doGet 재시도 가능)', !fs.existsSync(logPath));
  }

  // ---- 5) 레벨 미달(관심 이하) -> doGet 자체를 부르지 않고 발송 안 함
  {
    sentCount = 0; sentText = null;
    const logPath = path.join(TMP_DIR, 'case5.json');
    const seasonLog = [{ target: TODAY, sent: true, is_manual: false, level: 1, alert_kind: 'initial' }];
    let fetchCalled = false;
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => { fetchCalled = true; return []; },
    });
    check('5. 관심 이하는 알림 대상 아님', sentCount === 0 && !fetchCalled);
  }

  // ---- 6) 당일 정상(미달)·전날 주의 -> 미발송(전날 것은 다시 묻지 않음)
  {
    sentCount = 0; sentText = null;
    const logPath = path.join(TMP_DIR, 'case6.json');
    const seasonLog = [
      { target: YESTERDAY, sent: true, is_manual: false, level: 2, alert_kind: 'initial' }, // 전날 주의 — 오늘 기준과 무관
      { target: TODAY, sent: true, is_manual: false, level: 0, alert_kind: 'cleanup' },
    ];
    let fetchCalled = false;
    await checkFieldCheckReminder(NOW_MS, icing, 10, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, {
      reminderLogPath: logPath, seasonLog,
      fetchRecords: async () => { fetchCalled = true; return []; },
    });
    check('6. 당일 정상·전날 주의 -> 미발송(전날은 다시 안 물음)', sentCount === 0 && !fetchCalled, `sentCount=${sentCount} fetchCalled=${fetchCalled}`);
  }

  fs.rmSync(TMP_DIR, { recursive: true, force: true });

  console.log(`\n합계: ${allPass ? '전부 PASS' : '실패 있음'}`);
  if (!allPass) process.exit(1);
}

run().catch(e => { console.error(e); process.exit(1); });
