/* ===================================================
   기상청 오픈API 연동 모듈
   단기예보 + 초단기예보 조회
   API 키 없으면 목업 데이터 사용
   =================================================== */

const KMA_BASE = 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0';

/* 15초 안에 응답이 없으면 중단한다 — 카톡 인앱 브라우저 등에서 fetch가 끝없이 멈추는 경우를
   대비한 것(PC에서는 정상이었지만 인앱 브라우저에서 "판정하는 중"에 멈춘 사례가 있었음).
   AbortSignal.timeout은 구형 웹뷰 호환성이 불확실해 쓰지 않고 setTimeout+AbortController로 직접 구현. */
async function fetchWithTimeout(url, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || 15000);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

/* 기상청 API 공통 호출 (429/5xx 오류 시 재시도).
   던지는 Error에 kind를 붙여둔다(timeout/network/http/code) — 호출부(icing.html)가
   화면에 오류 종류를 구분해 보여줄 때 쓴다. */
async function kmaFetch(endpoint, params, _retry = true) {
  const url = new URL(`${KMA_BASE}/${endpoint}`);
  const apiKey = CONFIG.API_KEY.includes('%') ? decodeURIComponent(CONFIG.API_KEY) : CONFIG.API_KEY;
  url.searchParams.set('serviceKey', apiKey);
  url.searchParams.set('numOfRows', '1500');
  url.searchParams.set('pageNo', '1');
  url.searchParams.set('dataType', 'JSON');
  url.searchParams.set('base_date', params.base_date);
  url.searchParams.set('base_time', params.base_time);
  url.searchParams.set('nx', CONFIG.NX);
  url.searchParams.set('ny', CONFIG.NY);

  let res;
  try {
    res = await fetchWithTimeout(url.toString(), undefined, 15000);
  } catch (e) {
    const err = new Error(e.name === 'AbortError' ? '기상청 응답 시간 초과(15초)' : `기상청 요청 실패: ${e.message}`);
    err.kind = e.name === 'AbortError' ? 'timeout' : 'network';
    // [2026-12-24 추가] network kind일 때 세부 오류 코드(ECONNRESET/ETIMEDOUT/ENOTFOUND 등)도
    // 같이 남긴다 — Node 18+ fetch(undici)는 실제 원인을 err.cause에 감싸는 경우가 많아
    // e.code 뿐 아니라 e.cause?.code도 함께 확인한다.
    err.code = e.code || (e.cause && e.cause.code) || null;
    throw err;
  }
  if (!res.ok) {
    if (_retry && (res.status >= 500 || res.status === 429)) {
      const delay = res.status === 429 ? 5000 : 2000;
      await new Promise(r => setTimeout(r, delay));
      return kmaFetch(endpoint, params, false);
    }
    const err = new Error(`HTTP ${res.status}`);
    err.kind = 'http';
    throw err;
  }
  const json = await res.json();
  const code = json?.response?.header?.resultCode;
  if (code !== '00') {
    const err = new Error(`KMA 오류코드: ${code}`);
    err.kind = 'code';
    throw err;
  }
  // items가 null이거나 없을 때 빈 배열 반환
  return json?.response?.body?.items?.item ?? [];
}

/* KST(UTC+9) "지금"을 시스템 로컬 시간대와 무관하게 구한다 — js/icing.js의 icingKstDateParts()와
   같은 방식(epoch에 9시간을 더해 UTC getter로 읽음). 이 파일(js/api.js)은 브라우저(사용자 OS가
   보통 KST)뿐 아니라 scripts/icing-notify.js가 Node(GitHub Actions 러너 — 기본 UTC)에서
   vm.runInThisContext로 그대로 불러 쓰므로, new Date()의 로컬 getter(getHours 등)에 기대면
   실행 환경의 시간대에 따라 결과가 달라진다(실제로 이 버그로 발표시각이 9시간씩 어긋났었음). */
function _kstNowMs() {
  return Date.now() + 9 * 3600000;
}
function _kstDateParts(ms) {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}

/* 단기예보 발표시각 계산 (02,05,08,11,14,17,20,23시)
   기상청 데이터 준비 시간 약 2~3분 → 5분 버퍼 적용
   미준비 오류는 getPrevBaseTime+재시도 로직으로 대응 (30분 대기 불필요) */
function getBaseTime() {
  const kstMs = _kstNowMs();
  const now = _kstDateParts(kstMs);
  const totalMin = now.h * 60 + now.mi;
  const baseHours = [2, 5, 8, 11, 14, 17, 20, 23];
  const BUF = 5;
  let base = 23;
  for (const bh of baseHours) {
    if (totalMin >= bh * 60 + BUF) base = bh;
  }
  const pad = (n) => String(n).padStart(2, '0');
  let dayMs = kstMs;
  if (base === 23 && now.h < 3) dayMs -= 86400000;
  const dp = _kstDateParts(dayMs);
  const dateStr = `${dp.y}${pad(dp.mo+1)}${pad(dp.day)}`;
  const timeStr = `${pad(base)}00`;
  return { base_date: dateStr, base_time: timeStr };
}

/* 직전 기준시각 반환 (재시도용: 현재 기준시각 API가 미준비일 때 사용) — "지금"을 묻지 않고
   주어진 base_date(이미 KST 날짜 문자열)만 하루 되돌리므로 Date.UTC/getUTC*로 시스템
   시간대와 무관하게 계산한다. */
