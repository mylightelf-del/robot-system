# 미확인(OPEN) 장애를 모두 「확인」(ACKED)으로 일괄 변경(사용자 요청 2026-12-05). 숨김(삭제) 건 제외. 건마다 감사 기록.
# 공개 기록에는 건수만(사업장 ID별).
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { getDb, schema } = await import("./src/lib/db/client");
  const { and, eq, isNull, inArray } = await import("drizzle-orm");
  const { audit } = await import("./src/lib/services/audit");
  const { nowIso } = await import("./src/lib/util/time");
  const db = getDb();
  const rows = await db.select({ id: schema.incidents.id, siteId: schema.incidents.siteId, robotId: schema.incidents.robotId }).from(schema.incidents).where(and(eq(schema.incidents.status, "OPEN"), isNull(schema.incidents.dismissedAt)));
  console.log("PUBLIC: 미확인", rows.length + "건");
  if (rows.length) {
    const at = nowIso();
    await db.transaction(async (tx) => {
      await tx.update(schema.incidents).set({ status: "ACKED", acknowledgedAt: at }).where(and(inArray(schema.incidents.id, rows.map((r) => r.id)), eq(schema.incidents.status, "OPEN")));
      for (const r of rows) await audit({ id: "system", name: "일괄 확인(관리자 요청)" }, { siteId: r.siteId, robotId: r.robotId, action: "INCIDENT:ACK", params: { incidentId: r.id, bulk: true }, result: "OK", detail: "미확인 장애 일괄 확인(2026-12-05 요청)", vendorTraceId: null }, tx);
    });
    const by = {}; for (const r of rows) by[r.siteId] = (by[r.siteId] ?? 0) + 1;
    console.log("PUBLIC: 확인 처리", Object.entries(by).map(([k, v]) => k + " " + v).join(", "));
  }
  const left = await db.select({ id: schema.incidents.id }).from(schema.incidents).where(and(eq(schema.incidents.status, "OPEN"), isNull(schema.incidents.dismissedAt)));
  console.log("PUBLIC: 남은 미확인", left.length + "건");
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
