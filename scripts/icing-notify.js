#!/usr/bin/env node
/* ===================================================
   노면 결빙 판정 → 카카오톡 "나에게 보내기" 알림 (GitHub Actions 전용)

   판정 로직은 js/icing.js(그리고 그 안에서 쓰는 js/api.js·js/data.js)를
   전혀 고치지 않고 그대로 실행한다. vm.runInThisContext로 사이트와 동일한
   전역(kmaFetch, fetchWeatherData, CONFIG, localStorage 등)을 구성한 뒤
   require('../js/icing.js')로 불러온다 — 사이트(icing.html)는 이 파일의
   존재를 모르므로 동작이 전혀 바뀌지 않는다.

   이 저장소는 공개 저장소라 Actions 로그도 누구나 볼 수 있다 — 로그에는
   판정 단계, 발송 성공/실패 정도만 남기고, 토큰·API 응답 본문·
   좌표·메시지 본문 등 상세값은 어떤 레벨로도 출력하지 않는다.

   더 이상 16:30/21:00 고정 슬롯이 없다 — 구글 Apps Script가 매시간(16~04시는
   mode=judge 전체 판정, 05~15시는 mode=collect로 METAR만 수집) 정각이 아닌 임의의
   분에 workflow_dispatch를 부르고 실패하면 최대 3회 재시도한다(GitHub 자체
   schedule은 Apps Script가 멈췄을 때의 보조 안전망). 대상일별 알림 이력은
   data/icing-log/{동절기}.json에서, 매시간 실행 간 기상청 실황 재조회를 줄이는
   캐시는 data/obs-cache/rkpk.json에서 이어 쓴다.

   사용(모두 GitHub Actions 워크플로에서 환경변수로 전달):
     KMA_SERVICE_KEY, KAKAO_REST_KEY, KAKAO_CLIENT_SECRET, KAKAO_REFRESH_TOKEN,
     GH_PAT, GITHUB_REPOSITORY(자동), ICING_IS_MANUAL(true|false),
     KAKAO_EXCLUDE_UUIDS(쉼표 구분, 선택), ICING_SEND_FRIENDS(true|false, 수동 실행 때만 의미 있음)

   "나에게 보내기"(과장 본인, 기존 그대로) 외에 "친구에게 보내기"를 추가한다 —
   발송 때마다 GET /v1/api/talk/friends로 이 앱에 동의한 친구 전원(제외 목록 제외)을
   다시 조회해 같은 메시지를 1통·2통 순서 그대로 보낸다. 자동 실행은 항상 보내고,
   수동 실행(Run workflow)은 ICING_SEND_FRIENDS=true일 때만 보낸다(기본은 나에게만 —
   테스트 메시지가 친구들에게 매번 가지 않도록). 친구 발송 실패는 "나에게" 발송의
   성패와 분리해 다룬다 — 일부 실패는 이상 감지 알림으로만 알리고 실행 자체는
   실패 처리하지 않는다(나에게 보내기 경로는 그대로 신뢰할 수 있어야 하므로).
   공개 로그에는 성공·실패 인원 수만 남기고 이름·uuid는 절대 출력하지 않는다.
   =================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'data', 'icing-log');
const LINK = 'https://jinoairport.github.io/weather_web/icing.html';
// 2통("시간별 그래프 보기") 버튼만 이 링크로 — icing.html이 view=graph를 보면 판정·그래프를
// 그린 뒤 그래프 영역으로 자동 스크롤한다. 1통·나머지 버튼은 기존 LINK 그대로.
const GRAPH_LINK = 'https://jinoairport.github.io/weather_web/icing.html?view=graph';
// 점검 결과 조회(doGet) 전용 — icing.html이 쓰는 CHECKIN_URL과 동일 주소(이미 사이트 공개 소스에
// 그대로 노출돼 있는 값이라 여기서 다시 쓴다고 새로 비밀이 늘어나는 건 아니다). doGet은 토큰 검사가
// 없으므로(doPost만 token을 확인) 조회에는 CHECKIN_TOKEN이 필요 없다.
const CHECKIN_URL = 'https://script.google.com/macros/s/AKfycbw1HSQtVf2DgALC9dTyhc6vdAcdPYGRcJkc3R5hj7vb3QWenJG9zmseAHZ7tApSnYYQ9A/exec';

/* 카톡 버튼 링크에 발송 시각을 붙인다(링크 파라미터만 — 메시지 본문은 그대로).
   icing.html이 이 값을 보고 "지금 화면이 그 알림을 받은 시각과 예보 기준이 다를 수 있다"는
   안내를 보여준다(링크를 누른 시각이 발송 시각보다 한참 뒤일 수 있으므로). */
function linkWithSentTime(base, nowHHMM) {
  const sent = String(nowHHMM || '').replace(':', '');
  if (!sent) return base;
  return `${base}${base.includes('?') ? '&' : '?'}from=kakao&sent=${sent}`;
}
const DAYS_KO = ['일', '월', '화', '수', '목', '금', '토'];

/* GITHUB_OUTPUT에 이 실행이 실제로 판정을 했는지(ran) 적어둔다 — 워크플로가 이 값으로
   "기록 커밋" 단계를 돌릴지 말지 정한다(판정을 건너뛴 실행은 커밋할 것 자체가 없으므로). */
function setStepOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  try { fs.appendFileSync(file, `${name}=${value}\n`); } catch (e) { /* 로컬 실행 등 — 무시 */ }
}

function fail(msg) {
  console.error('실패:', msg);
  process.exit(1);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* 실행 전체 시간 예산(워크플로 timeout-minutes=20보다 작게 잡아, 재시도를 모두 쓰더라도
   기록 저장·커밋까지 끝낼 여유를 남긴다). main()이 시작할 때 startRunBudget()을 한 번
   호출해 기준 시각을 잡고, 그 뒤로는 remainingBudgetMs()로 "남은 예산"을 확인한다.
   startRunBudget()을 부르지 않은 호출(단위 시험 등)은 remainingBudgetMs()가 무제한(Infinity)을
   돌려줘 기존 동작(예산 체크 없음)과 같다. */
const RUN_BUDGET_MS = 15 * 60 * 1000;
let __runStartMs = null;
function startRunBudget() { __runStartMs = Date.now(); }
function remainingBudgetMs() {
  if (__runStartMs === null) return Infinity;
  return RUN_BUDGET_MS - (Date.now() - __runStartMs);
}
// 합성 시험 전용 — 실제 대기 없이 "예산이 거의 소진된 상태"를 재현한다(실제 실행 경로에서는 안 씀).
function forceRunBudgetStartForTest(ms) { __runStartMs = ms; }

/* 카카오 쪽 네트워크 호출 공통 — js/api.js의 kmaFetch(기상청)와 같은 접근: 20초 안에 응답이
   없으면 중단하고, 던지는 Error에 kind를 붙인다(timeout/network — 재시도 대상 / client —
   4xx, 토큰·권한 오류 등 재시도 안 함 / 호출부가 HTTP 상태코드를 보고 직접 채움). */
async function kakaoFetchWithTimeout(url, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || 20000);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: controller.signal }));
  } catch (e) {
    const err = new Error(e.name === 'AbortError' ? '카카오 요청 시간 초과(20초)' : `카카오 요청 실패: ${e.message}`);
    err.kind = e.name === 'AbortError' ? 'timeout' : 'network';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableKakaoError(e) {
  return !!e && (e.kind === 'timeout' || e.kind === 'network');
}

/* 네트워크 오류(fetch failed·시간초과·5xx — e.kind가 timeout/network)면 30초·60초 간격으로
   최대 2번 더 시도한다(총 3회). 4xx(토큰·권한 오류 등, e.kind==='client')는 재시도 없이
   바로 실패를 던진다. onRetry(선택)는 재시도를 한 번이라도 시도할 때마다 호출된다 —
   main()이 "이번 실행에서 네트워크 문제를 봤다"는 것을 기록해 뒤의 참고자료 수집을
   건너뛸지 판단하는 데 쓴다. */
async function withKakaoRetry(fn, label, onRetry, callCapMs) {
  const delays = [30000, 60000];
  const cap = callCapMs || 20000; // 호출 1회 worst-case(기본 kakaoFetchWithTimeout 20초와 동일)
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await fn();
      if (attempt > 0) console.log(`카카오 재시도 ${attempt}회차(${label}): 성공`);
      return result;
    } catch (e) {
      const retryable = isRetryableKakaoError(e);
      if (retryable && attempt < delays.length) {
        const needed = delays[attempt] + cap;
        if (remainingBudgetMs() < needed) {
          console.log(`카카오 재시도(${label}): 시간 예산 부족 — 재시도 생략`);
          throw e;
        }
        console.log(`카카오 재시도 ${attempt + 1}회차(${label}): 실패(${e.message}) — ${delays[attempt] / 1000}초 후 재시도`);
        if (onRetry) onRetry();
        // eslint-disable-next-line no-await-in-loop
        await sleep(delays[attempt]);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (attempt > 0) {
        console.log(`카카오 재시도 ${attempt}회차(${label}): 실패(최종, ${retryable ? '재시도 소진' : '재시도 불가'})`);
      }
      throw e;
    }
  }
}

/* GitHub Secret 값에 섞여 들어올 수 있는 앞뒤 공백·줄바꿈·둘러싼 따옴표를 제거한다 —
   값 자체는 돌려줄 뿐 로그에 남기지 않는다. */