function getPrevBaseTime(bt) {
  const baseHours = [2, 5, 8, 11, 14, 17, 20, 23];
  const curHour   = parseInt(bt.base_time.slice(0, 2), 10);
  const idx       = baseHours.indexOf(curHour);
  const pad       = n => String(n).padStart(2, '0');
  if (idx <= 0) {
    const y = parseInt(bt.base_date.slice(0, 4), 10);
    const mo = parseInt(bt.base_date.slice(4, 6), 10) - 1;
    const day = parseInt(bt.base_date.slice(6, 8), 10);
    const prevMs = Date.UTC(y, mo, day) - 86400000;
    const dp = _kstDateParts(prevMs);
    return { base_date: `${dp.y}${pad(dp.mo+1)}${pad(dp.day)}`, base_time: '2300' };
  }
  return { base_date: bt.base_date, base_time: pad(baseHours[idx - 1]) + '00' };
}

/* 단기예보 파싱 → 날짜별 / 시간별 구조 변환 */
function parseVilageFcst(items) {
  const byDT = {};
  for (const it of items) {
    const key = it.fcstDate + it.fcstTime;
    if (!byDT[key]) byDT[key] = { date: it.fcstDate, time: it.fcstTime };
    byDT[key][it.category] = it.fcstValue;
  }

  const hourlyRows = Object.values(byDT)
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
    .map(r => {
      const y = parseInt(r.date.slice(0,4));
      const mo = parseInt(r.date.slice(4,6)) - 1;
      const d  = parseInt(r.date.slice(6,8));
      const h  = parseInt(r.time.slice(0,2));
      const t  = new Date(y, mo, d, h);

      const pty    = parseInt(r.PTY || '0');
      const sky    = parseInt(r.SKY || '1');
      const pcpRaw = r.PCP || '강수없음';
      const pcp    = pcpRaw === '강수없음' ? 0
                   : pcpRaw === '1mm 미만' ? 0.5
                   : parseFloat(pcpRaw) || 0;
      // 신적설(SNO) — 그동안 파싱만 안 하고 버려지던 필드. 결빙 판정(judge())에는 넣지 않고
      // 강설 알림 문구 표시 전용으로만 쓴다(icing.js res.forecast_hourly를 통해 전달).
      const snoRaw = r.SNO || '적설없음';
      const sno    = snoRaw === '적설없음' ? 0
                   : snoRaw === '1.0cm 미만' ? 0.5
                   : parseFloat(snoRaw) || 0;

      return {
        time:   t,
        tmp:    parseInt(r.TMP || '20'),
        feels:  parseInt(r.TMP || '20') - 1,
        sky,  pty,
        pop:    parseInt(r.POP || '0'),
        pcpRaw,
        pcp,
        snoRaw,
        sno,
        vec:    parseInt(r.VEC || '180'),
        wsd:    parseFloat(r.WSD || '2'),
        reh:    parseInt(r.REH || '60'),
        dam:    '-',
      };
    });

  // 날짜별 집계 — 오전/오후 각각 최악 날씨(최대 PTY, 동률이면 최대 SKY) 반영
  const dailyMap = {};
  for (const r of hourlyRows) {
    const key = r.time.toDateString();
    if (!dailyMap[key]) {
      dailyMap[key] = {
        date: r.time, amSky:1, amPty:0, amPop:0, pmSky:1, pmPty:0, pmPop:0,
        tmin: 99, tmax: -99,
      };
    }
    const dm = dailyMap[key];
    const h  = r.time.getHours();
    dm.tmin = Math.min(dm.tmin, r.tmp);
    dm.tmax = Math.max(dm.tmax, r.tmp);
    if (h < 12) {
      // 오전: 강수형태 더 심한 것 우선, 같으면 하늘상태 더 나쁜 것 우선
      if (r.pty > dm.amPty || (r.pty === dm.amPty && r.sky > dm.amSky)) {
        dm.amSky = r.sky; dm.amPty = r.pty;
      }
      dm.amPop = Math.max(dm.amPop, r.pop);
    } else {
      if (r.pty > dm.pmPty || (r.pty === dm.pmPty && r.sky > dm.pmSky)) {
        dm.pmSky = r.sky; dm.pmPty = r.pty;
      }
      dm.pmPop = Math.max(dm.pmPop, r.pop);
    }
  }

  const dailyRows = Object.values(dailyMap).slice(0, 11);
  return { dailyRows, hourlyRows };
}

/* 초단기예보 발표시각 계산 — 매시 30분 발표 */
function getNcstBaseTime() {
  const pad = n => String(n).padStart(2, '0');
  let kstMs = _kstNowMs();
  if (_kstDateParts(kstMs).mi < 30) kstMs -= 3600000;
  const dp = _kstDateParts(kstMs);
  return {
    base_date: `${dp.y}${pad(dp.mo+1)}${pad(dp.day)}`,
    base_time: `${pad(dp.h)}30`,
  };
}

/* 초단기예보 조회 — 전국 격자 커버, SKY·T1H 포함 */
async function fetchUltraNcst() {
  const { base_date, base_time } = getNcstBaseTime();
  const items = await kmaFetch('getUltraSrtFcst', { base_date, base_time });
  const arr = Array.isArray(items) ? items : [items];
  const nearestTime = [...new Set(arr.map(i => i.fcstTime))].sort()[0];
  const raw = {};
  arr.filter(i => i.fcstTime === nearestTime).forEach(i => {
    const v = parseFloat(i.fcstValue);
    if (!isNaN(v) && v !== -999) raw[i.category] = v;
    else if (isNaN(v))           raw[i.category] = i.fcstValue;
  });

  const pty    = raw.PTY || 0;
  const rn1Raw = raw.RN1 || '강수없음';
  const rn1    = rn1Raw === '강수없음' ? 0
               : rn1Raw === '1mm 미만' ? 0.5
               : parseFloat(rn1Raw) || 0;

  return {
    tmp:  raw.T1H  ?? 20,
    rn1,
    rn1Raw,
    reh:  raw.REH  ?? 60,
    wsd:  raw.WSD  ?? 0,
    vec:  raw.VEC  ?? 180,
    pty,
    baseTime: base_time,
  };
}

