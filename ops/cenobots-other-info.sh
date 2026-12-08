# CENOBOT API 에 보이는 "우리 것이 아닌" 장비의 정보 조회 — 조회 전용(GET·조회용 POST 만, DB·설정 변경 없음).
# 다른 고객사 정보라 공개 기록에 평문으로 찍지 않는다: 실행자가 payload 로 넘긴 일회용 공개키(PEM 을 base64)로
# 결과를 암호화해 암호문만 찍는다(RSA-OAEP-SHA256 으로 AES 키 봉인 + AES-256-CBC 본문). 비밀키는 실행자에게만 있다.
cd /opt/robot-system
[ -n "$SEALED_PAYLOAD" ] || { echo "PUBLIC: 공개키(payload) 없음"; exit 2; }
umask 077
T=$(mktemp -d)
echo "$SEALED_PAYLOAD" | base64 -d > "$T/pub.pem" 2>/dev/null && openssl pkey -pubin -in "$T/pub.pem" -noout 2>/dev/null || { echo "PUBLIC: 공개키 형식 오류"; rm -rf "$T"; exit 2; }
docker compose exec -T worker npx tsx -e '
(async () => {
  const { createCenobotsApi } = await import("./src/lib/vendors/cenobots/cenobotsAdapter");
  const { allMissions } = await import("./src/lib/vendors/cenobots/api");
  const { getDb, schema } = await import("./src/lib/db/client");
  const { eq } = await import("drizzle-orm");
  const api = createCenobotsApi();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const safe = async (f) => { await wait(2500); try { return await f(); } catch (e) { return { __err: String(e.message).slice(0, 120) }; } };
  const ours = await getDb().select({ meta: schema.robots.vendorMeta }).from(schema.robots).where(eq(schema.robots.vendor, "CENOBOTS"));
  const ourIds = new Set([...ours.flatMap((r) => [r.meta?.deviceOpenId, r.meta?.licensePlate]), ...(process.env.CENOBOTS_ALLOWED_DEVICE_OPEN_IDS || "").split(",")].filter(Boolean).map((s) => String(s).trim()));
  const kst = (ms) => (ms ? new Date(ms + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 16) + " KST" : "-");
  const devs = (await api.listDevices()).filter((d) => !ourIds.has(d.deviceOpenId) && !ourIds.has(d.licensePlate));
  console.log("우리 것이 아닌 장비 " + devs.length + "대 (조회 " + kst(Date.now()) + ")");
  let n = 0;
  for (const d of devs) {
    n++;
    const info = await safe(() => api.info(d.deviceOpenId));
    const s = await safe(() => api.status(d.deviceOpenId));
    const maps = await safe(() => api.maps(d.deviceOpenId));
    const end = Date.now();
    const ms = await safe(() => allMissions(api, d.deviceOpenId, end - 30 * 86400_000, end));
    console.log("");
    console.log("[장비 #" + n + "]");
    console.log("  번호판: " + (d.licensePlate ?? "-") + " / Open ID: " + d.deviceOpenId);
    if (info.__err) console.log("  기본 정보: 조회 실패 — " + info.__err);
    else {
      console.log("  메모(remark): " + (info.remark ?? "-") + " / 건물: " + (info.buildingName ?? "-"));
      console.log("  시리얼: " + (info.serialNumber ?? "-") + " / 펌웨어: " + (info.softwareVersion ?? "-"));
      console.log("  활성화: " + (info.activated ?? "-") + " / 활성화 시각: " + kst(info.activateTimestamp));
    }
    if (s.__err) console.log("  상태: 조회 실패 — " + s.__err);
    else {
      const what = s.isEmergency ? "비상정지" : s.charging ? "충전 중" : s.running ? "작업 중" : "대기";
      const t = s.missionTaskDetail;
      console.log("  상태: " + (s.online ? "온라인" : "오프라인") + " · " + what + " · 배터리 " + (s.soc ?? "-") + "% · 현재 지도 " + (s.currentMapName ?? "-") + (t && t.taskStatus ? " · 작업 " + t.taskStatus : "") + " · 로봇 시각 " + (s.vehicleTime ?? "-"));
    }
    if (maps.__err) console.log("  지도: 조회 실패 — " + maps.__err);
    else console.log("  지도 " + maps.length + "개: " + maps.map((m) => m.mapName + (m.inUse ? "(사용 중)" : "")).join(", "));
    if (ms.__err) console.log("  최근 30일 작업: 조회 실패 — " + ms.__err);
    else {
      const ok = ms.filter((m) => m.startTimeStamp);
      const first = Math.min(...ok.map((m) => m.startTimeStamp)), last = Math.max(...ok.map((m) => m.startTimeStamp));
      const area = ok.reduce((a, m) => a + (Number(m.cleanedArea ?? m.cleanArea ?? m.actualCleanArea ?? 0) || 0), 0);
      console.log("  최근 30일 작업: " + ok.length + "건" + (ok.length ? " · 첫 " + kst(first) + " · 마지막 " + kst(last) + (area ? " · 청소 면적 합 " + Math.round(area) + "㎡" : "") : ""));
    }
  }
  process.exit(0);
})().catch((e) => { console.log("오류 " + e.message); process.exit(1); });' > "$T/out.txt" 2>/dev/null
# 결과 암호화: AES 키(32)+IV(16) 를 RSA-OAEP-SHA256 으로 봉인, 본문은 AES-256-CBC
openssl rand 48 > "$T/kv"
K=$(head -c 32 "$T/kv" | od -An -tx1 | tr -d ' \n'); IV=$(tail -c 16 "$T/kv" | od -An -tx1 | tr -d ' \n')
openssl pkeyutl -encrypt -pubin -inkey "$T/pub.pem" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in "$T/kv" -out "$T/k.bin" || { echo "PUBLIC: 암호화 실패"; rm -rf "$T"; exit 1; }
openssl enc -aes-256-cbc -K "$K" -iv "$IV" -in "$T/out.txt" -out "$T/d.bin" || { echo "PUBLIC: 암호화 실패"; rm -rf "$T"; exit 1; }
echo "PUBLIC: 결과 $(wc -l < "$T/out.txt")줄(암호화됨)"
echo "PUBLIC: SEALED-KEY $(base64 -w0 "$T/k.bin")"
echo "PUBLIC: SEALED-BODY $(base64 -w0 "$T/d.bin")"
rm -rf "$T"
echo "결과: 완료"
