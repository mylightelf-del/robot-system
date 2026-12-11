# BIB 로봇 판정 확인(최근 실행일 7일, 하루씩): 설정 표기 이름별로 작업 수·판정 종류만 출력. 게시·저장 없음.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { fetchBib } = await import("./src/lib/followup/collect");
  const { judgeBib, addDays } = await import("./src/lib/followup/rules");
  const { getFollowupSettings, kstToday } = await import("./src/lib/services/followup");
  const s = await getFollowupSettings();
  const today = kstToday();
  const b = await fetchBib(addDays(today, -8), addDays(today, -1));
  for (let k = 7; k >= 1; k--) {
    const d = addDays(today, -k);
    for (const row of s.rows.filter((r) => r[3] === "bib")) {
      const id = row[4];
      const n = judgeBib({ name: String(id.deviceName), sn: id.deviceSn ? String(id.deviceSn) : undefined }, b.tasks, b.alarms, d, d);
      const tasks = b.tasks.filter((t) => t.deviceSn === id.deviceSn && (t.startTimeStr || "").startsWith(d)).length;
      console.log("PUBLIC:", d, id.deviceName, "작업", tasks, "판정", n.length ? n.map((x) => x.kind + (x.kind === "norun" ? "(운행 기록 없음)" : "")).join(",") : "정상");
    }
  }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