/* 현재 선택 공항의 특보 매칭 키워드 배열 반환 */
function getCurrentWrnKeys() {
  const code = localStorage.getItem('airport_code') || 'PUS';
  const apt  = (typeof AIRPORTS !== 'undefined') ? AIRPORTS.find(a => a.code === code) : null;
  if (!apt) return ['부산'];
  return (apt.wrnKeys && apt.wrnKeys.length) ? apt.wrnKeys : [apt.wrnCity || '부산'];
}

/* 해상 전용 특보 — 공항 운영과 무관하므로 매칭에서 제외 */
var MARITIME_WARN_TITLES = ['풍랑', '해일', '지진해일'];

/* 도/광역시 약어·정식명칭·개정 명칭을 모두 같은 광역으로 인식 (overview.js _REGION_GROUPS와 동일)
   KMA API: t6 region이 약어(경남)·전체명(경상남도)·개정 명칭(강원특별자치도 등) 혼용 → 모두 체크 */
var _REGION_GROUPS = [
  ['서울', '서울특별시'],
  ['부산', '부산광역시'],
  ['대구', '대구광역시'],
  ['인천', '인천광역시'],
  ['광주', '광주광역시'],
  ['대전', '대전광역시'],
  ['울산', '울산광역시'],
  ['세종', '세종특별자치시'],
  ['경기', '경기도'],
  ['강원', '강원도', '강원특별자치도', '강원자치도'],
  ['충북', '충청북도'],
  ['충남', '충청남도'],
  ['전북', '전라북도', '전북자치도', '전북특별자치도'],
  ['전남', '전라남도'],
  ['경북', '경상북도'],
  ['경남', '경상남도'],
  ['제주', '제주도', '제주특별자치도'],
];
function _regionGroupOf(k) {
  for (var i = 0; i < _REGION_GROUPS.length; i++) { if (_REGION_GROUPS[i].indexOf(k) !== -1) return _REGION_GROUPS[i]; }
  return null;
}
var _ALL_REGION_VARIANTS = (function() {
  var set = {};
  _REGION_GROUPS.forEach(function(g) { g.forEach(function(v) { set[v] = true; }); });
  return set;
})();
/* 괄호 깊이 인식 쉼표 분리 — '부산(부산중부, 부산서부)'를 하나의 세그먼트로 유지 */
function splitRegion(s) {
  var segs = [], depth = 0, cur = '';
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    if (ch === '(') { depth++; cur += ch; }
    else if (ch === ')') { depth--; cur += ch; }
    else if (ch === ',' && depth === 0) { if (cur.trim()) segs.push(cur.trim()); cur = ''; }
    else { cur += ch; }
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

/* getWthrWrnMsg는 stnId 없이 호출하면 응답이 비어 있고, 있어도 wrnTitle/area 같은
   정형 필드가 없다 — 실제로는 t6 한 필드에 그 지방청의 "현재 활성인 특보 전체"가
   "o 종류 : 지역목록" 줄들로 뭉쳐서 온다. 그래서 활성 stnId를 모두 순회해 각 지방청의
   가장 최근 통보문 하나(tmFc 기준)만 가져와 t6를 파싱해야 한다 (overview.js와 동일 방식). */
var WRN_TYPES = ['태풍', '폭설', '대설', '호우', '강풍', '풍랑', '폭염', '한파', '건조', '황사', '뇌우', '안개'];

/* 지역목록 안에 "(12일 09:00부터)"류로 발효시각이 섞여 오는 경우가 있어 best-effort로
   추출(없으면 undefined — 이 API(t6)는 "종류 : 지역목록" 압축 형식이라 보장된 필드가
   아니므로 화면·알림 어디서도 이 값의 존재를 전제하면 안 됨). */
function extractEffectiveText(chunk) {
  var m = chunk.match(/(\d{1,2}일\s*\d{1,2}(?::\d{2}|시(?:\s*\d{1,2}분)?))\s*(?:경|부터)?\s*발효/);
  return m ? m[1].trim() : null;
}

/* t6 텍스트를 "종류 : 지역목록" 청크로 분리 → [{type, level, region}] (해상전용 제외) */
function parseT6(t6) {
  var result = [];
  ('\n' + (t6 || '')).split(/\no\s+/).forEach(function(chunk) {
    chunk = chunk.trim().replace(/\n\s*/g, ' ');
    var m = chunk.match(/^([가-힣]+)\s*:\s*(.+)/);
    if (!m) return;
    var titlePart = m[1].trim(), region = m[2].trim();
    var type = '';
    WRN_TYPES.forEach(function(k) { if (!type && titlePart.includes(k)) type = k; });
    if (!type || MARITIME_WARN_TITLES.includes(type)) return;
    /* "한파주의보 해제"류 — 해제 통보문은 이 유형이 더는 활성이 아니라는 명시적 신호이므로
       먼저 분리해야 한다(안 그러면 '주의보' 매치로 level이 잡혀 여전히 활성인 것처럼 오판됨). */
    if (titlePart.includes('해제')) {
      result.push({ type: type, level: null, region: region, cleared: true, effectiveText: null });
      return;
    }
    /* 중대경보를 먼저 체크해야 '경보' 포함 여부 오판을 막음 */
    var level = titlePart.includes('중대경보') ? '중대경보'
              : titlePart.includes('경보')    ? '경보'
              : titlePart.includes('주의보')  ? '주의보'
              : titlePart.includes('예비')    ? '예비특보' : '';
    if (!level) return;
    result.push({ type: type, level: level, region: region, cleared: false, effectiveText: extractEffectiveText(chunk) });
  });
  return result;
}

function wrnLevelRank(lv) {
  return lv === '중대경보' ? 4 : lv === '경보' ? 3 : lv === '주의보' ? 2 : lv === '예비특보' ? 1 : 0;
}

/* 지역 문자열에서 선택 공항(wrnKeys) 매칭 spec + 대표 표시 지역명 계산 (세그먼트 단위 검사)
   [제외·포함 문구 재설계, 2026-12-30 / 광역 별칭·교차 매칭 보완, 2026-12-29] wrnKeys를
   세 종류로 분류해 둔다.
    - 광역 키: _REGION_GROUPS에 있는 도/광역시 이름(예: '부산','전남') — 지역 전체. 같은
      광역의 약어·정식명칭·개정 명칭(부산=부산광역시, 전북=전라북도=전북자치도=
      전북특별자치도 등)은 모두 같은 광역으로 인식한다.
    - 소재 키: 공항이 실제로 위치한 구·시·군·읍면과 그 예보구역(예: 김해의 '강서구'·
      '부산서부'). [구,광역시] 쌍의 첫 요소도 소재 키.
    - 참고용 키: 소재는 아니지만 인접·관련 지역이라 더 넓게 잡아 둔 이름(예: 포항경주의
      '경주', 양양의 '양양산지') — wrnKeys에서 요소 1개짜리 배열(예: ['경주'])로 표시.
   규칙(사람이 준 지시 그대로):
    - "광역(목록 제외)": 소재 키가 목록에 있으면 해당 없음, 없으면 해당(광역 전체 매칭).
      참고용 키가 제외돼도 소재는 그대로이므로 해당 유지(포항이 '경주 제외'에 영향받지 않음).
    - "광역(목록)"(제외 아님): 광역 키가 아닌 키(소재+참고용)가 목록에 있으면 해당.
    - 괄호 없는 "광역" 또는 소재/참고 키 그대로: 해당.
    - 문구 앞부분(top)이 "다른 광역"으로 명확히 식별되면(_REGION_GROUPS에 있지만 우리
      공항의 광역이 아님), 같은 이름의 구가 소재 키에 있어도 매칭하지 않는다(서울(강서구)가
      김해에, 부산(강서구)가 김포에 매칭되지 않도록 — 다른 광역의 동명 구 혼동 방지).
    - 그 외(괄호 안 광역이 _REGION_GROUPS에 전혀 없는 경우) 모호한 형식은 특보를 놓치지
      않도록 비광역 키가 문장 어딘가에 그대로 나타나면 해당으로 처리한다(기존 동작과 동일한
      완화 — 확실치 않으면 해당으로). */
function matchCityInRegion(keyArr, region) {
  var best = { spec: 0, area: '' };
  var homeKeys = [], refKeys = [], metroKeys = [];
  keyArr.forEach(function(k) {
    if (Array.isArray(k)) {
      if (k.length === 1) { if (k[0]) refKeys.push(k[0]); } else if (k.length === 2) {
        if (k[0]) homeKeys.push(k[0]);
        if (k[1]) metroKeys.push(k[1]);
      }
      return;
    }
    if (!k) return;
    if (_regionGroupOf(k)) metroKeys.push(k); else homeKeys.push(k);
  });
  var nonMetroKeys = homeKeys.concat(refKeys);
  function topMatchesMetro(top) {
    return metroKeys.some(function(m) { var g = _regionGroupOf(m); return g && g.indexOf(top) !== -1; });
  }
  /* top 앞부분이 어느 광역(또는 그 변형 명칭)인지 식별 — "부산 강서구"처럼 광역명 뒤에
     구체 지역이 공백으로 이어지는 경우까지 인식한다. */
  function topInfo(top) {
    var trimmed = top.trim();
    if (_ALL_REGION_VARIANTS[trimmed]) return { region: trimmed, rest: '' };
    var sp = trimmed.indexOf(' ');
    if (sp > 0) {
      var head = trimmed.slice(0, sp);
      if (_ALL_REGION_VARIANTS[head]) return { region: head, rest: trimmed.slice(sp + 1).trim() };
    }
    return { region: null, rest: trimmed };
  }
  function longestOf(arr) {
    return arr.slice().sort(function(a, b) { return b.length - a.length; })[0];
  }

  splitRegion(region).forEach(function(seg) {
    var bm = seg.match(/\(([^)]*)\)/);
    var top = seg.replace(/\([^()]*\)/g, '').replace(/[()]/g, '').trim();
    var isExcl = !!bm && /제외\s*$/.test(bm[1].trim());
    var segSpec = 0, segKey = '';
    var ti = topInfo(top);
    /* top이 식별 가능한 광역명인데 우리 공항의 광역이 아니거나, 그 뒤에 이어지는 구체
       지역이 우리 소재/참고 키가 아니면 — 다른 광역(또는 같은 광역의 다른 구역) 얘기이므로
       동명 구 혼동 없이 매칭하지 않는다. */
    var blocked = !!ti.region && (!topMatchesMetro(ti.region) || (ti.rest !== '' && nonMetroKeys.indexOf(ti.rest) === -1));

    if (!blocked) {
      if (bm) {
        var listRaw = bm[1].replace(/\s*제외\s*$/, '').trim();
        var list = listRaw ? listRaw.split(/\s*,\s*/).map(function(s) { return s.trim(); }) : [];
        if (ti.region) {
          if (isExcl) {
            var homeExcluded = homeKeys.some(function(h) {
              return list.some(function(e) { return e && (e === h || h.startsWith(e)); });
            });
            if (!homeExcluded) {
              var mk = longestOf(metroKeys.filter(function(m) { var g = _regionGroupOf(m); return g && g.indexOf(ti.region) !== -1; }));
              segSpec = mk.length; segKey = mk;
            }
          } else {
            var hitKey = longestOf(nonMetroKeys.filter(function(nk) { return list.indexOf(nk) !== -1; }));
            if (hitKey) { segSpec = hitKey.length * 2; segKey = hitKey; }
          }
        } else {
          var hit2 = longestOf(nonMetroKeys.filter(function(nk) { return nk.length >= 2 && seg.indexOf(nk) !== -1; }));
          if (hit2) { segSpec = hit2.length * 2; segKey = hit2; }
        }
      } else {
        var homeHit = longestOf(nonMetroKeys.filter(function(nk) { return top === nk; }));
        if (homeHit) {
          segSpec = homeHit.length * 2; segKey = homeHit;
        } else if (ti.region) {
          var mk2 = longestOf(metroKeys.filter(function(m) { var g = _regionGroupOf(m); return g && g.indexOf(ti.region) !== -1; }));
          segSpec = mk2.length; segKey = mk2;
        } else {
          var hit3 = longestOf(nonMetroKeys.filter(function(nk) { return nk.length >= 2 && seg.indexOf(nk) !== -1; }));
          if (hit3) { segSpec = hit3.length * 2; segKey = hit3; }
        }
      }
    }

    if (segSpec > best.spec) {
      /* 제외형 세그먼트: 표시 area는 매칭된 구체 키워드로 대체 (예: '부산(부산동부 제외)' → '부산') */
      best = { spec: segSpec, area: (isExcl && segKey) ? segKey : seg.trim() };
    }
  });
  return best;
}

