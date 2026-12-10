# -*- coding: utf-8 -*-
"""
[ICE-09 그림자 운영 성적표] data/icing-log/*.json(판정 기록)에 쌓인
"AI 예측 새벽 최저 지면온도(ice09_min_pred_temp)" vs "다음날 채워진 북부산 실측 최저
지면온도(ice09_actual_ground_temp_min)"를 누적 집계한다. AI_RULE_ENABLED 스위치와
무관하게 매 실행 기록되는 그림자 계산 결과만 쓰므로, 실제 판정(level)에는 전혀 영향을
주지 않은 과거 전체를 대상으로 한다.

지표: MAE(℃)·편향(℃), 그리고 "영하(0℃ 이하) 판별"의 적중/놓침/오경보
(ICE-09 결합 규칙의 "습윤" 조건은 보지 않는다 — 이 성적표는 AI 모델 자체의 예측 정확도만
본다. 결합 규칙 전체의 성능은 tools/icing-ref/reproduce_573_ice09.py를 쓴다).

사용: python shadow_report.py
"""
import glob
import json
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except AttributeError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(HERE, "..", "..", "data", "icing-log")
FREEZE_THRESHOLD = 0.0


def load_all_entries():
    entries = []
    for path in sorted(glob.glob(os.path.join(LOG_DIR, "*.json"))):
        season = os.path.splitext(os.path.basename(path))[0]
        try:
            with open(path, encoding="utf-8") as f:
                log = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue
        for e in log:
            e["_season"] = season
        entries.extend(log)
    return entries


def main():
    entries = load_all_entries()
    # 하루(target)당 한 번만 집계 — 같은 날 실행이 여러 번 기록돼도(매시간) 실측값은
    # 다음날 한 번 채워진 뒤로는 계속 같은 값이라 가장 나중(마지막) 기록을 대표로 쓴다.
    by_target = {}
    for e in entries:
        t = e.get("target")
        if not t:
            continue
        by_target[t] = e  # 뒤에 올수록(파일 내 순서상 나중 실행) 덮어씀

    rows = []
    for target, e in sorted(by_target.items()):
        pred = e.get("ice09_min_pred_temp")
        actual = e.get("ice09_actual_ground_temp_min")
        if pred is None or actual is None:
            continue
        rows.append({
            "target": target, "season": e.get("_season"),
            "pred": pred, "actual": actual, "model_variant": e.get("ai_model_variant"),
        })

    n = len(rows)
    print(f"그림자 운영 성적표 — 예측 vs 실측 비교 가능한 날: {n}일 "
          f"(판정 기록 {len(by_target)}일 중 실측 백필 완료분)")
    if n == 0:
        print("아직 비교 가능한 날이 없습니다(ICE-09 배포 직후라 실측 백필이 쌓이는 중일 수 있음).")
        return

    errors = [r["pred"] - r["actual"] for r in rows]
    mae = sum(abs(x) for x in errors) / n
    bias = sum(errors) / n

    hit = miss = fa = ok = 0
    for r in rows:
        pf = r["pred"] <= FREEZE_THRESHOLD
        af = r["actual"] <= FREEZE_THRESHOLD
        if pf and af:
            hit += 1
        elif af and not pf:
            miss += 1
        elif pf and not af:
            fa += 1
        else:
            ok += 1

    print(f"MAE(평균절대오차): {mae:.2f}℃")
    print(f"편향(평균, 예측-실측): {bias:+.2f}℃")
    print(f"0℃ 이하 판별 — 적중 {hit} / 놓침 {miss} / 오경보 {fa} / 정상판별 {ok}")
    miss_rate = miss / max(1, hit + miss) * 100
    print(f"놓침률: {miss_rate:.1f}%")

    print("\n날짜별 상세:")
    for r in rows:
        print(f"  {r['target']}({r['season']})  예측 {r['pred']:+.1f}℃  실측 {r['actual']:+.1f}℃  "
              f"오차 {r['pred']-r['actual']:+.1f}℃  변형={r['model_variant']}")

    summary_line = (f"AI 시험 운영 성적({n}일 누적): MAE {mae:.1f}℃, 편향 {bias:+.1f}℃, "
                     f"영하 판별 적중 {hit}/놓침 {miss}/오경보 {fa}")
    print(f"\n[사이트 표시용 한 줄] {summary_line}")


if __name__ == "__main__":
    main()
