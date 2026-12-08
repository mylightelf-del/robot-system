# 데이터 수신 끊김 알림(W3-12) 배포 전 미리 보기 — 조회 전용(DB 읽기만, 알림 발송·기록 없음).
# 지금 배포하면 끊김으로 잡힐 로봇, 오프라인 로봇의 마지막 수신이 계속 갱신되는지(=로봇 전원만 꺼진 경우 거짓 알림이 없는지)를 본다.
# 공개 기록: 내부 로봇 ID·제조사·숫자만.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { getDb, schema } = await import("./src/lib/db/client");
  const { and, eq, isNull, sql } = await import("drizzle-orm");
  const { vendorMode } = await import("./src/lib/vendors");
  const { loadSettings } = await import("./src/lib/db/repo");
  const db = getDb();
  const modes = { PUDU: vendorMode("PUDU"), CENOBOTS: vendorMode("CENOBOTS"), BIB: vendorMode("BIB") };
  const polled = Object.entries(modes).filter(([v, m]) => m === "live" || (v === "CENOBOTS" && m === "mock" && process.env.APP_ENV !== "production")).map(([v]) => v);
  const thr = Math.max((await loadSettings(db)).staleThresholdMinutes, 10);
  console.log("PUBLIC: 제조사 모드", JSON.stringify(modes), "· 폴링 대상", polled.join(",") || "없음", "· 기준", thr + "분");
  const rows = await db
    .select({ id: schema.robots.id, vendor: schema.robots.vendor, siteId: schema.robots.siteId, online: schema.robotStatus.online, common: schema.robotStatus.common, last: schema.robotStatus.lastReceivedAt })
    .from(schema.robots)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.robots.siteId))
    .innerJoin(schema.robotStatus, eq(schema.robotStatus.robotId, schema.robots.id))
    .where(and(eq(schema.robots.active, true), isNull(schema.sites.retiredAt), sql`${schema.robots.vendorMeta}->>${"source"} = ${"api"}`));
  const now = Date.now();
  let hit = 0, offFresh = 0, off = 0;
  for (const r of rows.sort((a, b) => (a.vendor + a.id).localeCompare(b.vendor + b.id))) {
    const age = r.last ? Math.round((now - new Date(r.last).getTime()) / 60000) : null;
    const target = polled.includes(r.vendor);
    const would = target && age !== null && age > thr;
    if (would) hit++;
    if (!r.online) { off++; if (age !== null && age <= thr) offFresh++; }
    console.log("PUBLIC:", would ? "[알림 대상]" : "[정상]", r.vendor, r.id, r.siteId, r.online ? "온라인" : "오프라인", r.common, "· 마지막 수신", age === null ? "없음(첫 수신 전)" : age + "분 전", target ? "" : "· 폴링 안 함(제외)");
  }
  console.log("PUBLIC: 실제 연동 로봇", rows.length + "대 · 지금 배포하면 끊김 통보 대상", hit + "대 · 오프라인", off + "대 중 수신 최신", offFresh + "대");
  const rc = await db.select({ siteId: schema.notificationRecipients.siteId, kinds: schema.notificationRecipients.kinds }).from(schema.notificationRecipients);
  const sites = [...new Set(rows.map((r) => r.siteId))];
  for (const s of sites) {
    const mine = rc.filter((x) => x.siteId === s);
    console.log("PUBLIC: 수신자", s, "전체", mine.length + "명 · 장애 통보 받음(배포 후 끊김 알림 켜짐)", mine.filter((x) => (x.kinds || []).includes("INCIDENT")).length + "명");
  }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep '^PUBLIC:'
echo "결과: 완료"
