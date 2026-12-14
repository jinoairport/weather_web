/* ===================================================
   [AI 노면온도 보정 — 결빙형~저녁결빙(①~⑧) 결합] js/icing.js 포팅을 Python icing_rules.judge()
   기준값(tests/icing_ai_fixtures.json, tools/make_icing_ai_fixtures.py로 생성)과 비교.
   실행: node tests/icing_ai_combined.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'js', 'icing.js'), 'utf8');
eval(src);
const { ICING_CONFIG } = module.exports;

const modelV1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ai-model', 'ground_temp_v1.json'), 'utf8'));
const modelV2 = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ai-model', 'ground_temp_v2.json'), 'utf8'));
const models = { v1: modelV1, v2: modelV2 };
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'icing_ai_fixtures.json'), 'utf8'));

function parseIso(s) {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  return icingKstMs(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

let allPass = true;
for (const name of Object.keys(fixtures)) {
  const fx = fixtures[name];
  const [ty, tm, td] = fx.target.split('-').map(Number);
  const target = { y: ty, mo: tm - 1, d: td };
  const hours = fx.hours.map(h => Object.assign({}, h, { dt: parseIso(h.dt) }));

  let recentGroundTs;
  if (fx.recent_ground_ts) {
    const byHour = {};
    Object.keys(fx.recent_ground_ts.by_hour).forEach(k => { byHour[parseIso(k)] = fx.recent_ground_ts.by_hour[k]; });
    recentGroundTs = Object.assign({}, fx.recent_ground_ts, { byHour, ageHours: fx.recent_ground_ts.age_hours });
  }

  ICING_CONFIG.AI_RULE_ENABLED = fx.ai_rule_enabled;
  const res = icingJudge(hours, target, models, fx.prev_evening_ts, recentGroundTs);
  ICING_CONFIG.AI_RULE_ENABLED = false;

  const exp = fx.expected;
  const levelMatch = res.level === exp.level && res.level_name === exp.level_name;
  const typesMatch = JSON.stringify(res.types) === JSON.stringify(exp.types);
  const aiMatch = res.ai.available === exp.ai.available
    && res.ai.applied === exp.ai.applied
    && JSON.stringify(res.ai.corrected_types) === JSON.stringify(exp.ai.corrected_types)
    && (exp.ai.min_pred_temp === null
      ? res.ai.min_pred_temp === null
      : Math.abs(res.ai.min_pred_temp - exp.ai.min_pred_temp) < 0.05)
    && res.ai.recent_ground_ts_source === exp.ai.recent_ground_ts_source
    && (exp.ai.recent_ground_ts_value === null
      ? res.ai.recent_ground_ts_value === null
      : Math.abs(res.ai.recent_ground_ts_value - exp.ai.recent_ground_ts_value) < 0.05);
  const pass = levelMatch && typesMatch && aiMatch;
  if (!pass) {
    allPass = false;
    console.log(`!! 불일치: ${name}`);
    console.log('  level:', [exp.level, res.level], 'types:', [exp.types, res.types]);
    console.log('  ai py:', exp.ai);
    console.log('  ai js:', res.ai);
  } else {
    console.log(`OK: ${name} -> ${res.level_name} (ai.available=${res.ai.available} applied=${res.ai.applied} corrected=${JSON.stringify(res.ai.corrected_types)})`);
  }
}

console.log();
console.log('AI 결합 JS/Python 일치:', allPass ? 'PASS' : 'FAIL');
if (!allPass) process.exit(1);
