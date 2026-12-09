# BIB 작업·경보 응답의 필드 이름과 로봇별 건수만 출력(일련번호는 끝 4자리만). 조회만.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const { fetchBib } = await import("./src/lib/followup/collect");
  const kst = new Date(Date.now() + 9 * 3600e3);
  const d = (n) => new Date(kst.getTime() - n * 864e5).toISOString().slice(0, 10);
  const r = await fetchBib(d(16), d(1));
  const m = (s) => (s == null ? "-" : "…" + String(s).slice(-4));
  for (const [k, arr] of [["작업", r.tasks], ["경보", r.alarms]]) {
    console.log("PUBLIC:", k, arr.length, "건 필드:", arr[0] ? Object.keys(arr[0]).join(",") : "-");
    const g = new Map();
    for (const x of arr) { const sn = x.deviceSn ?? x.sn ?? x.deviceCode ?? x.serialNumber ?? x.deviceNo; const key = (x.deviceName ?? "-") + " sn=" + m(sn); const v = g.get(key) ?? { n: 0, min: "9", max: "0" }; v.n++; const t = x.startTimeStr ?? x.createTime ?? ""; if (t < v.min) v.min = t; if (t > v.max) v.max = t; g.set(key, v); }
    for (const [key, v] of g) console.log("PUBLIC:", k, key, v.n + "건", v.min.slice(0, 16), "~", v.max.slice(0, 16));
  }
  if (r.alarms[0]) { const a = r.alarms[0]; console.log("PUBLIC: 경보 시각 예", a.createTime, Object.entries(a).filter(([k, v]) => /time|Time/.test(k)).map(([k, v]) => k + "=" + v).join(" ")); }
  if (r.tasks[0]) { const t = r.tasks[0]; console.log("PUBLIC: 작업 시각 예", Object.entries(t).filter(([k]) => /time|Time/.test(k)).map(([k, v]) => k + "=" + v).join(" ")); }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