/* 활성 stnId별 최신 통보문(t6) 조회 → { items:[{type,level,region,tmFc,effectiveText,stnId}],
   clearedRaw:[{type,region,stnId}], listFailed, failedStnIds }.
   - listFailed: getWthrWrnList 자체가 실패 — 어떤 stnId가 있는지조차 모르므로 완전 블랙아웃.
   - failedStnIds: 목록은 받았지만 그 중 일부 stnId의 통보문(getWthrWrnMsg) 조회만 실패 —
     그 stnId가 다루는 지역의 특보 유무만 모르는 것이고, 다른 stnId(무관 지역)의 성공한
     결과는 그대로 신뢰할 수 있다. "정상 조회했는데 특보가 없음"과는 분명히 구분해야
     한다(호출부가 이를 "특보 해제"로 오판하지 않도록). */
/* [기상특보 조회실패 판정 보강, 2026-12-28] data.go.kr 공통 응답은 response.header.resultCode로
   성공·정상자료없음·오류를 구분한다 — '00'(NORMAL_SERVICE)과 '03'(NODATA_ERROR, "해당 자료
   없음" — 전국에 특보가 없거나 이 지점에 통보문이 없는 정상 상황)은 실패가 아니다. 그 외
   코드(서비스키 오류·한도초과·파라미터 오류 등)는 HTTP 200이어도 조회 실패로 본다. 헤더 자체가
   없거나 resultCode를 모르면 보수적으로 실패로 본다(items가 비어 있는데 원인을 모르는 응답을
   "특보 없음"으로 단정해 거짓 해제로 이어지지 않도록). */