function cleanSecret(v) {
  if (v == null) return v;
  let s = String(v).trim();
  if (s.length >= 2) {
    const first = s[0], last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

/* 카카오 OAuth 토큰 갱신 실패 코드 → 어떤 시크릿이 의심되는지(값은 절대 안 보여줌) */
const KAKAO_ERROR_HINT = {
  KOE101: 'REST 키(KAKAO_REST_KEY) 의심',
  KOE010: '클라이언트 시크릿(KAKAO_CLIENT_SECRET) 의심',
  KOE322: '리프레시 토큰(KAKAO_REFRESH_TOKEN) 의심 — 만료·폐기됐을 수 있음',
};

/* ===================== 1. 사이트와 동일한 전역 구성 + icing.js 로드 =====================
   vm.runInThisContext는 진짜 전역 객체에 top-level 선언을 반영하므로,
   require('js/icing.js') 안에서 참조하는 kmaFetch/fetchWeatherData/CONFIG/
   localStorage가 정상적으로 보인다 (eval과 달리 require 간에도 공유됨). */
function loadIcingModule(apiKey) {
  global.__ICING_CLI__ = true; // js/api.js에게 "Node(운영 스크립트)에서 불렸다"는 신호 —
  // 웹 화면 전용 안내 문구("API키 설정 확인: ...")를 로그에 찍지 않게 한다(사이트는 이 값을
  // 전혀 설정하지 않으므로 icing.html 화면 동작은 그대로다).
  global.CONFIG = { API_KEY: apiKey, NX: 96, NY: 76, ready: Promise.resolve() };
  const store = {};
  global.localStorage = {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
  global.window = { addEventListener() {} };
  global.document = { getElementById: () => null, querySelectorAll: () => [] };

  const dataSrc = fs.readFileSync(path.join(ROOT, 'js', 'data.js'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'js', 'api.js'), 'utf8');
  vm.runInThisContext(dataSrc, { filename: 'js/data.js' });
  vm.runInThisContext(apiSrc, { filename: 'js/api.js' });

  // eslint-disable-next-line global-require, import/no-dynamic-require
  const mod = require(path.join(ROOT, 'js', 'icing.js'));
  mod.__store = store; // 매시간 실행 간 실황 캐시를 저장소 파일로 이어주기 위한 접근점(store 자체 — 매 프로세스 새로 생성됨)
  return mod;
}

/* ===================== 1-1. 실황 캐시 영속화(data/obs-cache) =====================
   icingCollectHours는 과거 시간별 실황을 localStorage(icing_obs_cache)에 캐시하지만,
   GitHub Actions는 실행마다 새 프로세스라 그 캐시가 매번 비어 있다. 매시간 실행으로
   바뀌면서 재결빙(48시간)·물고임 잔류(36시간) 판정에 필요한 과거 구간이 넓어졌으므로,
   이 캐시를 파일로 저장소에 남겨 다음 실행이 이어 쓰게 한다 — 기상청 API 호출을
   "이미 아는 과거 시각 재조회"가 아니라 "그 사이 새로 지난 시각"만큼만 하게 만든다. */
const OBS_CACHE_PATH = path.join(ROOT, 'data', 'obs-cache', 'rkpk.json');
const OBS_CACHE_KEEP_MS = 90 * 3600000; // 넉넉히 90시간치만 보관(재결빙 48h+버퍼)

function loadObsCacheFile() {
  try {
    return JSON.parse(fs.readFileSync(OBS_CACHE_PATH, 'utf8'));
  } catch (e) {
    return {};
  }
}

function pruneObsCache(cache, nowMs) {
  const cutoff = nowMs - OBS_CACHE_KEEP_MS;
  const out = {};
  Object.keys(cache).forEach(k => {
    if (Number(k) >= cutoff) out[k] = cache[k];
  });
  return out;
}

function saveObsCacheFile(cache) {
  fs.mkdirSync(path.dirname(OBS_CACHE_PATH), { recursive: true });
  fs.writeFileSync(OBS_CACHE_PATH, JSON.stringify(cache), 'utf8');
}

/* ===================== 1-1. 공항 실측(METAR)·북부산(296) 지면온도 수집 =====================
   판정(icingJudge)과는 완전히 별개 — 이 블록이 전부 실패해도 판정·알림은 평소대로 진행된다
   (참고 표시·기록용 자료만 못 받을 뿐). 기상청 API허브(authKey=KMA_APIHUB_KEY)를 우선 쓰고,
   공항 실측(METAR)만 API허브가 안 되면 IEM(mesonet.agron.iastate.edu)으로 대체한다 — 북부산
   ASOS 지면온도는 대체 출처가 없어 API허브 실패 시 그 시각만 비어 있게 된다.
   AMOS(공항 기상관측)는 2026-11-30 조사 결과 RKPK(김해)가 대상 공항 7곳(인천·김포·제주·무안·
   울산·여수·양양)에 없어 애초에 받을 수 없다 — 코드에 넣지 않았다(보고서 참고). */
const LIVE_OBS_PATH = path.join(ROOT, 'data', 'obs-cache', 'live_obs.json');
const LIVE_OBS_KEEP_MS = 10 * 24 * 3600000; // 최근 10일만 유지(사상 AWS 기록 추가로 7일→10일)

function loadLiveObs() {
  try {
    return JSON.parse(fs.readFileSync(LIVE_OBS_PATH, 'utf8'));
  } catch (e) {
    return {};
  }
}

function pruneLiveObs(obj, nowMs) {
  const cutoff = nowMs - LIVE_OBS_KEEP_MS;
  const out = {};
  Object.keys(obj).forEach(k => { if (Number(k) >= cutoff) out[k] = obj[k]; });
  return out;
}

function saveLiveObs(obj) {
  fs.mkdirSync(path.dirname(LIVE_OBS_PATH), { recursive: true });
  fs.writeFileSync(LIVE_OBS_PATH, JSON.stringify(obj), 'utf8');
}

/* ===================== [AI 노면온도 보정] 모델(v1·v2) 로딩 =====================
   data/ai-model/ground_temp_v1.json(00~08시)·ground_temp_v2.json(24시간) — 못 읽으면 그 모델만
   null(icingJudge가 그 시간대만 "판정 불가"로 남기고 기존 판정은 그대로 진행한다. 경고 로그만
   남기고 이상 알림 대상은 아니다). */
const AI_MODEL_V1_PATH = path.join(ROOT, 'data', 'ai-model', 'ground_temp_v1.json');
const AI_MODEL_V2_PATH = path.join(ROOT, 'data', 'ai-model', 'ground_temp_v2.json');

function loadAiModel() {
  let v1 = null, v2 = null;
  try {
    v1 = JSON.parse(fs.readFileSync(AI_MODEL_V1_PATH, 'utf8'));
  } catch (e) {
    console.log(`[AI 보정] v1 모델 파일을 읽지 못했습니다(그림자 계산 일부 건너뜀, 치명적이지 않음): ${e.message}`);
  }
  try {
    v2 = JSON.parse(fs.readFileSync(AI_MODEL_V2_PATH, 'utf8'));
  } catch (e) {
    console.log(`[AI 보정] v2 모델 파일을 읽지 못했습니다(그림자 계산 일부 건너뜀, 치명적이지 않음): ${e.message}`);
  }
  if (!v1 && !v2) return null;
  return { v1, v2 };
}

/* target(대상일)의 전날 18시 북부산 실측 지면온도 — live_obs.json의 groundAwsEntry는
   obs_time 그대로인 칸에 저장되므로(Phase B), 전날 18시 칸을 그대로 찾으면 된다.
   없으면 null(icingAiPredictGroundTemps가 자동으로 without_prev_ts 변형을 쓴다). */
function findPrevEveningGroundTs(targetIso, icing) {
  const m = String(targetIso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const H = 3600000;
  const d0 = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], 0, 0);
  const prevEvening18 = d0 - 6 * H;
  const obs = loadLiveObs();
  const entry = obs[String(prevEvening18)];
  return (entry && entry.ground && entry.ground.TS !== null && entry.ground.TS !== undefined)
    ? entry.ground.TS : null;
}

/* [AI 노면온도 보정] 북부산(296) 실측 지면온도를 AI(v2) 입력에 실제로 섞어 넣기 위한 값을
   live_obs.json에서 모아 만든다. ai_feature_row_v2의 기존 6시간 역탐색이 그대로 찾아 쓰도록
   최근 24시간 분량을 그대로 by_hour에 넣어두고(탐색 범위·대체값(TA-3.0) 규칙은 바꾸지 않음),
   판정 기록용 source/value/age_hours는 icing.html의 상태 표와 같은 기준(2.5h 정상, 2.5~3.5h
   지연, 3.5h 넘으면 자료 없음과 동일하게 취급)으로 분류한다. */
/* obs_time("YYYY-MM-DD HH:MM" 또는 그 뒤에 초단위까지) 문자열 → ms. 파싱 실패 시 null. */
function parseObsTimeMs(obsTime, icing) {
  const m = String(obsTime || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  return icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

/* [2026-12-23 추가] 북부산 지면온도(TS)가 같은 값으로 streakHours시간 이상 연속되면(값
   완전 동일) 센서·상류 API 이상으로 보고 더 이상 "실측"으로 신뢰하지 않는다 — 2026-12-23
   00~08시 9시간 연속 0.9℃ 사례(API 응답 자체의 TM은 매시간 요청 시각과 정확히 일치했으므로
   우리 쪽 캐시 재사용 버그가 아니라 상류(관측소·API) 쪽 이상으로 확인됨). 슬롯(수집 시각)이
   1시간 간격으로 끊기지 않고 이어지는 구간만 센다 — 결측 칸을 만나면 그 전후를 별개 구간으로
   본다(결측 뒤에 우연히 같은 값이 다시 나온 것까지 같은 고장으로 묶지 않기 위함). */
const GROUND_STALE_STREAK_HOURS = 3;
/* [2026-12-23 추가, 보완] 0℃ 부근에서는 눈·서리가 녹으며 잠열 때문에 지면온도가 몇 시간씩
   거의 일정하게 유지되는 경우가 실제로 있다(정상 현상) — 같은 TS 값이 반복된다고 무조건
   고장으로 보면 이런 정상적인 정체 구간까지 "지면 실측 없음"으로 잘못 강등시킨다. 그래서
   같은 시간대 기온(TA)도 함께 거의 안 움직였다면(=대기 전체가 조용한 날) 실측으로 그대로
   믿고, 기온은 정상적으로 오르내렸는데 지면온도만 못박힌 듯 그대로라면(=센서·상류 API
   이상일 가능성이 큼) 그때만 'stale'로 본다. 기준은 같은 구간 TA 최댓값-최솟값 ≥ 1.5℃. */
const GROUND_STALE_TA_RANGE_C = 1.5;
function detectStaleGroundStreak(obs, nowMs, streakHours, taRangeC) {
  const H = 3600000;
  const threshold = streakHours || GROUND_STALE_STREAK_HOURS;
  const taThreshold = (taRangeC === undefined || taRangeC === null) ? GROUND_STALE_TA_RANGE_C : taRangeC;
  const hourMs = Math.floor(nowMs / H) * H;
  let latestMs = null;
  let latestTs = null;
  for (let back = 0; back <= 24; back += 1) {
    const t = hourMs - back * H;
    const entry = obs[String(t)];
    if (entry && entry.ground && entry.ground.TS !== null && entry.ground.TS !== undefined) {
      latestMs = t; latestTs = entry.ground.TS;
      break;
    }
  }
  if (latestMs === null) return { stale: false, streakHours: 0, value: null, latestMs: null, ta_range: null };
  let streak = 1;
  for (let back = 1; back < 24; back += 1) {
    const t = latestMs - back * H;
    const entry = obs[String(t)];
    if (!entry || !entry.ground || entry.ground.TS === null || entry.ground.TS === undefined) break;
    if (entry.ground.TS !== latestTs) break;
    streak += 1;
  }
  if (streak < threshold) {
    return { stale: false, streakHours: streak, value: latestTs, latestMs, ta_range: null };
  }
  let taMin = null;
  let taMax = null;
  for (let back = 0; back < streak; back += 1) {
    const entry = obs[String(latestMs - back * H)];
    const ta = entry && entry.ground ? entry.ground.TA : null;
    if (ta !== null && ta !== undefined) {
      if (taMin === null || ta < taMin) taMin = ta;
      if (taMax === null || ta > taMax) taMax = ta;
    }
  }
  // TA 자료가 아예 없으면(결측) 판단 근거가 부족하므로 보수적으로 stale 처리하지 않는다.
  const taRange = (taMin !== null && taMax !== null) ? (taMax - taMin) : null;
  return { stale: taRange !== null && taRange >= taThreshold, streakHours: streak, value: latestTs, latestMs, ta_range: taRange };
}

function buildRecentGroundTs(nowMs, icing) {
  const H = 3600000;
  const obs = loadLiveObs();
  const byHour = {};
  // [2026-12-23 수정] 신선도(ageHours)는 저장 슬롯 키가 아니라 응답 자체의 실제 관측시각
  // (entry.ground.obs_time, fetchBukbusanGround이 이제 응답 TM으로 채운다)을 기준으로 잰다 —
  // 슬롯 키는 "수집을 시도한 시각"일 뿐이라, 과거엔 응답이 다른 시각 자료였어도 구분이 안 됐다.
  let latestMs = null; // 실제 관측시각(ms)
  let latestTs = null;
  for (let back = 0; back <= 24; back += 1) {
    const t = nowMs - back * H;
    // obs 칸은 정시(실제 관측시각)로 저장돼 있어 가장 가까운 정시로 내림한다.
    const hourMs = Math.floor(t / H) * H;
    const entry = obs[String(hourMs)];
    if (entry && entry.ground && entry.ground.TS !== null && entry.ground.TS !== undefined) {
      byHour[hourMs] = entry.ground.TS;
      const obsMs = parseObsTimeMs(entry.ground.obs_time, icing);
      const effectiveMs = obsMs !== null ? obsMs : hourMs; // obs_time 파싱 실패(옛 기록 등)는 슬롯 키로 대체
      if (latestMs === null || effectiveMs > latestMs) { latestMs = effectiveMs; latestTs = entry.ground.TS; }
    }
  }
  if (latestMs === null) {
    return { byHour, source: 'none', value: null, ageHours: null };
  }
  // [2026-12-23 추가] 값이 멈춰 있으면(연속 반복) 아무리 최근 슬롯이어도 'stale'로 강등 —
  // 아침 지속/해소(morningStillIcyFromObs)·해소 후 재결빙 허용 가드·AI 최근 지면온도 입력
  // (recent_ground_ts_source 등 판정 기록 필드) 전부 source==='real'|'real_delayed'만 보므로,
  // 여기서 'stale'로 바꿔두면 그쪽은 모두 "지면 실측 없음"과 똑같이(기존 METAR 습구 대체 경로로)
  // 자동으로 넘어간다 — 호출부를 따로 고칠 필요가 없다.
  const staleStreak = detectStaleGroundStreak(obs, nowMs, GROUND_STALE_STREAK_HOURS);
  if (staleStreak.stale) {
    return {
      byHour, source: 'stale', value: null, ageHours: null,
      stale_streak_hours: staleStreak.streakHours, stale_value: staleStreak.value,
    };
  }
  const ageHours = Math.round(((nowMs - latestMs) / H) * 10) / 10;
  const source = ageHours <= 2.5 ? 'real' : (ageHours <= 3.5 ? 'real_delayed' : 'fallback');
  return { byHour, source, value: latestTs, ageHours };
}

/* [2026-12-21 수정] 아침(05~11시) "결빙 지속" 판단을 실측만으로 하기 위한 최근 METAR(기온·이슬점).
   buildRecentGroundTs와 같은 신선도 기준(real ≤2.5h, real_delayed ≤3.5h, 그 외 none)을 그대로
   쓴다 — METAR는 매 실행 hourMs 칸에 저장되므로(collectLiveObs) 보통 age 0~0.5h지만, 수집 실패
   회차가 있을 수 있어 과거 몇 시간을 역탐색한다. */
function buildRecentMetar(nowMs, icing) {
  const H = 3600000;
  const obs = loadLiveObs();
  let latestMs = null;
  let latestMetar = null;
  for (let back = 0; back <= 6; back += 1) {
    const hourMs = Math.floor((nowMs - back * H) / H) * H;
    const entry = obs[String(hourMs)];
    if (entry && entry.metar && entry.metar.T !== null && entry.metar.T !== undefined) {
      latestMs = hourMs; latestMetar = entry.metar;
      break; // 가장 가까운 정시 하나만 필요(ground처럼 전 구간을 모을 필요 없음)
    }
  }
  if (latestMs === null) {
    return { source: 'none', value: null, ageHours: null };
  }
  const ageHours = Math.round(((nowMs - latestMs) / H) * 10) / 10;
  const source = ageHours <= 2.5 ? 'real' : (ageHours <= 3.5 ? 'real_delayed' : 'fallback');
  return { source, value: latestMetar, ageHours };
}

/* [그림자] 지난 시간 METAR 실측 대체 판정(2026-12-21)에 넘길 입력 — live_obs.json에 쌓인
   METAR(공항, hourMs 칸) 항목을 icing.icingBuildMetarPastShadowHours가 바로 쓸 수 있는
   {dt, T, RH, pty, sky} 모양으로 바꾼다. icingCollectHours의 재결빙(48시간) 판정 창과 같은
   범위(최근 49시간, 지금 포함)만 모으면 충분하다(그보다 먼 과거는 애초에 판정 창 밖). */
function buildMetarPastHours(nowMs, icing) {
  const H = 3600000;
  const obs = loadLiveObs();
  const out = [];
  for (let back = 0; back <= 48; back += 1) {
    const hourMs = Math.floor((nowMs - back * H) / H) * H;
    const entry = obs[String(hourMs)];
    if (entry && entry.metar && entry.metar.T !== null && entry.metar.T !== undefined) {
      out.push({
        dt: hourMs, T: entry.metar.T, RH: entry.metar.RH, pty: entry.metar.pty, sky: entry.metar.sky,
      });
    }
  }
  return out;
}

/* [A] icing.html의 "예보-실측 차이 경고"가 지난 시각에도 "그 시각 직전에 실제로 나왔던 단기예보"를
   찾을 수 있도록, 매 실행 시 받은 단기예보(res.forecast_hourly, icingRunJudge()가 표시용으로 덧붙인
   값 — judge() 판정 자체와는 무관)를 시각별로 저장해둔다. 판정·알림과 완전히 분리된 참고자료라
   main()에서 try/catch로 감싸 호출하며, 여기서 나는 어떤 오류도 판정·알림 흐름에 전파하지 않는다. */
const FORECAST_HOURLY_PATH = path.join(ROOT, 'data', 'obs-cache', 'forecast-hourly.json');
const FORECAST_HOURLY_KEEP_MS = 7 * 24 * 3600000; // 최근 7일만 유지

function loadForecastHourly() {
  try { return JSON.parse(fs.readFileSync(FORECAST_HOURLY_PATH, 'utf8')); } catch (e) { return {}; }
}

function saveForecastHourly(obj) {
  fs.mkdirSync(path.dirname(FORECAST_HOURLY_PATH), { recursive: true });
  fs.writeFileSync(FORECAST_HOURLY_PATH, JSON.stringify(obj), 'utf8');
}

/* 지금부터 24시간 앞까지만 저장한다(그 이상은 icing.html의 A가 애초에 비교하지 않는 범위 —
   METAR 최신 실측은 항상 "지금 근처" 시각이므로 24시간 뒤 예보는 저장할 필요가 없음).
   같은 시각이 아직 지나지 않았으면 이번 발표값으로 덮어쓰고(최신 발표가 더 정확),
   이미 지난 시각은 기존 값을 그대로 두어("그 시각 직전 마지막 예보" 고정) 사후에 바뀌지 않게 한다. */
function saveForecastHourlySnapshot(res, nowMs, icing) {
  if (!res.forecast_base_date || !res.forecast_base_time) return;
  const base = res.forecast_base_date + res.forecast_base_time; // "202612011400"
  const obj = loadForecastHourly();
  const horizon = nowMs + 24 * 3600000;
  (res.forecast_hourly || []).forEach(h => {
    const m = String(h.dt || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m || h.T == null) return;
    const ms = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (ms > horizon) return;
    const key = String(ms);
    if (ms < nowMs) {
      if (!obj[key]) obj[key] = { T: h.T, base };
    } else {
      obj[key] = { T: h.T, base };
    }
  });
  const cutoff = nowMs - FORECAST_HOURLY_KEEP_MS;
  Object.keys(obj).forEach(k => { if (Number(k) < cutoff) delete obj[k]; });
  saveForecastHourly(obj);
}

/* ===================== [시험] 공항이 속한 격자(95,76) 나란히 판정 =====================
   격자는 초단기실황뿐 아니라 "단기예보"(미래 구간) 값도 정하므로, 사이트가 실제로 쓰는
   (96,76)과 공식 좌표변환값(95,76)의 단기예보를 나란히 받아 비교해둔다.
   판정 로직(icingJudge)·사이트 설정(js/config.js의 CONFIG.NX/NY)은 전혀 바꾸지 않는다 — 이
   함수 안에서만 Node 전역 CONFIG.NX/NY를 잠깐 95,76으로 바꿔 단기예보를 한 번 더 받고(기상청
   호출 1회 추가), 끝나면 반드시 원래 값(96,76)으로 되돌린다(finally). 지나간 시간(실황)은
   icingCollectHours가 내부 캐시(icing.__store.icing_obs_cache — 이미 (96,76) 판정 때 채워둔
   것)를 그대로 재사용하므로 실황 재조회는 없다 — 미래 시간(단기예보)만 (95,76) 것으로 바뀐다.
   실패해도 호출부가 try/catch로 감싸므로 판정·발송에는 영향이 없다. */
async function runGrid9576Test(icing, target, res96) {
  const savedNX = global.CONFIG.NX, savedNY = global.CONFIG.NY;
  let data9576;
  try {
    global.CONFIG.NX = 95;
    global.CONFIG.NY = 76;
    // bypassCache:true — fetchWeatherData의 인메모리 "최근 성공값" 폴백(_lastGoodData)은
    // 격자로 구분되지 않으므로, 끄지 않으면 이 조회가 실패했을 때 방금 (96,76)으로 받은
    // 성공값이 "(95,76) 결과"인 것처럼 섞여 나올 수 있다 — 그래서 이 시험 조회만은 그
    // 폴백을 아예 읽지도 쓰지도 않게 한다(운영 (96,76) 조회·캐시는 전혀 건드리지 않음).
    data9576 = await global.fetchWeatherData('normal', { bypassCache: true, forIcing: true });
  } finally {
    global.CONFIG.NX = savedNX;
    global.CONFIG.NY = savedNY;
  }

  // 실제 기상청 응답이 아니면(목업·조회 실패) 그 값으로 판정하지 않는다 — 판정 없이
  // 조회 실패만 기록한다.
  const real9576 = !!data9576.isReal && !String(data9576.baseTimeDisplay || '').startsWith('⚠')
    && !String(data9576.baseTimeDisplay || '').includes('목업');
  if (!real9576) {
    return { status: '조회 실패' };
  }

  const hours9576 = await icing.icingCollectHours(target, data9576.hourlyRows || []);
  const res9576 = icing.icingJudge(hours9576, target);

  // 같은 실행의 두 격자 "단기예보"(미래 구간)만 비교 — 과거 실황은 어차피 똑같으므로 의미 없다.
  // 판정이 실제로 보는 구간(전날 12시~당일 12시)으로 한정한다.
  const H = 3600000;
  const d0 = icing.icingTargetToMs(target);
  const windowStart = d0 - 12 * H, windowEnd = d0 + 12 * H;
  const by9576 = {};
  (data9576.hourlyRows || []).forEach(r => {
    by9576[icing.icingMsFromLocalDate(r.time)] = r;
  });
  let compared = 0, rainMismatch = 0;
  const absDiffs = [];
  (res96.forecast_hourly || []).forEach(h => {
    const m = String(h.dt).match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m || h.T == null) return;
    const ms = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (ms < windowStart || ms > windowEnd) return;
    const r9576 = by9576[ms];
    if (!r9576) return;
    compared += 1;
    absDiffs.push(Math.abs(h.T - r9576.tmp));
    if (((h.PTY || 0) > 0) !== ((r9576.pty || 0) > 0)) rainMismatch += 1;
  });
  const diffSummary = compared
    ? {
        compared_hours: compared,
        max_temp_diff: Math.max(...absDiffs),
        avg_temp_diff: Math.round((absDiffs.reduce((s, v) => s + v, 0) / compared) * 10) / 10,
        rain_hour_diff_count: rainMismatch,
      }
    : null;

  return {
    level: res9576.level, level_name: res9576.level_name, types: res9576.types,
    morning_min_temp: res9576.morning_min_temp, last_rain_time: res9576.last_rain_time,
    mismatch: res9576.level_name !== res96.level_name,
    diff_summary: diffSummary,
  };
}

/* ===================== [시험] 공항 METAR 그림자(shadow) 판정 =====================
   지나간 시간의 기온·습도·풍속·강수형태·하늘상태를 전부 공항 METAR 기준으로 바꾼 입력으로
   icingJudge를 한 번 더 돌려본다(강수량 mm은 지시대로 기존 실황 RN1 그대로 둔다). 기상청
   추가 호출은 0회 — (96,76) 본 판정이 이미 돌려준 res96.hours_by_ms(-48h~+24h 전체, 미래
   구간은 단기예보 그대로)를 그대로 베이스로 쓰고, live_obs.json에 이미 수집해둔 METAR만
   지난 시간에 덮어씌운다. METAR가 없는 시간은 기존 실황(사상) 값 그대로 — 판정·CONFIG는
   전혀 안 건드린다(icingJudge를 "입력만 바꿔" 한 번 더 호출할 뿐).
   liveObs를 인자로 받는다(이 함수 안에서 직접 파일을 읽지 않음) — 순수 함수로 두어야
   테스트에서 실제 data/obs-cache/live_obs.json을 건드리지 않고 검증할 수 있다. */
function buildShadowMetarHours(res96, nowMs, liveObs) {
  const baseByMs = res96.hours_by_ms || {};
  const H = 3600000;
  const merged = {};
  Object.keys(baseByMs).forEach(key => {
    const ms = Number(key);
    const base = Object.assign({}, baseByMs[key]);
    if (ms < nowMs) {
      const hourMs = Math.floor(ms / H) * H;
      const m = (liveObs[String(hourMs)] || {}).metar;
      if (m && m.T !== null && m.T !== undefined) {
        base.T = m.T;
        if (m.RH !== null && m.RH !== undefined) base.RH = m.RH;
        if (m.wsd !== null && m.wsd !== undefined) base.wsd = m.wsd;
        base.pty = m.pty || 0;
        if (m.sky !== null && m.sky !== undefined) base.sky = m.sky;
        base.src = 'METAR';
        // base.pcp(강수량 mm)는 의도적으로 건드리지 않는다 — 기존 실황(사상 AWS) RN1 그대로.
      }
    }
    merged[ms] = base;
  });
  return Object.values(merged);
}

async function runShadowMetarTest(icing, target, res96, nowMs) {
  const hours = buildShadowMetarHours(res96, nowMs, loadLiveObs());
  const resShadow = icing.icingJudge(hours, target);
  return {
    level: resShadow.level, level_name: resShadow.level_name, types: resShadow.types,
    morning_min_temp: resShadow.morning_min_temp, last_rain_time: resShadow.last_rain_time,
    mismatch: resShadow.level_name !== res96.level_name,
  };
}

/* RKPK METAR(IWXXM/XML)에서 기온·이슬점·관측시각·현재날씨코드만 정규식으로 뽑는다 — 구조가
   고정된 국제 표준(IWXXM 2023-1) 필드라 정규식으로도 안전하다(전체 XML 파서 불필요).

   ===== METAR → 판정용 시간별 자료 변환 규칙 (tools/icing-ref/backtest.py의 load()와 대조) =====
   그림자 판정(shadow_metar)이 쓸 T/RH/풍속/강수형태/하늘상태 변환은 과거 검증 스크립트
   backtest.py와 "같은 규칙"을 쓴다. 아래는 함수 단위 대조표(완전히 같은 로직은 "동일",
   데이터 소스 차이로 불가피하게 달라진 부분은 이유를 적었다):

   - 풍속 kt→m/s: backtest `kt * 0.5144` (load() 93행) ↔ 여기 `metarWsdFromKt()` 동일 상수.
   - 강수형태(PTY): backtest `rain=RA/DZ, snow=SN/PL/GR/GS; pty=2(둘다)/3(눈)/1(비)/0`
     (load() 79~81행) ↔ 여기 `metarWxToPty()` 완전히 동일한 코드·분기.
   - 하늘상태(SKY): backtest `COVER={CLR:0,SKC:0,NSC:0,NCD:0,FEW:2,SCT:4,BKN:7,OVC:8,VV:8}`,
     `cov=max(해당 시간 구름층들), CAVOK면 cov=0`, `sky=1(cov<=2)/3(cov<=7)/4(그 외)`
     (load() 82~85행) ↔ 여기 `METAR_COVER`·`metarCloudToSky()` 완전히 동일한 표·임계값.
     IWXXM에서 "구름 없음"은 실제 응답으로 cloudAndVisibilityOK="true"(CAVOK 상당) 형태를
     확인했다 — <iwxxm:cloud> 자체가 없거나 레이어가 0개인 경우(NSC/NCD 상당)는 실제
     응답으로는 못 봤지만, COVER 표에서 NSC·NCD도 어차피 0점이라 "레이어 0개=cov 0"으로
     처리해도 같은 결과라 안전하게 포함해뒀다(운영하며 실제 그런 응답이 오면 로그로 확인).
   - 습도(RH): backtest는 IEM ASOS CSV의 relh 컬럼을 그대로 읽어 쓸 뿐 계산을 안 한다
     (load() 75행 `rh = num(main["relh"])`) — **대조할 동일 함수가 backtest.py에 없다**.
     API허브 METAR(IWXXM)는 기온·이슬점만 주고 습도 필드가 없어, 어쩔 수 없이 새로
     `metarRhFromTd()`를 추가했다 — icing.js의 기존 `icingDewpoint()`(이슬점 계산)와
     똑같은 Magnus 상수(a=17.62, b=243.12)를 거꾸로 푼 것이라 "같은 공식 계열"이다.
   - 한 시간에 보고가 여러 개일 때 대표값 선택(backtest load() 74·87~91행: 평소엔 "정시"
     관측 1건, 강수 관측 시간이면 그중 기온이 가장 낮은 wx 관측을 대표로): **우리 수집
     파이프라인에는 적용되지 않는다** — getMetar는 최신 보고 1건만 주고(numOfRows를 올려도
     동일, 실제 호출로 확인), 과거 특정 시각을 조회하는 기능이 없어 시간당 정확히 1건만
     수집·저장된다(collectLiveObs가 매시 1회). 따라서 "여러 개 중 고르기" 상황 자체가
     생기지 않아 이 규칙은 코드로 옮기지 않았다(옮겨봐야 쓰일 데이터가 없음).
   - 강수량(mm): backtest는 METAR의 p01i(인치)를 mm로 환산해 쓰지만, 그림자 판정은
     지시에 따라 METAR 강수량을 아예 안 쓰고 기존 실황(사상 AWS) RN1을 그대로 쓴다 —
     의도적으로 다르게 한 부분. */
const METAR_COVER = { CLR: 0, SKC: 0, NSC: 0, NCD: 0, FEW: 2, SCT: 4, BKN: 7, OVC: 8, VV: 8 };

function metarCloudToSky(amounts, cavok) {
  const cov = cavok ? 0 : Math.max(0, ...(amounts || []).map(a => (a in METAR_COVER ? METAR_COVER[a] : 0)));
  return cov <= 2 ? 1 : cov <= 7 ? 3 : 4;
}

function metarWxToPty(wxText) {
  const s = String(wxText || '');
  const rain = ['RA', 'DZ'].some(k => s.includes(k));
  const snow = ['SN', 'PL', 'GR', 'GS'].some(k => s.includes(k));
  return rain && snow ? 2 : snow ? 3 : rain ? 1 : 0;
}

/* 참고자료(METAR·IEM·북부산 ASOS·사상 AWS) 조회 전용 — 요청당 15초 제한. 운영 판정(js/api.js의
   kmaFetch)은 Node 아닌 웹뷰에서도 돌아 AbortSignal.timeout을 안 쓰지만, 이 파일은 Node(GitHub
   Actions, Node 24)에서만 실행되므로 AbortSignal.timeout을 그대로 쓴다. 느린 서버(504 등) 때문에
   collectLiveObs 전체가 길게 멈춰 judge 모드의 판정·발송이 늦어지거나 timeout-minutes를 넘기는
   사고(2026-12-07 사상 AWS 504 사례)를 막는 것이 목적 — 판정 로직과는 무관하다. */
async function fetchRef(url) {
  return fetch(url, { signal: AbortSignal.timeout(15000) });
}

/* Magnus 역산(T·Td → RH) — icingDewpoint(T,RH→Td)와 같은 상수(a=17.62, b=243.12)를 거꾸로 푼 것.
   backtest.py에는 대응하는 함수가 없다(IEM 데이터는 RH를 직접 제공) — 위 설명 참고. */
function metarRhFromTd(t, td) {
  if (t === null || t === undefined || td === null || td === undefined) return null;
  const a = 17.62, b = 243.12;
  const rh = 100 * Math.exp((a * td) / (b + td) - (a * t) / (b + t));
  return Math.min(100, Math.max(0, rh));
}

function metarWsdFromKt(kt) {
  return (kt === null || kt === undefined) ? null : kt * 0.5144;
}

function parseMetarIwxxm(metarMsg) {
  const s = String(metarMsg || '');
  const tM = s.match(/<iwxxm:airTemperature[^>]*>(-?\d+(?:\.\d+)?)<\/iwxxm:airTemperature>/);
  const tdM = s.match(/<iwxxm:dewpointTemperature[^>]*>(-?\d+(?:\.\d+)?)<\/iwxxm:dewpointTemperature>/);
  const timeM = s.match(/<iwxxm:observationTime>[\s\S]*?<gml:timePosition>([^<]+)<\/gml:timePosition>/);
  const wx = Array.from(s.matchAll(/<iwxxm:presentWeather[^>]*href="[^"]*\/([A-Za-z0-9+-]+)"/g)).map(m => m[1]);
  const wsM = s.match(/<iwxxm:meanWindSpeed[^>]*>(-?\d+(?:\.\d+)?)<\/iwxxm:meanWindSpeed>/);
  const wsKt = wsM ? parseFloat(wsM[1]) : null;
  const cavok = /cloudAndVisibilityOK="true"/.test(s);
  const amounts = Array.from(s.matchAll(/<iwxxm:amount\b[^>]*xlink:href="[^"]*\/([A-Za-z]+)"/g)).map(m => m[1]);
  const T = tM ? parseFloat(tM[1]) : null;
  const Td = tdM ? parseFloat(tdM[1]) : null;
  return {
    T, Td,
    obs_time_utc: timeM ? timeM[1] : null,
    wx: wx.length ? wx : null,
    RH: metarRhFromTd(T, Td),
    wsd: metarWsdFromKt(wsKt),
    pty: metarWxToPty((wx || []).join(' ')),
    sky: metarCloudToSky(amounts, cavok),
  };
}

async function fetchRkpkMetarApiHub(apiHubKey) {
  const url = `https://apihub.kma.go.kr/api/typ02/openApi/AmmIwxxmService/getMetar?pageNo=1&numOfRows=1&dataType=JSON&icao=RKPK&authKey=${apiHubKey}`;
  const res = await fetchRef(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`API허브 METAR HTTP ${res.status}`);
  const item = json && json.response && json.response.body && json.response.body.items && json.response.body.items.item && json.response.body.items.item[0];
  if (!item || !item.metarMsg) throw new Error('API허브 METAR 응답 비어있음');
  const parsed = parseMetarIwxxm(item.metarMsg);
  parsed.src = 'apihub';
  return parsed;
}

/* 예비 — IEM(mesonet.agron.iastate.edu)은 backtest.py가 쓰는 것과 같은 IEM ASOS 계열
   자료라 skycover[code]·presentwx·windspeed[kt] 필드가 같은 코드 체계(FEW/SCT/BKN/OVC,
   RA/SN 등)를 쓴다 — 그래서 API허브와 똑같은 metarWxToPty/metarCloudToSky/metarWsdFromKt를
   그대로 재사용할 수 있다(이전에는 wx가 항상 null이었는데, 이번에 presentwx를 추가로
   읽어 그 한계를 없앴다). */
async function fetchRkpkMetarIem() {
  const url = 'https://mesonet.agron.iastate.edu/json/current.py?station=RKPK&network=KR__ASOS';
  const res = await fetchRef(url);
  if (!res.ok) throw new Error(`IEM METAR HTTP ${res.status}`);
  const json = await res.json();
  const ob = json && json.last_ob;
  if (!ob) throw new Error('IEM 응답에 last_ob 없음');
  const fToC = f => Math.round((f - 32) * 5 / 9 * 10) / 10;
  const t = ob['airtemp[F]'];
  const td = ob['dewpointtemp[F]'];
  const T = (t === undefined || t === null) ? null : fToC(t);
  const Td = (td === undefined || td === null) ? null : fToC(td);
  const wsKt = ob['windspeed[kt]'];
  const wx = (Array.isArray(ob.presentwx) && ob.presentwx.length) ? ob.presentwx : null;
  const amounts = (Array.isArray(ob['skycover[code]']) ? ob['skycover[code]'] : []).filter(Boolean);
  return {
    T, Td,
    obs_time_utc: ob.utc_valid || null,
    wx,
    RH: metarRhFromTd(T, Td),
    wsd: (wsKt === undefined || wsKt === null) ? null : metarWsdFromKt(wsKt),
    pty: metarWxToPty((wx || []).join(' ')),
    sky: metarCloudToSky(amounts, false),
    src: 'iem',
  };
}

/* API허브 ASOS/AWS 결측 표시 → null로 바꾸는 두 함수. "-99"뿐 아니라 "-99.0"처럼 소수점이
   붙어 오는 경우도 있어(2026-12-06 21:00 사상 AWS 풍속 WS:-99가 그대로 저장된 사고로 확인됨)
   문자열을 그대로 비교하지 않고 숫자로 바꾼 뒤 판단한다.
   기온(TA)·지면온도(TS)는 -9℃ 근방이 실제로 있을 수 있어 "-9"를 결측으로 보면 안 된다
   (처음 올린 버전의 kmaMissingToNull이 이 구분 없이 -9/-99/-999를 전부 지워 실제 -9℃가
   사라지는 문제가 있었음 — 아래 두 함수로 나눠 바로잡음).
   - kmaTempOrNull: 기온류 전용. 결측은 -50℃ 이하로만 판단(기상청 AWS/ASOS 관례상 실제
     관측 기온이 -50℃ 이하로 내려가는 일은 없어 -99/-999는 걸러내고, -9℃ 같은 정상값은
     그대로 둔다).
   - kmaNonNegOrNull: 풍속(WS)·습도(HM)·강수량(RN_HR1)처럼 음수가 될 수 없는 값 전용.
     결측은 0 미만이면 전부(= -9/-99/-999 포함) null로 본다. */
function kmaTempOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const f = parseFloat(v);
  if (!Number.isFinite(f)) return null;
  return f <= -50 ? null : f;
}

function kmaNonNegOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const f = parseFloat(v);
  if (!Number.isFinite(f)) return null;
  return f < 0 ? null : f;
}

/* [2026-12-23 추가, 2026-12-23 보완] 북부산(296) ASOS 전용 결측 판정 — kmaTempOrNull(-50℃
   이하만 결측)보다 엄격하게, 기상청 ASOS 결측 표기 그 자체인 "정확히 -9.0" 또는 "-50℃ 이하
   (-99·-999 등)"만 결측으로 본다. -9.5·-8.9처럼 -9.0 근방의 실제 혹한 관측값은 결측 표기와
   값이 다르므로 그대로 둔다(겨울 혹한에 -9℃대 실측이 실제로 나올 수 있어, "-9.0 이하"로 넓게
   거르면 그런 실측까지 지워버리는 문제가 있었음). 2023-11-23~2023-12-08(366시간) 구간이
   TS=-9.0 그대로 수집돼 "지면온도 -9℃"라는 가짜 실측으로 섞여 있었던 것을 막기 위함 —
   fetchBukbusanGround의 TS·TA에만 적용(다른 자료원의 결측 관례와 다를 수 있어 kmaTempOrNull
   자체는 바꾸지 않는다). */
function parseNumOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const f = parseFloat(v);
  return Number.isFinite(f) ? f : null;
}

const ASOS_PREV_NORMAL_LOOKBACK_H = 3;
const ASOS_M9_PREV_DIFF_C = 3; // 직전 정상값과의 차이 허용폭(이내면 -9.0을 실제 값으로 인정)
const ASOS_M9_METAR_DIFF_C = 5; // TA 직전값 없을 때 같은 시각 METAR 기온과의 허용폭
const ASOS_M9_CROSS_DIFF_C = 8; // TS 직전값 없을 때 같은 시각 TA(정상값)와의 허용폭

/* obs(live_obs.json 형식)에서 hourMs 기준 최근 lookbackH시간 이내 가장 가까운 "결측 처리되지
   않은"(non-null) ground[field] 값을 찾는다 — 이미 null로 결측 처리된 시각은 obs에도 null로
   저장되므로, non-null만 찾으면 자연히 "직전 정상값"만 골라낸다(결측 처리한 값을 직전
   정상값으로 다시 쓰지 않음). [2026-12-23 보완] 교차비교로 "유지"된 -9.0 값도 정상값으로
   치지 않는다(아래 참고) — 그대로 두면 한 번 잘못(또는 맞게) 유지된 -9.0이 다음 시각의
   "직전 정상값=-9.0"이 되어 차이 0으로 영원히 "유지"가 반복되는 연쇄가 생긴다. */
function findPrevNormalGroundValue(obs, hourMs, field, lookbackH) {
  const H = 3600000;
  for (let back = 1; back <= lookbackH; back += 1) {
    const entry = obs[String(hourMs - back * H)];
    const v = entry && entry.ground ? entry.ground[field] : undefined;
    if (v !== null && v !== undefined && v !== -9.0) return v;
  }
  return null;
}

function metarTempAtHour(obs, hourMs) {
  const entry = obs[String(hourMs)];
  const t = entry && entry.metar ? entry.metar.T : undefined;
  return (t !== null && t !== undefined) ? t : null;
}

/* 직전 시각(hourMs - 1h)의 "원문 그대로의" raw 값(raw_TS/raw_TA, 결측 처리 전)이 정확히 -9.0인지
   — 결측 처리 결과(TS/TA)만 봐서는 2시간째 -9.0인지 알 수 없다(1시간째가 결측으로 처리됐으면
   null로 저장되므로). raw_TS/raw_TA를 ground 객체에 별도로 남겨두는 이유가 이것이다. */
function prevRawWasExactlyM9(obs, hourMs, field) {
  const H = 3600000;
  const entry = obs[String(hourMs - H)];
  const rawKey = field === 'TS' ? 'raw_TS' : 'raw_TA';
  const v = entry && entry.ground ? entry.ground[rawKey] : undefined;
  return v === -9.0;
}

/* [2026-12-23 추가, 2026-12-23 보완 x2] 북부산(296) ASOS 결측 판정 — 앞뒤 흐름으로 "정확히
   -9.0"을 판단한다(단순히 -9.0 이하를 전부 결측으로 보면 -9℃대 실제 혹한 관측값까지 지워버리는
   문제가 있었음, 그렇다고 "정확히 -9.0"만 보면 우연히 실측이 -9.0인 극히 드문 경우를 구분 못
   하므로 주변 자료로 한 번 더 확인한다):
   - -50℃ 이하(-99·-999 등 다른 결측 표기)는 항상 결측
   - 같은 항목(TS 또는 TA)의 raw 값이 정확히 -9.0으로 2시간째 이상 연속이면(직전 시각의 raw도
     -9.0) 무조건 결측 — 실제 지면·기온이 여러 시간 정확히 -9.0에 머물 리 없고, 결측 표기가
     반복되는 것으로 본다. 연속의 첫 1시간(직전 raw가 -9.0이 아님)만 아래 교차비교로 판단한다.
   - (첫 1시간) 직전 정상값(최근 3시간 이내, 이미 결측 처리됐거나 교차비교로 유지된 -9.0은
     제외)과 비교해 차이 ≤3℃면 실제 값으로 인정(유지), 초과면 결측
   - 직전 정상값이 없으면: TA는 같은 시각 공항 METAR 기온과 차이 ≤5℃, TS는 같은 시각 TA
     (정상값으로 확정된 값)와 차이 ≤8℃면 유지, 비교 대상도 없으면 결측
   - -9.0이 아닌 값(-9.5 등)은 그대로 유지 */
function resolveAsosField(rawVal, field, hourMs, obs, resolvedTaForTs) {
  if (rawVal === null) return null;
  if (rawVal <= -50) return null;
  if (rawVal !== -9.0) return rawVal;
  if (prevRawWasExactlyM9(obs, hourMs, field)) return null;
  const prevNormal = findPrevNormalGroundValue(obs, hourMs, field, ASOS_PREV_NORMAL_LOOKBACK_H);
  if (prevNormal !== null) {
    return Math.abs(prevNormal - rawVal) <= ASOS_M9_PREV_DIFF_C ? rawVal : null;
  }
  if (field === 'TA') {
    const metarT = metarTempAtHour(obs, hourMs);
    if (metarT === null) return null;
    return Math.abs(metarT - rawVal) <= ASOS_M9_METAR_DIFF_C ? rawVal : null;
  }
  // field === 'TS'
  if (resolvedTaForTs === null || resolvedTaForTs === undefined) return null;
  return Math.abs(resolvedTaForTs - rawVal) <= ASOS_M9_CROSS_DIFF_C ? rawVal : null;
}

/* fetchBukbusanGround·tools/icing-ref 쪽 재현 양쪽에서 함께 쓰는 TS/TA 동시 결측 판정 —
   TA를 먼저 확정하고(TS 판정에 필요할 수 있으므로), 그다음 TS를 확정한다. raw_TS/raw_TA를
   결과에 그대로 남겨 ground 객체에 저장해둬야, 다음 시각 처리에서 "직전 raw가 -9.0이었는지"를
   알 수 있다(결측 처리 결과 TS/TA만으로는 1시간째 결측 처리된 뒤 2시간째를 구분할 수 없음). */
function resolveAsosGroundReading(rawTS, rawTA, hourMs, obs) {
  const TA = resolveAsosField(rawTA, 'TA', hourMs, obs, null);
  const TS = resolveAsosField(rawTS, 'TS', hourMs, obs, TA);
  return { TS, TA, raw_TS: rawTS, raw_TA: rawTA };
}

/* 북부산(296) ASOS 시간자료 — 지면온도(TS)·기온(TA). -9/-99는 결측(기상청 ASOS 관례).
   icing은 loadIcingModule()이 돌려주는 js/icing.js 모듈 — KST 시각 계산을 그대로 재사용.
   targetMs를 직접 받아(아래 aws904 fetchAws904For와 같은 모양) "지금 기준 1시간 전"(실시간
   수집)과 "과거 특정 시각"(지난 12시간 빈칸 재조회) 양쪽에 재사용한다. */
async function fetchBukbusanGround(apiHubKey, targetMs, icing) {
  const p = icing.icingKstDateParts(targetMs);
  const pad2 = n => String(n).padStart(2, '0');
  const tm = `${p.y}${pad2(p.mo + 1)}${pad2(p.d)}${pad2(p.h)}00`;
  const url = `https://apihub.kma.go.kr/api/typ01/url/kma_sfctm2.php?tm=${tm}&stn=296&disp=1&authKey=${apiHubKey}`;
  const res = await fetchRef(url);
  if (!res.ok) throw new Error(`API허브 ASOS HTTP ${res.status}`);
  const arr = await res.json().catch(() => null);
  const row = Array.isArray(arr) ? arr[0] : null;
  if (!row) throw new Error('API허브 ASOS 응답 비어있음');
  // [2026-12-23 수정] obs_time은 요청 시각(tm)이 아니라 응답 자체의 관측시각(TM)으로 결정한다
  // — 예전엔 요청 시각을 그대로 믿고 obs_time에 못박아, API가 혹시 다른 시각 자료를 돌려줘도
  // 구분할 방법이 없었다. 응답 TM이 요청 tm과 다르거나 형식이 이상하면 그 시각은 결측으로
  // 처리한다(다른 조회 실패와 같은 경로 — 과거 재조회에서 다음 실행에 다시 시도됨).
  if (String(row.TM) !== tm) throw new Error(`API허브 ASOS 응답 시각 불일치(요청 ${tm}, 응답 ${row.TM})`);
  const m = String(row.TM).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) throw new Error(`API허브 ASOS 응답 TM 형식 이상(${row.TM})`);
  const H = 3600000;
  const hourMs = Math.floor(targetMs / H) * H;
  const obs = loadLiveObs();
  // raw_TS/raw_TA도 함께 저장해야(그대로 live_obs.json의 ground 칸에 남음) 다음 시각 처리에서
  // "직전 raw가 정확히 -9.0이었는지"(2시간 이상 연속 결측 표기 탐지)를 판단할 수 있다.
  const { TS, TA, raw_TS, raw_TA } = resolveAsosGroundReading(parseNumOrNull(row.TS), parseNumOrNull(row.TA), hourMs, obs);
  return {
    TS, TA, raw_TS, raw_TA,
    obs_time: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`,
  };
}

/* 사상(904) AWS 시간자료(API허브 awsh.php) — 컬럼: YYMMDDHHMI STN TA WD WS RN_DAY RN_HR1 HM PA PS
   (2026-12-04 실측으로 확인한 실제 응답 포맷). -9/-99/-999는 결측(기상청 AWS 관례와 동일하게 처리).
   tm을 직접 받아 "지금 기준 1시간 전"(실시간 수집)과 "과거 특정 시각"(rkpk.json 빈칸 메우기)
   양쪽에 재사용한다. */
async function fetchAwsHourly(apiHubKey, stn, tm) {
  const url = `https://apihub.kma.go.kr/api/typ01/url/awsh.php?tm=${tm}&stn=${stn}&authKey=${apiHubKey}`;
  const res = await fetchRef(url);
  if (!res.ok) throw new Error(`API허브 AWS HTTP ${res.status}`);
  const text = await res.text();
  const line = text.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')).pop();
  if (!line) throw new Error('API허브 AWS 응답 비어있음');
  const p = line.split(/\s+/);
  return {
    TA: kmaTempOrNull(p[2]), WS: kmaNonNegOrNull(p[4]),
    RN_HR1: kmaNonNegOrNull(p[6]), HM: kmaNonNegOrNull(p[7]),
  };
}

/* 판정과 완전히 분리된 참고자료 수집 — 여기서 어떤 예외가 나도 호출부(main)에는 전파하지 않는다
   (바깥에서 await하되 실패해도 그냥 흘려보냄). 공개 로그에는 authKey·요청 URL을 절대 남기지 않는다. */
/* 사상 AWS 5xx나 시간초과처럼 "지금 서버가 느리거나 죽어있다"로 볼 수 있는 실패인지 —
   이런 경우엔 같은 실행에서 과거 재조회를 더 시도해도 또 같은 방식으로 느리게 실패할
   뿐이므로(2026-12-07 504 사례), 과거 재조회 자체를 건너뛰고 다음 실행으로 넘긴다. */
function isTransientFetchFailure(e) {
  if (!e) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  return /HTTP 5\d\d/.test(e.message || '');
}

async function collectLiveObs(nowMs, icing) {
  const apiHubKey = cleanSecret(process.env.KMA_APIHUB_KEY);
  if (!apiHubKey) {
    console.log('실측 수집: KMA_APIHUB_KEY 없음 — 건너뜀');
    return;
  }
  const startedAt = Date.now();
  const BUDGET_MS = 60000; // 판정(judge 모드에선 collectLiveObs가 판정·발송보다 먼저 실행됨)이
  // 늦어지거나 timeout-minutes(15분)를 넘기지 않도록, 과거 결측 재조회는 이 시간 안에서만 한다.
  const H = 3600000;
  const hourMs = Math.floor(nowMs / H) * H;
  const obs = loadLiveObs();
  const entry = obs[String(hourMs)] || {}; // 공항 METAR 전용 — obs_time이 늘 이 칸(수집 실행 시각)과
  // 실제로 일치해(발표가 빠름) 그대로 둔다.

  try {
    entry.metar = await fetchRkpkMetarApiHub(apiHubKey);
  } catch (e1) {
    console.log(`실측 수집: API허브 METAR 실패(${e1.message}) — IEM으로 대체 시도`);
    try {
      entry.metar = await fetchRkpkMetarIem();
    } catch (e2) {
      console.log(`실측 수집: IEM METAR도 실패(${e2.message})`);
    }
  }

  // 북부산 지면온도·사상 AWS 실시간 조회는 둘 다 "1시간 전 정시"(obs_time)를 묻는다 — METAR와
  // 같은 칸(hourMs)에 저장하면 그 칸의 obs_time이 자료마다 서로 다른 시각을 가리키는 문제가
  // 생긴다(2026-12-07 조사: 사상 AWS가 실시간 조회(hourMs칸)와 과거 재조회(자기 시각칸) 양쪽에
  // 겹쳐 저장돼 12/06 21·22시, 12/07 02·03시가 중복됨). 그래서 이 두 자료는 obs_time 그대로인
  // hourMs - 1시간 칸에 저장한다 — 과거 재조회(아래)가 이미 그렇게(자기 시각 칸에) 쓰고 있으므로
  // 같은 규칙으로 맞추는 것뿐이다.
  const groundAwsHourMs = hourMs - H;
  const groundAwsEntry = obs[String(groundAwsHourMs)] || {};

  let groundRealtimeTransientFail = false;
  try {
    groundAwsEntry.ground = await fetchBukbusanGround(apiHubKey, nowMs - H, icing); // 발표 지연을 감안해 1시간 전 정시를 조회
  } catch (e3) {
    console.log(`실측 수집: 북부산 지면온도 실패(${e3.message})`);
    groundRealtimeTransientFail = isTransientFetchFailure(e3);
  }

  const pad2 = n => String(n).padStart(2, '0');
  async function fetchAws904For(ms) {
    const p = icing.icingKstDateParts(ms);
    const tm = `${p.y}${pad2(p.mo + 1)}${pad2(p.d)}${pad2(p.h)}00`;
    const aws = await fetchAwsHourly(apiHubKey, '904', tm);
    return Object.assign({ obs_time: `${p.y}-${pad2(p.mo + 1)}-${pad2(p.d)} ${pad2(p.h)}:00` }, aws);
  }

  let aws904RealtimeTransientFail = false;
  try {
    groundAwsEntry.aws904 = await fetchAws904For(nowMs - H); // 발표 지연을 감안해 1시간 전 정시를 조회
  } catch (e4) {
    console.log(`실측 수집: 사상 AWS 실패(${e4.message})`);
    aws904RealtimeTransientFail = isTransientFetchFailure(e4);
  }

  // 사상 AWS는 공항 METAR보다 발표가 늦어("1시간 전" 조회 시점에 아직 집계 전인 경우가 많음)
  // 바로 위 조회가 그 시각 자체에는 거의 매번 비어서 돌아온다. awsh.php는 과거 특정 시각을
  // 그대로 조회할 수 있으므로, 이미 기록은 됐지만(= 그 시간에 실행은 했지만) 사상 AWS만 못
  // 받았던 지난 시간을 이번 실행에서 몇 건 더 재시도해 메운다(API 호출 과다 방지로 최대
  // 6건/실행, 과거 12시간까지만 — 더 지난 시간은 다음 실행에서 계속 재시도됨).
  // 단, 방금 실시간 조회가 5xx·시간초과로 실패했으면(서버 자체가 느린 상황) 과거 재조회도
  // 같은 이유로 또 느리게 실패할 뿐이므로 아예 건너뛴다.
  let backfilled = 0;
  if (aws904RealtimeTransientFail) {
    console.log('실측 수집: 사상 AWS 실시간 조회가 5xx·시간초과로 실패 — 이번 실행은 과거 재조회를 하지 않음');
  } else {
    for (let h = 1; h <= 12 && backfilled < 6; h++) {
      if (Date.now() - startedAt > BUDGET_MS) {
        console.log('실측 수집: 시간 예산(60초) 초과 — 남은 사상 AWS 과거 재조회는 다음 실행으로 넘김');
        break;
      }
      const pastMs = hourMs - h * H;
      const pastEntry = obs[String(pastMs)];
      if (!pastEntry || (pastEntry.aws904 && pastEntry.aws904.TA !== null)) continue;
      try {
        const aws904 = await fetchAws904For(pastMs);
        if (aws904.TA === null) continue; // 아직도 결측 — 다음 실행에서 다시 시도
        pastEntry.aws904 = aws904;
        backfilled += 1;
      } catch (e5) {
        if (isTransientFetchFailure(e5)) {
          console.log(`실측 수집: 과거 재조회 중에도 5xx·시간초과(${e5.message}) — 나머지는 건너뜀`);
          break;
        }
        // 그 외 실패(해당 시각 자료 자체가 없음 등)는 다음 실행에서 계속 재시도
      }
    }
  }
  if (backfilled) console.log(`실측 수집: 사상 AWS 과거 결측 ${backfilled}시간 메움`);

  // 북부산 지면온도(TS)도 사상 AWS와 같은 이유(발표 지연)로 "1시간 전" 실시간 조회가 그 시각에는
  // 자주 비어 있다 — 과거 12시간 중 최대 6건을 같은 시간 예산 안에서 재조회해 메운다. 같은
  // BUDGET_MS·startedAt을 공유해 사상 AWS 재조회까지 합쳐 60초를 넘기지 않는다. 방금 실시간
  // 조회가 5xx·시간초과로 실패했으면(서버가 느린 상황) 역시 과거 재조회를 건너뛴다.
  let groundBackfilled = 0;
  if (groundRealtimeTransientFail) {
    console.log('실측 수집: 북부산 지면온도 실시간 조회가 5xx·시간초과로 실패 — 이번 실행은 과거 재조회를 하지 않음');
  } else {
    for (let h = 1; h <= 12 && groundBackfilled < 6; h++) {
      if (Date.now() - startedAt > BUDGET_MS) {
        console.log('실측 수집: 시간 예산(60초) 초과 — 남은 북부산 지면온도 과거 재조회는 다음 실행으로 넘김');
        break;
      }
      const pastMs = hourMs - h * H;
      const pastEntry = obs[String(pastMs)];
      if (!pastEntry || (pastEntry.ground && pastEntry.ground.TS !== null)) continue;
      try {
        const ground = await fetchBukbusanGround(apiHubKey, pastMs, icing);
        if (ground.TS === null) continue; // 아직도 결측 — 다음 실행에서 다시 시도
        pastEntry.ground = ground;
        groundBackfilled += 1;
      } catch (e6) {
        if (isTransientFetchFailure(e6)) {
          console.log(`실측 수집: 북부산 지면온도 과거 재조회 중에도 5xx·시간초과(${e6.message}) — 나머지는 건너뜀`);
          break;
        }
        // 그 외 실패(해당 시각 자료 자체가 없음 등)는 다음 실행에서 계속 재시도
      }
    }
  }
  if (groundBackfilled) console.log(`실측 수집: 북부산 지면온도 과거 결측 ${groundBackfilled}시간 메움`);

  obs[String(hourMs)] = entry;
  obs[String(groundAwsHourMs)] = groundAwsEntry;
  saveLiveObs(pruneLiveObs(obs, nowMs));
  console.log(`실측 수집: 공항 ${entry.metar ? 'OK' : '실패'}, 지면 ${groundAwsEntry.ground ? 'OK' : '실패'}, 사상AWS ${groundAwsEntry.aws904 ? 'OK' : '실패'} (${((Date.now() - startedAt) / 1000).toFixed(1)}초)`);
}

/* ===================== [A] rkpk.json(격자 96,76 실황 캐시) 빈칸을 사상 AWS로 메우기 =====================
   icing_obs_cache(rkpk.json)는 48시간(재결빙)·36시간(물고임 잔류) 판정에 필요한 과거 실황을
   담아두는 캐시다. 네트워크 장애 등으로 특정 시각이 빠지면 icingCollectHours가 그 시각만 다시
   기상청에 조회하는데, 격자(96,76) 실황은 사상 AWS(904) 관측과 86시간 비교에서 기온이 소수점까지
   일치했으므로(이번 세션 조사 결과) 빈 시간을 사상 AWS 과거값으로 먼저 메워 기상청 재조회를
   줄인다. 강수형태(PTY)는 추정하지 않는다 — icingIsPrecip()이 "pty>0 또는 pcp>0"면 강수로 보는
   기존 결측 처리 규칙을 그대로 타도록 pty는 0(미상)으로 두고 pcp(RN_HR1)만 채운다.
   icingJudge·icingCollectHours 자체는 전혀 건드리지 않는다 — 이 함수는 icing.__store에 넣기
   "전" 단계에서 원본 캐시 객체(obs-cache 파일 형식 그대로)를 보강할 뿐이다. */
/* [2026-12-23 추가] 같은 시각 공항 METAR의 wx 코드 배열(fetchRkpkMetarApiHub/fetchRkpkMetarIem이
   받아 live_obs.json의 entry.metar.wx에 그대로 저장해둔 것)을 찾는다 — 코드가 아예 없으면 null. */
function metarWxAtHour(obs, ms) {
  const entry = obs[String(ms)];
  const wx = entry && entry.metar ? entry.metar.wx : null;
  return (Array.isArray(wx) && wx.length) ? wx : null;
}

/* [2026-12-23 추가] 사상 AWS로 메운 시간의 강수형태(pty) 보강 — 이전엔 "비/눈 구분 모름"으로
   pty=0 고정이라 icingIsPrecip(pty>0 또는 pcp>0)·재결빙([2,3].includes(pty)) 양쪽에 안 걸렸다
   (특히 재결빙은 pty만 보므로, 실제로 눈이 왔어도 이 시간은 "쌓인 눈"에 전혀 안 잡혔음).
   우선순위: ① 같은 시각 METAR wx 코드(RA·DZ→비, SN·SG·PL·RASN류(비+눈 섞임)→진눈깨비(2),
   SN 단독→눈(3), FZRA·FZDZ는 숫자상 비(1)로 두되 pty_frz로 "어는비" 표시만 구분)
   ② 코드가 없고 강수량(pcp)>0이면 습구온도(Tw)로 추정 — ≤1℃는 눈·진눈깨비(3), 초과면 비(1)
   ③ 둘 다 안 되면 기존처럼 pty=0(미상)+pty_unknown만 표시.
   backtest.py(과거 재현)는 METAR 아카이브에서 이미 wxcodes로 직접 pty를 만들므로 이 보강이
   필요 없다(이 함수는 "비/눈 구분을 모르던 실시간 자료 보강" 전용). */
function resolveAws904Pty(wxArr, pcp, T, RH, icing) {
  if (wxArr) {
    const wxText = wxArr.join(' ');
    return { pty: metarWxToPty(wxText), pty_unknown: false, pty_frz: /FZRA|FZDZ/.test(wxText) };
  }
  if ((pcp || 0) > 0) {
    const tw = icing.icingWetbulb(T, RH);
    if (tw !== null && tw !== undefined && Number.isFinite(tw)) {
      return { pty: tw <= 1 ? 3 : 1, pty_unknown: false, pty_frz: false };
    }
  }
  return { pty: 0, pty_unknown: (pcp || 0) > 0, pty_frz: false };
}

async function fillObsCacheGapsWithAws904(cache, nowMs, target, icing, apiHubKey) {
  if (!apiHubKey) return cache;
  const startedAt = Date.now();
  const BUDGET_MS = 30000; // 판정(icingRunJudge)보다 먼저 실행되므로, collectLiveObs와 같은
  // 이유로 전체 시간 예산을 둬 느린 서버 때문에 판정·발송이 늦어지지 않게 한다.
  const H = 3600000;
  const d0 = icing.icingTargetToMs(target);
  const winStart = d0 - 48 * H;
  const winEnd = Math.min(d0 + 24 * H, nowMs);
  const MAX_FILL = 10; // 비정상적으로 캐시가 많이 비어도 실행당 과도한 조회를 막는 안전장치
  const pad2 = n => String(n).padStart(2, '0');
  const liveObs = loadLiveObs(); // 같은 시각 METAR wx 코드 조회용(아래서 반복 로드하지 않게 한 번만)
  let filled = 0;
  let stoppedEarly = false;
  for (let ms = Math.ceil(winStart / H) * H; ms < winEnd && filled < MAX_FILL; ms += H) {
    const key = String(ms);
    if (cache[key]) continue;
    if (Date.now() - startedAt > BUDGET_MS) {
      console.log('실황 캐시 보강: 시간 예산(30초) 초과 — 남은 보강은 다음 실행으로 넘김');
      stoppedEarly = true;
      break;
    }
    try {
      const p = icing.icingKstDateParts(ms);
      const tm = `${p.y}${pad2(p.mo + 1)}${pad2(p.d)}${pad2(p.h)}00`;
      const aws = await fetchAwsHourly(apiHubKey, '904', tm);
      if (aws.TA === null) continue; // 유효한 기온값이 없으면 메우지 않고 결측 그대로 둔다
      const wxArr = metarWxAtHour(liveObs, ms);
      const resolved = resolveAws904Pty(wxArr, aws.RN_HR1, aws.TA, aws.HM, icing);
      cache[key] = {
        T: aws.TA, RH: aws.HM, pty: resolved.pty, pty_unknown: resolved.pty_unknown,
        pty_frz: resolved.pty_frz, pcp: aws.RN_HR1 || 0, wsd: aws.WS, sky: null, src: 'aws904',
      };
      filled += 1;
    } catch (e) {
      if (isTransientFetchFailure(e)) {
        console.log(`실황 캐시 보강: 5xx·시간초과(${e.message}) — 이번 실행 나머지는 건너뜀`);
        stoppedEarly = true;
        break;
      }
      // 그 외 실패(해당 시각 자료 자체가 없음 등)는 결측으로 남겨둔다 — icingCollectHours가
      // 기존처럼 기상청(96,76)으로 재조회 시도
    }
  }
  console.log(`실황 캐시 보강: 사상 AWS로 ${filled}시간 메움 (${((Date.now() - startedAt) / 1000).toFixed(1)}초)${stoppedEarly ? ' — 중단됨' : ''}`);
  return cache;
}

/* 최근 6시간 연속으로 METAR·지면온도 전부 못 받았으면 사유 문자열을, 아니면 null을 반환 —
   이상 감지 알림(하루 1회)에만 덧붙이는 용도. METAR는 수집 실행 시각(hourMs) 칸에, 지면온도는
   그보다 1시간 이른(obs_time 그대로인) 칸에 저장되므로(collectLiveObs 참고) 두 칸을 같이 본다 —
   "그 시각에 실행된 수집이 성공했는지"를 판단하는 기준은 그대로 수집 실행 시각(h) 기준이다. */
function liveObsFailureNote(nowMs) {
  const obs = loadLiveObs();
  const H = 3600000;
  const hourMs = Math.floor(nowMs / H) * H;
  let consecutiveFail = 0;
  for (let h = hourMs; h > hourMs - 6 * H; h -= H) {
    const metarEntry = obs[String(h)];
    const groundEntry = obs[String(h - H)];
    if ((metarEntry && metarEntry.metar) || (groundEntry && groundEntry.ground)) break;
    consecutiveFail += 1;
  }
  return consecutiveFail >= 6 ? `공항 실측·지면온도 수집 ${consecutiveFail}시간 연속 실패` : null;
}

/* ===================== 2. 발송 전 필수 게이트: tests/icing.test.js, tests/timezone.test.js =====================
   공개 로그이므로 날짜별 비교표는 찍지 않고 통과/실패만 남긴다. 둘 중 하나라도 실패하면
   판정·발송을 하지 않고 끝내되, 조용히 실패해 아무도 못 알아채는 일이 없도록 카카오 이상
   알림을 먼저 보낸 뒤 종료한다(sendAnomalyAlert는 자체적으로 실패를 삼키는 "최선 노력" 함수 —
   이게 실패해도 fail()로 실행 자체는 끝맺는다). */
async function runPreflightTests(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, nowDisplay) {
  const suites = ['icing.test.js', 'timezone.test.js'];
  for (const file of suites) {
    const label = `tests/${file}`;
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'tests', file)], {
        cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'],
      });
      console.log(`사전 검증(${label}): 통과`);
    } catch (e) {
      console.log(`사전 검증(${label}): 실패`);
      await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '사전검증 실패', `${label} 실패`, nowDisplay);
      fail(`${label} 실패 — 발송하지 않고 종료합니다.`);
    }
  }
}

