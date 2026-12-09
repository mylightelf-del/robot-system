# PUDU 지도 상세 응답 필드 확인(조회만). 필드 유무·크기만 찍는다(URL·좌표 원문 없음).
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { getDb, schema } = await import("./src/lib/db/client");
  const { eq, and, like } = await import("drizzle-orm");
  const { createPuduApi } = await import("./src/lib/vendors/pudu/puduAdapter");
  const api = createPuduApi();
  const rows = await getDb().select({ r: schema.robots, m: schema.robotStatus.mapVersionId }).from(schema.robots).innerJoin(schema.robotStatus, eq(schema.robotStatus.robotId, schema.robots.id)).where(and(eq(schema.robots.vendor, "PUDU"), like(schema.robotStatus.mapVersionId, "pudu:%")));
  for (const { r, m } of rows) {
    const name = String(m).slice(5);
    const shop = r.vendorMeta?.shopId;
    const list = await api.listMaps(r.vendorRobotId).catch((e) => ({ err: e.message }));
    const names = list.err ? "오류 " + list.err : (list.list ?? []).map((x) => x.map_name).join(", ") + " · 목록매장=" + (list.shop_id ?? "-");
    console.log("PUBLIC:", r.name, "지도=" + name, "로봇매장=" + shop, "| 목록:", names);
    for (const s of [shop, list.shop_id].filter((x, i, a) => x && a.indexOf(x) === i)) {
      const d = await api.mapDetail(s, name).catch((e) => ({ err: e.message }));
      console.log("PUBLIC:   상세(매장 " + s + "):", d.err ? "오류 " + d.err : "키=" + Object.keys(d).join(",") + " url=" + !!d.url + " w=" + d.width + " h=" + d.height + " res=" + d.resolution + " origin=" + (Array.isArray(d.origin) ? d.origin.length : typeof d.origin));
    }
  }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(0); });
' 2>&1 | grep PUBLIC
echo "결과: 완료"