function wrnResultCode(j) {
  return j && j.response && j.response.header && String(j.response.header.resultCode);
}
function wrnResultIsNoData(code) { return code === '03'; }
function wrnResultIsNormal(code) { return code === '00'; }

async function fetchWrnList() {
  var listFailed = false;
  var failedStnIds = [];
  var lu = new URL('https://apis.data.go.kr/1360000/WthrWrnInfoService/getWthrWrnList');
  lu.searchParams.set('serviceKey', CONFIG.API_KEY);
  lu.searchParams.set('pageNo',    '1');
  lu.searchParams.set('numOfRows', '200');
  lu.searchParams.set('dataType',  'JSON');
  var lRes = await fetchWithTimeout(lu.toString(), undefined, 15000).catch(function(){ return null; });
  var lj = null;
  if (!lRes || !lRes.ok) {
    listFailed = true;
  } else {
    try { lj = await lRes.json(); } catch (e) { listFailed = true; }
  }
  if (!listFailed) {
    var lCode = wrnResultCode(lj);
    if (wrnResultIsNoData(lCode)) {
      return { items: [], clearedRaw: [], listFailed: false, failedStnIds: [] }; // 전국에 특보 없음(정상)
    }
    if (!wrnResultIsNormal(lCode)) {
      listFailed = true; // resultCode가 '00'도 '03'도 아님 — HTTP 200이어도 조회 실패로 처리
    }
  }
  var lItems = !listFailed && lj && lj.response && lj.response.body && lj.response.body.items && lj.response.body.items.item;
  if (listFailed) return { items: [], clearedRaw: [], listFailed: true, failedStnIds: [] };
  if (!lItems) return { items: [], clearedRaw: [], listFailed: true, failedStnIds: [] }; // resultCode='00'인데 items가 없음 — 예상 밖 응답, 조회 실패로 처리
  if (!Array.isArray(lItems)) lItems = [lItems];

  /* stnId별 가장 최근 tmFc — getWthrWrnMsg 호출 시 정확히 그 통보문만 지정해서 가져옴 */
  var stnLatest = {};
  lItems.forEach(function(w) {
    var sid = String(w.stnId || ''), tfc = String(w.tmFc || '');
    if (sid && (!stnLatest[sid] || tfc > stnLatest[sid])) stnLatest[sid] = tfc;
  });

  var all = [];
  var clearedRaw = [];
  await Promise.allSettled(Object.keys(stnLatest).map(async function(stnId) {
    var mu = new URL('https://apis.data.go.kr/1360000/WthrWrnInfoService/getWthrWrnMsg');
    mu.searchParams.set('serviceKey', CONFIG.API_KEY);
    mu.searchParams.set('stnId',      stnId);
    mu.searchParams.set('tmFc',       stnLatest[stnId]);
    mu.searchParams.set('numOfRows',  '100');
    mu.searchParams.set('dataType',   'JSON');
    var mRes = await fetchWithTimeout(mu.toString(), undefined, 15000).catch(function(){ return null; });
    if (!mRes || !mRes.ok) { failedStnIds.push(stnId); return; }
    var mj;
    try { mj = await mRes.json(); } catch (e) { failedStnIds.push(stnId); return; }
    var mCode = wrnResultCode(mj);
    if (wrnResultIsNoData(mCode)) return; // 이 stnId에 해당하는 통보문이 없는 정상 케이스(실패 아님)
    if (!wrnResultIsNormal(mCode)) { failedStnIds.push(stnId); return; } // resultCode가 '00'도 '03'도 아님 — 조회 실패
    var mItems = mj && mj.response && mj.response.body && mj.response.body.items && mj.response.body.items.item;
    if (!mItems) { failedStnIds.push(stnId); return; } // resultCode='00'인데 items가 없음 — 예상 밖 응답, 조회 실패로 처리
    if (!Array.isArray(mItems)) mItems = [mItems];
    mItems.sort(function(a, b) { return (+(b.tmSeq || 0)) - (+(a.tmSeq || 0)); });
    var top = mItems[0];
    parseT6(top && top.t6).forEach(function(w) {
      if (w.cleared) { clearedRaw.push({ type: w.type, region: w.region, stnId: stnId }); return; }
      all.push({ type: w.type, level: w.level, region: w.region, effectiveText: w.effectiveText, tmFc: (top && top.tmFc) || stnLatest[stnId], stnId: stnId });
    });
  }));
  return { items: all, clearedRaw: clearedRaw, listFailed: listFailed, failedStnIds: failedStnIds };
}