/* ===================== 3. 대상일(항상 "내일 새벽") ===================== */
/* 대상일(판정 대상 새벽): 실행 시점 KST가 12시 이후면 "내일 새벽", 12시 이전이면 "오늘 새벽" —
   더 이상 16:30/21:00 슬롯 개념을 쓰지 않고(매시간 상시 감시), 실행 시각의 낮/밤 여부로만 정한다.
   사이트(icing.html)가 수동 조회 때 쓰는 icingDefaultTarget()과 완전히 같은 규칙이라 그대로 재사용한다. */
function computeTarget(icing, nowMs) {
  return icing.icingDefaultTarget(nowMs);
}

function fmtHeaderDate(targetIso) {
  const [y, m, d] = targetIso.split('-').map(Number);
  const dow = DAYS_KO[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}(${dow})`;
}

/* "MM/DD HH시" -> "HH시" (2자리 그대로, 예: "04시") */
function hourOnlyKo(mdH) {
  if (!mdH) return null;
  const m = mdH.match(/(\d{2})시$/);
  return m ? `${m[1]}시` : null;
}

/* icing.js의 pty_name('비','눈','비/눈','소나기') 조합을 자연스러운 문구로 — 중복 없이 합침
   (예: ['비','비/눈'] -> "비·진눈깨비", "비·비·진눈깨비"처럼 겹치지 않게) */
function precipPhrase(kinds) {
  if (!kinds || !kinds.length) return '강수';
  const parts = new Set();
  kinds.forEach(k => {
    if (k === '비/눈') { parts.add('비'); parts.add('진눈깨비'); }
    else if (k === '비' || k === '눈' || k === '소나기') parts.add(k);
    else if (k) parts.add(k);
  });
  return Array.from(parts).join('·');
}

/* ===================== 4. 200자 제한 처리 ===================== */
/* lines: [{text, trimmable}] — trimmable:true인 줄만 줄여서 전체를 200자 이내로 맞춘다 */
function composeWithLimit(lines, limit) {
  limit = limit || 200;
  let arr = lines.slice();
  const full = () => arr.map(l => l.text).join('\n');
  if (full().length <= limit) return full();

  const trimIdx = arr.findIndex(l => l.trimmable);
  if (trimIdx === -1) return full().slice(0, limit); // 안전망(이론상 도달 안 함)

  while (full().length > limit) {
    const cur = arr[trimIdx].text;
    const over = full().length - limit;
    const cut = Math.max(0, cur.length - over - 1); // "…" 1자 포함해서 자름
    if (cut <= 10) { // 더 줄이면 의미 없어지는 하한
      arr[trimIdx] = Object.assign({}, arr[trimIdx], { text: cur.slice(0, 10) + '…' });
      break;
    }
    arr[trimIdx] = Object.assign({}, arr[trimIdx], { text: cur.slice(0, cut) + '…' });
  }
  return full();
}

/* ===================== 5. 메시지 조합 (16:30/수동, 1통·2통) =====================
   1통 = 예상·조치, 2통 = 판정 근거(쉬운 말 + 수치). 둘 다 200자 이내,
   "나에게 보내기"로 연달아 보낸다. 자회사 단톡방에 그대로 공유되므로
   전문 용어(이슬점·습구온도·복사냉각·"결빙형/강수형" 등 내부 용어)는 쓰지 않는다. */

/* 결빙형/강수형 중 어떤 문구를 쓸지 — 둘 다 해당하면 결빙 시작이 빠른 쪽 */
function pickPrimaryType(res) {
  const hasA = res.types.includes('결빙형');
  const hasDS = res.types.includes('강수형');
  if (hasA && hasDS) {
    return (res.freeze_start_ms != null && res.precip_start_ms != null)
      ? (res.freeze_start_ms <= res.precip_start_ms ? 'A' : 'DS') : 'A';
  }
  if (hasA) return 'A';
  if (hasDS) return 'DS';
  return null;
}

/* "MM/DD HH시" 두 개를 "04~07시"(같으면 "04시") 형태로 — 시각 두 자리 유지 */
function hourRangeKo(startMdH, endMdH) {
  const sm = startMdH && startMdH.match(/(\d{2})시$/);
  const em = endMdH && endMdH.match(/(\d{2})시$/);
  if (!sm && !em) return '';
  if (!sm) return `${em[1]}시`;
  if (!em || sm[1] === em[1]) return `${sm[1]}시`;
  return `${sm[1]}~${em[1]}시`;
}

/* "MM/DD HH시" 두 개를 "11/24 20~23시"(같은 날) 또는 "11/24 23시~11/25 02시"(날짜 걸침)로 — 재결빙(48시간 창) 전용 */
function snowRangeKo(startMdH, endMdH) {
  if (!startMdH) return '';
  if (!endMdH || startMdH === endMdH) return startMdH;
  const sd = startMdH.split(' ')[0];
  const ed = endMdH.split(' ')[0];
  if (sd === ed) return `${sd} ${hourRangeKo(startMdH, endMdH)}`;
  return `${startMdH}~${endMdH}`;
}

function tempRangeKo(min, max) {
  if (min == null && max == null) return '';
  if (min == null) return `${max}℃`;
  if (max == null) return `${min}℃`;
  return min === max ? `${min}℃` : `${min}~${max}℃`;
}

/* ■조치 문구는 js/icing.js의 icingActionText(res)에서 가져온다 — 사이트(icing.html)의
   "■ 조치" 상자와 같은 곳(한 함수)에서 나오므로 서로 다른 말을 할 수 없다. 그 함수는
   judge()의 level/types만 보는 순수 함수라 여기서 결과가 달라질 일이 없다. */
function build1Message(res, icing) {
  const header = fmtHeaderDate(res.target);
  if (res.level === 3) {
    const primary = pickPrimaryType(res);
    const expect = primary === 'DS'
      ? `${hourOnlyKo(res.precip_start_time) || '새벽'}경 ${precipPhrase(res.precip_kinds)}가 시작되면 바로 노면 결빙 예상`
      : `${hourOnlyKo(res.freeze_start_time) || '새벽'}경부터 노면 결빙(블랙아이스), 일출(${res.sunrise}) 후 해소 예상`;
    return composeWithLimit([
      { text: `[김해공항 노면결빙 예보] ${header} 새벽 대상 「위험」` },
      { text: `■예상: ${expect}`, trimmable: true },
      { text: `■조치: ${icing.icingActionText(res)}` },
      { text: '※이후 단계가 바뀌면 재판정 통보' },
    ]);
  }
  // level === 2 (주의) — 저녁 결빙은 00~08시 판정보다 이르므로 제목·예상을 따로 쓴다
  if (res.types.includes('저녁결빙')) {
    return composeWithLimit([
      { text: `[김해공항 노면결빙 예보] ${header} 오늘 저녁 대상 「주의」` },
      { text: `■예상: ${hourOnlyKo(res.evening_freeze_start_time) || '저녁'}경부터 노면 결빙 가능`, trimmable: true },
      { text: `■조치: ${icing.icingActionText(res)}` },
      { text: '※이후 단계가 바뀌면 재판정 통보' },
    ]);
  }
  // 그 외(증발냉각/서리/재결빙/물고임/노면영하/조기회복/강풍) — 사유와 관계없이 공통 예상 문구
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${header} 새벽 대상 「주의」` },
    { text: `■예상: 05~07시 취약구간 얇은 결빙 가능(일출 ${res.sunrise}, 06시 보행 전 확인 필요)`, trimmable: true },
    { text: `■조치: ${icing.icingActionText(res)}` },
    { text: '※이후 단계가 바뀌면 재판정 통보' },
  ]);
}

/* [AI 보정 전용 1통] — 기존 판정(기상청 예보 기준)은 정상·관심인데 AI 노면온도 보정만으로
   '주의'가 된 경우(res.ai.applied===true) 전용 문구. AI_RULE_ENABLED가 켜진 뒤에만 실제로
   쓰인다(스위치 꺼짐인 지금은 이 함수가 호출되는 경로 자체가 없음 — 구현·시험만 해둔다).
   일반 build1Message와 다른 점: (1) 레벨 표시를 「주의·AI 예측(시범)」로 구분, (2) 근거에
   AI 지면온도 예측값을 명시, (3) "■조치"를 기존 조치 문구가 아니라 시범 운영 한계를 명시한
   "조기출근 없음 · 다음 날 점검 결과 입력"으로 바꿔 — 위험 조치(05시 조기출근)는 AI만으로는
   절대 나가지 않는다는 원칙을 메시지 문구로도 드러낸다. */
function buildAiCorrectedMessage(res) {
  const header = fmtHeaderDate(res.target);
  const ai = res.ai || {};
  const predTime = hourOnlyKo(ai.min_pred_time) || '새벽';
  const predTemp = ai.min_pred_temp != null ? `${ai.min_pred_temp}℃` : '영하권';
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${header} 새벽 「주의·AI 예측(시범)」` },
    { text: `■근거: AI 지면온도 예측: ${predTime} ${predTemp}(기온 예보보다 낮음)`, trimmable: true },
    { text: '■조치: 조기출근 없음 · 다음 날 점검 결과(결빙 유무·위치) 입력' },
    { text: '※시험 운영 — 실제 조치는 기존 기상청 예보 기준 판정을 따릅니다' },
  ]);
}

/* 09시 기온 — early_recovery 하향 사유 문구("09시 5℃")에서 그대로 추출(판정 로직에 새 필드 추가 없이 재사용) */
function extractRecoverTemp09(res) {
  const d = (res.downgrades || []).find(x => x.includes('조기 회복'));
  const m = d && d.match(/09시 (-?\d+)℃/);
  return m ? m[1] : null;
}

/* data.baseTimeDisplay(예: "11/26 17:00 발표", stale 시 "⚠" 접두)를
   "{m}/{d} {HH}시 발표" 한 형태로 통일 — 괄호 중첩 없이 headerLine 안에 그대로 들어간다 */
function formatBaseKo(baseDisplay) {
  const raw = String(baseDisplay || '');
  const m = raw.match(/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):\d{2}/);
  if (!m) return raw || '-';
  const hh = String(Number(m[3])).padStart(2, '0');
  return `${Number(m[1])}/${Number(m[2])} ${hh}시 발표`;
}

function build2Message(res) {
  const headerLine = `[판정 근거] 기상청 예보(${formatBaseKo(res.base)})`;

  if (res.level === 3) {
    const primary = pickPrimaryType(res);
    if (primary === 'DS') {
      return composeWithLimit([
        { text: headerLine },
        { text: `·기온: 밤사이 최저 ${res.night_min_temp}℃(${hourOnlyKo(res.night_min_time) || ''}) → 노면이 영하로 차가워진 상태` },
        { text: `·비·눈: ${hourRangeKo(res.precip_start_time, res.precip_end_time)} ${precipPhrase(res.precip_kinds)}, `
          + `기온 ${tempRangeKo(res.precip_min_temp, res.precip_max_temp)} → 비·눈이 마르지 않고 노면에 닿음`, trimmable: true },
        { text: `·습도: ${res.precip_avg_rh}%` },
        { text: '→ 차가워진 노면에 닿는 즉시 얼 가능성 높음' },
      ]);
    }
    return composeWithLimit([
      { text: headerLine },
      { text: `·비: 어제 ${hourRangeKo(res.rain_start_time, res.last_rain_time)}(${res.eve_rain_hours}시간) → 노면이 젖은 채 밤을 맞음` },
      { text: `·기온: 새벽 최저 ${res.morning_min_temp}℃(${hourOnlyKo(res.morning_min_time) || ''}), `
        + `${hourRangeKo(res.freeze_start_time, res.freeze_end_time)} 영하 → 노면이 마르지 않음`, trimmable: true },
      { text: `·습도: ${res.morning_min_rh}%` },
      { text: `·날씨: ${res.morning_min_sky || '-'}·바람 ${res.freeze_avg_wind}m/s` },
      { text: '→ 젖은 노면이 그대로 얼 가능성 높음' },
    ]);
  }

  // level === 2 (주의) — 사유별로 다른 근거
  // [AI 노면온도 보정] 기존 8개 유형은 전부 미충족(res.types가 비어 있음)인데 AI 보정만으로
  // 주의가 된 경우 — ai.applied는 base level이 0·1일 때만 켜지므로, 이때는 항상 res.types===[]다.
  if (res.ai && res.ai.applied && !res.types.length) {
    const AI_TYPE_HINT = {
      '결빙형': '→ 비 그친 뒤 노면이 예보보다 더 차가워져 얼 수 있음',
      '강수형': '→ 예보보다 차가운 노면에 비·눈이 닿아 얼 수 있음',
      '증발냉각': '→ 젖은 노면이 마르며 예보보다 더 떨어져 얇게 얼 수 있음',
      '서리': '→ 맑고 바람 약한 새벽, 노면에 서리가 맺힐 수 있음',
      '재결빙': '→ 녹았던 눈이 예보보다 차가운 노면에서 다시 얼 수 있음',
      '물고임': '→ 고인 물이 예보보다 차가운 노면에서 얼 수 있음',
      '노면영하': '→ 그늘·교량 등 노면만 먼저 얼 수 있음',
      '저녁결빙': '→ 저녁부터 예보보다 이르게 얼 수 있음',
    };
    const primaryType = res.ai.corrected_types[0];
    const hint = AI_TYPE_HINT[primaryType] || '→ AI 예측 지면온도가 영하권이라 노면이 얼 수 있음';
    const when = hourOnlyKo(res.ai.min_pred_time) || '';
    return composeWithLimit([
      { text: headerLine },
      { text: `·AI 노면 온도 예측: 새벽 ${res.ai.min_pred_temp}℃(${when}경, 기온 예보보다 낮음)`, trimmable: true },
      { text: '(시험 적용 중인 AI 예측 기반 판정)' },
      { text: hint },
    ]);
  }
  if (res.downgrade_types.includes('early_recovery')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비 그친 뒤 노면이 젖은 채 새벽 ${res.morning_min_temp}℃까지 하강`, trimmable: true },
      { text: `·다만: 일출 ${res.sunrise}로 이르고 아침 맑음, 09시 ${extractRecoverTemp09(res) || ''}℃ → 얼더라도 오래가지 않을 것으로 판단` },
    ]);
  }
  if (res.downgrade_types.includes('strong_wind')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비 그친 뒤 노면이 젖은 채 새벽 ${res.morning_min_temp}℃까지 하강`, trimmable: true },
      { text: `·다만: 바람 ${res.freeze_avg_wind}m/s로 강해 노면이 빨리 마름 → 결빙 범위 작을 것으로 판단` },
    ]);
  }
  if (res.types.includes('증발냉각')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비: 어제 ${hourRangeKo(res.rain_start_time, res.last_rain_time)} → 노면 젖은 상태` },
      { text: `·기온: 새벽 ${res.c3_temp}℃로 영상, 바람 ${res.c3_wind}m/s`, trimmable: true },
      { text: `·습도: ${res.c3_rh}%로 다소 건조` },
      { text: '·젖은 노면의 물이 마르면서 노면 온도를 떨어뜨림' },
      { text: '→ 기온이 영상이어도 그늘·물고임 구간은 얇게 얼 수 있음' },
    ]);
  }
  if (res.types.includes('재결빙')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·눈: ${snowRangeKo(res.snow_start_time, res.snow_end_time)} 눈·진눈깨비`, trimmable: true },
      { text: `·기온: 새벽 최저 ${res.morning_min_temp}℃` },
      { text: '→ 녹은 눈이 다시 얼 수 있음, 눈 치운 자리·배수 불량 구간 주의' },
    ]);
  }
  if (res.types.includes('물고임')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비: 최근 36시간 ${res.puddle_total_mm}mm`, trimmable: true },
      { text: `·기온: 새벽 최저 ${res.morning_min_temp}℃` },
      { text: '→ 물고임 구간에 남은 물이 얼 수 있음' },
    ]);
  }
  if (res.types.includes('노면영하')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비: 어제 ${hourRangeKo(res.rain_start_time, res.last_rain_time)}`, trimmable: true },
      { text: `·기온: 새벽 ${res.ws_min_temp}℃(영상이나 0℃ 근접)` },
      { text: '→ 그늘·교량 구간은 노면이 먼저 얼 수 있음' },
    ]);
  }
  if (res.types.includes('서리')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·날씨: 맑음·바람 ${res.frost_wind}m/s`, trimmable: true },
      { text: `·기온: 새벽 ${res.frost_temp}℃, 습도 ${res.frost_rh}%` },
      { text: '→ 공기 중 수분이 노면에 얼어붙는 서리 가능, 보도·데크 미끄럼 주의' },
    ]);
  }
  if (res.types.includes('저녁결빙')) {
    return composeWithLimit([
      { text: headerLine },
      { text: `·비: 어제 ${hourRangeKo(res.rain_start_time, res.last_rain_time)} → 노면이 젖은 채 저녁을 맞음`, trimmable: true },
      { text: `·기온: 저녁 ${hourOnlyKo(res.evening_freeze_start_time) || ''}부터 영하` },
      { text: '→ 이른 결빙 가능, 저녁 운항·보행 시간대 주의' },
    ]);
  }
  // 그 외(알 수 없는 사유) — 안전한 일반 문구로 폴백
  return composeWithLimit([
    { text: headerLine },
    { text: `·비 그친 뒤 노면이 젖은 채 새벽 ${res.morning_min_temp}℃까지 하강`, trimmable: true },
    { text: '·다만: 예보상 결빙 가능성이 낮아지는 요인이 있어 주의 단계로 판단' },
  ]);
}

/* 관심/정상 상태에서의 수동(테스트) 발송 — 예시에 없는 보강 케이스, 간단한 현황만 알림 */
function buildCalmMessage(res) {
  const header = fmtHeaderDate(res.target);
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${header} 새벽 「${res.level_name}」 (수동 테스트 발송)` },
    { text: `■현황: ${res.action}`, trimmable: true },
  ]);
}

function levelBracket(levelName) { return `「${levelName}」`; }

/* ===================== 6. 16:30 ↔ 21:00 비교 → 실제 변경 사유 한 문장 =====================
   "없음→04시"처럼 있고/없음을 시각과 그대로 비교하면 뜻이 통하지 않으므로,
   레벨이 바뀐 경우는 원인(기온·강수 변화)과 결과(결빙 시작 등)를 한 문장으로 엮어 설명하고,
   둘 다 실제 값이 있는 시각 비교만 "X→Y로 변경" 형태를 쓴다.
   우선순위: 하향 사유 등장/소멸 > 레벨 변화(기온/강수 원인) > 세부 시각 변경 > 유형 변경 > 변화 없음 */
function describeChange(prior, res) {
  const priorDG = new Set(prior.downgrade_types || []);
  const nowDG = new Set(res.downgrade_types || []);
  const addedDG = Array.from(nowDG).filter(x => !priorDG.has(x));
  const removedDG = Array.from(priorDG).filter(x => !nowDG.has(x));

  if (addedDG.includes('early_recovery')) return '이른 일출·맑음으로 조기 회복 예상';
  if (addedDG.includes('strong_wind')) return `강풍(평균 ${res.freeze_avg_wind}m/s) 예보로 노면 건조 빠름`;
  if (removedDG.includes('early_recovery')) return '맑음 예보가 흐림으로 바뀌어 조기 회복 기대 어려움';
  if (removedDG.includes('strong_wind')) return '풍속 전망이 약해져 결빙 지속 가능성 높아짐';

  const priorLevel = prior.level || 0;
  if (res.level !== priorLevel) {
    const up = res.level > priorLevel;
    const priorT = prior.morning_min_temp;
    const nowT = res.morning_min_temp;
    if (priorT != null && nowT != null && priorT !== nowT) {
      const dir2 = nowT < priorT ? '낮아져' : '높아져';
      if (res.freeze_start_time) {
        return `최신 예보에서 새벽 기온이 ${priorT}℃→${nowT}℃로 ${dir2} ${hourOnlyKo(res.freeze_start_time)}경부터 결빙 예상`;
      }
      return `최신 예보에서 새벽 기온이 ${priorT}℃→${nowT}℃로 ${dir2} 결빙 가능성이 ${up ? '높아짐' : '낮아짐'}`;
    }
    const priorN = prior.night_min_temp;
    const nowN = res.night_min_temp;
    if (priorN != null && nowN != null && priorN !== nowN) {
      const dir2 = nowN < priorN ? '낮아져' : '높아져';
      return `최신 예보에서 밤사이 기온이 ${priorN}℃→${nowN}℃로 ${dir2} 결빙 가능성이 ${up ? '높아짐' : '낮아짐'}`;
    }
    if (prior.last_rain_time && res.last_rain_time && prior.last_rain_time !== res.last_rain_time) {
      const p = hourOnlyKo(prior.last_rain_time);
      const n = hourOnlyKo(res.last_rain_time);
      const dir = (prior.last_rain_ms != null && res.last_rain_ms != null)
        ? (res.last_rain_ms < prior.last_rain_ms ? '빨라져' : '늦어져') : '바뀌어';
      return `비가 그치는 시점이 ${p}→${n}로 ${dir} 노면이 ${up ? '더 오래 젖어있을' : '더 빨리 마를'} 것으로 판단`;
    }
    return `최신 예보에서 결빙 가능성이 ${up ? '높아짐' : '낮아짐'}`;
  }

  // 레벨은 같은데 세부 시각이 바뀐 경우 — 둘 다 실제 값이 있을 때만 비교한다
  if (prior.last_rain_time && res.last_rain_time && prior.last_rain_time !== res.last_rain_time) {
    const p = hourOnlyKo(prior.last_rain_time);
    const n = hourOnlyKo(res.last_rain_time);
    const dir = (prior.last_rain_ms != null && res.last_rain_ms != null)
      ? (res.last_rain_ms < prior.last_rain_ms ? '앞당겨짐' : '늦춰짐') : '변경';
    return `비 종료 예상이 ${p}→${n}로 ${dir}`;
  }

  if (prior.freeze_start_time && res.freeze_start_time && prior.freeze_start_time !== res.freeze_start_time) {
    const p = hourOnlyKo(prior.freeze_start_time);
    const n = hourOnlyKo(res.freeze_start_time);
    const dir = (prior.freeze_start_ms != null && res.freeze_start_ms != null)
      ? (res.freeze_start_ms < prior.freeze_start_ms ? '앞당겨짐' : '늦춰짐') : '변경';
    return `결빙 시작 예상이 ${p}→${n}로 ${dir}`;
  }

  if (prior.precip_start_time && res.precip_start_time && prior.precip_start_time !== res.precip_start_time) {
    const p = hourOnlyKo(prior.precip_start_time);
    const n = hourOnlyKo(res.precip_start_time);
    const dir = (prior.precip_start_ms != null && res.precip_start_ms != null)
      ? (res.precip_start_ms < prior.precip_start_ms ? '앞당겨짐' : '늦춰짐') : '변경';
    return `강수 시작 예상이 ${p}→${n}로 ${dir}`;
  }

  const priorTypes = (prior.types || []).slice().sort().join(',');
  const nowTypes = (res.types || []).slice().sort().join(',');
  if (priorTypes !== nowTypes) {
    return `결빙 유형이 ${(prior.types || []).join('/') || '없음'}→${(res.types || []).join('/') || '없음'}로 변경`;
  }

  return '예보 갱신 — 이전 판정과 조건 동일';
}

/* 위험으로 상향되는 시각이 22시 이후(심야)면 05시 조기출근 대기 대신 즉시 대응으로 바꾼다 */
function buildReassessAction(res, priorLevel, kstHour) {
  if (res.level === 3) {
    if (priorLevel === 3) return '05시 조기출근 유지';
    const late = kstHour >= 22 || kstHour < 5;
    return late
      ? '야간 점검자 즉시 취약구간 확인·국부 살포, 범위가 넓으면 토목부 판단으로 제설제 살포인원 비상호출'
      : '제설제 살포인원 05시 조기출근으로 변경';
  }
  if (priorLevel === 3) return '05시 조기출근 취소, 야간 점검자 05시경 점검으로 변경';
  if (res.level <= 1) return '결빙 가능성 낮아져 조기출근·점검 해제';
  return '야간 점검자 05시경 점검 유지';
}

/* 상향(레벨이 오를 때)·정리(21:30, 하향·유지·해제) 공용 1통 — 제목을 "{HH:MM} 재판정"으로 실행 시각을 그대로 적는다.
   단계가 그대로(유지)면 화살표 없이 "「단계」 유지"로, 사유도 고정 문구로 쓴다(실제로 바뀐 게 없으므로). */
function buildReassessMessage(res, prior, nowHHMM, kstHour) {
  const header = fmtHeaderDate(res.target);
  const priorLevel = prior ? prior.level : 0;
  const priorName = prior ? prior.level_name : '정상';
  const dir = res.level > priorLevel ? '상향' : (res.level < priorLevel ? '하향' : '유지');
  const action = buildReassessAction(res, priorLevel, kstHour);
  const title = dir === '유지'
    ? `${header} 새벽 ${levelBracket(res.level_name)} 유지`
    : `${header} 새벽 ${levelBracket(priorName)}→${levelBracket(res.level_name)} ${dir}`;
  const cause = dir === '유지' ? '최신 예보에서도 결빙 조건 그대로' : describeChange(prior || {}, res);

  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${nowHHMM} 재판정` },
    { text: title },
    { text: `■사유: ${cause}`, trimmable: true },
    { text: `■조치: ${action}` },
  ]);
}

/* ===================== 7. 대상일별 알림 이력(data/icing-log) — 21:30 하향 비교의 "이전 상태"도 여기서 가져온다 =====================
   master에만 쌓는다(이 파일 작성 뒤 워크플로가 master에 커밋·push — main에는 올리지 않음).
   토큰·키는 절대 넣지 않는다. */
function winterSeasonLabel(targetIso) {
  const [y, m] = targetIso.split('-').map(Number);
  const startYear = m >= 10 ? y : y - 1; // 대상일이 10~12월이면 그 해가 동절기 시작 연도, 1~9월이면 전년도
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

function loadSeasonLog(targetIso) {
  const file = path.join(LOG_DIR, `${winterSeasonLabel(targetIso)}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return [];
  }
}

/* alreadyRanThisHour·findLatestSuccessInWindow·appendFetchFailureLog(병합)가 함께 쓰는
   "같은 시/30분 구간" 키 계산. halfHourGranularity 없으면(또는 false) 기존 1시간 단위,
   있으면(:00~:29 / :30~:59) 30분 구간 단위. */
function windowKeyOf(executedAt, halfHourGranularity) {
  const s = executedAt || '';
  const hourKey = s.slice(0, 13); // "YYYY-MM-DD HH"
  if (!halfHourGranularity) return hourKey;
  const minute = Number(s.slice(14, 16));
  return `${hourKey}:${minute < 30 ? '0' : '3'}`;
}

/* 같은 시(hour)에 이미 실행된 기록이 있으면 중복 실행 — nowDisplay: "YYYY-MM-DD HH:MM".
   수동(is_manual) 기록과 조회 실패 기록(level null, appendFetchFailureLog)은 세지 않는다 —
   그래야 수동 시험이 그 시의 정기 판정을 막지 않고, 조회 실패 뒤 같은 시 보조 실행이
   재시도할 수 있다.
   halfHourGranularity(=MONITOR_24H_ENABLED일 때만 true로 호출)를 주면 "시" 대신 "30분 구간"
   (:00~:29 / :30~:59) 단위로 비교한다 — false/미지정이면 기존 1시간 단위 그대로. */
// [늦은 해소 알림 보완 2차, 2026-12-28] is_supplementary(오늘 치 늦은 해소처럼, 이번 실행의
// "본 판정 대상"이 아닌 다른 날짜에 곁다리로 남기는 기록)는 "이 구간에 이미 본 판정을 했는가"
// 판단에서 제외한다 — 안 그러면 한 실행이 기록을 2건(내일 판정 + 오늘 해소) 남길 때
// findLatestSuccessInWindow가 배열 뒤쪽(오늘 해소, forecast_base_date 없음)을 집어
// hasNewerForecastPublished 비교가 깨진다.
function alreadyRanThisHour(log, nowDisplay, halfHourGranularity) {
  const nowKey = windowKeyOf(nowDisplay, halfHourGranularity);
  return log.some(e => !e.is_manual && !e.is_supplementary && e.level != null && windowKeyOf(e.executed_at, halfHourGranularity) === nowKey);
}

/* [10분 간격 전환, ②] 같은 구간 안에 이미 성공 판정(alreadyRanThisHour=true)이 있을 때,
   그 판정이 실제로 어떤 단기예보(forecast_base_date/time)를 썼는지 찾는다 — 그 뒤 새 발표가
   공개됐으면 같은 구간이라도 재판정해야 하므로(hasNewerForecastPublished) 비교 기준이 된다.
   같은 구간에 여러 건이 있으면 가장 나중 것(배열 뒤쪽)을 쓴다. */
function findLatestSuccessInWindow(log, nowDisplay, halfHourGranularity) {
  const nowKey = windowKeyOf(nowDisplay, halfHourGranularity);
  let best = null;
  (log || []).forEach(e => {
    if (!e.is_manual && !e.is_supplementary && e.level != null && windowKeyOf(e.executed_at, halfHourGranularity) === nowKey) best = e;
  });
  return best;
}

/* 단기예보 발표 스케줄(02,05,08,11,14,17,20,23시) 기준으로 "지금 시점에 이미 공개됐을
   가장 최근 발표 시각"을 구한다 — js/api.js의 getBaseTime()과 같은 스케줄이지만 버퍼가
   다르다(여기 15분은 "재판정이 필요한가"를 보수적으로 판단하기 위한 값일 뿐, 실제 조회
   자체의 재시도 버퍼(5분)는 그대로 getBaseTime()이 따로 쓴다). */
function latestPublishedForecastBaseTime(nowMs, icing) {
  const dp = icing.icingKstDateParts(nowMs);
  const totalMin = dp.h * 60 + dp.mi;
  const baseHours = [2, 5, 8, 11, 14, 17, 20, 23];
  const BUF = 15;
  let base = 23;
  for (const bh of baseHours) {
    if (totalMin >= bh * 60 + BUF) base = bh;
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  let dayMs = nowMs;
  if (base === 23 && dp.h < 3) dayMs -= 86400000;
  const dp2 = icing.icingKstDateParts(dayMs);
  return { base_date: `${dp2.y}${pad2(dp2.mo + 1)}${pad2(dp2.d)}`, base_time: `${pad2(base)}00` };
}

/* 직전 성공 판정이 쓴 단기예보보다 새 발표가 이미 공개됐는지 — 과거 기록(이 필드를 추가하기
   전)처럼 forecast_base_date/time이 비어 있으면 안전하게 "새 발표 없음"(false)으로 본다
   (정보가 없다고 과도하게 재실행하지 않기 위함). */
function hasNewerForecastPublished(prevEntry, nowMs, icing) {
  if (!prevEntry || !prevEntry.forecast_base_date || !prevEntry.forecast_base_time) return false;
  const latest = latestPublishedForecastBaseTime(nowMs, icing);
  const prevKey = String(prevEntry.forecast_base_date) + String(prevEntry.forecast_base_time);
  const latestKey = latest.base_date + latest.base_time;
  return latestKey > prevKey;
}

/* [10분 간격 전환, 2026-12-22] main()의 "중복 실행인가" 판단을 테스트 가능한 순수 함수로
   분리. 호출 전에 isManual을 먼저 걸러야 한다(수동 실행은 이 함수를 아예 부르지 않음).
   반환: { skip:true } 면 건너뛰어야 함. { skip:false, rerun:false } 면 이번 구간에 아직
   성공 판정이 없어 그냥 실행(①). { skip:false, rerun:true, latestBase } 면 이미 성공
   판정이 있었지만 새 단기예보가 공개돼 재판정(②, latestBase는 로그 문구용). */
function shouldSkipDuplicateJudge(seasonLog, nowDisplay, nowMs, icing, halfHourGranularity) {
  if (!alreadyRanThisHour(seasonLog, nowDisplay, halfHourGranularity)) {
    return { skip: false, rerun: false };
  }
  const prevSuccess = findLatestSuccessInWindow(seasonLog, nowDisplay, halfHourGranularity);
  if (!hasNewerForecastPublished(prevSuccess, nowMs, icing)) {
    return { skip: true, rerun: false };
  }
  return { skip: false, rerun: true, latestBase: latestPublishedForecastBaseTime(nowMs, icing) };
}

/* 오늘(대상일) 실제로 알림을 보낸 기록 중 최고 단계 — 수동 테스트 발송은 집계에서 뺀다(통계 오염 방지) */
function maxAlertedLevel(log, targetIso) {
  let max = 0;
  log.forEach(e => {
    if (e.target === targetIso && e.sent && !e.is_manual && e.level > max) max = e.level;
  });
  return max;
}

/* [알림 줄이기 보완, 2026-12-28] "가장 최근에 실제로 보낸 알림의 단계" — maxAlertedLevel(그날
   역대 최고 단계, 한 번 오르면 내려가지 않음)과 달리 하향·해제(cleanup) 뒤에는 다시 2 미만으로
   내려간다. decideAlertKind가 "해제 뒤 재상향(re_escalate)"을 판단할 때만 쓴다 — 오전 9시 이후
   억제(pastMorningWindowToday)·아침 지속/해소/재결빙 판단은 기존대로 maxAlertedLevel을 그대로
   쓴다(그 규칙들은 바꾸지 않기로 함). initial·escalate·cleanup·re_escalate로 보낸 가장 최근 항목의
   level이 "현재 상태"다(그 사이의 morning_resolved 등은 별도 흐름이라 상태 전이에 포함하지 않음). */
function currentAlertedLevel(log, targetIso) {
  let level = 0;
  log.forEach(e => {
    if (e.target === targetIso && e.sent && !e.is_manual
      // [강설 알림 중복 수정, 2026-12-28] daytime_snow도 "현재 상태"를 바꾸는 알림이다 —
      // 포함하지 않으면 강설 알림(주의)만 보낸 날, 다음 실행이 maxAlerted는 안 올라간
      // 그대로인 채 currentLevel만 0으로 남아(강설 알림이 initial/escalate가 아니므로) 같은
      // 주의 단계인데도 "해제 뒤 재상향"으로 오인해 re_escalate가 중복 발송됐다.
      && (e.alert_kind === 'initial' || e.alert_kind === 'escalate' || e.alert_kind === 'cleanup'
        || e.alert_kind === 're_escalate' || e.alert_kind === 'daytime_snow')) {
      level = e.level;
    }
  });
  return level;
}

/* 가장 최근에 실제로 보낸 알림 — 재판정 문구의 "이전 상태" 비교 기준(수동 테스트 제외) */
function lastAlertEntry(log, targetIso) {
  let best = null;
  log.forEach(e => {
    if (e.target === targetIso && e.sent && !e.is_manual) best = e;
  });
  return best;
}

function cautionReasonTag(res) {
  if (res.level !== 2) return null;
  if (res.downgrade_types.includes('early_recovery')) return 'early_recovery';
  if (res.downgrade_types.includes('strong_wind')) return 'strong_wind';
  const order = ['증발냉각', '재결빙', '물고임', '노면영하', '서리', '저녁결빙'];
  const hit = order.find(t => res.types.includes(t));
  return hit ? { 증발냉각: 'evap_cooling', 재결빙: 'refreeze', 물고임: 'puddle', 노면영하: 'warm_surface', 서리: 'frost', 저녁결빙: 'evening' }[hit] : 'unknown';
}

/* nowDisplay("YYYY-MM-DD HH:MM", KST 벽시계 문자열)에 해당하는 시각의 실측(live_obs) 항목을
   찾는다 — detectExecutionGap 등 이 파일 다른 곳과 같은 "KST 숫자를 UTC getter로 읽는" epoch
   규칙을 그대로 쓴다. 기록용일 뿐 판정에는 쓰이지 않는다. */
function liveObsForDisplay(nowDisplay) {
  const m = String(nowDisplay).match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):/);
  if (!m) return null;
  const H = 3600000;
  const hourMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], 0, 0);
  const obs = loadLiveObs();
  // METAR는 이 실행 시각(hourMs) 칸에, 지면온도·사상AWS는 obs_time 그대로인 1시간 이른 칸에
  // 저장된다(collectLiveObs 참고) — "이번 실행이 방금 수집한 값"을 보여주려면 두 칸을 합쳐야 한다.
  const metarEntry = obs[String(hourMs)];
  // [수정] 북부산 지면온도는 관측소 쪽 지연으로 1시간 전 칸이 아직 비어 있는 실행이 있었다
  // (최근 기록 13건 중 5건) — 1시간 전 칸만 보지 않고 2시간 전까지 범위를 넓혀 그중 가장
  // 최근 값을 쓴다(2시간 넘으면 비움). judge()의 level/met에는 전혀 영향 없는 표시·기록 전용.
  let ground = null;
  for (let back = 1; back <= 2; back++) {
    const e = obs[String(hourMs - back * H)];
    if (e && e.ground) { ground = e.ground; break; }
  }
  if (!metarEntry && !ground) return null;
  return {
    metar: metarEntry ? metarEntry.metar : null,
    ground,
  };
}

/* [AI 노면온도 보정] 어제 이전 판정 기록 중 "실측 지면온도(다음날 채움)"가 아직 비어 있고, 그 대상일
   00~08시 창이 이미 지난 기록을 live_obs.json의 실제 관측으로 채운다. 판정(level/met)에는
   전혀 영향 없는 사후 비교용 — 운영 중 AI 예측 오차를 계속 집계하기 위함(실패해도 치명적이지 않음). */
function backfillActualGroundTemp(log, icing) {
  const H = 3600000;
  const obs = loadLiveObs();
  let changed = false;
  log.forEach(e => {
    if (!e.target || e.ai_actual_ground_temp_min !== null && e.ai_actual_ground_temp_min !== undefined) return;
    const m = String(e.target).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return;
    const d0 = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], 0, 0);
    const vals = [];
    for (let k = 0; k <= 8; k++) {
      const entry = obs[String(d0 + k * H)];
      if (entry && entry.ground && entry.ground.TS !== null && entry.ground.TS !== undefined) vals.push(entry.ground.TS);
    }
    if (vals.length >= 2) {
      e.ai_actual_ground_temp_min = Math.min(...vals);
      changed = true;
    }
  });
  return changed;
}

/* 강수확률(POP) — 판정(judge())에는 전혀 반영되지 않는 참고 기록 전용 값. 핵심 구간(전날
   12시~당일 09시, countCriticalMissingHours와 동일한 창)의 최대 강수확률만 남긴다. */
function computeCorePeriodMaxPop(res, icing) {
  if (!icing || !Array.isArray(res.forecast_hourly) || !res.forecast_hourly.length) return null;
  const [ty, tm, td] = res.target.split('-').map(Number);
  const d0 = icing.icingKstMs(ty, tm - 1, td, 0, 0);
  const H = 3600000;
  const start = d0 - 12 * H, end = d0 + 9 * H;
  let max = null;
  res.forecast_hourly.forEach(h => {
    const m = String(h.dt || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) return;
    const t = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (t < start || t >= end) return;
    const pop = Number(h.POP);
    if (!Number.isNaN(pop)) max = max === null ? pop : Math.max(max, pop);
  });
  return max;
}

/* [2026-12-23 추가, 그림자] liveObsForDisplay가 돌려준 METAR에 어는비(FZRA/FZDZ) 코드가
   찍혔는지만 본다 — 판정·알림과 완전히 분리된 순수 기록용 함수. */
function detectMetarFreezingRain(liveObs) {
  const wx = liveObs && liveObs.metar && Array.isArray(liveObs.metar.wx) ? liveObs.metar.wx : null;
  const hit = !!(wx && wx.some(w => /FZRA|FZDZ/.test(w)));
  return { flag: hit, obsTimeUtc: hit ? (liveObs.metar.obs_time_utc || null) : null };
}

/* ============================================================================
   [2026-12-23 추가, 그림자] 덕천종점(15212) 도로기상관측·도로 살얼음(B_ICE) 기록
   — 판정(level/types)·알림에는 전혀 반영되지 않는다. 조사 결과(사용자 승인) 요약:
   - 15212(남해선, 35.2191/128.9776)는 북부산 ASOS(296)에서 1.75km, 김해공항에서 5.00km.
   - road_stn_obs.php는 apihub.kma.go.kr 게이트웨이(/api/typ01/url/)로만 호출 가능
     (명세서의 api.kma.go.kr는 이 네트워크에서 DNS 해석이 안 됨).
   - 결측 표기는 ASOS(-9/-99)와 다르게 이 API는 -999를 쓴다(실측으로 확인) — 그래도 사용자
     지시대로 "-9류"도 함께 걸러 안전하게 처리한다.
   - 노면상태(SFS) 코드: 01 Dry·02 Wet·03 Snow·04 Ice·11 Standing water·12 Chemically wet·
     13 Critically wet(결빙 시작)·14 Damp·15 Snow/ice (사용자 제공).
   ============================================================================ */
const ROAD15212_STN_ID = 15212;
const ROAD15212_CACHE_PATH = path.join(ROOT, 'data', 'obs-cache', 'road15212.json');
const ROAD15212_CACHE_KEEP_MS = 48 * 3600000; // stale-streak 판단(최대 수 시간)에 여유 있게 48시간치만 보관
const ROAD15212_DAILY_PATH = path.join(ROOT, 'data', 'obs-cache', 'road15212-daily.json');
const ROAD15212_DAILY_KEEP_DAYS = 30; // 분석에 필요한 만큼만(한 달)
// 노면상태 코드 중 "나쁜 쪽"(사용자 제공 코드표) — 00~08시 요약에서 이 코드가 한 번이라도
// 있었는지만 남긴다(판정에는 안 씀).
const ROAD15212_ADVERSE_SFS = [3, 4, 13, 15];
// 공항에서 가장 가까운(약 4.7km, 2026-12-23 조사로 확인) 도로 살얼음(B_ICE) 산출 링크 —
// roadNum=010(남해선) 구역, FRG(결빙) 산출물의 LINK_ID.
const ROAD_ICE_ROAD_NUM = '010';
const ROAD_ICE_LINK_ID = '1410203502';
const ROAD_ICE_STATE_PATH = path.join(ROOT, 'data', 'obs-cache', 'road-ice-state.json');
const ROAD_ICE_FETCH_INTERVAL_MS = 3600000; // "매 실행 또는 1시간마다" 중 호출량이 적은 쪽 선택

function loadRoad15212Cache() {
  try { return JSON.parse(fs.readFileSync(ROAD15212_CACHE_PATH, 'utf8')); } catch (e) { return {}; }
}
function saveRoad15212Cache(cache, nowMs) {
  const cutoff = nowMs - ROAD15212_CACHE_KEEP_MS;
  const trimmed = {};
  Object.keys(cache).forEach(k => { if (Number(k) >= cutoff) trimmed[k] = cache[k]; });
  fs.mkdirSync(path.dirname(ROAD15212_CACHE_PATH), { recursive: true });
  fs.writeFileSync(ROAD15212_CACHE_PATH, JSON.stringify(trimmed), 'utf8');
  return trimmed;
}

/* 이 API의 결측 표기(-999 등, 실측으로 확인)와 사용자가 지시한 -9류를 모두 거른다.
   ASOS(resolveAsosField)처럼 교차비교로 "복원"하지 않는다 — 그림자 기록이라 단순하게
   둔다(복원 연쇄 문제는 ASOS 쪽에서만 실제로 발생했던 문제, 여기 sentinel은 -999라 모호함이 없음). */
function road15212ValueOrNull(raw) {
  if (raw === null || raw === undefined || Number.isNaN(raw)) return null;
  if (raw <= -50) return null;
  if (raw === -9.0) return null;
  return raw;
}

/* detectStaleGroundStreak(ASOS, 정시 키)와 같은 기준(GROUND_STALE_STREAK_HOURS·
   GROUND_STALE_TA_RANGE_C)을 재사용하되, road15212 캐시는 실행 간격(보통 30분)대로
   저장되는 임의 시각 키라 "연속 시간 수"가 아니라 "최신값과 같은 구간이 이어진 실제
   시간 폭(ms)"으로 판단한다. */
function detectRoad15212StaleStreak(cache, latestMs, latestTr1) {
  const keys = Object.keys(cache).map(Number).filter(k => k <= latestMs).sort((a, b) => b - a);
  let streakStartMs = latestMs;
  let taMin = null, taMax = null;
  for (const k of keys) {
    const entry = cache[String(k)];
    const tr1 = road15212ValueOrNull(entry.tr1_raw);
    if (tr1 === null || tr1 !== latestTr1) break;
    streakStartMs = k;
    const ta = road15212ValueOrNull(entry.ta_raw);
    if (ta !== null) {
      if (taMin === null || ta < taMin) taMin = ta;
      if (taMax === null || ta > taMax) taMax = ta;
    }
  }
  const spanHours = (latestMs - streakStartMs) / 3600000;
  if (spanHours < GROUND_STALE_STREAK_HOURS) return { stale: false, spanHours, ta_range: null };
  const taRange = (taMin !== null && taMax !== null) ? (taMax - taMin) : null;
  return { stale: taRange !== null && taRange >= GROUND_STALE_TA_RANGE_C, spanHours, ta_range: taRange };
}

/* road_stn_obs.php(mode=1, 지점번호 조회) — 최근 구간만 조회해 호출을 최소화한다
   (판정 반영 없는 그림자 자료라 1분 전체 이력이 필요 없음, 구간 내 가장 최근 "유효" 1행만 쓴다).
   [2026-12-24 수정] 자료가 tm2(지금)까지 아직 도착하지 않은 분은 TM="0"(결측 패딩) 행으로
   채워 보내는 경우가 실측된다(평상시 1~2분 지연에도 항상 나타남 — 실측 확인: 09:07·18:07
   KST 등). 기존 코드는 "마지막 줄"을 그대로 썼기 때문에 거의 매번 이 패딩 행을 집어 null로
   기록됐다(00~09시에만 국한된 문제가 아니라 상시 재현되는 버그). 12자리 TM을 가진 진짜
   마지막 유효 행을 뒤에서부터 찾고, 조회 구간도 30분 → 60분으로 넓혀 지연이 긴 경우에
   대비한다. */
async function fetchRoad15212Recent(apiHubKey, nowMs, icing) {
  const pad2 = n => String(n).padStart(2, '0');
  const fmt = ms => {
    const p = icing.icingKstDateParts(ms);
    return `${p.y}${pad2(p.mo + 1)}${pad2(p.d)}${pad2(p.h)}${pad2(p.mi)}`;
  };
  const tm1 = fmt(nowMs - 60 * 60000);
  const tm2 = fmt(nowMs);
  const url = `https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php?mode=1&var=${ROAD15212_STN_ID}&tm1=${tm1}&tm2=${tm2}&help=2&disp=1&authKey=${apiHubKey}`;
  const r = await fetchRef(url);
  const text = await r.text();
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  let last = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cols = lines[i].split(',').map(s => s.trim());
    if (/^\d{12}$/.test(cols[0])) { last = cols; break; }
  }
  if (!last) return { ok: false, error: 'no_data' };
  // 헤더(help=2라도 고정): TM,STN_ID,STN_KO,ROAD_NM,STN_SP,LAT,LON,HT,SFS,TR1,VS,HM,RN_DAY,SD,TA,...
  return {
    ok: true,
    obs_time: last[0],
    sfs_raw: Number(last[8]),
    tr1_raw: Number(last[9]),
    ta_raw: Number(last[14]),
  };
}

/* [노면온도 측정 비교] fetchRoad15212Recent과 같은 API를 임의의 과거 시각(centerMs) 기준
   ±2분 창으로 조회한다 — "최근"이 아니라 "측정 시각에 가장 가까운 1분 자료 한 줄"이 필요한
   경우(현장 측정값과의 비교)에 쓴다. */
async function fetchRoad15212AtTime(apiHubKey, centerMs, icing) {
  const pad2 = n => String(n).padStart(2, '0');
  const fmt = ms => {
    const p = icing.icingKstDateParts(ms);
    return `${p.y}${pad2(p.mo + 1)}${pad2(p.d)}${pad2(p.h)}${pad2(p.mi)}`;
  };
  const tm1 = fmt(centerMs - 2 * 60000);
  const tm2 = fmt(centerMs + 2 * 60000);
  const url = `https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php?mode=1&var=${ROAD15212_STN_ID}&tm1=${tm1}&tm2=${tm2}&help=2&disp=1&authKey=${apiHubKey}`;
  const r = await fetchRef(url);
  const text = await r.text();
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (!lines.length) return null;
  let best = null, bestDiffMs = Infinity;
  for (const line of lines) {
    const cols = line.split(',').map(s => s.trim());
    const m = String(cols[0]).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (!m) continue;
    const ms = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    const diff = Math.abs(ms - centerMs);
    if (diff < bestDiffMs) { bestDiffMs = diff; best = cols; }
  }
  if (!best) return null;
  return {
    obs_time: best[0],
    sfs_raw: Number(best[8]),
    tr1_raw: road15212ValueOrNull(Number(best[9])),
    ta_raw: road15212ValueOrNull(Number(best[14])),
  };
}

/* ZIP 파일 최소 파서(의존성 없음) — road_file_down.php가 주는 zip에서 이름이 suffix로
   끝나는 항목 하나만 꺼낸다(method 0=저장, 8=deflate만 지원 — KMA 산출물은 둘 중 하나). */
function unzipFindEntryBySuffix(buf, suffix) {
  const EOCD_SIG = 0x06054b50;
  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 22 - 65557);
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) throw new Error('zip EOCD not found');
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let offset = cdOffset;
  for (let i = 0; i < cdCount; i += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip central-dir entry invalid');
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    if (name.endsWith(suffix)) {
      if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) throw new Error('zip local header invalid');
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const raw = buf.slice(dataStart, dataStart + compSize);
      return { name, data: method === 0 ? raw : zlib.inflateRawSync(raw) };
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/* road_file_down.php(도로 살얼음, roadNum=010) — 공항 최근접 링크의 B_ICE만 뽑는다.
   파일은 10분 단위로 생성되며 생성 지연이 있어(조사 때 직전 수 분은 "file not exist"),
   여유를 두어 20분 전 10분 단위 시각으로 요청한다. */
async function fetchRoadIceLevel(apiHubKey) {
  const pad2 = n => String(n).padStart(2, '0');
  const roundedMs = Math.floor((Date.now() - 20 * 60000) / 600000) * 600000;
  const d = new Date(roundedMs);
  const tm = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}`;
  const url = `https://apihub.kma.go.kr/api/typ04/url/road_file_down.php?authKey=${apiHubKey}&roadNum=${ROAD_ICE_ROAD_NUM}&tm=${tm}`;
  const r = await fetchRef(url);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.slice(0, 1).toString() === '#') {
    // "# file not exist (...)" 같은 텍스트 응답(zip 아님)
    return { ok: false, error: `file_not_exist(tm=${tm})` };
  }
  const entry = unzipFindEntryBySuffix(buf, `LINK_FRG_${tm}.csv`);
  if (!entry) return { ok: false, error: 'entry_not_found' };
  const lines = entry.data.toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, error: 'empty_csv' };
  const header = lines[0].split(',');
  const idxLink = header.indexOf('LINK_ID');
  const idxIce = header.indexOf('B_ICE');
  if (idxLink === -1 || idxIce === -1) return { ok: false, error: 'header_mismatch' };
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',');
    if (cols[idxLink] === ROAD_ICE_LINK_ID) {
      return { ok: true, b_ice: Number(cols[idxIce]), obs_time_utc: tm };
    }
  }
  return { ok: false, error: 'link_not_found' };
}

