# 점검 결과 입력 — Apps Script 갱신 안내

> ⚠️ **원본 미확인 상태에서 작성한 추정 코드 — 전체 교체 금지. 사용자가 원본을 제공하면 최소 수정안으로 다시 작성.**

**전제**: 이 저장소 안에는 Apps Script 원본(.gs)이 없다(검색 결과 없음). 아래 내용은 `icing.html`이
실제로 보내는 요청 형식(POST body, `CHECKIN_URL`/`CHECKIN_TOKEN`은 `icing.html` 안에 이미 있으므로
이 문서에는 적지 않음 — "(기존 값 유지)"로 표시)만 보고 추론한 것이다. 원본 스크립트를 직접 보지
못했으므로, 실제 운영 중인 스크립트가 아래와 다른 구조(예: 다른 컬럼 순서)일 수 있다는 점을 감안해
달라고 당부한다.

## a) 지금 상태로도 저장이 될까?

`icing.html`의 `ci-submit` 클릭 핸들러(약 1947줄)는 아래 키로 JSON을 만들어 POST한다:
```
token, date, level, ai_only, ice, locations, actions, action_summary, memo, name
```
이 중 `ice`(결빙 유무, "확인 못 함" 포함)는 **기존부터 있던 필드**이고 값만 늘어난 것이라, 서버가
`ice` 값 자체를 화이트리스트로 검증하는 코드가 없다면(일반적인 Sheets 로깅 스크립트는 보통
검증하지 않는다) **그대로 저장될 가능성이 높다** — 업데이트 불필요.

`action_summary`, `ai_only`는 **이번에 새로 생긴 키**다. 전형적인 Apps Script `doPost` 패턴은
`sheet.appendRow([data.date, data.ice, data.locations, ...])`처럼 **알고 있는 키만 명시적으로
나열**해 한 행에 쓰는 구조다. 이 경우 스크립트가 모르는 새 키(`action_summary`, `ai_only`)는
**오류 없이 조용히 버려진다**(요청 자체는 성공 응답을 반환하지만 그 두 값은 시트 어디에도 남지 않음).
즉 **"거부"가 아니라 "무시"** — 기존 저장은 깨지지 않지만, 새 항목 2개는 갱신 전까지 기록되지 않는다.

**결론**: 지금 상태로 push해도 사이트는 정상 동작하고 기존 저장은 안 깨지지만, `action_summary`·
`ai_only` 두 값은 스크립트를 갱신하기 전까지 시트에 쌓이지 않는다. 분석(점검 결과를 정답 자료로
쌓는 목적)에 이 두 값이 필요하므로, **갱신을 권장**한다.

## b) 교체용 전체 코드

Apps Script 편집기에서 `doPost`/`doGet`이 들어있는 파일(보통 `코드.gs` 또는 `Code.gs` 하나뿐인
경우가 많다)을 열어 **전체 내용을 아래로 교체**한다. `SHEET_ID`·`SHEET_NAME`·`TOKEN`은 기존
스크립트에 이미 들어있던 실제 값을 그대로 옮겨 적어야 한다(여기서는 값을 적지 않음).

