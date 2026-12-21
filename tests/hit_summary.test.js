/* ===================================================
   [③ 적중 결과 자동 집계] icing.html에 심은 순수 함수(hitDayAlertInfo/hitDayIce/
   buildHitSummaryHtml)를 vm 샌드박스로 추출해 6가지 경우(적중·오경보·놓침·확인못함·미입력·
   중복입력-최신사용)를 검증한다. 실제 data/, 실제 doGet 호출은 전혀 쓰지 않는다(합성 자료만).
   실행: node tests/hit_summary.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'icing.html'), 'utf8');
const startMarker = '/* ===================== [③ 적중 결과 자동 집계]';
const endMarker = 'function renderLog(log, season';
const si = html.indexOf(startMarker);
const ei = html.indexOf(endMarker);
if (si < 0 || ei < 0) throw new Error('hit-summary 함수 블록을 icing.html에서 찾지 못함');
const src = html.slice(si, ei);

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(src + '\nthis.__exports = { HIT_SUMMARY_START, hitDayAlertInfo, hitDayIce, buildHitSummaryHtml };', sandbox);
const { hitDayAlertInfo, hitDayIce, buildHitSummaryHtml } = sandbox.__exports;

let allPass = true;
function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) allPass = false;
  console.log(`${ok ? 'OK' : 'FAIL'}: ${name}${detail ? ` -> ${detail}` : ''}`);
}

function entry(level, aiApplied) {
  return { sent: true, is_manual: false, level, ai_applied: !!aiApplied };
}

// ---- 1) 적중: 경보일(level>=2) + 점검 "일부 결빙"
{
  const byDate = { '2026-12-01': { entries: [entry(2, false)] } };
  const checkinByDate = { '2026-12-01': [{ ice: '일부 결빙' }] };
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('1. 적중 -> 표에 "적중" 집계 1 반영', /<td>2026-12<\/td><td>기존 판정<\/td><td>1<\/td><td>1<\/td><td>0<\/td><td>0<\/td><td>0<\/td>/.test(html2), html2.replace(/\n/g, ''));
}

// ---- 2) 오경보: 경보일 + 점검 "없음"
{
  const byDate = { '2026-12-02': { entries: [entry(3, false)] } };
  const checkinByDate = { '2026-12-02': [{ ice: '없음' }] };
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('2. 오경보 -> 기존 판정 행 오경보=1', /<td>기존 판정<\/td><td>1<\/td><td>0<\/td><td>1<\/td>/.test(html2));
}

// ---- 3) 놓침: 경보 아닌 날(level<2) + 점검 "넓은 결빙"
{
  const byDate = { '2026-12-03': { entries: [entry(1, false)] } };
  const checkinByDate = { '2026-12-03': [{ ice: '넓은 결빙' }] };
  const info = hitDayAlertInfo(byDate['2026-12-03'].entries);
  check('3a. level<2는 경보일 아님', info.isAlertDay === false);
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('3b. 놓침 집계 1', /놓침<\/td><td colspan="6">경보 아닌 날\(정상·관심\)인데 결빙 확인됨: 1일/.test(html2));
}

// ---- 4) 확인 못 함: 경보일인데 점검이 "확인 못 함"
{
  const byDate = { '2026-12-04': { entries: [entry(2, false)] } };
  const checkinByDate = { '2026-12-04': [{ ice: '확인 못 함' }] };
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('4. 확인못함 집계 1, 적중률 분모에서 제외(분모 0 -> "-")',
    /<td>기존 판정<\/td><td>1<\/td><td>0<\/td><td>0<\/td><td>1<\/td><td>0<\/td><td>-<\/td><td>-<\/td>/.test(html2));
}

// ---- 5) 미입력: 경보일인데 그 날짜의 점검 기록 자체가 없음
{
  const byDate = { '2026-12-05': { entries: [entry(2, false)] } };
  const checkinByDate = {}; // 기록 없음
  const ice = hitDayIce('2026-12-05', checkinByDate, false);
  check('5a. 기록 없음 -> ice는 null(미입력)', ice === null);
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('5b. 미입력 집계 1', /<td>기존 판정<\/td><td>1<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td>1<\/td>/.test(html2));
}

// ---- 6) 중복 입력(같은 대상일 여러 건) -> 가장 나중 항목(배열 마지막) 사용
{
  const checkinByDate = { '2026-12-06': [{ ice: '없음' }, { ice: '확인 못 함' }, { ice: '일부 결빙' }] };
  const ice = hitDayIce('2026-12-06', checkinByDate, false);
  check('6. 중복 입력 -> 마지막(일부 결빙) 사용', ice === '일부 결빙', `ice=${ice}`);
}

// ---- 7) AI 단독 행 분리 확인(ai_applied=true, level>=2)
{
  const byDate = { '2026-12-07': { entries: [entry(2, true)] } };
  const checkinByDate = { '2026-12-07': [{ ice: '일부 결빙' }] };
  const info = hitDayAlertInfo(byDate['2026-12-07'].entries);
  check('7a. ai_applied=true -> aiOnlyDay=true, baseDay=false', info.aiOnlyDay === true && info.baseDay === false);
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('7b. AI 단독 행에 적중 1, 기존 판정 행은 0', /<td>AI 단독<\/td><td>1<\/td><td>1<\/td>/.test(html2) && /<td>기존 판정<\/td><td>0<\/td><td>0<\/td>/.test(html2));
}

// ---- 9) [2026-12-22 수정] 12/21형: 같은 날 안에서 AI 보정으로 먼저 주의가 됐다가
//          (ai_applied=true), 이후 기존 기준으로도 주의가 된 경우(ai_applied=false) —
//          그 날은 '기존'에만 집계되고 'AI 단독'에는 중복 집계되지 않아야 한다.
{
  const entries = [entry(2, true), entry(2, false)]; // 12/20 12:23 AI 보정 저녁결빙 -> 이후 증발냉각(기존)
  const info = hitDayAlertInfo(entries);
  check('9a. 12/21형: baseDay=true', info.baseDay === true);
  check('9b. 12/21형: aiOnlyDay=false(기존에 흡수, 중복 집계 안 함)', info.aiOnlyDay === false);
  const byDate = { '2026-12-21': { entries } };
  const checkinByDate = { '2026-12-21': [{ ice: '없음' }] };
  const html2 = buildHitSummaryHtml(byDate, checkinByDate, false);
  check('9c. 기존 판정 행에만 오경보 1, AI 단독 행은 0',
    /<td>기존 판정<\/td><td>1<\/td><td>0<\/td><td>1<\/td>/.test(html2)
    && /<td>AI 단독<\/td><td>0<\/td><td>0<\/td><td>0<\/td>/.test(html2));
}

// ---- 10) AI로만 주의가 된 날(기존 기준으로는 한 번도 주의 이상이 된 적 없음) -> AI단독 1·기존 0
{
  const entries = [entry(2, true), entry(1, false)]; // 기존 기준은 끝까지 관심(level<2)에 머묾
  const info = hitDayAlertInfo(entries);
  check('10. AI로만 주의 -> aiOnlyDay=true, baseDay=false', info.aiOnlyDay === true && info.baseDay === false);
}

// ---- 11) 기존 기준만으로 주의가 된 날(AI 보정 전혀 없음) -> 기존 1
{
  const entries = [entry(2, false)];
  const info = hitDayAlertInfo(entries);
  check('11. 기존만 -> baseDay=true, aiOnlyDay=false', info.baseDay === true && info.aiOnlyDay === false);
}

// ---- 8) checkinFailed=true -> 계산 자체를 건너뛰고 안내 문구만
{
  const html2 = buildHitSummaryHtml({}, {}, true);
  check('8. 조회 실패 시 안내 문구', html2.includes('계산할 수 없습니다'));
}

console.log(`\n합계: ${allPass ? '전부 PASS' : '실패 있음'}`);
if (!allPass) process.exit(1);