function loadRoadIceState() {
  try { return JSON.parse(fs.readFileSync(ROAD_ICE_STATE_PATH, 'utf8')); } catch (e) { return {}; }
}
function saveRoadIceState(state) {
  fs.mkdirSync(path.dirname(ROAD_ICE_STATE_PATH), { recursive: true });
  fs.writeFileSync(ROAD_ICE_STATE_PATH, JSON.stringify(state), 'utf8');
}

function loadRoad15212Daily() {
  try { return JSON.parse(fs.readFileSync(ROAD15212_DAILY_PATH, 'utf8')); } catch (e) { return {}; }
}
function saveRoad15212Daily(daily) {
  const keys = Object.keys(daily).sort();
  const trimmed = {};
  keys.slice(-ROAD15212_DAILY_KEEP_DAYS).forEach(k => { trimmed[k] = daily[k]; });
  fs.mkdirSync(path.dirname(ROAD15212_DAILY_PATH), { recursive: true });
  fs.writeFileSync(ROAD15212_DAILY_PATH, JSON.stringify(trimmed, null, 1), 'utf8');
}

const ROAD15212_MORNING_WINDOW_END_H = 9; // 09시 이후 첫 실행에서 00:00~08:59 전체를 한 번에 재조회

/* road_stn_obs.php(mode=1, var=15212)로 그날 00:00~08:59(KST) 1분 자료 전체를 한 번만
   조회한다(09시 이후 첫 실행에서만 — 하루 1회, 실행 시점 샘플을 이어 붙이는 방식이 아니라
   실제 00~08시 전체 분량을 직접 받아 최저·SFS를 계산한다). */
async function fetchRoad15212MorningWindow(apiHubKey, dateKeyMs, icing) {
  const pad2 = n => String(n).padStart(2, '0');
  const p0 = icing.icingKstDateParts(dateKeyMs);
  const tm1 = `${p0.y}${pad2(p0.mo + 1)}${pad2(p0.d)}0000`;
  const tm2 = `${p0.y}${pad2(p0.mo + 1)}${pad2(p0.d)}0859`;
  const url = `https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php?mode=1&var=${ROAD15212_STN_ID}&tm1=${tm1}&tm2=${tm2}&help=2&disp=1&authKey=${apiHubKey}`;
  const r = await fetchRef(url);
  const text = await r.text();
  return text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}

/* fetchRoad15212MorningWindow가 돌려준 1분 행 전체에서 노면 최저·시각, SFS 중 "나쁜 쪽"
   (03/04/13/15) 코드가 한 번이라도 있었는지를 계산한다 — 실행 시점 샘플이 아니라 00~08시
   전체 분량을 직접 집계하므로, 실행 간격(30분)이 놓친 시간도 전부 반영된다. */
function summarizeRoad15212Morning(lines) {
  let minTr1 = null, minTime = null, adverse = false, rows = 0;
  lines.forEach(line => {
    const parts = line.split(',').map(s => s.trim());
    if (parts.length < 15) return;
    rows += 1;
    const tr1 = road15212ValueOrNull(Number(parts[9]));
    const sfsRaw = Number(parts[8]);
    const sfs = (sfsRaw === null || Number.isNaN(sfsRaw) || sfsRaw < 0) ? null : sfsRaw;
    if (tr1 !== null && (minTr1 === null || tr1 < minTr1)) { minTr1 = tr1; minTime = parts[0]; }
    if (sfs !== null && ROAD15212_ADVERSE_SFS.includes(sfs)) adverse = true;
  });
  return { morning_min_tr1: minTr1, morning_min_time: minTime, morning_adverse_sfs: adverse, complete: true, rows };
}

/* 09시 이후 첫 실행인지 확인하고(그날 daily 칸에 complete:true가 없으면), 없으면 전체
   재조회 한 번으로 그날 칸을 채운다. 이미 완료된 날이면 아무것도 하지 않는다(하루 1회). */
async function maybeFetchRoad15212MorningSummary(apiHubKey, icing, nowMs) {
  const p = icing.icingKstDateParts(nowMs);
  if (p.h < ROAD15212_MORNING_WINDOW_END_H) return;
  const pad2 = n => String(n).padStart(2, '0');
  const dateKey = `${p.y}-${pad2(p.mo + 1)}-${pad2(p.d)}`;
  const daily = loadRoad15212Daily();
  if (daily[dateKey] && daily[dateKey].complete) return;
  const dateMs = icing.icingKstMs(p.y, p.mo, p.d, 0, 0);
  const lines = await fetchRoad15212MorningWindow(apiHubKey, dateMs, icing);
  daily[dateKey] = summarizeRoad15212Morning(lines);
  saveRoad15212Daily(daily);
}

/* 전체 묶음 — main()이 호출. 실패해도(네트워크·zip 파싱 등) 절대 던지지 않고 캐시·상태
   파일에 "이번 실행은 실패"만 남긴다(판정은 그대로 진행, 호출부에서 try/catch로도 한 번 더
   감싸지만 이 함수 자체도 안전하게 짠다). */