/* 기상청 기상특보 조회 — 활성 stnId 전체의 최신 통보문을 파싱해 선택 공항 키워드와
   매칭되는 특보만 유형별로(최고 단계 우선, 동률이면 더 구체적인 지역 우선) 추려서 반환.
   반환값은 기존처럼 배열(웹 화면 호환 유지)이되, listFailed·failedStnIds·explicitClears를
   배열 프로퍼티로 덧붙인다(JSON.stringify 시 인덱스 요소만 직렬화되므로 저장 자료에는
   영향 없음). failedStnIds는 "무관 지역의 통보문 조회 실패가 우리 지역 해제 판단을
   막지 않게" 호출부(icing-notify.js)가 상태에 기억해 둔 stnId와 대조하는 용도다. */
async function fetchWeatherWarning() {
  var keyArr = getCurrentWrnKeys();
  var r;
  try { r = await fetchWrnList(); } catch (e) { r = { items: [], clearedRaw: [], listFailed: true, failedStnIds: [] }; }

  var best = {};
  (r.items || []).forEach(function(w) {
    var m = matchCityInRegion(keyArr, w.region);
    if (!m.spec) return;
    var cur = best[w.type];
    if (!cur || wrnLevelRank(w.level) > wrnLevelRank(cur.level) ||
        (wrnLevelRank(w.level) === wrnLevelRank(cur.level) && m.spec > cur.spec)) {
      best[w.type] = { type: w.type, level: w.level, tmFc: w.tmFc, spec: m.spec, area: m.area, effectiveText: w.effectiveText, stnId: w.stnId };
    }
  });

  /* region도 함께 넘긴다 — "부산(강서구 제외)"처럼 제외 문구가 섞인 해제는 호출부
     (icing-notify.js)가 matchCityInRegion을 바꾸지 않고도 별도로 걸러낼 수 있게. */
  var explicitClears = [];
  (r.clearedRaw || []).forEach(function(c) {
    var m = matchCityInRegion(keyArr, c.region);
    if (m.spec && !explicitClears.some(function(e) { return e.type === c.type; })) {
      explicitClears.push({ type: c.type, region: c.region });
    }
  });

  var result = Object.values(best).map(function(w) {
    return { wrnTitle: w.type + w.level, tmFc: w.tmFc, area: w.area, effectiveText: w.effectiveText || null, stnId: w.stnId };
  });
  result.listFailed = !!r.listFailed;
  result.failedStnIds = r.failedStnIds || [];
  result.explicitClears = explicitClears;
  return result;
}

/* localStorage 캐시 — 페이지 재로드 시에도 이전 데이터 복원 */
const _LS_KEY = 'kma_wx_cache';
const _LS_TTL = 60 * 60 * 1000; // 1시간 이내 캐시 유효