```javascript
// ==== 기존 값 유지 — 아래 3개는 지금 스크립트에 있는 실제 값을 그대로 옮길 것 ====
const SHEET_ID = "(기존 값 유지)";
const SHEET_NAME = "(기존 값 유지)";
const TOKEN = "(기존 값 유지)";
// ===========================================================================

const COLUMNS = ["ts", "date", "level", "ai_only", "ice", "locations", "actions",
                 "action_summary", "memo", "name"];

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (data.token !== TOKEN) {
      return json_({ ok: false, error: "token mismatch" });
    }
    const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
    ensureHeader_(sheet);
    sheet.appendRow([
      new Date().toISOString(),
      data.date || "",
      data.level != null ? data.level : "",
      data.ai_only === true ? "Y" : (data.ai_only === false ? "N" : ""),
      data.ice || "",
      Array.isArray(data.locations) ? data.locations.join(",") : (data.locations || ""),
      Array.isArray(data.actions) ? data.actions.join(",") : (data.actions || ""),
      data.action_summary || "",
      data.memo || "",
      data.name || "",
    ]);
    return json_({ ok: true });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function doGet(e) {
  try {
    const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_NAME);
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) return json_({ ok: true, records: [] });
    const header = values[0];
    const records = values.slice(1).map(row => {
      const rec = {};
      header.forEach((h, i) => { rec[h] = row[i]; });
      rec.locations = rec.locations ? String(rec.locations).split(",").filter(Boolean) : [];
      rec.actions = rec.actions ? String(rec.actions).split(",").filter(Boolean) : [];
      rec.ai_only = rec.ai_only === "Y";
      return rec;
    });
    return json_({ ok: true, records });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// 기존 시트에 새 컬럼(ai_only, action_summary)이 없으면 헤더 행 끝에 자동으로 추가.
// 기존 데이터·기존 컬럼 순서는 건드리지 않는다(기존 입력 보존).
function ensureHeader_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(COLUMNS);
    return;
  }
  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  COLUMNS.forEach(col => {
    if (header.indexOf(col) === -1) {
      sheet.getRange(1, sheet.getLastColumn() + 1).setValue(col);
    }
  });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
```

## 배포 순서

1. 스프레드시트(점검 기록 시트) 열기 → 확장 프로그램 → Apps Script.
2. `doPost`/`doGet`이 들어있는 파일을 열어 전체 선택 → 위 코드로 교체(단, `SHEET_ID`/`SHEET_NAME`/
   `TOKEN` 세 줄은 반드시 지금 스크립트에 있던 실제 값으로 되돌려 넣을 것).
3. 저장(Ctrl+S 또는 저장 아이콘).
4. 배포 → 배포 관리 → 기존 배포 옆 연필(수정) 아이콘 클릭.
5. **버전: 새 버전** 선택(중요 — "새 배포"를 누르면 URL이 바뀌어 `icing.html`의 `CHECKIN_URL`도
   같이 바꿔야 하므로, 반드시 "새 버전"으로 기존 배포를 갱신해 URL을 그대로 유지할 것).
6. 배포 클릭. 권한 재승인 창이 뜨면 승인.

## c) 갱신 후 확인 방법

1. 사이트 "점검 결과 입력"에서 지난 날짜 하나를 골라 **결빙 유무: 확인 못 함**, 조치 요약 아무거나
   선택 후 저장.
2. 저장 성공 메시지 확인.
3. 스프레드시트를 직접 열어 방금 추가된 행 확인 — 정상이라면:
   - `ice` 컬럼에 `확인 못 함`이 그대로 문자열로 들어있어야 함
   - `action_summary` 컬럼에 선택한 값(빈칸이 아니어야 함)
   - `ai_only` 컬럼에 `Y` 또는 `N`(빈칸이 아니어야 함 — 갱신 전이면 이 컬럼 자체가 비어있거나 없었을 것)

세 가지가 전부 채워져 있으면 갱신이 정상 반영된 것이다.

## 구버전 스크립트와의 호환(점진적 저하) 분석

지금 당장 push해서 사이트 코드가 새 필드(`action_summary`, `ai_only`)를 보내기 시작해도, **구버전
스크립트가 깨지지는 않는다** — 위 a)에서 설명한 대로 모르는 키는 조용히 무시되기 때문이다. 기존에
저장되던 `date`·`level`·`ice`·`locations`·`actions`·`memo`·`name`은 그대로 저장되고, 저장 자체가
실패하거나 사이트에 오류가 뜨는 일은 없다. 다만 `action_summary`·`ai_only` 두 값만 스크립트 갱신
전까지는 영구히 누락된다(나중에 소급 입력 불가). 그러므로 "push는 지금 해도 안전하다 + 스크립트
갱신은 가능한 한 빨리 하는 게 좋다"가 결론이다.