async function collectRoad15212Shadow(icing, nowMs) {
  const apiHubKey = cleanSecret(process.env.KMA_APIHUB_KEY);
  if (!apiHubKey) return { tr1_result: null, ice_result: null };

  let tr1Result = null;
  try {
    const fetched = await fetchRoad15212Recent(apiHubKey, nowMs, icing);
    const cache = loadRoad15212Cache();
    if (!fetched.ok) {
      tr1Result = { tr1: null, sfs: null, ta: null, obs_time: null, error: fetched.error };
    } else {
      const tr1 = road15212ValueOrNull(fetched.tr1_raw);
      const ta = road15212ValueOrNull(fetched.ta_raw);
      const sfsRaw = fetched.sfs_raw;
      const sfs = (sfsRaw === null || sfsRaw === undefined || Number.isNaN(sfsRaw) || sfsRaw < 0) ? null : sfsRaw;
      cache[String(nowMs)] = { tr1_raw: fetched.tr1_raw, ta_raw: fetched.ta_raw, obs_time: fetched.obs_time };
      let finalTr1 = tr1;
      let stale = false;
      if (tr1 !== null) {
        const streak = detectRoad15212StaleStreak(cache, nowMs, tr1);
        if (streak.stale) { finalTr1 = null; stale = true; }
      }
      tr1Result = { tr1: finalTr1, sfs, ta, obs_time: fetched.obs_time, error: null, stale };
      saveRoad15212Cache(cache, nowMs);
    }
  } catch (e) {
    tr1Result = { tr1: null, sfs: null, ta: null, obs_time: null, error: String(e && e.message ? e.message : e) };
  }

  try {
    await maybeFetchRoad15212MorningSummary(apiHubKey, icing, nowMs);
  } catch (e) {
    console.log(`덕천종점(15212) 00~08시 요약 재조회 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  let iceResult = null;
  try {
    const state = loadRoadIceState();
    const lastFetchMs = state.last_fetch_ms || 0;
    if (nowMs - lastFetchMs >= ROAD_ICE_FETCH_INTERVAL_MS) {
      const fetched = await fetchRoadIceLevel(apiHubKey);
      if (fetched.ok) {
        state.b_ice = fetched.b_ice;
        state.obs_time_utc = fetched.obs_time_utc;
        state.error = null;
      } else {
        state.error = fetched.error;
      }
      state.last_fetch_ms = nowMs;
      saveRoadIceState(state);
    }
    iceResult = loadRoadIceState();
  } catch (e) {
    iceResult = { b_ice: null, obs_time_utc: null, error: String(e && e.message ? e.message : e) };
  }

  return { tr1_result: tr1Result, ice_result: iceResult };
}

/* ===================== [노면온도 측정 입력·비교] — 현장 측정값(icing.html "노면온도 입력")을
   덕천(15212) 노면온도·북부산(296) 지면온도/기온·공항 METAR 기온/이슬점과 맞대어 기록한다.
   판정·알림과 전혀 무관(검증용 참고자료). Apps Script(kind=surface_temp)에서 저장된 레코드를
   읽어와 아직 처리하지 않은 건만(source_at으로 중복 판별) data/surface-temp/<동절기>.json에
   추가한다 — 이미 처리한 건은 재조회하지 않는다(한 번 시도하면 결과가 일부 null이어도 다시
   시도하지 않음, 다른 저우선 참고자료와 같은 최선노력 원칙). */
const SURFACE_TEMP_DIR = path.join(ROOT, 'data', 'surface-temp');
/* 시험 전송 등 실제 측정이 아닌 건을 영구 제외하는 목록 — 시트에 그 행이 남아 있어도
   (삭제가 반영 안 됐거나 실수로 안 지워진 경우) 다시 수집되지 않게 한다. 중복판별(dedupe)이
   data/surface-temp/<season>.json에 "이미 들어있는 기록" 기준이라, 거기서만 지우면 시트에
   남은 같은 건이 다음 판정 때 다시 들어온다 — 그 구멍을 막는 별도 차단 목록. */
const SURFACE_TEMP_EXCLUDE_FILE = path.join(ROOT, 'data', 'surface-temp-excluded.json');

function surfaceTempFilePath(targetIso) {
  return path.join(SURFACE_TEMP_DIR, `${winterSeasonLabel(targetIso)}.json`);
}

function loadSurfaceTempFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; }
}

function saveSurfaceTempFile(file, arr) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(arr, null, 1), 'utf8');
}

function loadSurfaceTempExcludeSet() {
  let arr;
  try { arr = JSON.parse(fs.readFileSync(SURFACE_TEMP_EXCLUDE_FILE, 'utf8')); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) return new Set();
  return new Set(arr.map(x => surfaceTempDedupeKey(x.source_at, x)));
}

async function fetchSurfaceTempRecords() {
  const resp = await kakaoFetchWithTimeout(`${CHECKIN_URL}?kind=surface_temp`, { redirect: 'follow', cache: 'no-store' }, 8000);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json();
  if (!json.ok) throw new Error(json.error || '조회 실패');
  return json.records || [];
}

/* "yyyy-MM-dd HH:mm"(우리가 저장할 때 쓰는 형식)을 우선 시도하고, 실패하면 일반 Date 파싱으로
   대체한다(Apps Script 시트 셀 타입에 따라 Date.toString()으로 돌아올 수도 있어 — 기존 점검
   기록의 ciParseRecordDate와 같은 이유의 방어적 처리). */
function parseSurfaceTempMeasuredAtMs(s, icing) {
  const direct = parseKstDisplayMs(s, icing);
  if (direct !== null) return direct;
  const dt = new Date(String(s || ''));
  if (isNaN(dt.getTime())) return null;
  const p = icing.icingKstDateParts(dt.getTime() + 9 * 3600000);
  return icing.icingKstMs(p.y, p.mo, p.d, p.h, p.mi);
}

/* at(저장 시각) 하나만으로는 같은 분에 두 묶음(이동지역/보도동선)을 연달아 저장한 경우를
   구분하지 못할 수 있어(저장 시각 해상도 문제), bundle·measured_at·t1·t2까지 합쳐 식별한다. */
function surfaceTempDedupeKey(sourceAt, rec) {
  return JSON.stringify([
    sourceAt,
    (rec && rec.bundle) || null,
    (rec && rec.measured_at) || null,
    (rec && rec.t1 === undefined) ? null : (rec && rec.t1),
    (rec && rec.t2 === undefined) ? null : (rec && rec.t2),
  ]);
}

function collectSurfaceTempMatches(icing, nowMs, overrides) {
  const o = overrides || {};
  const fetchRecords = o.fetchRecords || fetchSurfaceTempRecords;
  const apiHubKey = o.apiHubKey !== undefined ? o.apiHubKey : cleanSecret(process.env.KMA_APIHUB_KEY);
  return (async () => {
    if (!apiHubKey) { console.log('노면온도 측정 비교: KMA_APIHUB_KEY 없음 — 건너뜀'); return; }
    let raw;
    try {
      raw = await fetchRecords();
    } catch (e) {
      console.log(`노면온도 측정 비교: 기록 조회 실패(${e && e.message ? e.message : e})`);
      return;
    }
    if (!Array.isArray(raw) || !raw.length) return;

    const excludeSet = loadSurfaceTempExcludeSet();
    const byFile = new Map(); // filePath -> { arr, seen:Set }
    let added = 0;
    for (const rec of raw) {
      const sourceAt = String((rec && rec.at) || '');
      if (!sourceAt) continue;
      const measuredMs = parseSurfaceTempMeasuredAtMs(rec && rec.measured_at, icing);
      if (measuredMs === null) continue;
      // 같은 분(at)에 두 묶음(이동지역/보도동선)을 연달아 저장하면 at만으로는 하나로
      // 뭉개질 수 있어 — bundle·measured_at·t1·t2까지 합쳐 서로 다른 저장을 구분한다.
      const dedupeKey = surfaceTempDedupeKey(sourceAt, rec);
      if (excludeSet.has(dedupeKey)) continue; // 시험 전송 등 영구 제외 목록(시트에 남아 있어도 무시)
      const file = surfaceTempFilePath(icing.icingFmtDateTime(measuredMs).slice(0, 10));
      let bucket = byFile.get(file);
      if (!bucket) {
        const arr = loadSurfaceTempFile(file);
        bucket = { arr, seen: new Set(arr.map(x => surfaceTempDedupeKey(x.source_at, x))) };
        byFile.set(file, bucket);
      }
      if (bucket.seen.has(dedupeKey)) continue; // 이미 처리한 건 — 재조회 안 함

      const road = await (async () => {
        try {
          const f = await fetchRoad15212AtTime(apiHubKey, measuredMs, icing);
          if (!f) return null;
          return { tr1: f.tr1_raw, ta: f.ta_raw, sfs: f.sfs_raw, obs_time: f.obs_time };
        } catch (e) {
          console.log(`노면온도 측정 비교: 덕천(15212) 조회 실패(${e && e.message ? e.message : e})`);
          return null;
        }
      })();

      const buk = await (async () => {
        try {
          const g = await fetchBukbusanGround(apiHubKey, measuredMs, icing);
          return { TS: g.TS, TA: g.TA, obs_time: g.obs_time };
        } catch (e) {
          console.log(`노면온도 측정 비교: 북부산(296) 조회 실패(${e && e.message ? e.message : e})`);
          return null;
        }
      })();

      const metar = (() => {
        const H = 3600000;
        const hourMs = Math.floor(measuredMs / H) * H;
        const obs = loadLiveObs();
        const entry = obs[String(hourMs)];
        if (!entry || !entry.metar) return null;
        return { T: entry.metar.T, Td: entry.metar.Td, obs_time_utc: entry.metar.obs_time_utc || null };
      })();

      bucket.arr.push({
        source_at: sourceAt,
        measured_at: rec.measured_at || null,
        bundle: rec.bundle || null,
        mat1: rec.mat1 || null, t1: (rec.t1 === undefined ? null : rec.t1),
        mat2: rec.mat2 || null, t2: (rec.t2 === undefined ? null : rec.t2),
        state: rec.state || null,
        road15212: road,
        bukbusan: buk,
        metar,
        processed_at: icing.icingFmtDateTime(nowMs),
      });
      bucket.seen.add(dedupeKey);
      added += 1;
    }
    for (const [file, bucket] of byFile) {
      saveSurfaceTempFile(file, bucket.arr);
    }
    if (added) console.log(`노면온도 측정 비교: 신규 ${added}건 기록`);
  })();
}


function appendIcingLog(res, isManual, alertKind, sent, nowDisplay, grid9576, shadowMetar, icing, sendDetail, weatherRetry, snowHit, isSupplementary, resolveBasis) {
  const file = path.join(LOG_DIR, `${winterSeasonLabel(res.target)}.json`);
  fs.mkdirSync(LOG_DIR, { recursive: true });
  let log = [];
  try { log = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log = []; }
  if (icing) {
    try { backfillActualGroundTemp(log, icing); } catch (e) { /* 치명적이지 않음 */ }
  }
  const liveObs = liveObsForDisplay(nowDisplay);
  log.push({
    executed_at: nowDisplay,
    is_manual: isManual,
    // [늦은 해소 알림 보완 2차, 2026-12-28] 이번 실행의 "본 판정 대상"이 아닌 다른 날짜에
    // 곁다리로 남기는 기록(오늘 치 늦은 해소 등)인지 표시 — alreadyRanThisHour·
    // findLatestSuccessInWindow가 이 값을 보고 제외한다(중복 실행 판단에 영향 없게).
    // hit_summary는 이 entries의 level이 항상 0이라 애초에 level>=2 집계에 걸리지 않는다.
    is_supplementary: !!isSupplementary,
    target: res.target,
    level: res.level, level_name: res.level_name,
    types: res.types, downgrade_types: res.downgrade_types,
    caution_reason: cautionReasonTag(res),
    forecast_base: res.base,
    // [10분 간격 전환, ②] 이번 판정이 실제로 쓴 단기예보 발표시각 — hasNewerForecastPublished가
    // "그 뒤 새 발표가 나왔는지" 비교하는 기준(forecast_base는 "⚠12/17 20:00 발표" 같은 표시용
    // 문자열이라 기계적으로 비교하기 어려워 구조화된 값을 따로 둔다).
    forecast_base_date: res.forecast_base_date || null,
    forecast_base_time: res.forecast_base_time || null,
    morning_min_temp: res.morning_min_temp,
    night_min_temp: res.night_min_temp,
    last_rain_time: res.last_rain_time, last_rain_ms: res.last_rain_ms,
    // [기상청 예보 활용 확대] 강수확률(POP) 참고 기록 — 판정에는 반영 안 됨
    forecast_pop_max: computeCorePeriodMaxPop(res, icing),
    freeze_start_time: res.freeze_start_time, freeze_start_ms: res.freeze_start_ms,
    precip_start_time: res.precip_start_time, precip_start_ms: res.precip_start_ms,
    freeze_avg_wind: res.freeze_avg_wind,
    alert_kind: alertKind, // 'initial' | 'escalate' | 'cleanup' | 're_escalate' | 'suppressed_after_morning' | null(발송 없음)
    sent, // 친구·나에게 어느 한쪽이라도 성공하면 true(둘 다 독립 시도 — 아래 me_sent/friends_sent 참고)
    me_sent: sendDetail ? sendDetail.meSent : null, // true/false/null(발송 시도 자체가 없었음)
    friends_sent: sendDetail ? sendDetail.friendsSent : null, // {total, successCount, failCount} | null
    // 검증용 참고자료(판정에는 전혀 안 쓰임) — 그 시각 공항 실측 기온, 북부산 지면온도
    live_metar_t: liveObs && liveObs.metar ? liveObs.metar.T : null,
    live_ground_ts: liveObs && liveObs.ground ? liveObs.ground.TS : null,
    // 2시간 전까지 넓혀 채운 값일 수 있어, 실제 관측 시각을 같이 남긴다(ground.obs_time을 그대로)
    live_ground_obs_time: liveObs && liveObs.ground ? liveObs.ground.obs_time : null,
    // [2026-12-23 추가, 그림자] 이번 실행의 공항 METAR에 어는비(FZRA/FZDZ) 코드가 찍혔는지만
    // 기록한다 — 판정(level/types)·알림 어디에도 전혀 반영하지 않는 순수 참고 기록(사후 분석용).
    metar_freezing_rain: detectMetarFreezingRain(liveObs).flag,
    metar_freezing_rain_obs_time_utc: detectMetarFreezingRain(liveObs).obsTimeUtc,
    // [시험] 공항이 속한 격자(95,76)로 나란히 돌려본 판정 — 판정·발송에는 전혀 안 쓰인다(참고 기록용)
    grid9576: grid9576 || null,
    // [시험] 지나간 시간을 공항 METAR 기준으로 바꿔 나란히 돌려본 판정 — 판정·발송에는 전혀 안 쓰인다(참고 기록용)
    shadow_metar: shadowMetar || null,
    // [AI 노면온도 보정] 스위치(AI_RULE_ENABLED) 꺼짐이면 ai_applied는 항상 false이고 level에도
    // 전혀 반영되지 않는다(그림자 운영 기록). ai_actual_ground_temp_min은 다음날 backfillActualGroundTemp()가 채운다.
    ai_model_version_v1: res.ai ? res.ai.model_version_v1 : null,
    ai_model_version_v2: res.ai ? res.ai.model_version_v2 : null,
    ai_theta: res.ai ? res.ai.theta : null,
    ai_k_hours: res.ai ? res.ai.k_hours : null,
    ai_available: res.ai ? res.ai.available : false,
    ai_applied: res.ai ? res.ai.applied : false,
    ai_corrected_types: res.ai ? res.ai.corrected_types : [],
    ai_min_pred_temp: res.ai ? res.ai.min_pred_temp : null,
    ai_min_pred_time: res.ai ? res.ai.min_pred_time : null,
    ai_actual_ground_temp_min: null,
    ai_recent_ground_ts_source: res.ai ? res.ai.recent_ground_ts_source : 'none',
    ai_recent_ground_ts_value: res.ai ? res.ai.recent_ground_ts_value : null,
    ai_recent_ground_ts_age_hours: res.ai ? res.ai.recent_ground_ts_age_hours : null,
    // [그림자] 초단기예보 0~6시간 덮어쓰기(ULTRA_SRT_FCST_SHADOW_ENABLED) — 꺼져 있으면
    // res.ultra_shadow.available은 항상 false. 켜져도 판정(level/types)에는 전혀 반영되지
    // 않는 참고 기록 전용(icing.js 주석 참고). differs는 실제 판정과 그림자 판정이 달라졌는지.
    ultra_shadow_available: res.ultra_shadow ? res.ultra_shadow.available : false,
    ultra_shadow_level: res.ultra_shadow && res.ultra_shadow.available ? res.ultra_shadow.level : null,
    ultra_shadow_level_name: res.ultra_shadow && res.ultra_shadow.available ? res.ultra_shadow.level_name : null,
    ultra_shadow_types: res.ultra_shadow && res.ultra_shadow.available ? res.ultra_shadow.types : [],
    ultra_shadow_differs: res.ultra_shadow && res.ultra_shadow.available ? res.ultra_shadow.differs : false,
    ultra_shadow_pty_overrides: res.ultra_shadow && res.ultra_shadow.available ? res.ultra_shadow.pty_overrides : [],
    // [그림자] 지난 시간 METAR 실측 대체 판정(METAR_PAST_HOURS_SHADOW_ENABLED, 2026-12-21,
    // 기본 켜짐) — 역시 판정(level/types)에는 전혀 반영되지 않는 참고 기록 전용.
    metar_shadow_available: res.metar_shadow ? res.metar_shadow.available : false,
    metar_shadow_level: res.metar_shadow && res.metar_shadow.available ? res.metar_shadow.level : null,
    metar_shadow_level_name: res.metar_shadow && res.metar_shadow.available ? res.metar_shadow.level_name : null,
    metar_shadow_types: res.metar_shadow && res.metar_shadow.available ? res.metar_shadow.types : [],
    metar_shadow_differs: res.metar_shadow && res.metar_shadow.available ? res.metar_shadow.differs : false,
    metar_shadow_hours_overridden: res.metar_shadow && res.metar_shadow.available ? res.metar_shadow.hours_overridden : 0,
    // [강설 재알림] daytime_snow 알림의 근거가 된 강설 구간 시작·종료 시각 — 다음 번 같은
    // 대상일에 또 강설이 감지됐을 때 "앞 구간이 끝난 지 3시간 이상 지났는지"를 가리는 데 쓴다
    // (lastDaytimeSnowWindowEndMs). alert_kind가 daytime_snow가 아니어도(snowHit만 true인
    // 실행도) 기록해 두면 분석에 쓸 수 있어 조건 없이 남긴다.
    snow_window_start: snowHit && snowHit.trigger ? snowHit.startTime : null,
    snow_window_end: snowHit && snowHit.trigger ? snowHit.endTime : null,
    // 기상청 재조회 횟수·최종 성공 여부 — weather_retry_count는 1차 조회가 처음부터 정상이면 0,
    // weather_retry_recovered는 재조회를 한 번이라도 했을 때만 true/false(안 했으면 null)
    weather_retry_count: weatherRetry ? weatherRetry.attempts : 0,
    weather_retry_recovered: weatherRetry ? weatherRetry.recovered : null,
    // 시도별 실패 상세(API 이름·오류 종류·몇 번째 시도) — 재조회가 한 번도 없었으면 빈 배열.
    // 키·토큰·URL은 담지 않는다(weatherErrorKind는 timeout/network/http/code 등 분류값만 담음).
    weather_retry_details: (weatherRetry && weatherRetry.details) || [],
    // [2026-12-23 추가, 그림자] 덕천종점(15212, 남해선) 도로기상 — 판정·알림 전혀 미반영,
    // 사후 분석용 참고 기록. road15212Shadow()가 매 실행 직전에 캐시·일별 요약 파일을
    // 갱신해 두므로, 여기서는 그 결과만 읽는다(appendIcingLog 자체는 네트워크 호출 안 함).
    ...road15212LogFields(icing, res.target),
    // [해소 근거 기록, 2026-12-30] alertKind==='morning_resolved'일 때만 채워진다 — 'ground'면
    // 기존 지면(또는 실측 없을 때 예보 판정) 기준, 'road_air'면 지면은 아직 영하였지만 공항
    // 기온·덕천 노면온도로 대신 해소 판단한 경우. 그 외 알림은 전부 null.
    resolve_basis: resolveBasis ? resolveBasis.basis : null,
    resolve_basis_ground: resolveBasis ? resolveBasis.ground : null,
    resolve_basis_road_tr1: resolveBasis ? resolveBasis.road_tr1 : null,
    resolve_basis_airport_t: resolveBasis ? resolveBasis.airport_t : null,
  });
  fs.writeFileSync(file, JSON.stringify(log, null, 1), 'utf8');
}

/* appendIcingLog 전용 — road15212 캐시의 가장 최근 항목과 그날(res.target 날짜)의
   00~08시 요약, 도로 살얼음(B_ICE) 마지막 상태를 읽어 로그 필드로 변환한다. */
function road15212LogFields(icing, targetIso) {
  const cache = loadRoad15212Cache();
  const keys = Object.keys(cache).map(Number).sort((a, b) => b - a);
  let latest = null;
  if (keys.length) {
    const k = keys[0];
    const entry = cache[String(k)];
    const tr1 = road15212ValueOrNull(entry.tr1_raw);
    const ta = road15212ValueOrNull(entry.ta_raw);
    const streak = tr1 !== null ? detectRoad15212StaleStreak(cache, k, tr1) : { stale: false };
    latest = {
      tr1: streak.stale ? null : tr1,
      ta,
      obs_time: entry.obs_time || null,
    };
  }
  const m = String(targetIso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const dateKey = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  const daily = dateKey ? (loadRoad15212Daily()[dateKey] || null) : null;
  const iceState = loadRoadIceState();
  return {
    road15212_tr1: latest ? latest.tr1 : null,
    road15212_ta: latest ? latest.ta : null,
    road15212_obs_time: latest ? latest.obs_time : null,
    road15212_sfs: (() => {
      if (!keys.length) return null;
      const entry = cache[String(keys[0])];
      const sfsRaw = entry.sfs_raw;
      return (sfsRaw === null || sfsRaw === undefined || Number.isNaN(sfsRaw) || sfsRaw < 0) ? null : sfsRaw;
    })(),
    road15212_morning_min_tr1: daily ? daily.morning_min_tr1 : null,
    road15212_morning_min_time: daily ? daily.morning_min_time : null,
    road15212_morning_adverse_sfs: daily ? !!daily.morning_adverse_sfs : false,
    road_ice_level: (iceState && iceState.b_ice !== undefined) ? iceState.b_ice : null,
    road_ice_obs_time_utc: (iceState && iceState.obs_time_utc) || null,
  };
}

/* 기상청 조회 실패(또는 목업·캐시된 옛 예보로만 응답되어 신뢰할 수 없는 경우) — 판정값 없이 기록만 남긴다.
   target을 모르는 경우(icingRunJudge가 아예 예외를 던진 경우)도 있어 target을 별도로 받는다. */
function appendFetchFailureLog(targetIso, reason, nowDisplay, halfHourGranularity) {
  const file = path.join(LOG_DIR, `${winterSeasonLabel(targetIso)}.json`);
  fs.mkdirSync(LOG_DIR, { recursive: true });
  let log = [];
  try { log = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log = []; }
  // [10분 간격 전환, 2026-12-22] 같은 구간(halfHourGranularity=true면 30분, 아니면 1시간) 안에서
  // 실패가 반복되면(①에 따라 다음 10분 신호가 자동 재시도) 매번 새 항목을 추가하지 않고 마지막
  // 항목을 갱신한다 — 안 그러면 장애가 길어질 때 기록이 최대 3배로 불어나고,
  // countConsecutiveWeatherFailures(연속 실패 4회=2시간 가정)도 훨씬 빨리 임계값에 도달해
  // 이상 알림이 너무 일찍(10분 간격이면 최악 40분 만에) 나간다 — 이 병합으로 "기록 1건=구간
  // 1개"가 유지되어 기존 임계값(4회=2시간) 그대로 쓸 수 있다.
  const last = log[log.length - 1];
  if (last && !last.is_manual && last.level_name === '조회 실패'
    && windowKeyOf(last.executed_at, halfHourGranularity) === windowKeyOf(nowDisplay, halfHourGranularity)) {
    last.executed_at = nowDisplay;
    last.reason = reason;
    last.retry_count_this_window = (last.retry_count_this_window || 1) + 1;
  } else {
    log.push({
      executed_at: nowDisplay, is_manual: false, target: targetIso,
      level: null, level_name: '조회 실패', reason,
      sent: false, alert_kind: null,
      retry_count_this_window: 1,
    });
  }
  fs.writeFileSync(file, JSON.stringify(log, null, 1), 'utf8');
}

/* 판정에 필요한 핵심 구간(대상일 전날 12시~당일 09시, 21시간)에서 빠진 시간 수 —
   초단기실황 일부만 실패해도 이 구간이 너무 비면 신뢰할 수 없는 판정이 된다 */
function countCriticalMissingHours(icing, res) {
  const [ty, tm, td] = res.target.split('-').map(Number);
  const d0 = icing.icingKstMs(ty, tm - 1, td, 0, 0);
  const H = 3600000;
  const present = new Set((res.hours || []).map(h => {
    const m = h.dt.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    return m ? icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
  }));
  let missing = 0;
  for (let ms = d0 - 12 * H; ms < d0 + 9 * H; ms += H) {
    if (!present.has(ms)) missing++;
  }
  return missing;
}

/* ===================== 8. 카카오 토큰 갱신 + 시크릿 반영 =====================
   공개 로그 — 토큰 값은 마스킹해도 절대 출력하지 않는다. 성공/실패와
   로테이션 발생 여부만 남긴다. */
async function refreshKakaoToken(restKey, clientSecret, refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: restKey,
    refresh_token: refreshToken,
    client_secret: clientSecret,
  });
  const resp = await kakaoFetchWithTimeout('https://kauth.kakao.com/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const code = json.error_code || String(resp.status);
    const hint = KAKAO_ERROR_HINT[code] ? ` — ${KAKAO_ERROR_HINT[code]}` : '';
    const err = new Error(`카카오 토큰 갱신 실패 (${code})${hint}`);
    err.kind = resp.status >= 500 ? 'network' : 'client';
    throw err;
  }
  console.log('access_token 갱신: 완료');
  if (json.refresh_token) {
    updateGithubSecret('KAKAO_REFRESH_TOKEN', json.refresh_token);
  }
  return json.access_token;
}

function updateGithubSecret(name, value) {
  const ghPat = process.env.GH_PAT;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!ghPat || !repo) {
    console.log(`${name} 로테이션: 반영 안 됨(GH_PAT 미설정)`);
    return;
  }
  try {
    execFileSync('gh', ['secret', 'set', name, '--repo', repo, '--body-file', '-'], {
      input: value,
      env: Object.assign({}, process.env, { GH_TOKEN: ghPat }),
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    console.log(`${name} 로테이션: 반영 완료`);
  } catch (e) {
    console.log(`${name} 로테이션: 반영 실패(이번 실행 자체는 계속 진행됨)`);
  }
}

/* [기상청 조회 실패 시 새 실행 자동 요청, 2026-12-29] 같은 실행 안의 재조회(30초 1회)까지
   실패하면, 자동 실행(수동 제외)에 한해 워크플로가 스스로 새 실행을 workflow_dispatch로
   1회 요청해 "다음 10분 신호를 기다리는 대신" 곧바로 재시도 기회를 만든다. 연속 자동 요청은
   AUTO_RETRY_MAX_DEPTH(2)회로 막아 무한 반복을 방지하고, 그 이후는 기존 10분 간격 자동
   신호(Apps Script)에 맡긴다 — 이번 실행이 몇 번째 자동 재요청으로 시작됐는지는
   workflow_dispatch 입력 auto_retry_depth(ICING_AUTO_RETRY_DEPTH 환경변수)로 전달받는다.
   판단 자체(shouldRequestAutoRetryRun)는 순수 함수로 분리해 테스트가 실제 gh CLI 호출 없이
   검증할 수 있게 한다. */
const AUTO_RETRY_MAX_DEPTH = 2;

function shouldRequestAutoRetryRun(isManual, autoRetryDepth) {
  if (isManual) return { request: false, reason: '수동 실행' };
  if (!(autoRetryDepth < AUTO_RETRY_MAX_DEPTH)) {
    return { request: false, reason: `연속 자동 요청 한도(${AUTO_RETRY_MAX_DEPTH}회) 도달 — 이후는 기존 10분 신호에 맡김` };
  }
  return { request: true, nextDepth: autoRetryDepth + 1 };
}

function requestAutoRetryRun(isManual, autoRetryDepth, reasonLabel) {
  // [2026-12-30 수정] GH_PAT(개인 토큰) 대신 워크플로 기본 GITHUB_TOKEN을 쓴다 — GitHub는
  // GITHUB_TOKEN으로 발생한 이벤트는 재귀적 워크플로 실행을 막지만 workflow_dispatch는
  // 예외로 명시돼 있어(공식 문서) actions: write 권한만 있으면 같은 워크플로의 새 실행을
  // 정상적으로 요청할 수 있다 — 추가 PAT 없이 저장소 기본 토큰 권한(permissions.actions:
  // write, dist/.github/workflows/icing-notify.yml)만으로 충분하다.
  // 이 함수는 항상 main()의 기록 저장·이상 알림 발송 이후에만 호출되고(호출부 참고), 요청
  // 자체가 실패해도 예외를 던지지 않고 로그만 남긴 뒤 평소처럼 정상 종료한다 — 그 경우는
  // 기존 10분 자동 신호가 이어받는다.
  const decision = shouldRequestAutoRetryRun(isManual, autoRetryDepth);
  if (!decision.request) {
    console.log(`새 실행 자동 요청: 건너뜀(${decision.reason})`);
    return;
  }
  const ghToken = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!ghToken || !repo) {
    console.log('새 실행 자동 요청: 건너뜀(GITHUB_TOKEN 미설정)');
    return;
  }
  try {
    execFileSync('gh', [
      'workflow', 'run', 'icing-notify.yml',
      '--repo', repo, '--ref', 'main',
      '-f', 'source=cron',
      '-f', 'mode=judge',
      '-f', `auto_retry_depth=${decision.nextDepth}`,
    ], {
      env: Object.assign({}, process.env, { GH_TOKEN: ghToken }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    console.log(`새 실행 자동 요청: 성공(${reasonLabel}, 다음 깊이=${decision.nextDepth}/${AUTO_RETRY_MAX_DEPTH})`);
  } catch (e) {
    console.log(`새 실행 자동 요청: 실패(${reasonLabel}) — 기존 10분 신호가 이어받습니다`);
  }
}

/* ===================== 9. 카카오 "나에게 보내기" 전송 ===================== */
async function sendKakaoMemo(accessToken, text, buttonTitle, link) {
  const url = link || LINK;
  const template = {
    object_type: 'text',
    text,
    link: { web_url: url, mobile_web_url: url },
    button_title: buttonTitle || '결빙예측 페이지',
  };
  const resp = await kakaoFetchWithTimeout('https://kapi.kakao.com/v2/api/talk/memo/default/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
    },
    body: new URLSearchParams({ template_object: JSON.stringify(template) }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!(resp.ok && json.result_code === 0)) {
    const err = new Error(`카카오 메시지 전송 실패 (${json.error_code || resp.status})`);
    err.kind = resp.status >= 500 ? 'network' : 'client';
    throw err;
  }
  console.log('카카오 메시지 전송: 성공');
}

/* ===================== 9-0. 카카오톡 "친구에게 보내기" =====================
   출처: https://developers.kakao.com/docs/ko/kakaotalk-social/rest-api (친구 목록),
         https://developers.kakao.com/docs/ko/kakaotalk-message/rest-api (친구 메시지 발송) */
function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/* 발송 때마다 다시 조회 — friend_setup.py 메뉴 2로 새 사람이 동의하면 다음 실행부터 자동 포함된다.
   order/friend_order 등 추가 쿼리는 넣지 않는다(friend_setup.py에서 그 파라미터가 있으면
   elements가 비어 오는 현상을 확인해 limit=100만 쓰기로 정했다 — 그 교훈 그대로 적용). */
async function fetchFriendUuids(accessToken, excludeUuids) {
  const resp = await kakaoFetchWithTimeout('https://kapi.kakao.com/v1/api/talk/friends?limit=100', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(`친구 목록 조회 실패 (${json.code ?? resp.status})`);
    err.kind = resp.status >= 500 ? 'network' : 'client';
    throw err;
  }
  return (json.elements || [])
    .map(e => e.uuid)
    .filter(u => u && !excludeUuids.has(u));
}

/* 친구 전원에게 같은 메시지를 보낸다 — receiver_uuids는 최대 5명씩 나눠 보낸다(공식 제한).
   반환값은 집계(count)뿐이다 — 이름·uuid는 호출부를 포함해 어디에도 로그로 남기지 않는다. */
async function sendKakaoFriendMessage(accessToken, text, buttonTitle, excludeUuids, link) {
  const uuids = await fetchFriendUuids(accessToken, excludeUuids);
  const result = { total: uuids.length, successCount: 0, failCount: 0, failCodes: [] };
  if (!uuids.length) return result;

  const url = link || LINK;
  const template = {
    object_type: 'text',
    text,
    link: { web_url: url, mobile_web_url: url },
    button_title: buttonTitle || '결빙예측 페이지',
  };

  for (const group of chunkArray(uuids, 5)) {
    // eslint-disable-next-line no-await-in-loop
    const resp = await kakaoFetchWithTimeout('https://kapi.kakao.com/v1/api/talk/friends/message/default/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      },
      body: new URLSearchParams({
        receiver_uuids: JSON.stringify(group),
        template_object: JSON.stringify(template),
      }),
    });
    // eslint-disable-next-line no-await-in-loop
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      if (resp.status >= 500) {
        // 서버 쪽 문제로 보이는 실패 — 일부만 "그 사람 실패"로 넘기지 않고 전체를 던져
        // 호출부(withKakaoRetry)가 처음부터 다시 시도하게 한다(수신자 코드가 아니라 서버 문제).
        const err = new Error(`친구 메시지 전송 실패 (${json.code ?? resp.status})`);
        err.kind = 'network';
        throw err;
      }
      // 수신자 1명(또는 그 그룹) 전체가 4xx로 실패하는 경우 — failure_info 없이 코드만 온다
      result.failCount += group.length;
      result.failCodes.push(String(json.code ?? resp.status));
      continue;
    }
    result.successCount += (json.successful_receiver_uuids || []).length;
    (json.failure_info || []).forEach(fi => {
      result.failCount += (fi.receiver_uuids || []).length;
      result.failCodes.push(String(fi.code));
    });
  }
  return result;
}

/* ===================== 9-0-1. 시험발송(sample) — 실제 판정 대신 고정 예시를 그대로 발송 =====================
   data/icing-log·알림 상태(이미 알린 최고 단계 등)에는 절대 반영하지 않는다(그래서 main()에서
   이 분기는 appendIcingLog를 거치지 않고 바로 return한다). 수동 실행에서만 쓴다. */
const SAMPLE_FIXTURE_PATH = path.join(ROOT, 'tests', 'icing_fixtures.json');
const SAMPLE_BASE_DISPLAY = '11/26 17:00 발표'; // 예시 전용 표시 — 실제 조회 아님

function loadFixtureRes(icing, dateIso) {
  const fixtures = JSON.parse(fs.readFileSync(SAMPLE_FIXTURE_PATH, 'utf8'));
  const fx = fixtures[dateIso];
  if (!fx) throw new Error(`fixture 없음: ${dateIso}`);
  const [ty, tm, td] = fx.target.split('-').map(Number);
  const target = { y: ty, mo: tm - 1, d: td };
  const hours = fx.hours.map(h => {
    const m = h.dt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
    return Object.assign({}, h, { dt: icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) });
  });
  const res = icing.icingJudge(hours, target);
  res.base = SAMPLE_BASE_DISPLAY;
  res.is_real = true;
  return res;
}

/* "재판정_상향" 샘플 — 실제 fixture 두 개의 판정 결과를 그대로 재사용하되(숫자를 지어내지 않음),
   같은 대상일처럼 보이도록 escalate 쪽의 target만 prior에 맞춘다(예시 목적) */
function buildSampleReassessUp(icing) {
  const prior = loadFixtureRes(icing, '2026-02-11'); // 주의·증발냉각
  const res = loadFixtureRes(icing, '2025-01-06'); // 위험·결빙형
  res.target = prior.target;
  return { prior, res };
}

const SAMPLE_SPECS = {
  위험_비그친뒤: { kind: 'alert', dateIso: '2025-01-06' },
  위험_비눈: { kind: 'alert', dateIso: '2022-12-21' },
  주의_증발냉각: { kind: 'alert', dateIso: '2026-02-11' },
  주의_재결빙: { kind: 'alert', dateIso: '2025-02-13' },
  재판정_상향: { kind: 'reassess' },
};

/* 생성된 메시지 첫 줄 맨 앞에 시험 표시를 붙인다 — 제목도 줄여서 길어진 만큼 자리를 만든다
   ("[김해공항 노면결빙 예보]" -> "[노면결빙 예보]"). ■조치 줄은 건드리지 않는다. */
function prefixSampleTag(text) {
  const lines = text.split('\n');
  lines[0] = lines[0].replace('[김해공항 노면결빙 예보]', '[노면결빙 예보]');
  lines[0] = `[시험발송·실제 상황 아님]${lines[0]}`;
  return lines.join('\n');
}

async function runSampleSend(icing, sample, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, kstHour, nowHHMM) {
  const spec = SAMPLE_SPECS[sample];
  if (!spec) {
    console.log(`알 수 없는 sample 값(${sample}) — 건너뜁니다.`);
    return;
  }

  let messages;
  if (spec.kind === 'alert') {
    const res = loadFixtureRes(icing, spec.dateIso);
    messages = res.level >= 2
      ? [[build1Message(res, icing), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)], [build2Message(res), '시간별 그래프 보기', linkWithSentTime(GRAPH_LINK, nowHHMM)]]
      : [[buildCalmMessage(res), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else {
    const { prior, res } = buildSampleReassessUp(icing);
    messages = [[buildReassessMessage(res, prior, nowHHMM, kstHour), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  }
  messages = messages.map(([text, buttonTitle, link]) => [prefixSampleTag(text), buttonTitle, link]);

  console.log(`시험발송: sample=${sample}`);
  messages.forEach(([text]) => console.log(`  메시지 1건 (${text.length}자)`));

  const accessToken = await refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
  for (const [text, buttonTitle, link] of messages) {
    // eslint-disable-next-line no-await-in-loop
    await sendKakaoMemo(accessToken, text, buttonTitle, link);
  }

  if (process.env.ICING_SEND_FRIENDS === 'true') {
    const excludeUuids = new Set(
      String(process.env.KAKAO_EXCLUDE_UUIDS || '').split(',').map(s => s.trim()).filter(Boolean),
    );
    for (const [text, buttonTitle, link] of messages) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await sendKakaoFriendMessage(accessToken, text, buttonTitle, excludeUuids, link);
        console.log(`친구 발송(시험): 대상 ${r.total}명, 성공 ${r.successCount}, 실패 ${r.failCount}`);
      } catch (e) {
        console.log('친구 발송(시험) 실패:', e.message);
      }
    }
  } else {
    console.log('친구 발송(시험): 건너뜀(send_friends=true가 아님)');
  }
}

/* ===================== 9-1. 이상 감지(지연·오류) 알림 — 과장님에게만, 하루 1회 =====================
   대상일이 아니라 "오늘(실행일) KST 날짜" 기준으로 하루 1회만 보낸다. 판정 흐름이 실패해도
   이 알림 자체의 실패가 전체 실행을 추가로 막지는 않는다(최선 노력). */
function anomalyLogFile(todayIso) {
  return path.join(LOG_DIR, `${winterSeasonLabel(todayIso)}.json`);
}

/* 하루 1통 제한을 "사유 종류별 하루 1통"으로 나눈다 — category는 아래 고정 7종 중 하나
   ('기상청 조회 실패' | '카카오 발송 실패' | '친구 발송 일부 실패' | '실행 공백' |
   '실측 수집 연속 실패' | '사전검증 실패' | '기록 push 실패'). 종류가 다르면 서로를 막지
   않는다 — 특히 '기상청 조회 실패'는 같은 날 다른 종류가 이미 나갔어도 반드시 나가야 한다. */
function anomalyAlreadySentToday(todayIso, category) {
  try {
    const log = JSON.parse(fs.readFileSync(anomalyLogFile(todayIso), 'utf8'));
    return log.some(e => e.anomaly && e.anomaly_category === category && (e.executed_at || '').slice(0, 10) === todayIso);
  } catch (e) {
    return false;
  }
}

function appendAnomalyMark(todayIso, category, reason, nowDisplay) {
  const file = anomalyLogFile(todayIso);
  fs.mkdirSync(LOG_DIR, { recursive: true });
  let log = [];
  try { log = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log = []; }
  log.push({ executed_at: nowDisplay, anomaly: true, anomaly_category: category, reason, sent: true });
  fs.writeFileSync(file, JSON.stringify(log, null, 1), 'utf8');
}

/* 감시 시간대(16~04시) 안에서 직전 실행과 2시간 넘게 공백이 있었는지 — 감시 시간대 밖에서
   시작하는 하루 첫 실행(예: 04시대 마지막 실행 다음 16시대 첫 실행)의 정상적인 ~12시간
   공백은 대상에서 제외한다.
   monitor24hEnabled=true(MONITOR_24H_ENABLED)이면 감시 시간대 자체가 24시간 전체라 "밖"이
   없다 — 그 경우 시간대 판별 없이 직전 실행과의 공백만 그대로 2시간 기준으로 본다(이 임계값
   자체는 바꾸지 않았다 — 30분 간격이면 최대 3~4회 연속 누락까지 허용하는 셈이라 다소 느슨할
   수 있음, 운영 전환 뒤 실제 빈도를 보고 조정 여부를 판단할 것). */
function detectExecutionGap(log, nowMs, kstHour, monitor24hEnabled) {
  if (monitor24hEnabled) {
    if (!log.length) return null;
    const autoLog = log.filter(e => !e.is_manual);
    if (!autoLog.length) return null;
    const last = autoLog[autoLog.length - 1];
    const m = (last.executed_at || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) return null;
    const lastMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    const gapMs = nowMs - lastMs;
    if (gapMs > 2 * 3600000) return `마지막 실행 ${last.executed_at} 이후 ${(gapMs / 3600000).toFixed(1)}시간 공백`;
    return null;
  }
  const inWindow = kstHour >= 16 || kstHour < 5;
  if (!inWindow || !log.length) return null;
  // 수동(is_manual) 기록은 빼고 판단 — 수동 시험 실행이 "정기 실행이 있었다"로 잘못 보이면 안 됨.
  const autoLog = log.filter(e => !e.is_manual);
  if (!autoLog.length) return null;
  const last = autoLog[autoLog.length - 1];
  const m = (last.executed_at || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  const lastHour = Number(m[4]);
  if (lastHour === 4 && kstHour >= 16) return null; // 04:30(감시 종료)→16:30(감시 시작) 정상적인 하루 공백
  const lastInWindow = lastHour >= 16 || lastHour < 5;
  if (!lastInWindow) return null; // 그 밖의 감시 시간대 바깥 마지막 실행 → 정상 공백으로 간주
  // 로그의 executed_at은 KST 벽시계 문자열 — icingKstNowMs()·icingKstMs()와 같은 규칙(UTC getter로 KST 숫자를 읽는 epoch)으로 맞춰 뺀다
  const lastMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const gapMs = nowMs - lastMs;
  if (gapMs > 2 * 3600000) return `마지막 실행 ${last.executed_at} 이후 ${(gapMs / 3600000).toFixed(1)}시간 공백`;
  return null;
}

/* ===================== 9-1-1. 미발송 이상 알림 이월 =====================
   최종 실패(재시도 소진 또는 4xx)한 이상 알림을 종류(category)별로 하나씩만 보관한다 —
   같은 종류가 또 실패하면 최신 것으로 덮어쓴다(쌓이지 않음). 다음 실행 시작 시 먼저
   발송을 시도하고, 성공(또는 "오늘 이미 보냄"으로 생략)하면 지운다. */
const PENDING_ANOMALY_PATH = path.join(ROOT, 'data', 'pending-anomaly-alerts.json');

function loadPendingAnomalyAlerts() {
  try {
    return JSON.parse(fs.readFileSync(PENDING_ANOMALY_PATH, 'utf8'));
  } catch (e) {
    return [];
  }
}

function savePendingAnomalyAlerts(list) {
  fs.mkdirSync(path.dirname(PENDING_ANOMALY_PATH), { recursive: true });
  fs.writeFileSync(PENDING_ANOMALY_PATH, JSON.stringify(list, null, 1), 'utf8');
}

function enqueuePendingAnomalyAlert(category, reason, nowDisplay) {
  const list = loadPendingAnomalyAlerts().filter(p => p.category !== category);
  list.push({ category, reason, occurred_at: nowDisplay });
  savePendingAnomalyAlerts(list);
}

function removePendingAnomalyAlert(category) {
  const list = loadPendingAnomalyAlerts().filter(p => p.category !== category);
  savePendingAnomalyAlerts(list);
}

/* 다음 실행 시작 시 가장 먼저 부른다 — 원래 발생 시각(occurred_at)을 문구 앞에 붙여
   "01:35 기상청 조회 실패 — 알림 지연 발송"처럼 보낸다. 종류별 하루 1통 규칙은
   sendAnomalyAlert 내부(anomalyAlreadySentToday)가 그대로 적용한다. */
async function flushPendingAnomalyAlerts(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken) {
  const list = loadPendingAnomalyAlerts();
  if (!list.length) return;
  console.log(`이월 이상 알림: ${list.length}건 발송 시도`);
  for (const p of list) {
    const hhmm = (p.occurred_at || '').slice(11, 16);
    // eslint-disable-next-line no-await-in-loop
    await sendAnomalyAlert(
      kakaoRestKey, kakaoClientSecret, kakaoRefreshToken,
      p.category, `${hhmm} ${p.reason}`, kstNowDisplay(), { isCarryover: true },
    );
  }
}

async function sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, category, reason, nowDisplay, opts) {
  const isCarryover = !!(opts && opts.isCarryover);
  const todayIso = nowDisplay.slice(0, 10);
  if (anomalyAlreadySentToday(todayIso, category)) {
    console.log(`이상 알림: 오늘 이미 보냄(${category}) — 생략(${reason})`);
    if (isCarryover) removePendingAnomalyAlert(category);
    return;
  }
  const displayReason = isCarryover ? `${reason} — 알림 지연 발송` : reason;
  const text = `[결빙알림] 자동 판정 지연·오류 발생(${displayReason}), 결빙예측 페이지에서 직접 확인 필요`;
  try {
    await withKakaoRetry(async () => {
      const accessToken = await refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
      await sendKakaoMemo(accessToken, text, '결빙예측 페이지');
    }, '이상 알림');
    appendAnomalyMark(todayIso, category, displayReason, nowDisplay);
    console.log(`이상 알림 발송: 성공(${category}: ${displayReason})`);
    if (isCarryover) removePendingAnomalyAlert(category);
  } catch (e) {
    console.log(`이상 알림 발송 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
    if (!isCarryover) enqueuePendingAnomalyAlert(category, reason, nowDisplay);
    // isCarryover인데 또 실패하면 pending에 그대로 남겨둔다(다음 실행이 또 시도) — 삭제하지 않음.
  }
}

/* ===================== 9-2. 기상청 조회 연속 실패(장애 지속) 알림 =====================
   '기상청 조회 실패'(9-1)는 하루 1통만 보내 — 장애가 몇 시간이고 계속돼도 같은 날엔 더
   안 보낸다. 이 섹션은 그와 별개로, 장애 자체가 "길게" 이어질 때(연속 실패 4회=30분
   간격 기준 2시간, 또는 마지막 정상 판정 후 2시간 경과 중 하나라도) 딱 1통만 추가로
   보내고, 복구되면(첫 정상 판정) "판정 재개" 1통을 보낸다. 날짜가 바뀌어도(자정을 넘는
   장애) 반복되지 않도록 — 그리고 반대로 같은 날 서로 다른 두 차례의 장애에는 각각
   정상 대응하도록 — 하루 단위가 아니라 "지금 장애가 진행 중인가"를 직접 추적하는
   상태 파일(in_outage)로 관리한다(sendAnomalyAlert의 날짜별 category 제한과는 무관). */
const WEATHER_OUTAGE_STATE_PATH = path.join(ROOT, 'data', 'weather-outage-state.json');
// [10분 간격 전환, 2026-12-22] appendFetchFailureLog가 같은 30분 구간의 반복 실패를 1건으로
// 병합하므로("기록 1건=구간 1개"), Apps Script 트리거가 10분 간격이 돼도 이 값은 그대로 둔다
// (바꾸지 않으면 4회=2시간이 깨지지 않는다 — 병합이 없었다면 최악 40분 만에 도달했을 것).
const WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD = 4; // 30분 구간 기준 4회 = 2시간
const WEATHER_OUTAGE_HOURS_THRESHOLD = 2;

function loadWeatherOutageState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath || WEATHER_OUTAGE_STATE_PATH, 'utf8'));
  } catch (e) {
    return { in_outage: false };
  }
}

function saveWeatherOutageState(state, statePath) {
  const file = statePath || WEATHER_OUTAGE_STATE_PATH;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 1), 'utf8');
}

/* 판정 기록(seasonLog)의 끝에서부터, 자동(is_manual=false) 실행 중 '조회 실패'가 몇 회
   연속으로 이어졌는지 — appendFetchFailureLog가 남긴 level_name:'조회 실패' 항목만 센다. */
function countConsecutiveWeatherFailures(seasonLog) {
  const autoLog = (seasonLog || []).filter(e => !e.is_manual);
  let n = 0;
  for (let i = autoLog.length - 1; i >= 0; i -= 1) {
    if (autoLog[i].level_name === '조회 실패') n += 1;
    else break;
  }
  return n;
}

/* 마지막으로 '조회 실패'가 아니었던(=정상 판정에 성공했던) 자동 실행 이후 몇 시간이
   지났는지 — 그런 기록이 아예 없으면(이번 겨울 첫 실행부터 계속 실패 등) null. */
function hoursSinceLastSuccessfulJudge(seasonLog, nowMs) {
  const autoLog = (seasonLog || []).filter(e => !e.is_manual && e.level_name !== '조회 실패');
  if (!autoLog.length) return null;
  const last = autoLog[autoLog.length - 1];
  const m = (last.executed_at || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  const lastMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return (nowMs - lastMs) / 3600000;
}

/* [2026-12-24 수정] '기상청 조회 실패'(9-1) 발송 기준을 "단발 실패마다"에서 "연속 실패가
   60분 이상 이어질 때만"으로 바꾼다 — 10분 재시도 도입(①) 이후 단발 실패는 대부분 같은
   실행 안에서 자동 회복되므로, 매번 보내면 불필요한 알림이 된다. 마지막 정상 판정 이후
   경과 시간(hoursSinceLastSuccessfulJudge)이 기준이며, 그런 기록이 아예 없으면(이번 겨울
   첫 실행부터 계속 실패 등 비교 불가) 안전하게 바로 보낸다. 기존 '실행 공백'(2시간, 9-2,
   checkWeatherOutageAlert)은 이 변경과 무관하게 그대로 둔다. */
const WEATHER_FAILURE_ALERT_MIN_MS = 60 * 60000;
function shouldSendWeatherFailureAlert(seasonLog, nowMs) {
  const hoursSince = hoursSinceLastSuccessfulJudge(seasonLog, nowMs);
  if (hoursSince === null) return true;
  return hoursSince * 3600000 >= WEATHER_FAILURE_ALERT_MIN_MS;
}

/* 이번 실행이 '조회 실패'로 끝나기 직전에 호출한다(seasonLog는 이번 실패가 아직 기록되기
   전 상태이므로, 연속 횟수에 이번 1회를 더해 판단한다). 이미 같은 장애로 한 번 보냈으면
   (state.in_outage===true) 또 보내지 않는다. */
async function checkWeatherOutageAlert(seasonLog, nowMs, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, opts) {
  const o = opts || {};
  const doLoadState = o.loadState || loadWeatherOutageState;
  const doSaveState = o.saveState || saveWeatherOutageState;
  const statePath = o.statePath;
  const state = doLoadState(statePath);
  if (state.in_outage) {
    console.log('기상청 연속 실패 알림: 같은 장애 지속 중 — 생략');
    return;
  }
  const consecutive = countConsecutiveWeatherFailures(seasonLog) + 1; // 이번 실패 포함
  const hoursSince = hoursSinceLastSuccessfulJudge(seasonLog, nowMs);
  const thresholdHit = consecutive >= WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD
    || (hoursSince !== null && hoursSince >= WEATHER_OUTAGE_HOURS_THRESHOLD);
  if (!thresholdHit) return;
  const hours = hoursSince !== null ? hoursSince : consecutive * 0.5;
  const text = `[결빙알림] 기상청 조회 연속 실패 — 판정 ${hours.toFixed(1)}시간째 중단, 결빙예측 페이지에서 직접 확인 필요`;
  const doRefreshKakaoToken = o.refreshKakaoToken || refreshKakaoToken;
  const doSendKakaoMemo = o.sendKakaoMemo || sendKakaoMemo;
  try {
    await withKakaoRetry(async () => {
      const accessToken = await doRefreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
      await doSendKakaoMemo(accessToken, text, '결빙예측 페이지');
    }, '기상청 연속 실패 알림', () => {});
    doSaveState({ in_outage: true, started_at: nowDisplay }, statePath);
    console.log(`기상청 연속 실패 알림 발송: 성공(${hours.toFixed(1)}시간째)`);
  } catch (e) {
    console.log(`기상청 연속 실패 알림 발송 실패(최선 노력이었음): ${e && e.message ? e.message : e}`);
    // 보내지 못했으면 state를 바꾸지 않는다 — 다음 실행에서도 여전히 장애가 계속되면 다시 시도.
  }
}

/* 판정이 정상적으로 끝난 실행에서 매번 호출한다 — in_outage가 아니면 조용히 아무 일도
   하지 않는다(장애가 없었던 평소 실행에 영향 없음). */
async function checkWeatherOutageRecovered(nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, opts) {
  const o = opts || {};
  const doLoadState = o.loadState || loadWeatherOutageState;
  const doSaveState = o.saveState || saveWeatherOutageState;
  const statePath = o.statePath;
  const state = doLoadState(statePath);
  if (!state.in_outage) return;
  const text = '[결빙알림] 기상청 조회 판정 재개 — 결빙예측 페이지에서 확인 가능';
  const doRefreshKakaoToken = o.refreshKakaoToken || refreshKakaoToken;
  const doSendKakaoMemo = o.sendKakaoMemo || sendKakaoMemo;
  try {
    await withKakaoRetry(async () => {
      const accessToken = await doRefreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
      await doSendKakaoMemo(accessToken, text, '결빙예측 페이지');
    }, '기상청 판정 재개 알림', () => {});
    doSaveState({ in_outage: false }, statePath);
    console.log('기상청 판정 재개 알림 발송: 성공');
  } catch (e) {
    console.log(`기상청 판정 재개 알림 발송 실패(최선 노력이었음, 다음 정상 판정에서 재시도): ${e && e.message ? e.message : e}`);
    // state는 그대로(in_outage:true) 둬 다음 정상 판정 때 다시 시도한다.
  }
}

function kstNowDisplay() {
  const d = new Date(Date.now() + 9 * 3600000);
  const p2 = v => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/* 워크플로의 "판정 기록 push" 단계처럼 icing-notify.js 바깥(셸)에서, 판정 과정 없이
   이상 알림만 보낼 때 쓰는 진입점 — KMA 키·판정 로직 로딩 없이 독립적으로 동작한다. */
async function sendAnomalyAlertCli(reason) {
  const kakaoRestKey = cleanSecret(process.env.KAKAO_REST_KEY);
  const kakaoClientSecret = cleanSecret(process.env.KAKAO_CLIENT_SECRET);
  const kakaoRefreshToken = cleanSecret(process.env.KAKAO_REFRESH_TOKEN);
  if (!kakaoRestKey || !kakaoClientSecret || !kakaoRefreshToken) {
    console.log('이상 알림(CLI): 카카오 시크릿 없음 — 생략');
    return;
  }
  // 이 진입점은 지금 워크플로에서 reason='기록 push 실패' 한 가지로만 불리므로,
  // category(사유 종류별 하루 1통 구분 키)도 그 값을 그대로 쓴다.
  await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, reason, reason, kstNowDisplay());
}

/* ===================== 9-2. API 키 만료 사전 알림 — 과장님에게만 =====================
   config/key-expiry.json에 "키 이름": "yyyy-mm-dd" 만료일만 적어둔다. 하루 첫 실행(KST 16시대)에
   30·14·7·1일 전이면 1통, 만료 지난 뒤로는 매일 1회. 같은 단계는 한 번만 — 어떤 단계를 이미
   보냈는지는 data/key-expiry-state.json에 남긴다(이 파일도 코드가 아니라 상태이므로 자동 커밋 대상). */
const KEY_EXPIRY_CONFIG_PATH = path.join(ROOT, 'config', 'key-expiry.json');
const KEY_EXPIRY_STATE_PATH = path.join(ROOT, 'data', 'key-expiry-state.json');
const KEY_EXPIRY_STAGES = [30, 14, 7, 1];

function loadKeyExpiryConfig() {
  try { return JSON.parse(fs.readFileSync(KEY_EXPIRY_CONFIG_PATH, 'utf8')); } catch (e) { return {}; }
}

function loadKeyExpiryState() {
  try { return JSON.parse(fs.readFileSync(KEY_EXPIRY_STATE_PATH, 'utf8')); } catch (e) { return {}; }
}

function saveKeyExpiryState(state) {
  fs.mkdirSync(path.dirname(KEY_EXPIRY_STATE_PATH), { recursive: true });
  fs.writeFileSync(KEY_EXPIRY_STATE_PATH, JSON.stringify(state, null, 1), 'utf8');
}

function daysUntilDate(dateIso, todayIso) {
  const a = Date.UTC(...todayIso.split('-').map(Number));
  const b = Date.UTC(...dateIso.split('-').map(Number));
  return Math.round((b - a) / 86400000);
}

async function sendKeyExpiryAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, name, dateIso, days) {
  const label = days > 0 ? `만료 ${days}일 전` : `만료일(${dateIso}) 지남`;
  const text = `[결빙알림] ${name} 인증키 ${label}(${dateIso}). 연장 신청 필요`;
  try {
    const accessToken = await refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
    await sendKakaoMemo(accessToken, text, '결빙예측 페이지');
    console.log(`키 만료 알림 발송: ${name}(${label})`);
  } catch (e) {
    console.log(`키 만료 알림 발송 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
  }
}

/* 하루 첫 실행(KST 16시대)에만 부른다. test=true면 가장 급한(남은 날이 가장 적은) 만료 하나를
   단계·중복 여부와 무관하게 즉시 1통 강제 발송한다(수동 시험 전용 — 상태 파일에 기록하지 않음). */
async function checkKeyExpiry(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, todayIso, test) {
  const config = loadKeyExpiryConfig();
  const names = Object.keys(config);
  if (!names.length) return;
  const items = names.map(name => ({ name, date: config[name], days: daysUntilDate(config[name], todayIso) }));

  if (test) {
    const t = items.slice().sort((a, b) => a.days - b.days)[0];
    console.log(`키 만료 시험발송: ${t.name}(${t.days}일)`);
    await sendKeyExpiryAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, t.name, t.date, t.days);
    return;
  }

  const state = loadKeyExpiryState();
  let changed = false;
  for (const it of items) {
    const st = state[it.name] || { sentStages: [], lastExpiredAlertDate: null };
    if (it.days <= 0) {
      if (st.lastExpiredAlertDate !== todayIso) {
        await sendKeyExpiryAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, it.name, it.date, it.days);
        st.lastExpiredAlertDate = todayIso;
        state[it.name] = st;
        changed = true;
      }
    } else if (KEY_EXPIRY_STAGES.includes(it.days) && !st.sentStages.includes(it.days)) {
      await sendKeyExpiryAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, it.name, it.date, it.days);
      st.sentStages.push(it.days);
      state[it.name] = st;
      changed = true;
    }
  }
  if (changed) saveKeyExpiryState(state);
}

/* ===================== 점검 결과 미입력 알림 =====================
   [기준일 전날->당일 전환, 2026-12-29] 하루 10시 실행에서만 1회: 오늘(대상일) 새벽 판정
   (발송 기준, maxAlertedLevel — 실제로 카톡이 나간 최고 단계)이 '위험'(3) 또는 '주의'(2,
   AI 단독 상향 포함)였는데, 오늘 날짜의 점검 결과 입력(Apps Script doGet)이 전혀 없으면
   카톡 1통. 오늘 대상 알림이 없었으면(전날 것이 주의 이상이었어도) 보내지 않는다 — 전날
   것은 이미 그 전날 10시 실행에서 다뤘으므로 다시 묻지 않음. REMINDER_ENABLED=false면
   기능 전체 꺼짐. doGet 조회 자체가 실패하면(네트워크 오류 등) "기록 없음"으로 단정하지
   않고 그냥 조용히 끝낸다 — 입력했는데 조회만 실패해 잘못 독촉하는 걸 막기 위함. */
const REMINDER_ENABLED = true;
const REMINDER_LOG_PATH = path.join(ROOT, 'data', 'checkin-reminder-log.json');

function loadReminderLog(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath || REMINDER_LOG_PATH, 'utf8')); } catch (e) { return []; }
}
function saveReminderLog(list, filePath) {
  const p = filePath || REMINDER_LOG_PATH;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(list, null, 1), 'utf8');
}
function reminderAlreadySent(log, targetIso) {
  return log.some(e => e.target === targetIso);
}

/* 그 target(targetIso)에 실제로 카톡이 나간 최고 단계가 '주의'(2) 이상이었는지(AI 단독
   상향 포함 — ai_applied는 res.ai.applied가 true였던 실행의 로그에 그대로 남는다). */
function wasAlertSentAtOrAbove(log, targetIso, minLevel) {
  return log.some(e => e.target === targetIso && e.sent && !e.is_manual && e.level >= minLevel);
}

async function fetchCheckinRecordsForReminder() {
  const resp = await kakaoFetchWithTimeout(CHECKIN_URL, { redirect: 'follow', cache: 'no-store' }, 8000);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json();
  if (!json.ok) throw new Error(json.error || '조회 실패');
  return json.records || [];
}

function reminderDowKo(dateIso) {
  const [y, mo, d] = dateIso.split('-').map(Number);
  return '일월화수목금토'[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
}

async function checkFieldCheckReminder(nowMs, icing, kstHour, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, opts) {
  const o = opts || {};
  const reminderLogPath = o.reminderLogPath || REMINDER_LOG_PATH;
  const enabled = o.reminderEnabled !== undefined ? o.reminderEnabled : REMINDER_ENABLED;
  if (!enabled || kstHour !== 10) return;
  const todayIso = icing.icingFmtDateTime(nowMs).slice(0, 10);
  const seasonLog = o.seasonLog || loadSeasonLog(todayIso);
  const maxLevel = maxAlertedLevel(seasonLog, todayIso);
  if (maxLevel < 2) {
    console.log(`점검 결과 미입력 알림: 건너뜀(${todayIso} 발송 단계 ${maxLevel}, 주의 미만)`);
    return;
  }
  const reminderLog = loadReminderLog(reminderLogPath);
  if (reminderAlreadySent(reminderLog, todayIso)) {
    console.log(`점검 결과 미입력 알림: 건너뜀(${todayIso} 이미 발송함)`);
    return;
  }
  let records;
  try {
    records = await (o.fetchRecords || fetchCheckinRecordsForReminder)();
  } catch (e) {
    console.log(`점검 결과 미입력 알림: doGet 조회 실패(독촉 오발송 방지를 위해 보내지 않음) — ${e && e.message ? e.message : e}`);
    return;
  }
  const hasRecord = records.some(r => r.date === todayIso);
  if (hasRecord) {
    console.log(`점검 결과 미입력 알림: 건너뜀(${todayIso} 점검 기록 있음)`);
    return;
  }
  const levelName = (ICING_LEVEL_NAMES_FOR_REMINDER[maxLevel]) || String(maxLevel);
  const [, mo, d] = todayIso.split('-').map(Number);
  const text = `[점검 결과 미입력] 오늘(${mo}/${d} ${reminderDowKo(todayIso)}) 새벽 「${levelName}」 — 점검 결과(결빙 유무·위치) 입력 바랍니다`;
  try {
    const accessToken = await refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
    await sendKakaoMemo(accessToken, text, '결빙예측 페이지', LINK);
    reminderLog.push({ target: todayIso, sent_at: icing.icingFmtDateTime(nowMs), level: maxLevel });
    saveReminderLog(reminderLog, reminderLogPath);
    console.log(`점검 결과 미입력 알림 발송: ${todayIso}(${levelName})`);
  } catch (e) {
    console.log(`점검 결과 미입력 알림 발송 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
  }
}
const ICING_LEVEL_NAMES_FOR_REMINDER = ['정상', '관심', '주의', '위험'];

/* ===================== 기상특보 알림(대설·한파) =====================
   js/api.js의 fetchWeatherWarning()(이미 "일반 날씨 화면"에서 쓰고 있던 함수, 중복 구현
   아님)을 그대로 가져와 선택 공항(기본 PUS=김해, wrnKeys가 부산서부·강서구·부산을 포함)
   기준 특보를 조회한다. 결빙 판정(checks/level)에는 전혀 반영하지 않는 별도 알림 채널 —
   대설·한파(또는 그 예비특보)가 새로 발표되면 1회, 해제되면 1회만 보낸다(같은 특보가
   이어지는 동안은 반복 발송 없음). 조회·발송 실패는 판정을 막지 않고, 상태 파일도 갱신하지
   않아(성공했을 때만 갱신) 다음 실행에서 자연히 다시 시도된다. mode=collect·judge 어느
   쪽에서도(main()이 모드 분기 전에 부른다) 똑같이 동작해 특보 발표를 가장 빨리 알아챈다. */
const WEATHER_WARNING_STATE_PATH = path.join(ROOT, 'data', 'weather-warning-state.json');
const WEATHER_WARNING_TYPES = ['대설', '한파'];
/* [거짓 해제 방지] "특보 없음"이 확인돼도 곧바로 해제로 보지 않고, 연속 2회 이상 +
   첫 미확인 후 60분 이상 지났을 때만 해제로 확정한다(통보문 조회가 그 사이 1~2회
   비어 오는 경우가 있었기 때문 — 2026-12-25~26 거짓 해제 6회 참고). 단, 통보문에
   "○○ 해제"가 명시돼 있으면(explicitClears) 그 즉시 확정한다. */
const WEATHER_WARNING_CLEAR_CONFIRM_MISSES = 2;
const WEATHER_WARNING_CLEAR_CONFIRM_MS = 60 * 60 * 1000;

function loadWeatherWarningState(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath || WEATHER_WARNING_STATE_PATH, 'utf8')); } catch (e) { return {}; }
}
function saveWeatherWarningState(state, filePath) {
  const p = filePath || WEATHER_WARNING_STATE_PATH;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(state, null, 1), 'utf8');
}

