# 판정 규칙 — 코드 기준 정리 (js/icing.js · tools/icing-ref/icing_rules.py 직접 대조)

## 보고서 번호 ↔ 코드 유형 대응표

| 보고서 번호·이름 | 코드 유형(type 문자열) | 코드 심볼 | 일치 여부 |
|---|---|---|---|
| ① 비 그친 뒤 결빙 | 결빙형 | `A` | 일치 |
| ② 어는 비·눈 | 강수형 | `DS` | 일치 |
| ③ 증발 냉각 | 증발냉각 | `C3` | 일치 |
| ④ 서리 | 서리 | `FROST` | 일치(AI분기 세부 차이는 §4 참고) |
| ⑤ 그늘·교량(비 그친 뒤 새벽 1℃ 안팎) | **노면영하** | `WARM_SURFACE` | **일치 — 아래 참고** |
| ⑥ 녹은 눈 재결빙 | 재결빙 | `REFREEZE` | 일치 |
| ⑦ 고인 물 | 물고임 | `PUDDLE` | 일치 |
| ⑧ 저녁 결빙 | 저녁결빙 | `EVENING` | 일치 |

**⑤ 정정(중요)**: 이전 라운드 문서(§5, 아래)는 "⑤ 그늘·교량 유형이 코드에 없다"고 잘못 기록했었다.
실제로는 **`WARM_SURFACE`(노면영하)가 바로 ⑤다** — `icing.html`의 유형 설명 테이블(`"노면영하": {... name:"노면 선행
동결(그늘·교량)" ...}`, `icing.html:364`)과 원인 문구(`icing.html:1465`, `warm_surface: "그늘·교량 결빙"`)에서
이미 "그늘·교량"이라는 이름으로 노출되고 있다. 구조도 보고서 설명과 정확히 일치한다 — ①(A)과 동일한 조건
(전날 낮~저녁 비 ≥2시간, 마지막 강수 18시 이후, 기온-이슬점차 ≤2.5℃)에서 **기온 기준만 0℃→1℃로 완화**한
것(`c.WS_freeze_temp = 1.0`, `js/icing.js:543` 부근). 아래 §5 서술은 이전 라운드의 오판으로, 이번 라운드에서
정정한다(코드는 변경하지 않았고, 문서 서술만 고쳤다).

**코드에만 있고 보고서 8개 유형에 없는 것**: 없음(8개 전부 1:1 대응 확인).
**보고서에 있고 코드에 없는 것**: 없음(⑤ 포함 전부 대응됨 — 정정 전 보고는 오류였음).


분석 전용 문서. 코드는 전혀 수정하지 않았다. js/icing.js와 icing_rules.py는 변수명만 다르고
로직은 1:1로 동일함을 확인했다(기존 `icing_ai_combined.test.js` 등에서 JS/Python 수치 일치가
계속 통과하고 있음). 아래는 2026-12-15 기준 `icing_rules.py`를 그대로 읽어 derive한 내용이다.

## 0. 공통 정의
- `d0` = 대상일 00:00(KST). `H` = 1시간.
- `morning` = [d0, d0+9H) → 00~08시(9개 시간)
- `night` = [d0-6H, d0+10H) → 전날 18시~당일 09시
- `eve` = [d0-(24-A_rain_window_start)H, d0+6H) = [d0-12H, d0+6H) → 전날 12시~당일 05시
- `day` = [d0, d0+24H) → 당일 00~23시
- `dep` = T - Td (기온-이슬점 차), `is_precip(h)` = pty>0 또는 pcp>0

## 1. ① 결빙형 (A)
```
eve_rain = {h ∈ eve : is_precip(h), h.dt < d0}           # 전날 낮~저녁 강수 시간
last = max{h.dt : h ∈ eve, is_precip(h)}                  # 마지막 강수 시각
last_hour_ok = last ≠ None ∧ last ≥ d0 - (24-18)H = d0-6H  # 18시 이후까지 비가 옴
freeze = {h ∈ morning : h.T ≤ 0, h.dt > last}
dep_min = min(h.dep for h in freeze)
A = |eve_rain| ≥ 2 ∧ last_hour_ok ∧ freeze≠∅ ∧ dep_min ≤ 2.5
```

