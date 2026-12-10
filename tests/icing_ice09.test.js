/* ===================================================
   [ICE-09] AI 지면온도 예측 결합 규칙 — js/icing.js 포팅을 Python icing_rules.judge()
   기준값(tests/icing_ice09_fixtures.json, tools/make_icing_ice09_fixtures.py로 생성)과 비교.
   실행: node tests/icing_ice09.test.js
   =================================================== */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'js', 'icing.js'), 'utf8');
eval(src);
// icing.js 끝의 module.exports 블록이 eval 중 이 테스트 파일의 module.exports를 덮어쓴다
// (브라우저에서는 실행되지 않는 블록 — Node 테스트에서만 생기는 부작용). ICING_CONFIG처럼
// const로 선언된 값은 direct eval 스코프 밖으로 안 새어나가므로 이 경로로 꺼내 쓴다.
const { ICING_CONFIG } = module.exports;

const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ai-model', 'ground_temp_v1.json'), 'utf8'));
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'icing_ice09_fixtures.json'), 'utf8'));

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

  ICING_CONFIG.AI_RULE_ENABLED = fx.ai_rule_enabled;
  const res = icingJudge(hours, target, model, fx.prev_evening_ts);
  ICING_CONFIG.AI_RULE_ENABLED = false;

  const exp = fx.expected;
  const levelMatch = res.level === exp.level && res.level_name === exp.level_name;
  const typesMatch = JSON.stringify(res.types) === JSON.stringify(exp.types);
  const ice09Match = res.ice09.available === exp.ice09.available
    && res.ice09.met === exp.ice09.met
    && res.ice09.applied === exp.ice09.applied
    && res.ice09.model_variant === exp.ice09.model_variant
    && res.ice09.hours_below0 === exp.ice09.hours_below0
    && Math.abs(res.ice09.min_pred_temp - exp.ice09.min_pred_temp) < 0.05;
  const pass = levelMatch && typesMatch && ice09Match;
  if (!pass) {
    allPass = false;
    console.log(`!! 불일치: ${name}`);
    console.log('  level:', [exp.level, res.level], 'types:', [exp.types, res.types]);
    console.log('  ice09 py:', exp.ice09);
    console.log('  ice09 js:', res.ice09);
  } else {
    console.log(`OK: ${name} -> ${res.level_name} (ICE-09 available=${res.ice09.available} met=${res.ice09.met} applied=${res.ice09.applied})`);
  }
}

console.log();
console.log('ICE-09 JS/Python 일치:', allPass ? 'PASS' : 'FAIL');
if (!allPass) process.exit(1);