/* 현재 조회된 특보 목록(w.wrnTitle은 '대설주의보'처럼 유형+단계가 붙은 문자열, js/api.js
   fetchWeatherWarning() 참고)에서 관심 유형(대설·한파)만 유형별 최신 1건으로 추린다. */
function pickWeatherWarningsOfInterest(warnings) {
  const byType = {};
  (warnings || []).forEach(w => {
    const type = WEATHER_WARNING_TYPES.find(t => String(w.wrnTitle || '').startsWith(t));
    if (type) byType[type] = w;
  });
  return byType;
}

/* 상태(state)와 지금 조회값(nowByType)을 비교해 "새로 발표"·"해제" 이벤트 목록을 만든다.
   같은 유형이 같은 wrnTitle+area로 이어지면 이벤트 없음(반복 발송 금지). wrnTitle이
   달라지면(예: 대설주의보 → 대설경보) 새 통보로 보고 다시 1회 알린다. */
function diffWeatherWarnings(state, nowByType) {
  const events = [];
  WEATHER_WARNING_TYPES.forEach(type => {
    const prev = state[type];
    const cur = nowByType[type];
    if (cur && (!prev || prev.wrnTitle !== cur.wrnTitle || prev.area !== cur.area)) {
      events.push({ kind: 'new', type, w: cur });
    } else if (!cur && prev) {
      events.push({ kind: 'cleared', type, prev });
    }
  });
  return events;
}

/* tmFc(KMA 발표시각, 'YYYYMMDDHHmm')를 'MM/DD HH:mm'으로 — 형식이 다르면 원문 그대로 */
function fmtTmFc(tmFc) {
  const s = String(tmFc || '');
  if (!/^\d{12}$/.test(s)) return s || '시각 미상';
  return `${s.slice(4, 6)}/${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
}

function buildWeatherWarningMessage(ev, nowHHMM) {
  if (ev.kind === 'cleared') {
    return composeWithLimit([
      { text: `[김해공항 노면결빙 예보] 기상특보 해제 (${nowHHMM} 확인)` },
      { text: `·${ev.type} 특보(${ev.prev.wrnTitle}) 해제됨 — 발표 ${fmtTmFc(ev.prev.tmFc)}`, trimmable: true },
    ]);
  }
  // '발표'(통보문 자체의 공식 발표시각, tmFc)와 '(nowHHMM 확인)'(이 실행이 조회로 확인한
  // 시각)은 다른 개념이라 구분해 표시. 발효시각은 통보문에 있을 때만(best-effort) 덧붙임.
  const efLine = ev.w.effectiveText ? `, 발효 ${ev.w.effectiveText}` : '';
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] 기상특보 발표 (${nowHHMM} 확인)` },
    { text: `·${ev.w.wrnTitle} — 발표 ${fmtTmFc(ev.w.tmFc)}${efLine}(${ev.w.area})`, trimmable: true },
    { text: '→ 결빙 위험이 커질 수 있음, 노면·제설 대비 확인' },
  ]);
}

/* [알린 상태 재설계, 2026-12-30] 유형별로 "추적 상태"(state[type] — 지금 발효 중인 특보, 기존
   그대로 diffWeatherWarnings+해제 보류(pending)·명시 해제로 갱신)와 "알린 상태"
   (state.__notified[type] — 마지막으로 실제 발송에 성공한 내용)를 따로 둔다. 매 실행 끝에
   유형별로 두 상태를 비교해 다를 때만 그 차이(발표/해제/바뀐 특보 발표)를 1통만 보낸다.
   한파는 발표·해제·변경 전부, 대설은 해제만 22:00~07:59에는 비교·발송 자체를 건너뛴다(그냥
   다음 실행에서 처음부터 다시 비교 — 추적 상태만 바뀌어 있으면 됨). 보류 중 발표→해제(또는
   반대)가 겹치면 최종 추적 상태가 보류 전 알린 상태와 같아져 자연히 메시지가 나가지 않는다 —
   별도의 "취소" 처리가 필요 없다. */
function isHeldWarningDiff(type, trackedExists, kstHour, isManual) {
  if (isManual) return false;
  if (!isNightHoldHour(kstHour)) return false;
  if (type === '한파') return true;
  if (type === '대설') return !trackedExists; // 대설은 해제만 보류, 발표·격상은 즉시
  return false;
}

function warningContentEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.wrnTitle === b.wrnTitle && a.area === b.area;
}

/* 구버전 상태 파일(__notified 없음)을 처음 읽을 때, 지금 추적 중인 내용을 이미 알린 것으로
   간주해 배포 직후 중복 발송을 막는다. 단, 구버전의 보류 큐(__heldWarnings)에 아직 실제로
   보내지 못한 항목이 남아 있으면 유실 없이 넘겨준다(발표 보류 중이었던 유형은 "아직 안 알린
   것"으로, 해제 보류 중이었던 유형은 "예전 내용을 알린 것"으로 되돌려 다음 비교에서 그대로
   나가게 한다). */
function migrateNotifiedState(state) {
  if (state.__notified) {
    delete state.__heldWarnings;
    return state.__notified;
  }
  const notified = {};
  WEATHER_WARNING_TYPES.forEach(type => {
    if (state[type]) notified[type] = { ...state[type] };
  });
  const leftover = state.__heldWarnings || {};
  Object.keys(leftover).forEach(type => {
    const hw = leftover[type];
    if (hw.kind === 'new') delete notified[type];
    else if (hw.kind === 'cleared') notified[type] = { ...hw.data };
  });
  delete state.__heldWarnings;
  return notified;
}