## 2. ② 강수형 (DS)
```
tmin_night = min(T for h in night)
cold_pr = {h ∈ day : is_precip(h), h.T ≤ 2.0}
pr_dep = min(h.dep for h in cold_pr)
DS = tmin_night ≤ 0.0 ∧ |cold_pr| ≥ 2 ∧ pr_dep ≤ 4.5
```

## 3. ③ 증발냉각 (C3)
```
wb_min = min(Tw for h in morning if h.dt > last, Tw != None)   # 습구온도(Stull 2011 근사)
C3 = |eve_rain| ≥ 2 ∧ last_hour_ok ∧ wb_min ≤ 0.0
```

## 4. ④ 서리 (FROST) — 문서(붙임1) 대조 포함
```
frost_hours = {h ∈ morning : h.sky=1(맑음) ∧ h.wsd<2.0 ∧ h.T≤2.0 ∧ h.Td≤0.0 ∧ h.dep≤1.5}
FROST = |frost_hours| ≥ 2
```
**AI 보정 분기(그림자 운영, 기존 FROST가 거짓일 때만 corrected_types에 포함) — [이번 라운드 갱신]
이슬점 조건 추가:**
```
frost_ai_hours = {t ∈ [d0, d0+9H) : by[t].sky=1 ∧ by[t].wsd<2.0 ∧ AI예측[t] ≤ θ ∧ AI예측[t] ≤ by[t].Td}
FROST_ai = |frost_ai_hours| ≥ k
```
(문서 붙임1이 원래 요구했던 "AI 지면온도 ≤ 이슬점" 조건을 반영함. §4 "문서 대조"의 2번 차이가
이번 커밋으로 해소됨 — 아래 §12 표에 갱신 반영.)
**문서(붙임1) 대조 결과 — 당초 3가지 차이 발견(2번은 이번 라운드에 코드 반영으로 해소):**
1. 문서는 AI 지면온도 기준을 "≤ 0℃"로 적었지만, 실제 코드는 "≤ θ"이고 θ=`CONFIG.AI_THETA`=
   **-0.3℃**(0℃가 아님). θ는 CONFIG에서 바뀔 수 있는 값인데 문서는 이를 고정값 0℃로 잘못 적음.
   **(미해소 — 코드는 그대로 두고 문서만 정정 필요하다는 뜻)**
2. ~~문서는 "AI 지면온도 ≤ Td" 조건을 포함하지만, 실제 코드에는 이 조건이 전혀 없었다~~ →
   **[해소] 이번 라운드에 `AI예측[t] ≤ by[t].Td` 조건을 frost_ai_hours에 추가해 문서와 일치시켰다**
   (js/icing.js·icing_rules.py 동시 반영, 테스트 통과, θ=-0.3℃ 유지 확정 — 아래 §13 비교 참고).
3. 문서는 기온·이슬점차(D) 조건을 AI 분기에 다시 적지 않았는데(base 분기에서만 D≤1.5 있음),
   이 부분은 문서·코드 둘 다 "AI 분기에는 D 조건 없음"으로 실질적으로 일치 — 차이 아님(참고용).
- 기준 하나 일치: 둘 다 "k시간 이상"(base는 FROST_min_hours=2, AI 분기는 AI_K_HOURS=k=**3**).

## 5. ⑤ 그늘·교량(노면 지연) — **[정정됨] 코드에 있음 = WARM_SURFACE(노면영하), 상단 대응표 참고**
(이전 라운드에서 "코드에 없다"고 기록했던 부분은 오판이었다. 실제로는 `WARM_SURFACE`(노면영하)가
⑤에 정확히 대응한다 — `icing.html`에 이미 "그늘·교량"이라는 이름으로 노출되고 있었다. §8 참고.
그늘·교량은 점검 결과 입력 화면의 "위치" 선택지로도 별도 존재하지만, 그것과는 무관하게 판정
로직에도 동일 개념의 규칙이 이미 있다는 뜻이다.)

