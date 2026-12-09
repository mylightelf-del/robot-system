# 후속조치 설정의 BIB 로봇 줄에 기기 일련번호(deviceSn) 채우기. 2026-11-25 무렵 BIB 앱 이름 변경(CG_2→CG_건식, CG_1→CG_습식)으로
# 이름 대조가 끊긴 문제 대응. 최근 30일 BIB 조회 결과에서 새 이름의 일련번호를 찾아 넣는다(표기 이름·이슈 키는 그대로). 일련번호는 끝 4자리만 출력.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { fetchBib } = await import("./src/lib/followup/collect");
  const { getFollowupSettings, importFollowup } = await import("./src/lib/services/followup");
  const RENAME = { CG_2: "CG_건식", CG_1: "CG_습식" };
  const kst = new Date(Date.now() + 9 * 3600e3);
  const d = (n) => new Date(kst.getTime() - n * 864e5).toISOString().slice(0, 10);
  const r = await fetchBib(d(30), d(0));
  const sns = new Map();
  for (const x of [...r.tasks, ...r.alarms]) if (x.deviceName && x.deviceSn) sns.set(x.deviceName, new Set([...(sns.get(x.deviceName) ?? []), x.deviceSn]));
  const s = await getFollowupSettings();
  let changed = 0;
  const rows = s.rows.map((row) => {
    if (row[3] !== "bib") return row;
    const id = { ...row[4] };
    const name = String(id.deviceName ?? "");
    const now = RENAME[name] ?? name;
    const set = sns.get(now);
    if (!set || set.size !== 1) { console.log("PUBLIC:", name, "→", now, "일련번호 못 찾음(" + (set ? set.size : 0) + ")"); return row; }
    const sn = [...set][0];
    console.log("PUBLIC:", name, "→ 앱 이름", now, "SN …" + String(sn).slice(-4), id.deviceSn === sn ? "(이미 같음)" : "(설정)");
    if (id.deviceSn !== sn) { id.deviceSn = sn; changed++; }
    return [row[0], row[1], row[2], row[3], id, ...(row.length > 5 ? [row[5]] : [])];
  });
  if (changed) console.log("PUBLIC:", await importFollowup("config", { rows }));
  console.log("PUBLIC: 바뀐 줄", changed);
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