function _saveCache(data) {
  try {
    localStorage.setItem(_LS_KEY, JSON.stringify({
      baseTimeDisplay: data.baseTimeDisplay,
      base_date: data.base_date,
      base_time: data.base_time,
      weatherWarnings: data.weatherWarnings || [],
      hourlyRows: data.hourlyRows.map(r => ({ ...r, time: r.time.toISOString() })),
      dailyRows:  data.dailyRows.map(r =>  ({ ...r, date: r.date.toISOString() })),
      ncstData:   data.ncstData || null,
      _at: Date.now(),
    }));
  } catch(e) {}
}

function _loadCache() {
  try {
    const raw = localStorage.getItem(_LS_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw);
    if (Date.now() - c._at > _LS_TTL) return null;
    /* 기상청 발표 기준시각이 바뀌면 즉시 무효 — 구 예보를 계속 보여주는 문제 방지 */
    const cur = getBaseTime();
    if (c.base_date !== cur.base_date || c.base_time !== cur.base_time) return null;
    c.hourlyRows = c.hourlyRows.map(r => ({ ...r, time: new Date(r.time) }));
    c.dailyRows  = c.dailyRows.map(r =>  ({ ...r, date: new Date(r.date) }));
    c.generatedAt = new Date(c._at);
    c.isReal = true;
    return c;
  } catch(e) { return null; }
}

let _lastGoodData  = _loadCache();
let _lastGoodStale = false; // ⚠ 표시 중복 방지 플래그

/* 누적강수량 원장 — 단기예보(PCP)는 "예보값"이라 실제로 내린 양과 다를 수 있고,
   기준시각이 넘어가면 지난 시간대 값이 API 응답에서 사라지기까지 한다.
   그래서 실제 관측값인 초단기실황(getUltraSrtNcst)의 RN1(시간당 실측 강수량)을
   시간대별로 로컬에 영구 기록해두고, 그 값으로 자정~현재 누적을 계산한다.
   초단기실황은 과거 특정 시각도 조회 가능하므로, 처음 켤 때 그날 놓친 시간대를
   순차 조회해 채워넣는다(백필) — 하루 중 언제 접속해도 실제값 기준으로 정확해진다. */
const _PCP_LEDGER_KEY = 'kma_pcp_ledger_v2'; // v2: 예보(PCP) 기반 구버전 원장과 값 형식이 달라 키 분리

/* "오늘"(KST) 날짜키 — 시스템 로컬 시간대와 무관하게 구한다(위 getBaseTime()과 같은 이유) */
function _dateKey() {
  const pad = n => String(n).padStart(2, '0');
  const dp = _kstDateParts(_kstNowMs());
  return `${dp.y}${pad(dp.mo+1)}${pad(dp.day)}`;
}

function _loadPcpLedger() {
  try {
    const raw = localStorage.getItem(_PCP_LEDGER_KEY);
    if (!raw) return {};
    const c = JSON.parse(raw);
    return c.date === _dateKey() ? c.hours : {};
  } catch (e) { return {}; }
}

function _savePcpLedger(hours) {
  try {
    localStorage.setItem(_PCP_LEDGER_KEY, JSON.stringify({ date: _dateKey(), hours }));
  } catch (e) {}
}

/* 초단기실황 특정 시각(정시30분) 조회 → 실측 RN1(mm) 반환 */
async function fetchObservedRn1(base_date, base_time) {
  const items = await kmaFetch('getUltraSrtNcst', { base_date, base_time });
  const arr = Array.isArray(items) ? items : [items];
  let rn1Raw;
  arr.forEach(i => { if (i.category === 'RN1') rn1Raw = i.obsrValue; });
  if (rn1Raw === undefined) throw new Error('RN1 없음');
  /* '1mm 미만'은 시간당으로는 0.5mm 어림이 맞지만, 이 값은 누적강수량 합산에만 쓰이므로
     그대로 더하면 여러 시간 누적 시 실제보다 크게 부풀려짐 → 합산용으로 0 처리 */
  return rn1Raw === '강수없음' ? 0
       : rn1Raw === '1mm 미만' ? 0
       : parseFloat(rn1Raw) || 0;
}

/* 오늘 0시~현재 사이 원장에 없는 시간대만 순차 백필 (실패 시 그 이후는 중단, 다음 호출 때 재시도) */
async function backfillPcpLedger() {
  const pad = n => String(n).padStart(2, '0');
  const dateStr = _dateKey();
  const now = _kstDateParts(_kstNowMs());
  const lastObsHour = now.mi < 30 ? now.h - 1 : now.h;
  const hours = _loadPcpLedger();
  for (let h = 0; h <= lastObsHour; h++) {
    if (hours[h] !== undefined) continue;
    try {
      hours[h] = await fetchObservedRn1(dateStr, pad(h) + '30');
      _savePcpLedger(hours);
    } catch (e) {
      break;
    }
  }
}

/* 오늘 0시~현재까지 누적강수량 (초단기실황 실측 기반) */
function getAccumPcpToday() {
  const hours = _loadPcpLedger();
  return Object.values(hours).reduce((s, v) => s + Math.max(0, v || 0), 0);
}