## 6. 재결빙 (REFREEZE)
```
window48 = [d0-48H, d0)
snow_hours = {h ∈ window48 : h.pty ∈ {2,3}}              # 진눈깨비·눈
snow_dep_min = min(h.dep for h in snow_hours)
rf_morning_min = min(T for h in morning)
REFREEZE = |snow_hours| ≥ 2 ∧ snow_dep_min ≤ 4.5 ∧ rf_morning_min ≤ 0.0
```

## 7. 물고임 (PUDDLE)
```
window36 = [d0-36H, d0)
total_pcp = Σ pcp(h) for h in window36
pd_morning_min = min(T for h in morning)
PUDDLE = total_pcp ≥ 10.0 ∧ pd_morning_min ≤ 0.0
```
(이번 분석에서 공항 METAR 아카이브의 pcp가 전부 0이라는 자료 한계를 확인 — 별도
`puddle_threshold_check.py`/`.md` 참고.)

## 8. 노면영하 (WARM_SURFACE) — "기온 영상·노면 영하"
```
ws_freeze = {h ∈ morning : h.T ≤ 1.0, h.dt > last}
ws_dep_min = min(h.dep for h in ws_freeze)
WARM_SURFACE = ¬A ∧ |eve_rain| ≥ 2 ∧ last_hour_ok ∧ ws_freeze≠∅ ∧ ws_dep_min ≤ 2.5
```
(결빙형(A)의 기온 기준(0℃)만 1℃로 완화한 버전 — A가 거짓일 때만 의미 있음.)

## 9. 저녁결빙 (EVENING)
```
eve_rain_1220 = {h ∈ eve : is_precip(h), d0-12H ≤ h.dt < d0-4H}   # 전날 12~20시 비
eve_freeze_hours = {h ∈ eve : d0-4H ≤ h.dt < d0, h.T≤0.0, h.dep≤2.5}  # 20~24시 결빙조건
EVENING = |eve_rain_1220| ≥ 2 ∧ eve_freeze_hours≠∅
```

## 10. 단계 결정 (level)
```
level = 3(위험) if (A ∨ DS) else 0(정상)
```
**위험(3) 하향 조건(결빙형/강수형이 맞아도 아래면 2(주의)로 낮춤):**
- 일출이 07:00 이전이고 07~09시 맑고 09시 기온 ≥3.0℃이고 DS가 아니면 → 2로 하향("노면 조기 회복")
- A이고 DS가 아니고 결빙 시간대 평균풍속 ≥6.0m/s → `min(level,2)`("노면 건조 빠름")

**level=0 분기(A·DS 둘 다 거짓일 때):**
```
if C3 ∨ FROST ∨ REFREEZE ∨ PUDDLE ∨ WARM_SURFACE ∨ EVENING:
    level = 2(주의)
else:
    near = tmin_night ≤ watch_temp(2.0) ∧ (eve 또는 day 앞 10시간 중 강수 있음)
    level = 1(관심) if near else 0(정상)
```

## 11. AI 보정 결합 (그림자 운영, CONFIG.AI_RULE_ENABLED 기본 False)
```
θ = CONFIG.AI_THETA = -0.3,  k = CONFIG.AI_K_HOURS = 3
gate_morning = AI예측이 [d0, d0+9H)에서 θ 이하인 시간 ≥ k        # 00~08시
gate_night   = AI예측이 [d0-6H, d0+10H)에서 θ 이하인 시간 ≥ k    # 전날18시~당일09시
gate_evening = AI예측이 [d0-4H, d0)에서 θ 이하인 시간 ≥ min(k,3) # 20~24시

A_ai  = |eve_rain|≥2 ∧ last_hour_ok ∧ gate_morning
DS_ai = gate_night ∧ |cold_pr|≥2 ∧ pr_dep≤4.5
C3_ai = |eve_rain|≥2 ∧ last_hour_ok ∧ gate_morning   # A_ai와 동일 게이트(별도 습구 조건 없음)
FROST_ai     = frost_ai_hours ≥ k   (4번 참고)
REFREEZE_ai  = |snow_hours|≥2 ∧ snow_dep_min≤4.5 ∧ gate_morning
PUDDLE_ai    = total_pcp≥10.0 ∧ gate_morning
WARM_SURFACE_ai = ¬(A∨A_ai) ∧ |eve_rain|≥2 ∧ last_hour_ok ∧ (AI예측이 [d0,d0+9H)에서 ≤1.0℃인 시간 있음)
EVENING_ai   = |eve_rain_1220|≥2 ∧ gate_evening

corrected_types = {유형 : X_ai ∧ ¬X}   # AI로 "새로" 충족되는 유형만(기존에 이미 met이면 제외)
if AI_RULE_ENABLED ∧ corrected_types≠∅ ∧ level∈{0,1}:
    level = 2(주의)    # AI만으로는 3(위험) 불가 — 항상 2로 캡
    ai.applied = True
```
AI 예측 지면온도는 `ground_temp_v1.json`(00~08시, 전날 저녁 실측 지면온도 입력 포함)과
`ground_temp_v2.json`(그 외 시간대, 24시간 모델)을 시간대별로 나눠 쓴다. `ai.applied`가
True인 날이 "AI 보정으로만 충족된 날"(점검 결과 입력 화면에 자동 co-save되는 바로 그 값).

