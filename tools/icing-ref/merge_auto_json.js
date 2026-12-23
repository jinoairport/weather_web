#!/usr/bin/env node
/* 판정 기록 push 충돌(Run failed) 재발 방지용 — GitHub Actions 워크플로 전용 도구.
   data/icing-log·data/obs-cache 등 "자동 생성 파일"에서만 쓰인다(사람이 만든 파일 충돌은
   이 스크립트를 타지 않고 그대로 실패 처리됨 — icing-notify.yml 참고).

   사용법: node merge_auto_json.js <현재 경로(reset 후 원격 최신 상태)> <우리 쪽 백업 경로>
   - 현재 경로(remote)는 그대로 두고, 우리 쪽(ours)에만 있는 내용을 덧붙여 같은 경로에 다시 쓴다.
   - 원격에 이미 있는 내용은 절대 지우거나 덮어쓰지 않는다(기존 원격 기록 보존이 최우선).
   - 배열(JSON array, 예: data/icing-log/*.json): 우리 쪽에만 있는 항목(JSON 문자열 비교로
     판별)을 뒤에 이어 붙인다.
   - 객체(JSON object, 예: data/obs-cache/*.json — 보통 시각을 키로 하는 캐시): 원격에 없는
     키만 우리 쪽에서 추가한다. 같은 키가 양쪽에 다 있으면(동시 실행이 같은 시각 키를 썼다는
     드문 경우) 원격 값을 그대로 두고 우리 값은 버린다 — "원격 기록이 지워지지 않게"가
     최우선이라 이쪽을 희생한다.
   - 어느 쪽이든 파싱 실패·타입 불일치(하나는 배열, 하나는 객체 등)면 아무것도 바꾸지 않고
     경고만 남긴다(원격 파일을 그대로 둔다 — 섣불리 합치지 않는 게 안전).
*/
const fs = require('fs');

const [, , remotePath, oursPath] = process.argv;
if (!remotePath || !oursPath) {
  console.error('사용법: node merge_auto_json.js <remote경로> <ours경로>');
  process.exit(1);
}

function readJsonSafe(p) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

if (!fs.existsSync(oursPath)) {
  console.log(`[merge-auto-json] ${remotePath}: 우리 쪽 백업 파일 없음 — 건너뜀(원격 그대로 유지)`);
  process.exit(0);
}

const remote = readJsonSafe(remotePath);
const ours = readJsonSafe(oursPath);

if (!remote.ok) {
  console.log(`[merge-auto-json] ${remotePath}: 원격 파일 파싱 실패(${remote.error}) — 손대지 않음`);
  process.exit(0);
}
if (!ours.ok) {
  console.log(`[merge-auto-json] ${remotePath}: 우리 쪽 백업 파싱 실패(${ours.error}) — 원격 그대로 유지`);
  process.exit(0);
}

const remoteIsArray = Array.isArray(remote.value);
const oursIsArray = Array.isArray(ours.value);

if (remoteIsArray !== oursIsArray) {
  console.log(`[merge-auto-json] ${remotePath}: 타입 불일치(remote ${remoteIsArray ? '배열' : '객체'} vs ours ${oursIsArray ? '배열' : '객체'}) — 손대지 않음`);
  process.exit(0);
}

if (remoteIsArray) {
  const remoteArr = remote.value;
  const oursArr = ours.value;
  const seen = new Set(remoteArr.map(x => JSON.stringify(x)));
  let added = 0;
  const merged = remoteArr.slice();
  for (const item of oursArr) {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      merged.push(item);
      seen.add(key);
      added += 1;
    }
  }
  fs.writeFileSync(remotePath, JSON.stringify(merged, null, 1), 'utf8');
  console.log(`[merge-auto-json] ${remotePath}: 배열 병합(우리 쪽 신규 ${added}건 추가, 원격 ${remoteArr.length}건 보존)`);
} else if (remote.value && typeof remote.value === 'object' && ours.value && typeof ours.value === 'object') {
  const merged = Object.assign({}, remote.value);
  let added = 0, keptRemote = 0;
  for (const k of Object.keys(ours.value)) {
    if (Object.prototype.hasOwnProperty.call(merged, k)) {
      keptRemote += 1; // 같은 키 충돌 — 원격 값 보존, 우리 값은 버림
    } else {
      merged[k] = ours.value[k];
      added += 1;
    }
  }
  fs.writeFileSync(remotePath, JSON.stringify(merged), 'utf8');
  console.log(`[merge-auto-json] ${remotePath}: 객체 병합(우리 쪽 신규 키 ${added}개 추가, 충돌로 원격 유지 ${keptRemote}개)`);
} else {
  console.log(`[merge-auto-json] ${remotePath}: 배열·객체가 아닌 JSON(원시값 등) — 손대지 않음`);
}
