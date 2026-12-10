# 후속조치 미처리 이슈 일괄 종결(사용자 지시 2026-12-10). 감사 기록은 본사 관리자 계정으로. 출력은 관리번호·업체만.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { getDb, schema } = await import("./src/lib/db/client");
  const { getUser } = await import("./src/lib/db/repo");
  const { eq } = await import("drizzle-orm");
  const f = await import("./src/lib/services/followup");
  const admins = await getDb().select().from(schema.users).where(eq(schema.users.role, "HQ_ADMIN"));
  const me = admins.find((u) => u.email === process.env.FOLLOWUP_GMAIL_USER) ?? admins.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  const user = await getUser(me.id);
  const st = await f.getFollowupState();
  const open = st.issues.filter((i) => i.status !== "종결");
  for (const i of open) {
    await f.closeFollowupIssue(user, i.id, "미처리 이슈 일괄 종결(사용자 지시 12/10)");
    console.log("PUBLIC: 종결", i.id, i.vendor, "(이전 상태 " + i.status + ")");
  }
  const after = await f.getFollowupState();
  console.log("PUBLIC: 종결", open.length, "건 · 남은 미처리", after.issues.filter((i) => i.status !== "종결").length, "건");
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