/* 메인 데이터 페치
   opts.bypassCache: true면 이 호출은 _lastGoodData(인메모리 "최근 성공값" 폴백)를
   전혀 읽지도 쓰지도 않는다. _lastGoodData는 격자(NX,NY)로 구분되지 않는 단일 값이라,
   같은 프로세스 안에서 다른 격자로 한 번 더 조회할 때(예: 결빙 판정의 (95,76) 시험 조회)
   그대로 두면 실패 시 "방금 다른 격자로 받은 성공값"이 섞여 나올 수 있다 — 그래서
   그런 임시/시험 조회는 반드시 bypassCache:true로 불러 완전히 격리한다. 기본값(false)은
   기존 동작과 100% 동일 — 사이트·결빙 판정 본 조회는 전혀 영향받지 않는다.
   opts.forIcing: true면(2026-12-22 추가) 결빙 판정 쪽(icing.html·scripts/icing-notify.js)
   에서만 쓰는 호출이라는 뜻 — 결과를 결빙 판정이 전혀 읽지 않는 세 가지(누적강수량 원장
   backfillPcpLedger, 현재 초단기실황 fetchUltraNcst, 이 함수 안의 fetchWeatherWarning —
   특보는 icing-notify.js가 이미 별도로 직접 조회해 쓰고 있어 여기 결과는 버려지고 있었다)를
   건너뛴다. index.html(js/app.js)은 이 플래그를 주지 않으므로 기존 동작과 100% 동일하다. */
async function fetchWeatherData(mode, opts) {
  const bypassCache = !!(opts && opts.bypassCache);
  const forIcing = !!(opts && opts.forIcing);
  if (!CONFIG.API_KEY) {
    console.info('API 키 없음 → 목업 데이터 사용');
    return { ...buildMockData(mode), isReal: false, baseTimeDisplay: '목업', weatherWarnings: [] };
  }

  try {
    let { base_date, base_time } = getBaseTime();

    /* 최신 기준시각 시도 → 미준비(빈 응답/오류)이면 이전 기준시각으로 즉시 재시도 */
    let vilageItems;
    try {
      vilageItems = await kmaFetch('getVilageFcst', { base_date, base_time });
      if (!vilageItems || !vilageItems.length) throw new Error('빈 데이터');
    } catch (e1) {
      console.info(`[KMA] ${base_time} 미준비(${e1.message}) → 이전 기준시각 재시도`);
      const prev = getPrevBaseTime({ base_date, base_time });
      base_date = prev.base_date;
      base_time = prev.base_time;
      vilageItems = await kmaFetch('getVilageFcst', { base_date, base_time });
    }

    const baseTimeDisplay = `${base_date.slice(4,6)}/${base_date.slice(6,8)} ${base_time.slice(0,2)}:00 발표`;

    const [warnings, ncst] = forIcing
      ? [{ status: 'fulfilled', value: [] }, { status: 'fulfilled', value: null }]
      : await Promise.allSettled([
          fetchWeatherWarning(),
          fetchUltraNcst(),
        ]);

    const { dailyRows, hourlyRows } = parseVilageFcst(vilageItems);
    // 누적강수량 원장(_PCP_LEDGER_KEY)은 날짜로만 구분되고 격자로 구분되지 않는다 —
    // bypassCache 호출(다른 격자로 잠깐 조회하는 시험 경로)이 그 사이 빈 시간대를
    // 엉뚱한 격자 값으로 채워버리지 않도록 이 경로에서는 백필을 건너뛴다.
    // forIcing도 건너뛴다(결빙 판정은 누적강수량을 전혀 읽지 않음 — 위 주석 참고).
    if (!bypassCache && !forIcing) {
      try { await backfillPcpLedger(); } catch (e) { console.warn('[누적강수량 백필 실패]', e.message); }
    }
    const weatherWarnings = warnings.status === 'fulfilled' ? warnings.value : [];
    const ncstData = ncst.status === 'fulfilled' ? ncst.value : null;

    const result = { dailyRows, hourlyRows, generatedAt: new Date(), isReal: true, baseTimeDisplay, base_date, base_time, weatherWarnings, ncstData };
    if (bypassCache) return result;
    _lastGoodData  = result;
    _lastGoodStale = false;
    _saveCache(_lastGoodData);
    return _lastGoodData;
  } catch (err) {
    console.warn('[KMA API 오류]', err.message);
    const errorKind = err.kind || 'unknown';
    const errorCode = err.code || null; // network kind일 때만 의미 있음(ECONNRESET 등) — 그 외는 null
    if (!bypassCache && _lastGoodData) {
      console.info('[KMA] 일시 오류 — 이전 데이터 유지');
      // ⚠ 중복 방지: 이미 stale 상태이면 baseTimeDisplay에 ⚠ 재추가 안 함
      const display = _lastGoodStale
        ? _lastGoodData.baseTimeDisplay
        : `⚠${_lastGoodData.baseTimeDisplay}`;
      _lastGoodStale = true;
      return { ..._lastGoodData, baseTimeDisplay: display, errorKind, errorCode };
    }
    // scripts/icing-notify.js(운영 스크립트, Node)에서 불린 경우는 이 웹 화면 전용 안내를
    // 찍지 않는다 — 위 '[KMA API 오류]' 줄에 실제 원인이 이미 남는다. 사이트(icing.html)는
    // __ICING_CLI__를 설정하지 않으므로 이 분기 자체가 없고 화면 동작은 그대로다.
    if (typeof globalThis === 'undefined' || !globalThis.__ICING_CLI__) {
      console.error('API키 설정 확인: ⚙ 설정 → 기상청 오픈API 서비스키 입력 (data.go.kr)');
    }
    return { ...buildMockData(mode), isReal: false, baseTimeDisplay: '⚠목업', weatherWarnings: [], errorKind, errorCode };
  }
}
