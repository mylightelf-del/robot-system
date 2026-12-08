# CENOBOT API 에 새로 보이는 장비가 우리 로봇(관제 DB 의 CENOBOT 로봇)과 같은 장비인지 대조 — 조회 전용.
# 근거(강한 순): ① 시리얼 번호 ② 최근 30일 작업 이력(작업 ID·시작 시각) ③ 지도 판·지도 이름 ④ 펌웨어.
# 공개 기록: 우리 장비로 판정되기 전에는 번호판·Open ID·시리얼을 찍지 않고 일치 여부만 찍는다.
cd /opt/robot-system
grep -q '^CENOBOTS_ACCESS_KEY=.\+' .env || { echo "PUBLIC: 키 없음(CENOBOTS_ACCESS_KEY)"; exit 1; }
docker compose exec -T worker npx tsx -e '
(async () => {
  const { createCenobotsApi } = await import("./src/lib/vendors/cenobots/cenobotsAdapter");
  const { allMissions } = await import("./src/lib/vendors/cenobots/api");
  const { getDb, schema } = await import("./src/lib/db/client");
  const { eq } = await import("drizzle-orm");
  const api = createCenobotsApi();
  const db = getDb();
  const ours = await db.select({ id: schema.robots.id, serial: schema.robots.serial, firmware: schema.robots.firmware, meta: schema.robots.vendorMeta }).from(schema.robots).where(eq(schema.robots.vendor, "CENOBOTS"));
  const ourIds = new Set(ours.flatMap((r) => [r.meta?.deviceOpenId, r.meta?.licensePlate].filter(Boolean)));
  const runs = await db.select({ robotId: schema.actualRuns.robotId, runId: schema.actualRuns.vendorRunId, startedAt: schema.actualRuns.startedAt }).from(schema.actualRuns).where(eq(schema.actualRuns.vendor, "CENOBOTS"));
  const maps = await db.select({ name: schema.mapVersions.vendorMapName, ver: schema.mapVersions.vendorMapVersion }).from(schema.mapVersions).where(eq(schema.mapVersions.vendor, "CENOBOTS"));
  const runIds = new Map(runs.map((r) => [r.runId, r.robotId]));
  const ourMapVers = new Set(maps.map((m) => m.ver).filter(Boolean)), ourMapNames = new Set(maps.map((m) => m.name).filter(Boolean));
  const lastOurRun = runs.reduce((a, r) => (r.startedAt > a ? r.startedAt : a), "");
  console.log("PUBLIC: 관제 DB — 우리 CENOBOT 로봇", ours.length + "대 · 작업 기록", runs.length + "건(마지막", (lastOurRun || "-") + ") · 지도 판", ourMapVers.size + "개");
  for (const r of ours) console.log("PUBLIC:   우리", r.id, "시리얼", r.serial ? "있음" : "없음", "· 펌웨어", r.firmware || "-");
  const devs = (await api.listDevices()).filter((d) => !ourIds.has(d.deviceOpenId) && !ourIds.has(d.licensePlate));
  console.log("PUBLIC: 대조할 새 장비", devs.length + "대");
  const end = Date.now(), start = end - 30 * 86400_000;
  let n = 0;
  for (const d of devs) {
    n++;
    const tag = "PUBLIC: [새 장비 #" + n + "]";
    const safe = async (f) => { try { return await f(); } catch (e) { return { __err: e.message }; } };
    const info = await safe(() => api.info(d.deviceOpenId));
    const ms = await safe(() => allMissions(api, d.deviceOpenId, start, end));
    const mp = await safe(() => api.maps(d.deviceOpenId));
    // ① 시리얼
    const serialHit = !info.__err && info.serialNumber ? ours.find((r) => r.serial && r.serial === info.serialNumber) : undefined;
    // ② 작업: 같은 작업 ID, 또는 시작 시각이 60초 안으로 같은 작업
    let idHit = 0, timeHit = 0; const hitRobots = new Set();
    const list = Array.isArray(ms) ? ms : [];
    for (const m of list) {
      if (runIds.has(m.missionId)) { idHit++; hitRobots.add(runIds.get(m.missionId)); continue; }
      const t = m.startTimeStamp;
      const near = runs.find((r) => Math.abs(new Date(r.startedAt).getTime() - t) <= 60_000);
      if (near) { timeHit++; hitRobots.add(near.robotId); }
    }
    const first = list.reduce((a, m) => (a === null || m.startTimeStamp < a ? m.startTimeStamp : a), null);
    // ③ 지도
    const mlist = Array.isArray(mp) ? mp : [];
    const verHit = mlist.filter((m) => ourMapVers.has(m.mapVersion)).length, nameHit = mlist.filter((m) => ourMapNames.has(m.mapName)).length;
    // ④ 펌웨어
    const fwHit = !info.__err && info.softwareVersion ? ours.some((r) => r.firmware === info.softwareVersion) : false;
    console.log(tag, "① 시리얼", info.__err ? "조회 실패(" + info.__err.slice(0, 80) + ")" : serialHit ? "일치 → " + serialHit.id : "불일치");
    console.log(tag, "② 최근 30일 작업", Array.isArray(ms) ? list.length + "건 · 작업 ID 일치 " + idHit + "건 · 시작 시각 일치 " + timeHit + "건" + (hitRobots.size ? " → " + [...hitRobots].join(",") : "") + " · 이 장비 첫 작업 " + (first ? new Date(first).toISOString() : "-") : "조회 실패(" + ms.__err.slice(0, 80) + ")");
    console.log(tag, "③ 지도", Array.isArray(mp) ? mlist.length + "개 · 판 일치 " + verHit + " · 이름 일치 " + nameHit : "조회 실패(" + mp.__err.slice(0, 80) + ")");
    console.log(tag, "④ 펌웨어", info.__err ? "-" : fwHit ? "같은 버전 있음(약한 근거)" : "다름");
    const strong = !!serialHit || idHit > 0 || verHit > 0;
    const verdict = strong ? "우리 로봇과 같은 장비로 보임" : (timeHit > 0 || nameHit > 0) ? "가능성 있음(약한 근거만) — 제조사 확인 필요" : "우리 로봇이라는 근거 없음";
    console.log(tag, "판정:", verdict);
    if (strong) console.log(tag, "번호판", d.licensePlate ?? "-", "· openId", d.deviceOpenId, "· 건물", info.buildingName ?? "-", "· 메모", info.remark ?? "-");
  }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep '^PUBLIC:'
echo "결과: 완료"
