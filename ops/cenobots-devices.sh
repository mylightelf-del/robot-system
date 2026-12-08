# CENOBOT API 에서 지금 보이는 장비와 접속(online) 상태 — 조회 전용(장비 목록·상태 GET 만, DB·설정 변경 없음).
# 공개 기록: 우리 허용 장비(CENOBOTS_ALLOWED_DEVICE_OPEN_IDS)만 번호판·상태를 찍고, 다른 고객사 장비는 대수만 센다.
cd /opt/robot-system
grep -q '^CENOBOTS_ACCESS_KEY=.\+' .env || { echo "PUBLIC: 키 없음(CENOBOTS_ACCESS_KEY)"; exit 1; }
echo "PUBLIC: $(grep '^CENOBOTS_MODE=' .env || echo 'CENOBOTS_MODE=(없음)')"
ALLOW_FILE=$(grep '^CENOBOTS_ALLOWED_DEVICE_OPEN_IDS=' .env | cut -d= -f2-)
docker compose exec -T -e ALLOW_FILE="$ALLOW_FILE" worker npx tsx -e '
(async () => {
  const { createCenobotsApi } = await import("./src/lib/vendors/cenobots/cenobotsAdapter");
  const api = createCenobotsApi();
  const devs = await api.listDevices();
  const list = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowEnv = list(process.env.CENOBOTS_ALLOWED_DEVICE_OPEN_IDS), allowFile = list(process.env.ALLOW_FILE);
  // 관제 DB 에 등록된 CENOBOT 로봇(우리 장비)의 Open ID·번호판
  const { getDb, schema } = await import("./src/lib/db/client");
  const { eq } = await import("drizzle-orm");
  const rows = await getDb().select({ id: schema.robots.id, meta: schema.robots.vendorMeta }).from(schema.robots).where(eq(schema.robots.vendor, "CENOBOTS"));
  const dbIds = new Map();
  for (const r of rows) { const m = r.meta || {}; if (m.deviceOpenId) dbIds.set(m.deviceOpenId, r.id); if (m.licensePlate) dbIds.set(m.licensePlate, r.id); }
  console.log("PUBLIC: 허용 목록 — 워커 환경변수", allowEnv.length + "개 · .env 파일", allowFile.length + "개 · 관제 DB 의 CENOBOT 로봇", rows.length + "대");
  const allow = [...new Set([...allowEnv, ...allowFile])];
  const isMine = (d) => allow.includes(d.deviceOpenId) || allow.includes(d.licensePlate ?? "") || dbIds.has(d.deviceOpenId) || dbIds.has(d.licensePlate ?? "");
  const tag = (d) => [allowEnv.includes(d.deviceOpenId) || allowEnv.includes(d.licensePlate ?? "") ? "환경변수" : null, allowFile.includes(d.deviceOpenId) || allowFile.includes(d.licensePlate ?? "") ? ".env" : null, dbIds.get(d.deviceOpenId) ?? dbIds.get(d.licensePlate ?? "") ?? null].filter(Boolean).join("·") || "-";
  const mine = devs.filter(isMine), others = devs.filter((d) => !isMine(d));
  console.log("PUBLIC: 접속 서버", api.host, "· API 에 보이는 장비", devs.length + "대(우리", mine.length + "대, 다른 고객사", others.length + "대)");
  const st = async (d) => { try { return await api.status(d.deviceOpenId); } catch (e) { return { error: e.message }; } };
  for (const d of mine) {
    const s = await st(d);
    if (s.error) { console.log("PUBLIC: [우리]", d.licensePlate ?? "-", "상태 조회 실패 —", s.error); continue; }
    const t = s.missionTaskDetail;
    const what = s.isEmergency ? "비상정지" : s.charging ? "충전 중" : s.running ? "작업 중" : "대기";
    console.log("PUBLIC: [우리]", d.licensePlate ?? "-", "openId=" + d.deviceOpenId, "(일치: " + tag(d) + ")", "·", s.online ? "온라인" : "오프라인", "·", what,
      "· 배터리", (s.soc ?? "-") + "%", "· 지도", s.currentMapName ?? "-",
      t && t.taskStatus ? "· 작업 " + t.taskStatus + (t.taskProgress != null ? " " + t.taskProgress + "%" : "") : "",
      "· 로봇 시각", s.vehicleTime ?? "-");
  }
  // 목록에 없는 우리 장비: Open ID 로 상태를 직접 조회해 본다 + 관제 DB 의 마지막 수신 시각
  const seen = new Set(devs.flatMap((d) => [d.deviceOpenId, d.licensePlate]));
  const st2 = await getDb().select({ id: schema.robotStatus.robotId, last: schema.robotStatus.lastReceivedAt, online: schema.robotStatus.online }).from(schema.robotStatus);
  const lastOf = new Map(st2.map((x) => [x.id, x]));
  for (const r of rows) {
    const m = r.meta || {}; const oid = m.deviceOpenId;
    if (!oid || seen.has(oid)) continue;
    const s = await st({ deviceOpenId: oid });
    const l = lastOf.get(r.id);
    console.log("PUBLIC: [우리·목록에 없음]", r.id, m.licensePlate ?? "-", "openId=" + oid, "· 직접 조회", s.error ? "실패 — " + s.error : (s.online ? "온라인" : "오프라인") + " 배터리 " + (s.soc ?? "-") + "%", "· 관제 DB 마지막 수신", l?.last ?? "-");
  }
  let on = 0, off = 0, fail = 0;
  for (const d of others.slice(0, 200)) { const s = await st(d); if (s.error) fail++; else if (s.online) on++; else off++; }
  console.log("PUBLIC: [다른 고객사] 온라인", on + "대 · 오프라인", off + "대" + (fail ? " · 조회 실패 " + fail + "대" : "") + (others.length > 200 ? " (앞 200대만 확인)" : ""));
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep '^PUBLIC:'
echo "결과: 완료"