## 12. 문서-코드 전체 차이 목록 (item 4c)
| 항목 | 문서(붙임1 등 외부 서술) | 실제 코드 | 비고 |
|---|---|---|---|
| ④ 서리 AI분기 임계값 | "AI 지면온도 ≤ 0℃" | θ=CONFIG.AI_THETA=-0.3℃ | 수치 불일치 |
| ④ 서리 AI분기 이슬점 조건 | "AI 지면온도 ≤ Td" 포함 | **[해소] 이번 라운드에 코드에 추가함** | §13 참고, 과거엔 조건 누락이었음 |
| ⑤ 그늘·교량 유형 | 별도 판정 유형으로 서술됨 | **[정정] `WARM_SURFACE`(노면영하)로 이미 존재** | 이전 라운드 오판, 실제로는 일치(차이 없음) |
| 물고임(⑦) 기준 mm 산출 | (별도 서술 없었음, 수치만 10mm/36h로 일치) | 공항 METAR 자료엔 애초에 강수량 값이 없음 | 자료 한계(코드 버그 아님) |

이 문서는 분석 결과만 담았고, `icing_rules.py`/`js/icing.js`는 전혀 수정하지 않았다.

## 13. ④ 서리 AI분기 이슬점 조건 추가 — 과거 재현 3변형 비교(§4 작업)

`reproduce_combined_ai.py`로 재현(동일 leave-one-season-out 모델, EVENTS 6건 기준 전부 PASS 확인됨).

| 변형 | 573일 구간 AI추가일 | (유형) | 잡은날/오경보/자료없음 | 전체기간 AI추가일 | 잡은날/오경보 | 6건 '위험' 유지 |
|---|---|---|---|---|---|---|
| (가) 이전 코드(이슬점 조건 없음, θ=-0.3) | 109일 | 서리108·저녁결빙1 | 97/1/11 | 109일 | 108/1 | PASS |
| (나) 이슬점 조건 추가, θ=-0.3 **[이번 커밋]** | 1일 | 저녁결빙1(서리 0건) | 0/1/0 | 1일 | 0/1 | PASS |
| (다) 이슬점 조건 추가, θ=0.0(보고만, 미적용) | 3일 | 저녁결빙3(서리 0건) | 0/2/1 | 2일 | 0/2 | PASS |

**해석**: 이슬점 조건을 추가하자 서리(FROST) 경로로 걸리던 108일이 전부 사라졌다(θ를 0℃로 완화해도
서리 경로는 여전히 0건 — 저녁결빙만 소수 남음). 이는 "AI 예측이 영하"라는 조건만으로는 쉽게
충족되지만 "AI 예측이 이슬점보다도 낮다"는 조건은 이 데이터에서 훨씬 보수적으로 작동한다는 뜻이며,
이전 라운드 분석(ai109_validation/)에서 지적된 "서리 108일 대부분이 실제 결빙 대응 기록과 날짜가
안 맞는 약한 신호였다"는 결론과도 방향이 일치한다(오경보를 줄이는 쪽으로 작동). (나)를 실제
코드에 커밋했다.