async function checkWeatherWarningAlert(nowHHMM, nowMs, isManual, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, kstHour, opts) {
  const o = opts || {};
  let warnings;
  try {
    warnings = await (o.fetchWeatherWarning || fetchWeatherWarning)();
  } catch (e) {
    console.log(`기상특보 조회 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
    return;
  }
  const statePath = o.statePath;
  const state = loadWeatherWarningState(statePath);

  // [목록 조회 자체가 실패 — 완전 블랙아웃] 어떤 stnId가 있는지조차 모르므로 상태를
  // 절대 바꾸지 않는다. 다음 실행에서 자연히 다시 시도된다.
  if (warnings.listFailed) {
    console.log('기상특보 목록 조회 실패 — 상태 변경·알림 없이 건너뜀(다음 실행에서 재시도)');
    return;
  }

  const nowByType = pickWeatherWarningsOfInterest(warnings);
  // type -> 해제 통보문의 원문 지역 텍스트(js/api.js가 이미 matchCityInRegion으로 우리
  // 지역에 매칭된 것만 넘겨준다 — matchCityInRegion 자체는 건드리지 않음).
  const explicitClearRegion = new Map((warnings.explicitClears || []).map(c => [c.type, c.region]));
  const explicitClears = { has: type => explicitClearRegion.has(type) };
  // [무관 지역 실패가 우리 지역 해제를 막지 않도록] 목록 중 일부 stnId(지방청)의 통보문
  // 조회만 실패한 경우 — 그 stnId가 과거에 우리 쪽(부산) 특보를 실제로 내보낸 적 있는
  // stnId일 때만 "이번 특보 없음은 신뢰 불가"로 취급한다. 다른 stnId(무관 지역)가 계속
  // 실패해도 부산 쪽 상태는 그 stnId와 무관하므로 영향받지 않는다.
  const failedStnIds = new Set((warnings.failedStnIds || []).map(String));
  const activeSummary = (warnings.length
    ? warnings.map(w => `${w.wrnTitle}(${w.area}, 발표${fmtTmFc(w.tmFc)})`).join('; ')
    : '없음');

  // 조회는 성공했는데 특보가 없게 나온 유형 — 원인 추적용으로 조회 성공 여부·명시 해제
  // 여부·관련 stnId 조회 성패·이번에 조회된 특보 전체를 로그에 남긴다(키·URL 제외).
  WEATHER_WARNING_TYPES.forEach(type => {
    if (!nowByType[type] && state[type]) {
      const relevantFailed = state[type].stnId && failedStnIds.has(String(state[type].stnId));
      console.log(`기상특보 확인: ${type} 특보 없음(목록 조회 성공) — 이전 상태 ${state[type].wrnTitle}/${state[type].area}(발표 ${fmtTmFc(state[type].tmFc)}), 명시 해제 ${explicitClears.has(type) ? 'Y' : 'N'}, 관련 통보문 조회 ${relevantFailed ? '실패(이번 미확인 무시)' : '성공'}, 이번 조회 전체: ${activeSummary}`);
    }
  });

  const rawEvents = diffWeatherWarnings(state, nowByType);
  const pending = state.__clearPending || {};
  const notified = migrateNotifiedState(state);
  let pendingChanged = false;
  let stateChanged = false;

  function updateTrackedState(ev) {
    if (ev.kind === 'new') state[ev.type] = { wrnTitle: ev.w.wrnTitle, area: ev.w.area, tmFc: ev.w.tmFc, effectiveText: ev.w.effectiveText || null, stnId: ev.w.stnId || null };
    else delete state[ev.type];
    stateChanged = true;
  }

  // 대설 발표(격상 포함)는 "비교해서 다르면 보낸다"는 일반 규칙과 무관하게 항상 즉시 보낸다
  // (명시 지시: 시간·보류와 관계없이 즉시 발송) — 아래 추적↔알린 상태 비교 대상에서 제외한다
  // (안 그러면 즉시 보낸 뒤 같은 실행 안에서 비교 단계가 "이미 같다"고 다시 판단해 끝나버려
  // 결과는 맞지만, 비교 단계가 아예 이 유형을 건드리지 않게 명확히 분리해 둔다).
  const diffEvents = [];
  const handledImmediately = new Set();

  rawEvents.forEach(ev => {
    if (ev.kind === 'new') {
      // 새로 확인된(또는 격상된) 특보는 긍정 증거이므로, 다른 stnId가 실패했더라도
      // 즉시 그대로 추적 상태에 반영한다(①: 일부 통보문 실패가 발표 알림을 막지 않음).
      if (pending[ev.type]) { delete pending[ev.type]; pendingChanged = true; }
      updateTrackedState(ev);
      if (ev.type === '대설') {
        diffEvents.push({ kind: 'new', type: ev.type, w: ev.w });
        handledImmediately.add(ev.type);
      }
      return;
    }
    // 'cleared' 후보 — 명시 해제가 있으면 바로 확정. 단, matchCityInRegion은 건드리지
    // 않기로 했으므로(광역시급 키가 제외 조건을 무시하는 한계가 있음) "제외"가 섞인
    // 해제 문구는 여기서 걸러 일반 조건(연속 미확인+시간 경과)으로 떨어뜨린다 —
    // 2026-12-28 지시, matchCityInRegion 보정은 별도 할 일로 남김.
    if (explicitClearRegion.has(ev.type)) {
      const region = explicitClearRegion.get(ev.type) || '';
      if (/제외/.test(region)) {
        console.log(`기상특보(${ev.type}) 해제 문구에 "제외" 포함(${region}) — 명시 해제로 즉시 확정하지 않고 일반 조건으로 처리`);
      } else {
        if (pending[ev.type]) { delete pending[ev.type]; pendingChanged = true; }
        console.log(`기상특보(${ev.type}) 해제 확정 — 통보문에 해제가 명시됨`);
        updateTrackedState(ev);
        return;
      }
    }
    // 이 유형을 마지막으로 활성으로 기록했던 stnId의 통보문 조회가 이번에 실패했으면,
    // "특보 없음"이라는 이번 결과 자체를 신뢰할 수 없다 — 미확인 횟수를 늘리지도,
    // 보류를 취소하지도 않고 그대로 둔다(다음 실행에서 그 stnId가 성공하면 이어서 판단).
    if (ev.prev && ev.prev.stnId && failedStnIds.has(String(ev.prev.stnId))) {
      console.log(`기상특보(${ev.type}) 관련 통보문 조회 실패 — 이번 "특보 없음"은 신뢰 불가, 미확인 횟수 증가 없이 보류 유지`);
      return;
    }
    const p = pending[ev.type];
    if (!p) {
      pending[ev.type] = { since: nowMs, misses: 1 };
      pendingChanged = true;
      console.log(`기상특보(${ev.type}) 특보 없음 1회차 — 해제 보류(연속 ${WEATHER_WARNING_CLEAR_CONFIRM_MISSES}회 이상 + ${WEATHER_WARNING_CLEAR_CONFIRM_MS / 60000}분 경과 또는 명시 해제 시 발송)`);
      return;
    }
    p.misses += 1;
    pendingChanged = true;
    const elapsedMs = nowMs - p.since;
    if (p.misses >= WEATHER_WARNING_CLEAR_CONFIRM_MISSES && elapsedMs >= WEATHER_WARNING_CLEAR_CONFIRM_MS) {
      delete pending[ev.type];
      console.log(`기상특보(${ev.type}) 해제 확정 — 연속 ${p.misses}회 미확인, ${Math.round(elapsedMs / 60000)}분 경과`);
      updateTrackedState(ev);
    } else {
      console.log(`기상특보(${ev.type}) 특보 없음 ${p.misses}회차(${Math.round(elapsedMs / 60000)}분 경과) — 해제 보류`);
    }
  });

  // 특보가 다시 확인된 유형은 해제 보류(pending) 취소. 같은 통보(wrnTitle·area 동일)로
  // 복귀했으면 diffWeatherWarnings가 이벤트 자체를 만들지 않으므로(prev===cur) 재발표
  // 알림은 나가지 않는다 — 그 경우를 포함해 여기서 pending만 정리한다.
  WEATHER_WARNING_TYPES.forEach(type => {
    if (nowByType[type] && pending[type]) {
      delete pending[type];
      pendingChanged = true;
      console.log(`기상특보(${type}) 해제 보류 취소 — 특보 재확인됨`);
    }
  });

  // 추적 상태(state[type], 위에서 이미 최신으로 갱신됨)와 알린 상태(notified[type])를 유형별로
  // 비교해 다를 때만 그 차이를 1통으로 보낸다(대설 발표류는 위에서 이미 즉시 처리해 제외).
  // 한파는 발표·해제·변경 전부, 대설은 해제만 야간에 보류 — 보류 중에는 비교 자체를 건너뛰고
  // 다음 실행에서 그때의 추적 상태로 다시 비교한다(보류 중 발표→해제가 겹치면 추적 상태가
  // 알린 상태와 같아져 자연히 메시지가 나가지 않는다).
  WEATHER_WARNING_TYPES.forEach(type => {
    if (handledImmediately.has(type)) return;
    const tracked = state[type] || null;
    const was = notified[type] || null;
    if (warningContentEqual(tracked, was)) return;
    if (isHeldWarningDiff(type, !!tracked, kstHour, isManual)) {
      console.log(`기상특보(${type}) 야간 보류 — 알림 비교를 08시 이후로 미룸(추적 상태만 갱신됨)`);
      return;
    }
    if (tracked) diffEvents.push({ kind: 'new', type, w: tracked });
    else diffEvents.push({ kind: 'cleared', type, prev: was });
  });

  function saveAll() {
    state.__clearPending = pending;
    state.__notified = notified;
    saveWeatherWarningState(state, statePath);
  }

  if (!diffEvents.length) {
    if (pendingChanged || stateChanged) saveAll();
    return;
  }

  const doRefreshKakaoToken = o.refreshKakaoToken || refreshKakaoToken;
  const doSendKakaoFriendMessage = o.sendKakaoFriendMessage || sendKakaoFriendMessage;
  const doSendKakaoMemo = o.sendKakaoMemo || sendKakaoMemo;

  let accessToken;
  try {
    accessToken = await withKakaoRetry(
      () => doRefreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken),
      '카카오 토큰 갱신(기상특보)', () => {},
    );
  } catch (e) {
    console.log(`기상특보 알림: 토큰 갱신 실패(다음 실행에서 재시도) — ${e.message}`);
    if (pendingChanged || stateChanged) saveAll();
    return;
  }
  const excludeUuids = new Set(
    String(process.env.KAKAO_EXCLUDE_UUIDS || '').split(',').map(s => s.trim()).filter(Boolean),
  );
  const sendToFriends = !isManual;

  let notifiedChanged = false;
  // eslint-disable-next-line no-restricted-syntax
  for (const ev of diffEvents) {
    const text = buildWeatherWarningMessage(ev, nowHHMM);
    try {
      if (sendToFriends) {
        // eslint-disable-next-line no-await-in-loop
        await withKakaoRetry(() => doSendKakaoFriendMessage(accessToken, text, '결빙예측 페이지', excludeUuids, LINK), '친구 발송(기상특보)', () => {});
      }
      // eslint-disable-next-line no-await-in-loop
      await withKakaoRetry(() => doSendKakaoMemo(accessToken, text, '결빙예측 페이지', LINK), '나에게 발송(기상특보)', () => {});
      // 알린 상태는 발송 성공 때만 갱신(실패하면 다음 실행에서 같은 차이로 재시도).
      if (ev.kind === 'new') notified[ev.type] = { ...ev.w };
      else delete notified[ev.type];
      notifiedChanged = true;
      console.log(`기상특보 알림 발송: ${ev.kind === 'new' ? ev.w.wrnTitle : `${ev.type} 해제`}`);
    } catch (e) {
      console.log(`기상특보 알림(${ev.kind}, ${ev.type}) 발송 실패(다음 실행에서 재시도): ${e.message}`);
    }
  }
  if (stateChanged || pendingChanged || notifiedChanged) saveAll();
}

/* 참고 자료 수집(METAR 실측·북부산 지면온도·사상 AWS)·(95,76) 시험 판정·공항 METAR 그림자
   판정 — 전부 운영 판정(icingRunJudge)·카톡 발송과 완전히 분리된 참고용 계산으로, 판정
   로직(checks/level)에는 전혀 반영되지 않는다. res·nowMs만으로 계산 결과가 정해지므로
   main()에서 이 함수를 "나에게" 발송 전/후 어디서 불러도 기록되는 값은 같다 — 다만 외부
   서버가 느릴 때(2026-12-07 사상 AWS 504로 수집만 2분 45초 걸린 사례) 알림이 늦어지지
   않도록, 메시지를 보낼 실행에서는 "나에게" 발송이 끝난 뒤에 부른다(아래 main() 참고). */
/* 공항 METAR·북부산 지면온도·사상 AWS 수집 + 6시간 연속 실패 이상 알림. 예보 조회 자체가
   실패해(res가 없어) 판정을 못 하고 끝내는 실행에서도 이 수집만큼은 반드시 돌아야
   live_obs.json의 매시간 METAR 누적이 끊기지 않는다(그림자 판정(shadow_metar)이 지나간
   시간을 메우는 자료원). liveObsFailureNote는 "이번 실행이 방금 수집한 뒤" 상태를 봐야
   정확하므로, 반드시 collectLiveObs 바로 다음에 판단한다. */
async function collectLiveObsWithFailureCheck(nowMs, icing, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken) {
  try {
    await collectLiveObs(nowMs, icing);
  } catch (e) {
    console.log(`실측 수집: 예기치 않은 오류(${e && e.message ? e.message : e}) — 건너뜀`);
  }
  const liveObsFail = liveObsFailureNote(nowMs);
  if (liveObsFail) {
    await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '실측 수집 연속 실패', liveObsFail, nowDisplay);
  }
}

/* (95,76) 시험 판정·공항 METAR 그림자 판정 — collectLiveObs(obs-cache/METAR 누적)와 달리 진짜
   참고용 계산이라, 네트워크 문제·시간 예산 부족 시 통째로 건너뛰어도 무방하다(main()의
   maybeCollectReferenceData가 그 판단을 한다 — 아래 shouldAttemptMetarCollection·
   shouldAttemptLowPriorityReferenceData 참고). */
async function collectLowPriorityReferenceData(icing, target, res, nowMs) {
  let grid9576 = null;
  try {
    grid9576 = await runGrid9576Test(icing, target, res);
  } catch (e) {
    console.log(`(95,76) 시험 판정 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  let shadowMetar = null;
  try {
    shadowMetar = await runShadowMetarTest(icing, target, res, nowMs);
  } catch (e) {
    console.log(`공항 METAR 그림자 판정 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  // [2026-12-23 추가, 그림자] 덕천종점(15212) 도로기상·도로 살얼음(B_ICE) — collectRoad15212Shadow
  // 자체가 절대 던지지 않게 짜여 있지만, 한 번 더 감싸(다른 그림자 자료와 같은 안전 수준).
  try {
    await collectRoad15212Shadow(icing, nowMs);
  } catch (e) {
    console.log(`덕천종점(15212) 도로기상 그림자 기록 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  // [노면온도 측정 입력·비교] 현장 측정값(Apps Script, kind=surface_temp)을 읽어 미처리분만
  // 덕천·북부산·METAR와 맞대어 data/surface-temp/에 기록 — 판정·알림과 전혀 무관.
  try {
    await collectSurfaceTempMatches(icing, nowMs);
  } catch (e) {
    console.log(`노면온도 측정 비교 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  return { grid9576, shadowMetar };
}

/* 구버전 이름(main()에서 더는 직접 호출하지 않지만, 외부에서 METAR+저우선 참고자료를 한 번에
   쓰고 싶을 때를 위해 유지) — collectLiveObsWithFailureCheck + collectLowPriorityReferenceData. */
async function collectReferenceData(icing, target, res, nowMs, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken) {
  await collectLiveObsWithFailureCheck(nowMs, icing, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
  return collectLowPriorityReferenceData(icing, target, res, nowMs);
}

/* [METAR 수집 우선순위 분리] obs-cache(공항 METAR) 누적은 collect 모드(05~15시 등 감시 시간대
   밖)와 judge 모드(감시 시간대 안)에서 동등하게 보장돼야 한다 — 그림자 판정(shadow_metar)이
   지나간 시간의 METAR를 쓰려면 하루 내내 빠짐없이 모아둬야 하기 때문이다. 24시간 감시로
   전환되면(MONITOR_24H_ENABLED=true) 05~15시도 judge 모드로 돌게 되므로, 이 분리가 없으면
   그 시간대의 METAR 수집이 네트워크 문제·시간 예산 부족 시 통째로 생략될 수 있었다(기존에는
   grid9576·shadowMetar와 한 묶음으로 networkIssueDetected 한 번에 다 같이 건너뜀).
   - METAR는 네트워크 문제가 있었던 실행이라도 "남은 예산이 1회 시도할 만큼은" 있으면 항상 시도.
   - grid9576·shadowMetar(저우선)는 기존처럼 networkIssueDetected 또는 예산 부족 시 생략.
   순수 함수로 분리해 테스트 가능하게 한다(main()은 이 결정을 그대로 따른다). */
const METAR_MIN_BUDGET_MS = 90 * 1000; // collectLiveObs 내부 예산(60초, 2131행 BUDGET_MS)에 여유를 더한 최소 기준
const REFERENCE_DATA_MIN_BUDGET_MS = 2 * 60 * 1000; // grid9576·shadowMetar 등 저우선 참고자료는 기존 기준 그대로
function shouldAttemptMetarCollection(remainingMs) {
  return remainingMs >= METAR_MIN_BUDGET_MS;
}
function shouldAttemptLowPriorityReferenceData(networkIssueDetected, remainingMs) {
  return !networkIssueDetected && remainingMs >= REFERENCE_DATA_MIN_BUDGET_MS;
}

/* ===================== [24시간 감시 확대] (추가 기능, 기본은 꺼짐) =====================
   MONITOR_24H_ENABLED가 false(기본값)이면 아래는 전혀 호출되지 않고 기존 16:00~05:00 감시만
   그대로 동작한다(실행 간격도 매시간 그대로). true로 바뀌면 운영 계획대로 24시간 내내,
   30분 간격으로 돈다(Apps Script 트리거를 "매시 정각·30분 2회"로 바꿔야 함 — docs/ 전환 절차
   참고):
   - 감시 시간대 게이트(inMonitorWindow, main() 0번) 자체가 24시간 전체로 열린다(시간대 제한 없음).
   - 중복 실행 방지(alreadyRanThisHour)가 "시" 대신 "30분 구간"(:00~:29 / :30~:59) 단위로 바뀐다.
   - 실행 공백 감지(detectExecutionGap)도 시간대 제한 없이 직전 실행과의 공백만 본다(2시간
     임계값은 그대로 — 30분 간격 기준 최대 3~4회 연속 누락까지 허용하는 셈이라 다소 느슨할 수
     있음, 운영 전환 뒤 실제 빈도를 보고 조정 여부를 판단할 것).
   - 12~04시: 기존처럼 다음/당일 새벽 판정(변경 없음).
   - 05~11시: "지금~12시 결빙 지속/새 결빙" 감시 — 이미 짜여 있는 icingRunJudge/judge() 파이프라인을
     그대로 재사용한다(대상일 계산은 같은 computeTarget, 판정 자체는 바뀌지 않음 — 이 시간대에
     '언제 실행하느냐'만 다르다). 알림 문구만 "아침 결빙 지속/해소"로 다르게 고른다(아래 메시지
     빌더 참고). 발송 빈도(반복 금지·해소 1통) 등 기존 alert_kind 상태기계와의 결합은
     decideAlertKind()가 담당하고, main()이 이미 그 결과(kind)로 메시지를 분기한다(아래 kind
     분기 참고 — 더 이상 "연결 미완료" 상태가 아니다).
   - 11~16시: 05~11시와 같은 파이프라인(결빙 지속/해소 감시 대상이 아니며, inMorningWindow 조건
     [kstHour>=5 && kstHour<11]에 안 들어 decideAlertKind는 initial/escalate/cleanup과 같은 기존
     로직으로 판단한다 — 즉 이 구간 전용 알림 종류는 없고, 전 시간대 공통인 daytime_snow만 해당).
   - 전 시간대: 앞으로 6시간 내 눈·진눈깨비(PTY 2·3·6·7) 또는 1℃ 이하 비 예보가 있으면 '주의' 이상
     (sixHourSnowOrFreezingRainUpgrade가 그 판단만 하고, 실제 level 반영은 main()이 한다). */
const MONITOR_24H_ENABLED = true; // 운영 전환 완료(2026-12-16) — Apps Script 트리거가 아직
// 30분마다·전 시간대 mode=judge로 안 바뀌었으면(담당자가 직접 변경해야 함), 05~15시는 여전히
// mode=collect로 호출되어(이 분기는 MONITOR_24H_ENABLED와 무관하게 판정 전에 즉시 반환) 실질
// 효과가 없고, 16~04시도 여전히 매시간 1회만 호출되는 동안은 아래 24시간/30분 관련 로직이
// 안전하게(동작 변화 없이) 대기만 한다 — Apps Script 쪽 변경이 끝나야 전 시간대 30분 감시가
// 실제로 시작된다.

/* 그 target(targetIso)에 대해 이미 그 alert_kind로 실제 발송된 기록이 있는지(반복 발송 금지,
   수동 테스트는 집계 제외) — maxAlertedLevel·lastAlertEntry와 같은 패턴. */
function alertKindSentForTarget(log, targetIso, kind) {
  return log.some(e => e.target === targetIso && e.sent && !e.is_manual && e.alert_kind === kind);
}

/* [강설 재알림] 그 대상일에 가장 최근 발송된 daytime_snow 알림이 기록해 둔 강설 구간의
   종료 시각(snow_window_end, appendIcingLog가 snowHit.endTime을 그대로 저장)을 ms로 돌려준다
   — 재알림 여부를 판단할 "앞 구간이 언제 끝났는지"의 기준. 기록이 없으면(구버전 기록 등) null. */
const DAYTIME_SNOW_REALERT_GAP_MS = 3 * 3600000; // 앞 구간 종료 후 3시간 이상
function parseKstDisplayMs(s, icing) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return null;
  return icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

function lastDaytimeSnowWindowEndMs(log, targetIso, icing) {
  const sent = log.filter(e => e.target === targetIso && e.sent && !e.is_manual
    && e.alert_kind === 'daytime_snow' && e.snow_window_end);
  if (!sent.length) return null;
  const last = sent[sent.length - 1];
  return parseKstDisplayMs(last.snow_window_end, icing);
}

/* [2026-12-21 수정, 2차] 05~11시 "결빙 지속/해소"는 예보 판정(res.level)이 아니라 실측만으로
   판단한다 — 2026-12-21 05:23 실측 지면 3.4℃·METAR 기온 2℃·이슬점 0℃(습구온도 영상)였는데도
   예보 판정(증발냉각 주의, res.level>=2)만으로 morning_persist가 나간 헛경보가 계기.
   북부산 실측 지면온도가 있으면(real/real_delayed) 그 값만으로 판단한다(≤0℃ 지속, 아니면
   해소) — METAR 습구온도는 지면 실측이 없을 때만 보조로 쓴다. 1차 수정(지면·METAR를 OR로
   같이 보는 방식)은 07~08시 지면 3.1·2.4℃(영상)인데 METAR(정수 T=2/Td=-2) 습구온도만
   -0.14℃로 떨어져 '지속'으로 뒤집히는 또 다른 헛경보를 만들었다 — 지면 실측이 METAR보다
   항상 우선한다(실제 노면 상태를 더 직접 반영). 신선도 기준(real ≤2.5h, real_delayed
   2.5~3.5h)은 buildRecentGroundTs·buildRecentMetar가 이미 적용한 것을 그대로 쓴다. 지면·
   METAR 둘 다 실측이 없으면 null을 돌려줘 호출측이 기존 예보 판정(res.level>=2)으로
   대체하게 한다. */
function morningStillIcyFromObs(recentGroundTs, recentMetar, icing) {
  const groundReal = recentGroundTs
    && (recentGroundTs.source === 'real' || recentGroundTs.source === 'real_delayed')
    && typeof recentGroundTs.value === 'number';
  if (groundReal) return recentGroundTs.value <= 0;

  const metarReal = recentMetar
    && (recentMetar.source === 'real' || recentMetar.source === 'real_delayed')
    && recentMetar.value && typeof recentMetar.value.T === 'number'
    && typeof recentMetar.value.RH === 'number'
    && icing && typeof icing.icingWetbulb === 'function';
  if (metarReal) {
    const tw = icing.icingWetbulb(recentMetar.value.T, recentMetar.value.RH);
    if (typeof tw === 'number') return tw <= 0;
  }
  return null; // 실측 없음 — 호출측에서 예보 판정으로 대체
}

/* 감시 시간대 게이트 판단도 decideAlertKind와 같은 이유로 순수 함수로 분리(monitor24hEnabled를
   인자로 받아, 실제 운영 플래그를 건드리지 않고 0~23시 전체를 테스트할 수 있게 함).
   false면 기존 16~04시 그대로, true면 24시간 전체(시간대 제한 없음). */
function isInMonitorWindow(monitor24hEnabled, kstHour) {
  return monitor24hEnabled ? true : (kstHour >= 16 || kstHour < 5);
}

/* [알림 발송 시간 규칙 정리, 2026-12-29] 자동 실행에만 적용되는 발송 시간대 규칙 — 시각은
   전부 상수로 둔다(앞서 받았던 07시·08시 기준 야간 제한 지시는 전부 이 내용으로 대체).
   - 낮 보류(DAY_HOLD): 12:00~15:59, 내일 대상 결빙 경보(initial·escalate·re_escalate)를
     보류하고 16시 이후 첫 성공 판정에서 그때 단계로 1회 발송.
   - 야간 보류(NIGHT_HOLD): 22:00~07:59, 결빙 해소·재결빙·기상특보(대설 해제·한파 발표·해제)를
     보류하고 08시 이후 유효하면 1회 발송(강설 알림·대설 특보 발표는 시간과 무관하게 즉시).
   - 08시대 특수 조건(MORNING_CONDITION_H): 주의(2) initial·re_escalate는 북부산 실측 지면온도
     등(morningStillIcyFromObs)이 아직 얼어 있을 때만 발송, 해소는 판정도 '정상'이어야 발송. */
const DAY_HOLD_START_H = 12;
const DAY_HOLD_END_H = 16; // 보류: [12,16) — 16시부터 정상 발송
const NIGHT_HOLD_START_H = 22;
const NIGHT_HOLD_END_H = 8; // 보류: [22,24) ∪ [0,8) — 8시부터 정상 처리
const MORNING_CONDITION_H = 8;
function isDayHoldHour(kstHour) { return kstHour >= DAY_HOLD_START_H && kstHour < DAY_HOLD_END_H; }
function isNightHoldHour(kstHour) { return kstHour >= NIGHT_HOLD_START_H || kstHour < NIGHT_HOLD_END_H; }
/* 08시대 주의(2) initial·re_escalate·해소 조건 — 위험(3)이거나 08시가 아니면 항상 통과.
   실측이 없으면(null) 판정대로(통과) 보낸다 — 호출측이 "주의(2)"에만 넘겨준다는 전제. */
function morning8GateOk(kstHour, recentGroundTs, recentMetar, icing) {
  if (kstHour !== MORNING_CONDITION_H) return true;
  const obsIcy = morningStillIcyFromObs(recentGroundTs, recentMetar, icing);
  if (obsIcy === null) return true;
  return obsIcy === true;
}

/* [해소 조건 보강, 2026-12-30] 08:00~11:59 결빙 해소 판단에 쓸 덕천종점(15212) 최근 노면온도 —
   road15212Shadow()가 이전 실행들에서 이미 채워 둔 캐시만 읽는다(발송을 늦추지 않기 위해
   여기서 새로 네트워크 조회를 하지 않음 — 그 수집 자체가 발송이 끝난 뒤로 미뤄져 있음).
   가장 최근 캐시 항목의 수집 시각(키)이 지금으로부터 60분 이내이고, 같은 값이 길게 반복되는
   "멈춘 값"(detectRoad15212StaleStreak)이 아닐 때만 유효(fresh:true)로 본다. */
const ROAD15212_RESOLVE_FRESH_MS = 60 * 60000;
function buildRecentRoad15212(nowMs) {
  const cache = loadRoad15212Cache();
  const keys = Object.keys(cache).map(Number).sort((a, b) => b - a);
  if (!keys.length) return { tr1: null, fresh: false, ageMs: null };
  const k = keys[0];
  const ageMs = nowMs - k;
  if (ageMs < 0 || ageMs > ROAD15212_RESOLVE_FRESH_MS) return { tr1: null, fresh: false, ageMs };
  const entry = cache[String(k)];
  const tr1 = road15212ValueOrNull(entry.tr1_raw);
  if (tr1 === null) return { tr1: null, fresh: false, ageMs };
  const streak = detectRoad15212StaleStreak(cache, k, tr1);
  if (streak.stale) return { tr1: null, fresh: false, ageMs, stale: true };
  return { tr1, fresh: true, ageMs };
}

/* [해소 조건 보강, 2026-12-30] 08:00~11:59에, 북부산 지면이 아직 0℃ 이하라도 공항 METAR
   기온과 덕천종점(15212) 노면온도가 둘 다 충분히 따뜻하면 '결빙 해소'로 본다 — 지면 센서
   한 지점의 국소적 결빙 지속보다, 공항 기온·노면온도가 보여 주는 실제 노면 상태를 우선한다.
   그날 강설 알림(daytime_snow)을 이미 보냈으면(쌓인 눈이 남아 있을 수 있어) 이 추가 조건은
   쓰지 않고 기존 지면 기준만 적용한다. */
const ROAD_AIR_RESOLVE_METAR_T_MIN = 3;
const ROAD_AIR_RESOLVE_ROAD_TR1_MIN = 5;
function roadAirResolveOk(kstHour, res, recentMetar, recentRoad15212, seasonLog, targetIso) {
  if (kstHour < MORNING_CONDITION_H || kstHour >= 12) return false;
  if (res.level >= 2) return false;
  if (alertKindSentForTarget(seasonLog, targetIso, 'daytime_snow')) return false;
  const metarReal = recentMetar
    && (recentMetar.source === 'real' || recentMetar.source === 'real_delayed')
    && recentMetar.value && typeof recentMetar.value.T === 'number';
  if (!metarReal || recentMetar.value.T < ROAD_AIR_RESOLVE_METAR_T_MIN) return false;
  if (!recentRoad15212 || !recentRoad15212.fresh || typeof recentRoad15212.tr1 !== 'number') return false;
  if (recentRoad15212.tr1 < ROAD_AIR_RESOLVE_ROAD_TR1_MIN) return false;
  return true;
}

/* 기상청 재조회 실패 상세(시도별 kind) 분류 — main()과 테스트가 함께 쓰는 순수 함수로 분리.
   [2026-12-23 수정] js/icing.js가 icingRunJudge 결과에 실패 원인을 res.error_kind(언더스코어)로
   담는데, 여기서 r.errorKind(언더스코어 없음)를 찾는 이름 불일치가 있어 timeout/network/http/code
   같은 실제 원인이 전부 버려지고 'stale_no_error_kind'로만 기록되던 버그를 고친다(필드명만 수정 —
   staleFlag가 true인데 error_kind가 끝내 없는 경우를 위한 'stale_no_error_kind' 자체는 그대로 둠). */
function weatherErrorKind(r, staleFlag) {
  if (r && r.error_kind) return r.error_kind;
  return staleFlag ? 'stale_no_error_kind' : 'critical_missing_no_error';
}

/* [2026-12-24 추가] kind==='network'일 때 세부 오류 코드(ECONNRESET/ETIMEDOUT/ENOTFOUND 등,
   Node의 err.code 또는 undici err.cause.code)도 weather_retry_details에 같이 남긴다 —
   15/57회 실패 중 14건이 구간 첫 실행(:07·:37)에 몰린 원인을 코드 수준에서 구분하기 위함.
   키·토큰·URL과 무관한 분류값이라 출력해도 안전하다. */
function weatherErrorCode(r) {
  return (r && r.error_code) || null;
}

/* alert_kind 판단을 main()과 테스트가 함께 쓰는 순수 함수로 분리(monitor24hEnabled를
   인자로 받아, 실제 운영 플래그(MONITOR_24H_ENABLED)를 건드리지 않고도 테스트할 수 있게 함). */
function decideAlertKind({ res, seasonLog, targetIso, kstHour, maxAlerted, recentGroundTs, recentMetar, recentRoad15212, monitor24hEnabled, snowHit, icing, todayIso }) {
  const inMorningWindow = monitor24hEnabled && kstHour >= 5 && kstHour < 11;
  // [알림 줄이기 보완 2차, 2026-12-28] currentLevel(가장 최근에 실제로 보낸 단계)이 역대 최고
  // (maxAlerted)보다 낮아진 적이 있어야 "하향·해제 뒤 재상향" 상태다 — 아침 창 상향(아래)·
  // 아침 창 억제·re_escalate·해소 중복 방지(아래) 모두 이 값을 쓰므로 맨 앞에서 한 번만 계산한다.
  const currentLevel = currentAlertedLevel(seasonLog, targetIso);
  if (monitor24hEnabled && snowHit && snowHit.trigger) {
    const alreadySent = alertKindSentForTarget(seasonLog, targetIso, 'daytime_snow');
    if (!alreadySent) return 'daytime_snow';
    // [강설 재알림, 2026-12-22 수정] 같은 대상일 안에서도, 앞서 알린 강설 구간이 끝난 지
    // 3시간 이상 지난 뒤 새 강설 구간이 다시 잡히면 1회 더 보낸다 — 강설이 끊겼다 다시
    // 오는 경우를 첫 알림 하나로 뭉개지 않기 위함.
    // 기준은 "새 구간의 시작 − 앞 구간의 종료"다(현재 시각 − 앞 구간 종료가 아님) — 현재
    // 시각을 기준으로 삼으면, 눈이 예보보다 길게 이어져 실행마다 endTime이 계속 뒤로 밀리는
    // 같은 강설을(끊긴 적이 없는데도) 실행 시각이 3시간 넘게 지났다는 이유만으로 새 강설로
    // 오인해 재발송하는 문제가 있었다. 구간 시작끼리 비교하면, 같은 강설이 이어지는 동안은
    // snowHit.startTime이 "지금부터 6시간 안"의 가장 이른 적중 시각으로 앞 구간 종료 전후에
    // 계속 가깝게 잡혀 재발송되지 않고, 실제로 그쳤다 다시 시작할 때만 새 시작 시각이
    // 앞 구간 종료보다 3시간 이상 뒤로 벌어진다.
    const prevEndMs = lastDaytimeSnowWindowEndMs(seasonLog, targetIso, icing);
    const newStartMs = parseKstDisplayMs(snowHit.startTime, icing);
    if (prevEndMs !== null && newStartMs !== null && newStartMs - prevEndMs >= DAYTIME_SNOW_REALERT_GAP_MS) {
      return 'daytime_snow';
    }
  }
  if (inMorningWindow && maxAlerted >= 2) {
    const obsIcy = morningStillIcyFromObs(recentGroundTs, recentMetar, icing);
    const groundStillIcy = obsIcy !== null ? obsIcy : res.level >= 2;
    // [해소 조건 보강, 2026-12-30] 지면 센서는 아직 영하라도, 공항 기온·덕천 노면온도가 둘 다
    // 충분히 따뜻하면(roadAirResolveOk) 해소로 본다 — 조건을 만족하면 groundStillIcy가 true여도
    // stillIcy는 false로 내려가 아래 '해소' 분기로 흘러간다.
    const roadAirOverride = roadAirResolveOk(kstHour, res, recentMetar, recentRoad15212, seasonLog, targetIso);
    const stillIcy = groundStillIcy && !roadAirOverride;
    // [2026-12-21 3차 수정] '지속 → 해소'는 정상 순서이므로 둘 다 보낸다(각자 하루 한 번).
    // '해소 → 지속'은 보통 METAR 건조화 등으로 습구온도만 잠깐 오르내려 생기는 번복이므로
    // 막되, 북부산 실측 지면온도가 실제로 ≤0℃로 내려간 경우(groundReal 기준)만 진짜 재결빙으로
    // 보고 1회 허용한다 — morningStillIcyFromObs는 지면 실측이 있으면 이미 그 값만으로
    // stillIcy를 정하므로, 여기서 다시 groundReal을 보는 건 "그 stillIcy=true가 지면 실측
    // 근거였는지"를 가리기 위함(metar만으로 다시 true가 된 경우는 허용하지 않음).
    const persistSent = alertKindSentForTarget(seasonLog, targetIso, 'morning_persist');
    const resolvedSent = alertKindSentForTarget(seasonLog, targetIso, 'morning_resolved');
    if (stillIcy && !persistSent) {
      // [05~08시 상향 누락 수정, 2026-12-28] 이 블록이 escalate·re_escalate를 확인하기 전에
      // 바로 '지속'을 반환해 버려서, 아침 창(05~11시) 안에서 단계가 올라가도(예: 간밤 주의 →
      // 06시 위험) 기록만 되고 실제로는 발송되지 않는 문제가 있었다. 05~08시(kstHour<9)에는
      // '지속'을 반환하기 전에 상향 여부부터 확인해 그 상태 변화를 먼저 알린다. 09~10시는
      // 기존대로(이미 지나간 아침 경보로 보고 상향도 보내지 않음, pastMorningWindowToday와
      // 같은 취지) 손대지 않는다.
      if (kstHour < 9) {
        if (res.level >= 2 && res.level > maxAlerted) return 'escalate';
        if (res.level >= 2 && currentLevel < maxAlerted && res.level > currentLevel
          && !alertKindSentForTarget(seasonLog, targetIso, 're_escalate')) {
          // [알림 발송 시간 규칙, 2026-12-29] 08시대 주의(2) re_escalate는 morning8GateOk가
          // 통과할 때만 보낸다(위험(3)·08시가 아니면 항상 통과) — false면 여기서 반환하지
          // 않고 아래로 흘러보내 '지속'(morning_persist, 기록만)으로 처리되게 한다.
          if (res.level !== 2 || morning8GateOk(kstHour, recentGroundTs, recentMetar, icing)) return 're_escalate';
        }
      }
      // [알림 줄이기, 2026-12-28] '지속'(정상 순서: 지속이 먼저)은 더 이상 카톡으로 보내지
      // 않는다 — main()이 이 kind를 messages=null로 처리해 판정 기록에만 남긴다(근거는
      // 결빙예측 페이지에서 확인). persistSent는 실제로는 더 이상 sent:true로 쌓이지 않으므로
      // 이 분기는 사실상 매번 그대로 반복해서 돌아오지만, 그게 의도된 동작이다.
      if (!resolvedSent) return 'morning_persist';
      // '해소 → 지속'은 보통 METAR 건조화 등으로 습구온도만 잠깐 오르내려 생기는 번복이므로
      // 막되, 북부산 실측 지면온도가 실제로 ≤0℃로 내려간 경우(groundReal 기준)만 진짜
      // 재결빙으로 보고 1회('morning_reicing'으로 별도 추적) 허용한다.
      const reicingSent = alertKindSentForTarget(seasonLog, targetIso, 'morning_reicing');
      if (reicingSent) return null;
      const groundReal = recentGroundTs
        && (recentGroundTs.source === 'real' || recentGroundTs.source === 'real_delayed')
        && typeof recentGroundTs.value === 'number';
      if (groundReal && recentGroundTs.value <= 0) {
        // [거짓 재결빙 방지, 2026-12-30] 북부산 지면 실측 하나만으로 재결빙을 단정하지 않고,
        // 덕천 노면온도(유효하면 그 값) 또는 공항 METAR 기온(노면값이 없으면)으로 한 번 더
        // 확인한다 — 둘 다 없으면(실측 전부 없음) 보내지 않는다.
        const roadValid = recentRoad15212 && recentRoad15212.fresh && typeof recentRoad15212.tr1 === 'number';
        let reicingConfirmed;
        if (roadValid) {
          reicingConfirmed = recentRoad15212.tr1 <= 0;
        } else {
          const metarReal = recentMetar
            && (recentMetar.source === 'real' || recentMetar.source === 'real_delayed')
            && recentMetar.value && typeof recentMetar.value.T === 'number';
          reicingConfirmed = metarReal && recentMetar.value.T <= 0;
        }
        if (reicingConfirmed) {
          // [알림 발송 시간 규칙, 2026-12-29] 재결빙도 야간 보류(22:00~07:59) 대상 — 보류
          // 중엔 'held_night'로 기록만 하고 08시 이후 다시 계산될 때(reicingSent 여전히
          // false) 보낸다.
          return isNightHoldHour(kstHour) ? 'held_night' : 'morning_reicing';
        }
      }
      return null;
    }
    // [해제 뒤 해소 중복 수정, 2026-12-28] currentLevel<2는 가장 최근에 실제로 보낸 상태가
    // 이미 '주의 미만'(cleanup으로 완전 해제를 알렸음)이라는 뜻이다 — 그 뒤에 또 '결빙
    // 해소'를 보내면 이미 보낸 해제와 같은 내용을 중복으로 알리는 셈이라 막는다. 위험→주의로만
    // 하향한 경우(currentLevel=2, 2 미만이 아님)나 해제 뒤 re_escalate를 보낸 경우(currentLevel이
    // 다시 >=2로 갱신됨)는 이 조건에 걸리지 않아 해소가 정상적으로 나간다.
    if (!stillIcy && !resolvedSent && currentLevel >= 2) {
      // [알림 발송 시간 규칙, 2026-12-29] 해소도 22:00~07:59는 야간 보류(08시 이후 재계산돼
      // 그때 조건도 맞으면 보낸다) — 08시대는 추가로 res.level<2(판정도 '정상')일 때만 보낸다.
      // 09시 이후는 기존 조건(stillIcy·resolvedSent·currentLevel)만으로 그대로 보낸다.
      if (isNightHoldHour(kstHour)) return 'held_night';
      if (kstHour === MORNING_CONDITION_H && res.level >= 2) return 'held_morning8';
      return 'morning_resolved';
    }
    return null;
  }
  // [늦은 해소 알림, 2026-12-28] 아침 창(05~11시)이 끝날 때까지 지면이 녹지 못하면(흔한 패턴)
  // inMorningWindow가 11시에 닫혀 버려 그날 '결빙 해소' 알림 자체가 영구히 빠졌다. 11시대에
  // 한 번 더 확인해, 그날 아침 경보를 보냈는데(maxAlerted>=2) 아직 해소를 못 보냈고 지면 실측이
  // 있으면서(source 'real'/'real_delayed' — 멈춘 값(stale)·실측 없음(none)은 제외) 0℃를
  // 초과했으면 1회 보낸다. morning_resolved 알림 종류·1일 1회 캡을 그대로 재사용한다(main()이
  // kstHour로 "늦은 해소"인지 구분해 문구만 다르게 쓴다).
  // [12:00 이후 해소 중단, 2026-12-30] computeTarget이 정오(kstHour>=12)에 대상일을 내일로
  // 넘기므로 targetIso===todayIso 조건은 사실상 kstHour===11에서만 참이다(12시부터는 target이
  // 이미 내일이라 이 조건 자체가 거짓) — 과거엔 kstHour<=14까지 범위를 열어 뒀었지만(죽은
  // 조건이었음, decideTodayLateResolve라는 별도 경로가 정오 이후 "오늘" 대상을 명시로 다시
  // 계산해 그 범위를 실제로 커버했다) 그 별도 경로를 제거하면서 범위를 11시대 하나로 명확히
  // 좁힌다 — 11시대 이후(정오~14시)에는 오늘 대상 해소를 더 이상 보내지 않는다.
  // [해제 뒤 해소 중복 수정, 2026-12-28] currentLevel>=2 조건 추가 — 이미 cleanup으로 완전
  // 해제를 알린 뒤라면(currentLevel<2) 11~14시 늦은 해소도 중복이므로 보내지 않는다(05~11시
  // 블록과 동일한 취지).
  const lateResolveWindow = monitor24hEnabled && targetIso === todayIso && kstHour === 11;
  if (lateResolveWindow && maxAlerted >= 2 && currentLevel >= 2 && !alertKindSentForTarget(seasonLog, targetIso, 'morning_resolved')) {
    const groundReal = recentGroundTs
      && (recentGroundTs.source === 'real' || recentGroundTs.source === 'real_delayed')
      && typeof recentGroundTs.value === 'number';
    if (groundReal && recentGroundTs.value > 0) return 'morning_resolved';
    // [해소 조건 보강, 2026-12-30] 11시대도 08~11:59 구간에 포함되므로 같은 추가 조건 적용.
    if (roadAirResolveOk(kstHour, res, recentMetar, recentRoad15212, seasonLog, targetIso)) return 'morning_resolved';
  }
  // [아침 창 지난 뒤 새 경보 억제, 2026-12-22] 아침 기준 유형(①~⑦, 00~08시 조건)은 대상일이
  // 바뀌기 전(정오 이전, computeTarget 기준 "오늘")이라도 09시 이후면 그 아침은 이미 지나간
  // 뒤라 현장에서 지금 취할 수 있는 조치가 없다 — 2026-12-22 09:23 재결빙 initial(그 전날
  // 저녁 예보가 실측과 달랐던 탓)처럼, 이미 끝난 아침에 대해 뒤늦게 "위험"이라고 알리는 혼란을
  // 막는다. ⑧저녁결빙(그날 저녁을 내다보는 유형)이 조금이라도 섞여 있으면 시각과 무관하게
  // 기존대로 보낸다(res.types에 '저녁결빙'이 있으면 억제하지 않음). 지속·해소·강설·특보 등
  // 다른 알림 종류는 이 블록보다 위에서 이미 처리됐거나(daytime_snow) 이 조건(level>=2 &&
  // maxAlerted<2 또는 상향)과 모양이 달라 영향받지 않는다.
  // [알림 줄이기 보완 2차, 2026-12-28] re_escalate(아래)가 낼 알림도 같은 규칙으로 억제한다 —
  // 09시 이후에는 그날 아침에 대해 "다시 상향됐다"는 알림도 이미 지나간 아침 경보일 뿐이다.
  const pastMorningWindowToday = monitor24hEnabled && targetIso === todayIso && kstHour >= 9
    && !(Array.isArray(res.types) && res.types.includes('저녁결빙'));
  if (pastMorningWindowToday
    && ((res.level >= 2 && maxAlerted < 2)
      || (res.level >= 2 && res.level > maxAlerted && maxAlerted >= 2)
      || (res.level >= 2 && currentLevel < maxAlerted && res.level > currentLevel))) {
    return 'suppressed_after_morning';
  }
  // [알림 발송 시간 규칙, 2026-12-29] 낮 보류(12:00~15:59) — 내일 대상 결빙 경보는 주의·위험
  // 모두 보류하고 16시 이후 첫 성공 판정에서 그때 단계로 1회 발송한다. 보류 기록은 sent=false로
  // 남아 maxAlerted·currentLevel에 "보냄"으로 잡히지 않으므로, 다음 판정이 조건을 다시 계산해
  // 밀린 알림을 쌓지 않고 그때그때의 단계로만 1회 나간다(main()이 held_daytime을 로그만 남김).
  const dayHoldWindow = monitor24hEnabled && isDayHoldHour(kstHour);
  if (res.level >= 2 && maxAlerted < 2) {
    // [알림 발송 시간 규칙, 2026-12-29 / 2026-12-30 버그 수정] 08시대 주의(2) 첫 경보(initial)만
    // morning8GateOk가 통과할 때 보낸다 — false면 held_morning8로 기록만(다음 판정에서 다시
    // 계산). 위험(3)은 res.level===2 조건에 걸리지 않아 조건 없이 그대로 발송된다(이전에는
    // 단계 구분 없이 적용해 08시대 첫 위험까지 지면 영상이면 보류되는 버그가 있었다).
    if (res.level === 2 && !morning8GateOk(kstHour, recentGroundTs, recentMetar, icing)) return 'held_morning8';
    return dayHoldWindow ? 'held_daytime' : 'initial';
  }
  if (res.level >= 2 && res.level > maxAlerted && maxAlerted >= 2) return dayHoldWindow ? 'held_daytime' : 'escalate';
  // [알림 줄이기 보완, 2026-12-28 / 2차 수정] 하향·해제(cleanup) 발송 뒤 다시 '주의' 이상이
  // 되면 1회 재알림한다. maxAlertedLevel(역대 최고 단계)만 보면 한 번 오른 날은 계속 그 단계로
  // 남아, 21시에 해제(또는 하향)를 보낸 뒤 다시 올라가도 escalate(res.level>maxAlerted) 조건을
  // 못 만족해(맥스와 같거나 낮은 단계라) 아무 알림도 나가지 않는 버그가 있었다.
  // [2차 수정] 처음엔 currentLevel<2(주의 미만으로 떨어진 경우)만 다뤘는데, 위험(3)→주의(2)로
  // 하향한 뒤 다시 위험(3)이 되는 경우(currentLevel=2, 2 미만이 아님)도 안 나가는 같은 문제가
  // 있어, "역대 최고보다 낮아진 뒤 그보다(또는 그 전 단계보다) 다시 오르는" 일반형으로 넓힌다 —
  // currentLevel<maxAlerted(하향·해제가 있었음) && res.level>currentLevel(그보다 다시 오름).
  // 역대 최고보다 더 높이 올라가는 경우(위 escalate, currentLevel===maxAlerted일 때만 가능)와는
  // 겹치지 않는다.
  if (res.level >= 2 && currentLevel < maxAlerted && res.level > currentLevel
    && !alertKindSentForTarget(seasonLog, targetIso, 're_escalate')) {
    return dayHoldWindow ? 'held_daytime' : 're_escalate';
  }
  // [24시간 전환 점검] 'cleanup'은 'initial'/'escalate'와 달리 재발송을 스스로 막는 상태 변화가
  // 없다(res.level<=maxAlerted 조건은 발송 후에도 그대로 참으로 남는다) — 매시간 1회 실행일 때는
  // kstHour===21에 해당하는 실행이 하루 1번뿐이라 우연히 안전했지만, MONITOR_24H_ENABLED(30분
  // 간격)에서는 21:00·21:30 두 번 다 이 조건을 만족해 같은 날 cleanup이 중복 발송될 수 있었다
  // — 다른 종류(daytime_snow 등)와 같은 alertKindSentForTarget 가드를 추가해 막는다.
  // [알림 줄이기, 2026-12-28] 단계가 그대로(res.level === maxAlerted)면 보낼 내용이 없으므로
  // 더는 cleanup을 보내지 않는다 — 하향(res.level < maxAlerted)·완전 해제일 때만 발송.
  if (kstHour === 21 && maxAlerted >= 2 && res.level < maxAlerted
    && !alertKindSentForTarget(seasonLog, targetIso, 'cleanup')) return 'cleanup';
  return null;
}

/* [12:00 이후 해소 중단, 2026-12-30] 과거엔 정오를 넘겨 computeTarget이 대상일을 "내일"로
   넘긴 뒤(11~14시) "오늘" 아침 경보의 해소를 결빙 판정(내일 기준)과 별개로 다루기 위해
   decideTodayLateResolve라는 독립 경로를 뒀었다. 이제 오늘 대상 해소는 11시대까지만
   보내기로 정리하면서(decideAlertKind의 lateResolveWindow가 kstHour===11로 그 전부를
   커버한다) 이 경로 자체를 제거했다 — 12:00 이후에는 더 이상 오늘 대상 해소를 보내지 않는다. */

/* 지금부터 6시간 안에 눈 계열(PTY 2=비/눈, 3=눈, 6=빗방울눈날림, 7=눈날림) 또는 1℃ 이하에서
   내리는 비(PTY 1, T<=1)가 예보에 있으면 '주의' 이상으로 올릴 근거를 돌려준다.
   forecastHourly: res.forecast_hourly(icingRunJudge가 덧붙인 {dt,T,REH,PTY,PCP} 배열). */
const SNOW_LIKE_PTY = [2, 3, 6, 7];
function sixHourSnowOrFreezingRainUpgrade(forecastHourly, nowMs, icing) {
  if (!Array.isArray(forecastHourly) || !forecastHourly.length) return { trigger: false };
  const horizon = nowMs + 6 * 3600000;
  const hits = forecastHourly.filter(h => {
    const m = String(h.dt || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) return false;
    const t = icing.icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (t < nowMs || t > horizon) return false;
    const pty = h.PTY || 0;
    if (SNOW_LIKE_PTY.includes(pty)) return true;
    if (pty === 1 && h.T !== null && h.T !== undefined && h.T <= 1) return true;
    return false;
  });
  if (!hits.length) return { trigger: false };
  const first = hits[0], last = hits[hits.length - 1];
  const isSnow = hits.some(h => SNOW_LIKE_PTY.includes(h.PTY || 0));
  // 신적설(SNO) — 결빙 판정에는 전혀 반영하지 않고, 강설 알림 문구에 "눈 n cm 예상"으로만 덧붙인다.
  // 값이 없거나(옛 자료·판정 미반영 경로) 0이면 문구에 추가하지 않는다.
  const maxSno = hits.reduce((m, h) => Math.max(m, Number(h.SNO) || 0), 0);
  return {
    trigger: true, isSnow,
    startTime: first.dt, endTime: last.dt,
    snoCm: isSnow && maxSno > 0 ? maxSno : null,
    reason: `앞으로 6시간 내 ${isSnow ? '눈·진눈깨비' : '1℃ 이하 비'} 예보(${first.dt.slice(11, 16)}~${last.dt.slice(11, 16)})`,
  };
}

/* [아침 결빙 지속] 05~11시 감시에서, 지난밤 이미 주의 이상으로 발송했는데 현재도 여전히
   주의 이상인 경우 — 반복 발송 금지 원칙과 같은 틀로, main() 쪽에서 상태(maxAlerted)를
   보고 호출 여부를 결정한다(이 함수 자체는 문구만 만든다). */
/* opts.reicing: '해소' 발송 뒤 지면 실측이 다시 0℃ 이하가 된 "진짜 재결빙"(kind=morning_reicing)
   전용 문구 — 평소 '지속'(kind=morning_persist, 2026-12-28부터 카톡 미발송·기록만)과 구분. */
function buildMorningPersistMessage(res, nowHHMM, icing, opts) {
  const reicing = !!(opts && opts.reicing);
  const header = fmtHeaderDate(res.target);
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${header} ${reicing ? '재결빙' : '결빙 지속'} 「${res.level_name}」` },
    { text: `■현황: ${res.action}`, trimmable: true },
    { text: reicing
      ? `·지금(${nowHHMM}) 기준 결빙 해소 후 노면이 다시 얼었습니다`
      : `·지금(${nowHHMM}) 기준 새벽 결빙 조건이 아직 풀리지 않았습니다` },
    res.level >= 2 ? { text: `■조치: ${icing.icingActionText(res)}` } : null,
  ].filter(Boolean));
}

/* [결빙 해소] 05~11시 감시에서 주의 이상이었다가 정상·관심으로 내려간 최초 시점에 1통만 발송 */
function buildResolvedMessage(res, nowHHMM, opts) {
  const header = fmtHeaderDate(res.target);
  // [늦은 해소 알림, 2026-12-28] 11~14시대에 뒤늦게 보내는 해소는 "오늘 아침 결빙 해소"로
  // 명시해, 다음 날 새벽에 대한 경보로 오인되지 않게 한다(opts.late — main()이 kstHour로 판단).
  const title = (opts && opts.late) ? `${header} 오늘 아침 결빙 해소` : `${header} 결빙 해소`;
  // [해소 문구 수정, 2026-12-30] 예보 판정(res.level)은 아직 주의·위험인데 실측(지면·공항
  // 기온·노면온도)이 보여 주는 근거로 해소를 보내는 경우, "「주의」/「위험」 상태입니다"라고
  // 쓰면 방금 전 경보와 모순돼 보인다 — 그 경우만 문구를 바꾼다(정상·관심이면 기존 그대로).
  const statusLine = res.level >= 2
    ? `·지금(${nowHHMM}) 기준 실측 기준 노면이 회복된 것으로 보입니다`
    : `·지금(${nowHHMM}) 기준 노면이 회복돼 「${res.level_name}」 상태입니다`;
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] ${title}` },
    { text: statusLine, trimmable: true },
    { text: '→ 이후 특이사항 없으면 추가 알림 없이 종료합니다' },
  ]);
}

/* [주간 강설] 전 시간대 공통 — 6시간 내 눈·진눈깨비 예보를 처음 포착했을 때 1통(시작~종료 예상 포함) */
function buildDaytimeSnowMessage(hit, nowHHMM) {
  return composeWithLimit([
    { text: `[김해공항 노면결빙 예보] 주간 강설 예보 안내 (${nowHHMM} 확인)` },
    { text: `·${hit.reason}${hit.snoCm ? ` (눈 ${hit.snoCm}cm 예상)` : ''}`, trimmable: true },
    { text: '→ 운항·보행 노면에 눈이 쌓이거나 얼 수 있음, 제설 대비' },
  ]);
}

/* ===================== 메인 =====================
   더 이상 16:30/21:00 슬롯이 없다 — 구글 Apps Script가 매시간(16~04시, 정각이 아닌
   임의의 분·실패 시 최대 3회 재시도) workflow_dispatch(mode=judge)를 호출하고
   (GitHub 자체 schedule은 Apps Script가 멈췄을 때의 보조 안전망), 매 실행이 스스로
   "오늘 대상일에 대해 지금 무엇을 보낼지"(초기/상향/정리(21:30)/반복-무발송)를 정한다. */
async function main() {
  startRunBudget(); // 전체 실행 시간 예산(15분) 기준 시각 — 이 실행 전체에서 재시도 생략 여부를 판단하는 기준이 된다
  const kmaKey = cleanSecret(process.env.KMA_SERVICE_KEY);
  const kakaoRestKey = cleanSecret(process.env.KAKAO_REST_KEY);
  const kakaoClientSecret = cleanSecret(process.env.KAKAO_CLIENT_SECRET);
  const kakaoRefreshToken = cleanSecret(process.env.KAKAO_REFRESH_TOKEN);
  const isManual = process.env.ICING_IS_MANUAL === 'true';
  const autoRetryDepth = Number(process.env.ICING_AUTO_RETRY_DEPTH) || 0; // 이번 실행 자체가 기상청 조회 실패로 자동 재요청된 것이면 1 이상

  if (!kmaKey) fail('KMA_SERVICE_KEY 시크릿이 없습니다.');
  if (!kakaoRestKey || !kakaoClientSecret || !kakaoRefreshToken) {
    fail('KAKAO_REST_KEY / KAKAO_CLIENT_SECRET / KAKAO_REFRESH_TOKEN 시크릿을 확인하세요.');
  }

  console.log(`실행 방식: ${isManual ? '수동 테스트' : '자동(정기)'}`);

  // 0-0) 지난 실행에서 끝내 못 보낸 이상 알림이 있으면 무엇보다 먼저 발송을 다시 시도한다
  // (원래 발생 시각을 문구 앞에 붙여 "알림 지연 발송"으로 표시 — 성공하면 이월 기록 삭제).
  const pendingCountBefore = loadPendingAnomalyAlerts().length;
  try {
    await flushPendingAnomalyAlerts(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
  } catch (e) {
    console.log(`이월 이상 알림 처리 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }
  // 이월 파일이 이번 실행에서 바뀌었으면(발송 성공으로 비워졌거나 새 항목이 생겼거나) — 그
  // 뒤에 이 실행이 "판정 자체는 건너뜀(ran=false)"으로 끝나더라도, data/pending-anomaly-alerts.json
  // 변경분만큼은 커밋 단계가 집어가야 한다(안 그러면 다음 실행에서 이월 알림이 통째로 사라짐).
  const pendingFlushChanged = loadPendingAnomalyAlerts().length !== pendingCountBefore;
  // checkWeatherWarningAlert()가 data/weather-warning-state.json을 바꾸면(아래에서 갱신) —
  // 판정 자체는 건너뛰는(ran=false) 실행이라도 그 변경분만큼은 커밋 단계가 집어가야 한다
  // (pendingFlushChanged와 같은 이유).
  let weatherWarningChanged = false;
  const setRanOutput = (v) => setStepOutput('ran', (v === 'true' || pendingFlushChanged || weatherWarningChanged) ? 'true' : 'false');

  const icing = loadIcingModule(kmaKey);
  // ICING_NOW_MS: 운영 중엔 쓰지 않음. 감시 시간대 게이트·중복 실행 등을 실제 네트워크 호출 없이
  // 검증할 때만 현재 시각을 강제로 지정하는 테스트용 통로(설정 안 하면 평소처럼 실제 시각을 쓴다).
  const nowMs = process.env.ICING_NOW_MS ? Number(process.env.ICING_NOW_MS) : icing.icingKstNowMs();
  const nowDisplay = icing.icingFmtDateTime(nowMs);
  const kstHour = icing.icingKstDateParts(nowMs).h;
  const nowHHMM = nowDisplay.slice(11, 16);

  // 점검 결과 미입력 알림(10시 실행에서만, mode=collect여도 돈다 — 그 시각의 실제 자동 실행이
  // collect이기 때문) — 판정·발송 흐름과 완전히 분리된 최선 노력 작업, 실패해도 아래로 진행.
  try {
    await checkFieldCheckReminder(nowMs, icing, kstHour, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
  } catch (e) {
    console.log(`점검 결과 미입력 알림 확인 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
  }

  // 기상특보(대설·한파) 알림 — 판정·발송 흐름과 완전히 분리된 최선 노력 작업, mode=collect여도
  // 돈다(특보 발표를 가장 빨리 알아채야 하므로 판정 모드를 기다리지 않음).
  let weatherWarningStateBefore;
  try { weatherWarningStateBefore = fs.readFileSync(WEATHER_WARNING_STATE_PATH, 'utf8'); } catch (e) { weatherWarningStateBefore = null; }
  try {
    await checkWeatherWarningAlert(nowHHMM, nowMs, isManual, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, kstHour);
  } catch (e) {
    console.log(`기상특보 알림 확인 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
  }
  try {
    const after = fs.readFileSync(WEATHER_WARNING_STATE_PATH, 'utf8');
    weatherWarningChanged = after !== weatherWarningStateBefore;
  } catch (e) {
    weatherWarningChanged = weatherWarningStateBefore !== null;
  }

  // mode=collect — 감시 시간대(16:00~05:00) 밖에서도 매시 돌아 공항 METAR만 live_obs.json에
  // 모아둔다(판정·알림·data/icing-log 기록 전혀 없음). 그림자 판정(shadow_metar)이 지나간
  // 시간의 METAR를 쓸 수 있으려면 하루 내내 빠짐없이 모아둬야 하기 때문 — 기존 판정 실행
  // (mode=judge, 기본값)의 흐름·시크릿 요구사항은 전혀 바뀌지 않는다.
  if (process.env.ICING_MODE === 'collect') {
    console.log('모드: collect — METAR만 수집하고 판정·발송 없이 종료합니다.');
    try {
      await collectLiveObs(nowMs, icing);
      setRanOutput('true'); // live_obs.json 변경분을 커밋 단계가 집어가도록
    } catch (e) {
      console.log(`수집 모드 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
      setRanOutput('false');
    }
    return;
  }

  // 시험발송(sample) — 수동 실행 전용. 실제 판정 대신 고정 예시를 그대로 보내고, 그 자리에서 끝낸다
  // (data/icing-log·알림 상태에는 전혀 손대지 않음 — 아래 흐름으로 절대 안 들어간다).
  const sample = process.env.ICING_SAMPLE;
  if (isManual && sample && sample !== 'none') {
    await runSampleSend(icing, sample, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, kstHour, nowHHMM);
    return;
  }

  // 0-1) API 키 만료 사전 알림 — 판정·발송 흐름과 완전히 별개(최선 노력, 실패해도 아래로 그대로 진행).
  //      하루 첫 실행(KST 16시대)에만 자동으로 확인한다. 수동 실행에서 test_expiry=true를 주면
  //      시간대와 무관하게 가장 급한 만료 1건을 즉시 시험발송한다.
  const testExpiry = process.env.ICING_TEST_EXPIRY === 'true';
  if (testExpiry || kstHour === 16) {
    try {
      await checkKeyExpiry(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, nowDisplay.slice(0, 10), testExpiry);
    } catch (e) {
      console.log(`키 만료 확인 실패(최선 노력이었음): ${e && e.message ? e.message : String(e)}`);
    }
  }

  // 0) 감시 시간대 밖의 자동 실행(GitHub schedule 보조 포함)은 판정·발송·기록 없이 바로 종료.
  //    수동 실행(Run workflow)만 시간과 관계없이 동작한다.
  //    [24시간 감시 확대, MONITOR_24H_ENABLED] 꺼짐(기본)이면 기존 16:00~05:00 그대로.
  //    켜지면 시간대 제한 없이 24시간 전체가 감시 창이다(05~11시 아침 결빙 지속/해소,
  //    11~16시도 포함 — 알림 문구·반복 금지 연결은 decideAlertKind()가 main() 안에서
  //    이미 수행한다, 아래 kind 분기 참고. 운영 전환 전 그림자 검증 단계에서는 호출되지 않는다).
  const inMonitorWindow = isInMonitorWindow(MONITOR_24H_ENABLED, kstHour);
  if (!isManual && !inMonitorWindow) {
    console.log(`건너뜀: 감시 시간대 밖(KST ${kstHour}시) 자동 실행 — 판정하지 않고 종료합니다.`);
    setRanOutput('false');
    return;
  }

  await runPreflightTests(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, nowDisplay);

  const target = computeTarget(icing, nowMs);
  const targetIso = icing.icingTargetIso(target);
  const seasonLog = loadSeasonLog(targetIso);

  // 1) 같은 시(hour)에 이미 실행된 기록이 있으면 아무것도 하지 않고 종료(수동 실행은 항상 진행)
  //    MONITOR_24H_ENABLED면 30분 간격 실행이므로 "시" 대신 "30분 구간" 단위로 중복을 본다.
  //    [10분 간격 전환, 2026-12-22] Apps Script 트리거가 30분 → 10분으로 바뀌어도 이 자체는
  //    그대로 둔다 — 같은 구간에 성공 판정이 없으면(실패만 있었거나 아직 한 번도 안 돌았으면)
  //    alreadyRanThisHour가 false를 반환해 아래로 내려가 그대로 실행된다(① 실패 구간은 다음
  //    10분 신호가 자동 재시도). 여기서 새로 추가하는 것은 "성공 판정이 이미 있어도, 그 뒤
  //    새 단기예보가 공개됐으면 그래도 실행"(②)뿐이다 — 판단 자체는 shouldSkipDuplicateJudge로
  //    분리해 테스트 가능하게 한다(tests/judge_10min_cadence.test.js).
  const dupLabel = MONITOR_24H_ENABLED ? `${nowDisplay.slice(0, 13)}시 ${Number(nowDisplay.slice(14, 16)) < 30 ? '전반(:00~:29)' : '후반(:30~:59)'}` : `${nowDisplay.slice(0, 13)}시`;
  if (!isManual) {
    const decision = shouldSkipDuplicateJudge(seasonLog, nowDisplay, nowMs, icing, MONITOR_24H_ENABLED);
    if (decision.skip) {
      console.log(`건너뜀: 중복 실행 — ${dupLabel}에 이미 성공 판정이 있고 새 단기예보 공개도 없어 종료합니다.`);
      setRanOutput('false');
      return;
    }
    if (decision.rerun) {
      console.log(`실행: ${dupLabel}에 이미 성공 판정이 있었지만 새 단기예보(${decision.latestBase.base_date} ${decision.latestBase.base_time}) 공개 — 재판정합니다.`);
    }
  }

  setRanOutput('true');

  // 2) 실행 공백 감지 — 감시 시간대(꺼짐이면 16~04시, MONITOR_24H_ENABLED면 24시간 전체) 안에서
  //    직전 실행과 2시간 넘게 비면 이상 알림
  const gapReason = detectExecutionGap(seasonLog, nowMs, kstHour, MONITOR_24H_ENABLED);
  if (gapReason) {
    await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '실행 공백', gapReason, nowDisplay);
  }

  // 3) 실황 캐시 파일 → 인메모리 localStorage 시드(매시간 실행 간 기상청 재조회를 "새로 지난 시간"만으로 줄임)
  //    시드하기 전에 빈 시간이 있으면 사상 AWS(904)로 먼저 메운다(icingCollectHours·icingJudge는 안 건드림).
  let obsCacheForSeed = loadObsCacheFile();
  try {
    obsCacheForSeed = await fillObsCacheGapsWithAws904(
      obsCacheForSeed, nowMs, target, icing, cleanSecret(process.env.KMA_APIHUB_KEY)
    );
  } catch (e) {
    console.log(`실황 캐시 보강 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }
  icing.__store.icing_obs_cache = JSON.stringify(obsCacheForSeed);

  // [AI 노면온도 보정] AI_RULE_ENABLED는 js/icing.js에서 기본 false(스위치 꺼짐).
  // 모델이 없거나 입력이 부족해도 기존 판정 흐름에는 전혀 영향 없다(judge()가 '판정 불가'로 둠).
  const aiModel = loadAiModel();
  const prevEveningGroundTs = findPrevEveningGroundTs(targetIso, icing);
  const recentGroundTs = buildRecentGroundTs(nowMs, icing);
  const recentMetar = buildRecentMetar(nowMs, icing);
  const recentRoad15212 = buildRecentRoad15212(nowMs);
  const metarPastHours = buildMetarPastHours(nowMs, icing);

  // [2026-12-23 추가] 북부산 지면온도가 같은 값으로 멈춰(GROUND_STALE_STREAK_HOURS 이상 연속)
  // 더 이상 신뢰하지 않게 된 경우 — 판정 자체는 기존 METAR 대체 경로로 계속 진행되므로 막지
  // 않고, 기존 이상 알림 틀(하루 1통, category로 중복 방지)로만 현장에 알린다.
  if (recentGroundTs.source === 'stale') {
    await sendAnomalyAlert(
      kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '북부산 지면온도 멈춤',
      `북부산 지면온도가 ${recentGroundTs.stale_streak_hours}시간째 ${recentGroundTs.stale_value}℃로 변화 없음 — 실측 대신 METAR로 대체 중`,
      nowDisplay,
    );
  }

  // 이번 실행에서 네트워크 문제(기상청 재조회·카카오 재시도 어느 쪽이든)를 한 번이라도 봤으면
  // true — 뒤의 참고자료 수집(METAR 실측 외의 95,76 시험 판정 등)을 건너뛸지 판단하는 데 쓴다.
  let networkIssueDetected = false;
  // 기상청 재조회 횟수·최종 성공 여부(재조회로 살아난 경우 포함) — 판정 기록에 그대로 남긴다.
  let weatherRetryAttempts = 0;
  let weatherRetryRecovered = null; // null=재조회 자체가 없었음(1차에서 바로 정상)
  // 시도별 실패 상세(API 이름·오류 종류·몇 번째 시도) — 키·토큰·URL은 절대 담지 않는다.
  // fetchWeatherData(forIcing:true)의 유일한 호출은 getVilageFcst(단기예보)뿐이므로 API 이름은
  // 항상 이것이고, kind는 js/api.js kmaFetch가 붙이는 timeout/network/http/code 중 하나다.
  // 실패 원인이 기상청 호출 자체의 오류가 아니라(예: 정상 응답인데 핵심 구간이 비어 있음)
  // errorKind가 없을 수도 있다 — 그 경우 'critical_missing_no_error'로 구분해 남긴다.
  const weatherRetryDetails = [];

  let res;
  try {
    res = await icing.icingRunJudge(target, undefined, aiModel, prevEveningGroundTs, recentGroundTs, { metarPastHours });
  } catch (e) {
    console.log('판정 단계: (기상청 자료 조회 실패)');
    const topExCode = (e && (e.code || (e.cause && e.cause.code))) || null; // ECONNRESET/ETIMEDOUT 등(키·URL 아님)
    appendFetchFailureLog(targetIso, `조회 실패: ${e.message}${topExCode ? ` (code=${topExCode})` : ''}`, nowDisplay, MONITOR_24H_ENABLED);
    if (shouldSendWeatherFailureAlert(seasonLog, nowMs)) {
      await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '기상청 조회 실패', '기상청 조회 실패', nowDisplay);
    } else {
      console.log('기상청 조회 실패 알림: 건너뜀(연속 실패 60분 미만 — 자동 회복 기대)');
    }
    await checkWeatherOutageAlert(seasonLog, nowMs, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
    try {
      saveObsCacheFile(pruneObsCache(JSON.parse(icing.__store.icing_obs_cache || '{}'), nowMs));
    } catch (e2) { /* 캐시 저장 실패는 치명적이지 않음 */ }
    // 판정을 못 해도(res가 없어 그림자 판정 등 참고 계산은 할 수 없지만) 공항 METAR 누적은
    // 끊기면 안 되므로 끝내기 전에 수집만큼은 해 둔다(이상 알림은 이미 위에서 먼저 보냈음).
    await collectLiveObsWithFailureCheck(nowMs, icing, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
    // 기상청 쪽 일시적 장애는 GitHub 저장소 소유자에게 실패 메일이 가는 fail()로 끝내지
    // 않는다 — 판정 기록(조회 실패 사유)과 이상 상황 카카오 알림(하루 1통)으로 이미
    // 충분히 통지되므로, 실행 자체는 정상 종료(exit 0) 처리한다.
    requestAutoRetryRun(isManual, autoRetryDepth, 'icingRunJudge 예외');
    console.log('기상청 자료 조회 실패 — 정상 종료(기록·이상 알림 완료)');
    return;
  }
  try {
    saveObsCacheFile(pruneObsCache(JSON.parse(icing.__store.icing_obs_cache || '{}'), nowMs));
  } catch (e) { console.log('실황 캐시 저장 실패(치명적이지 않음):', e.message); }

  // 목업·캐시된 옛 예보(stale — fetch failed·시간초과·5xx 등 어떤 원인이든 fetchWeatherData가
  // 결국 "실제 응답 아님"으로 떨어지면 전부 여기로 모인다) 또는 핵심 구간(전날 12시~당일 09시)
  // 자료가 3시간 넘게 비면 — 즉시 실패 처리하지 않고 30초 후 1회, 캐시를 거치지 않고
  // (bypassCache) 다시 조회한다.
  // [2026-12-29 축소] 기존엔 90초·3분·5분 3단계였으나, 12/22~28 기록 62건을 보면 같은 실행
  // 안의 재조회로 회복된 경우가 0건이고 다음 실행(보통 몇 분~10분 뒤)에서는 대부분 회복됐다 —
  // 같은 실행 안에서 길게 기다려봐야 성공률이 오르지 않고 실행 시간만 늘었다는 뜻이다. 그래서
  // 같은 실행 안의 재조회는 "혹시 수 초 사이 일시적 끊김이었나" 확인하는 최소 1회(30초)로
  // 줄이고, 그래도 실패하면 바로 기록·이상 알림 후 정상 종료하되, 자동 실행(수동 제외)에
  // 한해 requestAutoRetryRun()으로 새 워크플로 실행을 1회 자동 요청한다(아래 참고) — "같은
  // 프로세스 안에서 기다리기"를 "새 프로세스를 새로 띄우기"로 바꿔, 대기 시간만큼 워크플로
  // 실행 시간도 줄어든다.
  const WEATHER_RETRY_DELAYS_MS = [30 * 1000];
  const WEATHER_CALL_CAP_MS = 30 * 1000; // icingRunJudge 재조회 1회 worst-case(15초 타임아웃 x2)
  let stale = !res.is_real || String(res.base || '').startsWith('⚠');
  let criticalMissing = countCriticalMissingHours(icing, res);
  if (stale || criticalMissing >= 3) {
    networkIssueDetected = true;
    weatherRetryDetails.push({ attempt: 0, api: 'getVilageFcst', kind: weatherErrorKind(res, stale), code: weatherErrorCode(res) });
    let recovered = false;
    for (let attempt = 0; attempt < WEATHER_RETRY_DELAYS_MS.length; attempt += 1) {
      const reasonNow = stale
        ? `목업·옛 예보 응답(base=${res.base})`
        : `핵심 구간 ${criticalMissing}시간 누락`;
      const delayMs = WEATHER_RETRY_DELAYS_MS[attempt];
      if (remainingBudgetMs() < delayMs + WEATHER_CALL_CAP_MS) {
        console.log('판정 단계: 시간 예산 부족 — 재시도 생략');
        break;
      }
      console.log(`판정 단계: (기상청 조회 실패 — ${reasonNow}) — ${delayMs / 1000}초 후 재조회`);
      weatherRetryAttempts = attempt + 1;
      // eslint-disable-next-line no-await-in-loop
      await sleep(delayMs);
      let retryOk = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        const res2 = await icing.icingRunJudge(target, undefined, aiModel, prevEveningGroundTs, recentGroundTs, { bypassCache: true, metarPastHours });
        const stale2 = !res2.is_real || String(res2.base || '').startsWith('⚠');
        const criticalMissing2 = countCriticalMissingHours(icing, res2);
        if (!stale2 && criticalMissing2 < 3) {
          retryOk = true;
          res = res2;
          stale = stale2;
          criticalMissing = criticalMissing2;
        } else {
          weatherRetryDetails.push({ attempt: attempt + 1, api: 'getVilageFcst', kind: weatherErrorKind(res2, stale2), code: weatherErrorCode(res2) });
        }
      } catch (e) {
        console.log(`기상청 재조회 ${attempt + 1}회차: 예외(${e && e.message ? e.message : e})`);
        weatherRetryDetails.push({ attempt: attempt + 1, api: 'getVilageFcst', kind: (e && e.kind) || 'exception', code: (e && (e.code || (e.cause && e.cause.code))) || null });
      }
      console.log(`기상청 재조회 ${attempt + 1}회차: ${retryOk ? '성공' : '실패'}`);
      if (retryOk) {
        recovered = true;
        break;
      }
    }
    weatherRetryRecovered = recovered;
    if (!recovered) {
      const reason = stale
        ? `목업·옛 예보 응답(base=${res.base})`
        : `핵심 구간 ${criticalMissing}시간 누락`;
      const kindsSummary = weatherRetryDetails.map(d => `${d.attempt === 0 ? '최초' : d.attempt + '회'}:${d.kind}`).join(', ');
      appendFetchFailureLog(targetIso, `기상청 조회 실패(재조회 ${weatherRetryAttempts}회 실패, getVilageFcst — ${kindsSummary})`, nowDisplay, MONITOR_24H_ENABLED);
      if (shouldSendWeatherFailureAlert(seasonLog, nowMs)) {
        await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '기상청 조회 실패', '기상청 조회 실패', nowDisplay);
      } else {
        console.log('기상청 조회 실패 알림: 건너뜀(연속 실패 60분 미만 — 자동 회복 기대)');
      }
      await checkWeatherOutageAlert(seasonLog, nowMs, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
      // res가 신뢰할 수 없어 판정은 포기하지만, 공항 METAR 누적은 끊기면 안 되므로 끝내기 전에
      // 수집만큼은 해 둔다(이상 알림은 이미 위에서 먼저 보냈음).
      await collectLiveObsWithFailureCheck(nowMs, icing, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
      // 재조회까지 모두 실패해도 일시적 기상청 장애는 fail()(실패 메일)로 끝내지 않는다 —
      // 판정 기록(재조회 실패 사유)과 이상 상황 카카오 알림(하루 1통)으로 이미 통지했으므로
      // 실행 자체는 정상 종료(exit 0) 처리한다.
      requestAutoRetryRun(isManual, autoRetryDepth, `재조회 ${weatherRetryAttempts}회 실패`);
      console.log(`기상청 조회 실패 — ${reason}(재조회 ${weatherRetryAttempts}회 실패) — 정상 종료(기록·이상 알림 완료)`);
      return;
    }
  }

  // 이번 실행은(처음부터 정상이었든, 재조회로 회복했든) 판정에 성공했다 — 직전까지 장애
  // 알림을 보낸 상태였다면("판정 재개" 1통) 여기서 해소한다. 장애가 없었으면 조용히 아무
  // 일도 하지 않는다.
  await checkWeatherOutageRecovered(nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);

  try {
    saveForecastHourlySnapshot(res, nowMs, icing);
  } catch (e) {
    console.log(`예보값 저장 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
  }

  console.log(`판정 단계: ${res.level_name}`);

  // [24시간 감시 확대 — 전 시간대] 6시간 내 눈·진눈깨비/영하권 비 예보가 있으면 '주의' 이상으로
  // 올린다(판단은 sixHourSnowOrFreezingRainUpgrade, level 반영은 여기서). MONITOR_24H_ENABLED가
  // 꺼져 있으면(기본) 전혀 호출되지 않아 기존 동작과 100% 동일하다.
  let snowHit = { trigger: false };
  if (MONITOR_24H_ENABLED) {
    try {
      snowHit = sixHourSnowOrFreezingRainUpgrade(res.forecast_hourly, nowMs, icing);
    } catch (e) {
      console.log(`6시간 강설 판단 실패(치명적이지 않음): ${e && e.message ? e.message : e}`);
    }
    if (snowHit.trigger && res.level < 2) {
      res.level = 2;
      res.level_name = '주의';
      console.log(`판정 단계: 6시간 내 강설·영하권 비 예보로 '주의' 상향(${snowHit.reason})`);
    }
  }

  const maxAlerted = maxAlertedLevel(seasonLog, targetIso);
  const prior = lastAlertEntry(seasonLog, targetIso);
  const todayDisplayIso = nowDisplay.slice(0, 10);

  // 관심(1)은 자동 실행에서 발송 대상이 아니다 — initial·escalate 둘 다 level>=2를 요구한다.
  // (이전 코드는 else if(res.level > maxAlerted)를 level>=2 조건 없이 걸어둬서, 관심(1)·
  // maxAlerted=0일 때도 "상향(escalate)"으로 걸려 "[정상]→[관심] 상향 / 조치: 해제"처럼
  // 모순된 메시지가 나갔다.)
  // [24시간 감시 확대 — 05~11시, 2026-12-21 실측 전용으로 수정] 간밤에 이미 주의 이상으로
  // 알린 날이면, 지금 북부산 실측 지면온도 또는 METAR 기온·이슬점(습구온도)이 아직 영하면
  // "결빙 지속", 영상이면 "결빙 해소" — 실측이 전혀 없을 때만 예보 판정(res.level)으로 대체.
  // 둘 다 하루 한 번만(반복 발송 금지, alert_kind로 확인).
  const kind = decideAlertKind({
    res, seasonLog, targetIso, kstHour, maxAlerted, recentGroundTs, recentMetar, recentRoad15212,
    monitor24hEnabled: MONITOR_24H_ENABLED, snowHit, icing, todayIso: todayDisplayIso,
  });

  // [해소 근거 기록, 2026-12-30] kind==='morning_resolved'일 때만 의미 있다 — decideAlertKind와
  // 같은 입력으로 roadAirResolveOk를 다시 계산해(부작용 없는 순수 함수라 두 번 불러도 결과는
  // 같다) 이번 해소가 지면 기준인지, 지면은 영하인데 공항·노면 실측으로 대신 판단했는지 가린다.
  let resolveBasis = null;
  if (kind === 'morning_resolved') {
    const groundReal = recentGroundTs
      && (recentGroundTs.source === 'real' || recentGroundTs.source === 'real_delayed')
      && typeof recentGroundTs.value === 'number';
    const roadAirOverride = roadAirResolveOk(kstHour, res, recentMetar, recentRoad15212, seasonLog, targetIso);
    resolveBasis = {
      basis: (groundReal && recentGroundTs.value > 0) ? 'ground' : (roadAirOverride ? 'road_air' : 'ground'),
      ground: groundReal ? recentGroundTs.value : null,
      road_tr1: (recentRoad15212 && typeof recentRoad15212.tr1 === 'number') ? recentRoad15212.tr1 : null,
      airport_t: (recentMetar && recentMetar.value && typeof recentMetar.value.T === 'number') ? recentMetar.value.T : null,
    };
  }

  // [알림 줄이기, 2026-12-28] 판정 근거(build2Message)는 더 이상 카톡으로 보내지 않는다(자동·
  // 수동 모두) — 근거는 결빙예측 페이지(그래프)에서 직접 확인. build1Message 1통만 발송.
  let tomorrowMessages = null; // [[text, buttonTitle, link], ...] — 순서대로 연달아 발송
  if (isManual) {
    tomorrowMessages = res.level >= 2
      ? [[build1Message(res, icing), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]]
      : [[buildCalmMessage(res), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else if (kind === 'initial') {
    // AI_RULE_ENABLED가 꺼진 지금은 res.ai.applied가 항상 false라 이 분기는 절대 타지 않는다
    // — 스위치가 켜진 뒤에야, 기존 판정이 아니라 AI 보정만으로 '주의'가 된 경우 1통
    // (buildAiCorrectedMessage)으로 대체된다.
    const aiOnlyUpgrade = !!(res.ai && res.ai.applied);
    tomorrowMessages = aiOnlyUpgrade
      ? [[buildAiCorrectedMessage(res), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]]
      : [[build1Message(res, icing), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else if (kind === 'escalate' || kind === 'cleanup' || kind === 're_escalate') {
    tomorrowMessages = [[buildReassessMessage(res, prior, nowHHMM, kstHour), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else if (kind === 'daytime_snow') {
    tomorrowMessages = [[buildDaytimeSnowMessage(snowHit, nowHHMM), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else if (kind === 'morning_reicing') {
    tomorrowMessages = [[buildMorningPersistMessage(res, nowHHMM, icing, { reicing: true }), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  } else if (kind === 'morning_resolved') {
    tomorrowMessages = [[buildResolvedMessage(res, nowHHMM, { late: kstHour >= 11 }), '결빙예측 페이지', linkWithSentTime(LINK, nowHHMM)]];
  }
  // kind === 'morning_persist'(아침 결빙 지속)는 더 이상 카톡을 보내지 않는다 — tomorrowMessages를
  // null로 두어 아래 로직이 판정 기록에만 남기도록 한다(요청 사항).

  // 참고자료 수집은 운영 판정·발송과 분리된 참고용 계산이라 우선순위가 낮다(판정→친구 발송→
  // 나에게 발송→판정 기록→이상 알림 순으로 지키고, 예산이 모자라면 이것부터 자른다) —
  // 단, obs-cache(공항 METAR) 누적만큼은 05~15시 등 감시 시간대 밖(mode=collect)과 동등하게
  // 끊기면 안 되므로(24시간 감시 전환 시 그 시간대도 judge 모드로 돈다) 네트워크 문제가 있었던
  // 실행이라도 예산이 허락하면 항상 시도한다. grid9576·시험 판정·공항 METAR 그림자 판정은
  // 기존처럼 네트워크 문제가 있었거나 남은 예산이 기록 저장·커밋 여유보다 빠듯하면 건너뛴다
  // (판정 기록 자체는 그대로 남는다). shouldAttemptMetarCollection·
  // shouldAttemptLowPriorityReferenceData 참고.
  const maybeCollectReferenceData = async () => {
    if (shouldAttemptMetarCollection(remainingBudgetMs())) {
      await collectLiveObsWithFailureCheck(nowMs, icing, nowDisplay, kakaoRestKey, kakaoClientSecret, kakaoRefreshToken);
    } else {
      console.log('METAR 수집: 시간 예산 부족 — 생략');
    }
    if (!shouldAttemptLowPriorityReferenceData(networkIssueDetected, remainingBudgetMs())) {
      console.log(networkIssueDetected
        ? '참고자료 수집(95,76·그림자판정): 건너뜀(이번 실행에서 네트워크 문제 감지)'
        : '참고자료 수집(95,76·그림자판정): 시간 예산 부족 — 재시도 생략');
      return { grid9576: null, shadowMetar: null };
    }
    return collectLowPriorityReferenceData(icing, target, res, nowMs);
  };

  if (!tomorrowMessages) {
    if (kind === 'suppressed_after_morning') {
      console.log(`발송: 아침 창(00~08시) 지난 뒤 새 경보 억제(단계 ${res.level_name}) — 기록만 남기고 보내지 않음`);
    } else if (kind === 'morning_persist') {
      console.log(`발송: 아침 결빙 지속(단계 ${res.level_name}) — 2026-12-28부터 카톡 미발송, 기록만 남김(근거는 결빙예측 페이지에서 확인)`);
    } else if (kind === 'held_daytime') {
      console.log(`발송: 낮 보류(12:00~15:59, 단계 ${res.level_name}) — 16시 이후 첫 성공 판정에서 그때 단계로 재계산, 지금은 기록만`);
    } else if (kind === 'held_night') {
      console.log(`발송: 야간 보류(22:00~07:59, 단계 ${res.level_name}) — 08시 이후 재계산해 유효하면 발송, 지금은 기록만`);
    } else if (kind === 'held_morning8') {
      console.log(`발송: 08시대 조건 미충족(단계 ${res.level_name}, 실측상 노면 회복 또는 판정 미회복) — 기록만`);
    } else {
      console.log(`발송: 조건 미충족(단계 ${res.level_name}, 이미 알린 최고 단계 ${maxAlerted}) — 보내지 않음`);
    }
    const ref0 = await maybeCollectReferenceData();
    appendIcingLog(res, isManual, kind, false, nowDisplay, ref0.grid9576, ref0.shadowMetar, icing, undefined, { attempts: weatherRetryAttempts, recovered: weatherRetryRecovered, details: weatherRetryDetails }, snowHit);
    return;
  }

  // 자동 실행은 항상 친구에게도 보낸다. 수동 실행(Run workflow)은 send_friends=true를 줬을 때만
  // 보낸다 — 기본은 "나에게"만 가게 해 테스트 메시지가 단톡방 사람들에게 매번 가지 않게 한다.
  // (대소문자·앞뒤 공백에 안전하게 'true' 비교 — 워크플로 입력값이 그대로 오지 않는 경우를
  //  다음에 바로 알아챌 수 있도록 수신값 자체도 로그에 남긴다)
  const rawSendFriends = process.env.ICING_SEND_FRIENDS;
  const sendToFriends = !isManual || String(rawSendFriends || '').trim().toLowerCase() === 'true';
  if (isManual) {
    console.log(`ICING_SEND_FRIENDS 수신값: ${JSON.stringify(rawSendFriends)}`);
  }
  if (!sendToFriends) {
    console.log('친구 발송: 건너뜀(수동 실행이고 send_friends=true가 아님)');
  }
  const excludeUuids = new Set(
    String(process.env.KAKAO_EXCLUDE_UUIDS || '').split(',').map(s => s.trim()).filter(Boolean),
  );

  // 토큰 갱신 자체가 최종 실패하면 "나에게"·친구 둘 다 보낼 수 없다 — 이 경우만 기존처럼
  // 두 채널을 묶은 실패 경로로 처리한다(아래부터는 토큰이 있다는 전제 하에 두 채널을 서로
  // 독립적으로 — 한쪽이 실패해도 다른 쪽을 막지 않고 — 시도한다).
  let accessToken;
  try {
    accessToken = await withKakaoRetry(
      () => refreshKakaoToken(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken),
      '카카오 토큰 갱신', () => { networkIssueDetected = true; },
    );
  } catch (e) {
    await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '카카오 발송 실패', `카카오 토큰 갱신 실패: ${e.message}`, nowDisplay);
    const refF = await maybeCollectReferenceData();
    appendIcingLog(res, isManual, kind, false, nowDisplay, refF.grid9576, refF.shadowMetar, icing, { meSent: false, friendsSent: null }, { attempts: weatherRetryAttempts, recovered: weatherRetryRecovered, details: weatherRetryDetails }, snowHit);
    fail(`카카오 토큰 갱신 실패: ${e.message}`);
    return;
  }

  // [요청 1·2] 메시지 그룹별로 친구·나에게 발송을 독립적으로 수행한다(각자 자기 메시지만
  // withKakaoRetry로 감싸므로, 한쪽 재시도가 다른 쪽을 다시 보내지 않는다). 순서는 내일 경보
  // 먼저, 늦은 해소가 그다음(요청 2) — 두 그룹 다 있을 때만 의미 있고, 하나만 있으면 그것만 돈다.
  const sendMessageGroup = async (label, msgs) => {
    let friendsSent = null;
    if (sendToFriends) {
      const totals = { total: 0, successCount: 0, failCount: 0, failCodes: [] };
      for (const [text, buttonTitle, link] of msgs) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await withKakaoRetry(
            () => sendKakaoFriendMessage(accessToken, text, buttonTitle, excludeUuids, link),
            `친구 발송(${label})`, () => { networkIssueDetected = true; },
          );
          totals.total += r.total;
          totals.successCount += r.successCount;
          totals.failCount += r.failCount;
          totals.failCodes.push(...r.failCodes);
        } catch (e) {
          totals.failCount += 1; // 친구 목록 조회 자체가 실패하는 등 인원수를 알 수 없는 전체 실패
          totals.failCodes.push(e.message);
        }
      }
      friendsSent = totals;
      console.log(`친구 발송(${label}): 대상 ${totals.total}명, 성공 ${totals.successCount}, 실패 ${totals.failCount}`);
      if (totals.failCount > 0) {
        const codes = Array.from(new Set(totals.failCodes)).join(', ');
        const allFailed = totals.total > 0 && totals.successCount === 0;
        await sendAnomalyAlert(
          kakaoRestKey, kakaoClientSecret, kakaoRefreshToken,
          allFailed ? '친구 발송 전체 실패' : '친구 발송 일부 실패',
          `${allFailed ? '친구 발송 전체 실패' : '친구 발송 일부 실패'}(${label}, ${totals.failCount}명, 코드 ${codes})`, nowDisplay,
        );
      }
    }

    let meSent = false;
    let meError = null;
    try {
      await withKakaoRetry(async () => {
        for (const [text, buttonTitle, link] of msgs) {
          // eslint-disable-next-line no-await-in-loop
          await sendKakaoMemo(accessToken, text, buttonTitle, link);
        }
      }, `나에게 발송(${label})`, () => { networkIssueDetected = true; });
      meSent = true;
    } catch (e) {
      meError = e;
      await sendAnomalyAlert(kakaoRestKey, kakaoClientSecret, kakaoRefreshToken, '카카오 발송 실패', `카카오 발송 실패("나에게", ${label}): ${e.message}`, nowDisplay);
    }
    return { meSent, meError, friendsSent };
  };

  let tomorrowResult = { meSent: false, meError: null, friendsSent: null };
  if (tomorrowMessages) {
    tomorrowResult = await sendMessageGroup('내일 판정', tomorrowMessages);
  }
  // 참고 자료 수집(METAR 실측 등)·(95,76) 시험 판정·공항 METAR 그림자 판정은 운영 판정·카톡
  // 발송(나에게·친구 모두)과 완전히 분리된 참고용 계산이라, 외부 서버가 느려도(2026-12-07
  // 사상 AWS 504 사례) 알림이 늦어지지 않도록 모든 발송이 끝난 뒤로 미뤄둔다 — 같은 입력
  // (res·nowMs)으로 계산하므로 기록값 자체는 호출 시점과 무관하게 그대로다. 이번 실행에서
  // 네트워크 문제를 이미 봤으면 건너뛴다(maybeCollectReferenceData).
  const ref = await maybeCollectReferenceData();
  const grid9576 = ref.grid9576, shadowMetar = ref.shadowMetar;

  // [요청 1] sent는 그룹별로 독립 계산 — 내일 쪽만 실패해도(또는 그 반대) 성공한 쪽의 기록은
  // 그대로 true로 남고, 실패한 쪽만 false로 남아 다음 실행이 그 쪽만 정확히 재시도한다.
  const tomorrowFriendsAllFailed = !!tomorrowMessages && sendToFriends
    && tomorrowResult.friendsSent && tomorrowResult.friendsSent.total > 0 && tomorrowResult.friendsSent.successCount === 0;
  const tomorrowSentOverall = tomorrowMessages
    ? (tomorrowResult.meSent || (sendToFriends && tomorrowResult.friendsSent ? tomorrowResult.friendsSent.successCount > 0 : false))
    : false;
  // 기록은 실패 처리(exit 1) 여부와 무관하게 항상 먼저 남긴다 — 내일 판정은 매 실행 항상 기록.
  appendIcingLog(
    res, isManual, isManual ? null : kind, tomorrowSentOverall, nowDisplay, grid9576, shadowMetar, icing,
    { meSent: tomorrowMessages ? tomorrowResult.meSent : null, friendsSent: tomorrowMessages ? tomorrowResult.friendsSent : null },
    { attempts: weatherRetryAttempts, recovered: weatherRetryRecovered, details: weatherRetryDetails }, snowHit,
    undefined, resolveBasis,
  );

  // "나에게" 실패 또는 친구 전원 실패(대상자가 있었는데 전원 실패)는 실행 실패(빨간불)로
  // 처리한다 — 두 그룹 중 하나라도 실패하면 실행 자체를 실패로 보고한다.
  if (tomorrowMessages && !tomorrowResult.meSent) {
    fail(`카카오 메시지 전송 실패("나에게", 내일 판정): ${tomorrowResult.meError ? tomorrowResult.meError.message : 'unknown'}`);
    return;
  }
  if (tomorrowFriendsAllFailed) {
    const codes = Array.from(new Set(tomorrowResult.friendsSent.failCodes)).join(', ');
    fail(`친구 발송 전체 실패(내일 판정, ${tomorrowResult.friendsSent.failCount}명, 코드 ${codes})`);
    return;
  }
}

if (require.main === module) {
  main().catch(e => fail(e && e.message ? e.message : String(e)));
}

module.exports = {
  composeWithLimit, pickPrimaryType, hourRangeKo, tempRangeKo, formatBaseKo, snowRangeKo,
  build1Message, build2Message, buildCalmMessage, buildReassessMessage, buildReassessAction, describeChange,
  fmtHeaderDate, hourOnlyKo, precipPhrase, loadIcingModule,
  computeTarget, winterSeasonLabel, cautionReasonTag, appendIcingLog, computeCorePeriodMaxPop,
  checkWeatherWarningAlert, pickWeatherWarningsOfInterest, diffWeatherWarnings,
  isHeldWarningDiff, warningContentEqual, migrateNotifiedState,
  buildWeatherWarningMessage, loadWeatherWarningState, saveWeatherWarningState,
  WEATHER_WARNING_STATE_PATH, WEATHER_WARNING_TYPES,
  WEATHER_WARNING_CLEAR_CONFIRM_MISSES, WEATHER_WARNING_CLEAR_CONFIRM_MS, fmtTmFc,
  loadSeasonLog, alreadyRanThisHour, maxAlertedLevel, currentAlertedLevel, lastAlertEntry, detectExecutionGap,
  windowKeyOf, findLatestSuccessInWindow, latestPublishedForecastBaseTime, hasNewerForecastPublished,
  shouldSkipDuplicateJudge, appendFetchFailureLog,
  sendAnomalyAlertCli, chunkArray, fetchFriendUuids, sendKakaoFriendMessage,
  loadFixtureRes, buildSampleReassessUp, prefixSampleTag, SAMPLE_SPECS,
  collectLiveObs, loadLiveObs, liveObsFailureNote, liveObsForDisplay, parseMetarIwxxm,
  fetchRkpkMetarApiHub, fetchRkpkMetarIem, fetchBukbusanGround, fetchAwsHourly, fillObsCacheGapsWithAws904,
  checkKeyExpiry, daysUntilDate, loadKeyExpiryConfig, loadKeyExpiryState,
  loadForecastHourly, saveForecastHourly, saveForecastHourlySnapshot,
  runGrid9576Test, runShadowMetarTest, buildShadowMetarHours,
  metarCloudToSky, metarWxToPty, metarRhFromTd, metarWsdFromKt,
  kmaTempOrNull, kmaNonNegOrNull, isTransientFetchFailure, collectReferenceData,
  collectLowPriorityReferenceData, shouldAttemptMetarCollection, shouldAttemptLowPriorityReferenceData,
  METAR_MIN_BUDGET_MS, REFERENCE_DATA_MIN_BUDGET_MS,
  loadAiModel, findPrevEveningGroundTs, buildRecentGroundTs, buildRecentMetar, buildMetarPastHours,
  backfillActualGroundTemp,
  sleep, kakaoFetchWithTimeout, isRetryableKakaoError, withKakaoRetry,
  sendAnomalyAlert, anomalyAlreadySentToday, appendAnomalyMark,
  checkWeatherOutageAlert, checkWeatherOutageRecovered,
  countConsecutiveWeatherFailures, hoursSinceLastSuccessfulJudge,
  shouldSendWeatherFailureAlert, WEATHER_FAILURE_ALERT_MIN_MS,
  loadWeatherOutageState, saveWeatherOutageState, WEATHER_OUTAGE_STATE_PATH,
  WEATHER_OUTAGE_CONSECUTIVE_THRESHOLD, WEATHER_OUTAGE_HOURS_THRESHOLD,
  loadPendingAnomalyAlerts, savePendingAnomalyAlerts, enqueuePendingAnomalyAlert,
  removePendingAnomalyAlert, flushPendingAnomalyAlerts, PENDING_ANOMALY_PATH,
  shouldRequestAutoRetryRun, AUTO_RETRY_MAX_DEPTH, requestAutoRetryRun,
  RUN_BUDGET_MS, startRunBudget, remainingBudgetMs, forceRunBudgetStartForTest,
  sixHourSnowOrFreezingRainUpgrade, buildMorningPersistMessage, buildResolvedMessage,
  lastDaytimeSnowWindowEndMs, DAYTIME_SNOW_REALERT_GAP_MS,
  buildDaytimeSnowMessage, alertKindSentForTarget, morningStillIcyFromObs, decideAlertKind,
  buildRecentRoad15212, roadAirResolveOk,
  isDayHoldHour, isNightHoldHour, morning8GateOk,
  DAY_HOLD_START_H, DAY_HOLD_END_H, NIGHT_HOLD_START_H, NIGHT_HOLD_END_H, MORNING_CONDITION_H,
  isInMonitorWindow, MONITOR_24H_ENABLED, weatherErrorKind, weatherErrorCode, fetchBukbusanGround,
  detectStaleGroundStreak, GROUND_STALE_STREAK_HOURS, GROUND_STALE_TA_RANGE_C,
  resolveAsosGroundReading,
  metarWxToPty, metarWxAtHour, resolveAws904Pty, fillObsCacheGapsWithAws904,
  detectMetarFreezingRain,
  buildAiCorrectedMessage,
  checkFieldCheckReminder, loadReminderLog, saveReminderLog, reminderAlreadySent,
  wasAlertSentAtOrAbove, fetchCheckinRecordsForReminder, REMINDER_LOG_PATH, REMINDER_ENABLED,
  CHECKIN_URL,
  // [보고서용 위험 알림 1회 시험발송] tools/icing-ref/send_test_danger_alert.js가 재사용하는
  // 함수(로직 복제 없이 운영 코드 그대로 호출) — 그 외 기존 호출부는 전혀 바뀌지 않음.
  cleanSecret, refreshKakaoToken, sendKakaoMemo,
  // [덕천종점(15212) 도로기상·도로 살얼음 그림자]
  road15212ValueOrNull, detectRoad15212StaleStreak, fetchRoad15212Recent, fetchRoadIceLevel,
  unzipFindEntryBySuffix, collectRoad15212Shadow, road15212LogFields,
  loadRoad15212Cache, saveRoad15212Cache, loadRoad15212Daily, saveRoad15212Daily,
  fetchRoad15212MorningWindow, summarizeRoad15212Morning, maybeFetchRoad15212MorningSummary,
  loadRoadIceState, saveRoadIceState,
  ROAD15212_STN_ID, ROAD15212_CACHE_PATH, ROAD15212_DAILY_PATH, ROAD15212_ADVERSE_SFS,
  ROAD15212_MORNING_WINDOW_END_H,
  ROAD_ICE_LINK_ID, ROAD_ICE_ROAD_NUM, ROAD_ICE_STATE_PATH, ROAD_ICE_FETCH_INTERVAL_MS,
  // [노면온도 측정 입력·비교]
  fetchRoad15212AtTime, fetchSurfaceTempRecords, parseSurfaceTempMeasuredAtMs,
  collectSurfaceTempMatches, surfaceTempFilePath, loadSurfaceTempFile, saveSurfaceTempFile,
  surfaceTempDedupeKey, loadSurfaceTempExcludeSet,
  SURFACE_TEMP_DIR, SURFACE_TEMP_EXCLUDE_FILE,
};
