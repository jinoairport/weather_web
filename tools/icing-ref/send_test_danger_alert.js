// -*- coding: utf-8 -*-
/* [보고서용 1회 시험] 2025-01-06 '위험' 사례를 운영과 같은 메시지 생성 함수로 만들어
   카카오 "나에게 보내기"로만(친구·단톡방 발송 없음) 1회 보낸다.
   icing-notify.js의 로직(메시지 템플릿·토큰 갱신·발송 함수)을 그대로 재사용하고 복제하지 않는다.
   사용자가 직접 실행하는 스크립트 — require해도 자동으로 실행되지 않는다(아래 main-guard).
   실행: node tools/icing-ref/send_test_danger_alert.js [YYYY-MM-DD]

   사전 준비: 환경변수 KAKAO_REST_KEY / KAKAO_CLIENT_SECRET / KAKAO_REFRESH_TOKEN 설정,
   재현 자료가 없으면 먼저 python tools/icing-ref/export_replay_case.py 2025-01-06 실행. */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const notify = require(path.join(ROOT, 'scripts', 'icing-notify.js'));

const TEST_LOG_PATH = path.join(ROOT, 'data', 'icing-log', 'test-sends.json');

function loadReplayCase(dateStr) {
  const p = path.join(ROOT, 'data', 'replay-cases', `${dateStr}.json`);
  if (!fs.existsSync(p)) {
    throw new Error(`재현 자료 없음(${p}) — 먼저 python tools/icing-ref/export_replay_case.py ${dateStr} 실행`);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/* icing.html의 loadReplay()와 같은 방식으로 res를 꾸민다(판정 로직은 icingJudge 그대로). */
function buildReplayRes(icing, dateStr) {
  const data = loadReplayCase(dateStr);
  const hours = (data.hours || []).map(h => Object.assign({}, h));
  const [y, mo, d] = dateStr.split('-').map(Number);
  const target = { y, mo: mo - 1, d };
  const res = icing.icingJudge(hours, target);
  return res;
}

function appendTestSendLog(entry) {
  let log = [];
  if (fs.existsSync(TEST_LOG_PATH)) {
    try { log = JSON.parse(fs.readFileSync(TEST_LOG_PATH, 'utf8')); } catch (e) { log = []; }
  }
  if (!Array.isArray(log)) log = [];
  log.push(entry);
  fs.mkdirSync(path.dirname(TEST_LOG_PATH), { recursive: true });
  fs.writeFileSync(TEST_LOG_PATH, JSON.stringify(log, null, 1), 'utf8');
}

async function main() {
  const dateStr = process.argv[2] || '2025-01-06';
  const icing = notify.loadIcingModule('unused-no-live-fetch');
  const res = buildReplayRes(icing, dateStr);

  if (res.level !== 3) {
    throw new Error(`${dateStr} 판정이 '위험'이 아닙니다(${res.level_name}) — 위험 알림 시험 발송을 중단합니다.`);
  }

  const kakaoRestKey = notify.cleanSecret(process.env.KAKAO_REST_KEY);
  const kakaoClientSecret = notify.cleanSecret(process.env.KAKAO_CLIENT_SECRET);
  const kakaoRefreshToken = notify.cleanSecret(process.env.KAKAO_REFRESH_TOKEN);
  if (!kakaoRestKey || !kakaoClientSecret || !kakaoRefreshToken) {
    throw new Error('KAKAO_REST_KEY / KAKAO_CLIENT_SECRET / KAKAO_REFRESH_TOKEN 환경변수를 확인하세요.');
  }

  const text = notify.build1Message(res, icing);
  const accessToken = await notify.refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
  // 친구·단톡방 발송 함수(sendKakaoFriendMessage)는 이 스크립트에서 전혀 호출하지 않는다.
  await notify.sendKakaoMemo(accessToken, text, '결빙예측 페이지(시험)');

  appendTestSendLog({
    sent_at: new Date().toISOString(), target: res.target, level_name: res.level_name,
    test: true, note: '보고서용 위험 알림 1회 시험발송(나에게 보내기만), 운영 기록과 분리',
  });
  console.log(`시험 발송 완료 — ${dateStr} ${res.level_name} (나에게 보내기 1회, 친구/단톡방 발송 없음)`);
  console.log(`시험 발송 기록: ${TEST_LOG_PATH}`);
}

if (require.main === module) {
  main().catch(e => { console.error(`시험 발송 실패: ${e.message}`); process.exitCode = 1; });
}

module.exports = { buildReplayRes, loadReplayCase };
