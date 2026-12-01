# 후속조치 모의 실행(메일·Teams 없음, 상태 저장 없음). 공개 기록에는 단계 요약 한 줄만(연락처·이슈 내용 없음).
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const f = await import("./src/lib/services/followup");
  const today = f.kstToday();
  for (const st of ["morning"]) {
    const r = await f.runFollowupStage(st, { today, mode: "shadow", runId: `${today}-${st}-try-${Date.now()}` });
    console.log("PUBLIC:", st, r.ok ? "OK" : "실패", "—", r.message.replace(/[^\s]+@[^\s]+/g, "***"));
  }
  const v = await f.getFollowupSettings();
  console.log("PUBLIC: 모드", v.mode, "· 설정 문제", f.settingsProblems(v).length ? f.settingsProblems(v).join("/") : "없음");
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
