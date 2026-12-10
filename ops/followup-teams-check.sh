# 후속조치 Teams 게시 진단: 웹훅 설정 여부·호스트(주소 전체는 출력 안 함), 시험 카드 1장 게시 응답, 최근 실행 기록.
cd /opt/robot-system
POST=0  # 1 이면 시험 카드 게시
docker compose exec -T -e POST=$POST worker npx tsx -e '
(async () => {
  const { getSecret } = await import("./src/lib/followup/secrets");
  const { card, tb } = await import("./src/lib/followup/engine");
  const seen = new Map();
  for (const k of ["teamsWebhook", "teamsWebhookMorning", "teamsWebhookMidday", "teamsWebhookEvening", "teamsWebhookSummary"]) {
    const u = await getSecret(k);
    if (!u) { console.log("PUBLIC:", k, "미설정"); continue; }
    let host = "?", q = "";
    try { const x = new URL(u.trim()); host = x.host; q = [...x.searchParams.keys()].join(","); } catch { host = "URL 형식 오류"; }
    console.log("PUBLIC:", k, "설정됨 host=" + host, "query=" + q, "길이=" + u.length, "지문=" + require("crypto").createHash("sha256").update(u.trim()).digest("hex").slice(0, 12), u !== u.trim() ? "(앞뒤 공백 있음)" : "", seen.has(u) ? "(" + seen.get(u) + " 와 같음)" : "");
    if (seen.has(u) || process.env.POST !== "1") continue;
    seen.set(u, k);
    const c = card([tb("🔧 Wide One 오류 후속조치 — Teams 게시 점검(" + k + ")", { weight: "Bolder" }), tb("서버 진단 시험 게시입니다. 무시하셔도 됩니다.", { size: "Small" })]);
    const res = await fetch(u.trim(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(c), signal: AbortSignal.timeout(60000) }).catch((e) => ({ status: "오류 " + e.message, headers: new Headers(), text: async () => "" }));
    const body = (await res.text()).slice(0, 200).replace(/https?:\/\/\S+/g, "<url>");
    console.log("PUBLIC:", k, "응답", res.status, "run-id", res.headers.get("x-ms-workflow-run-id") ? "있음" : "없음", "본문", JSON.stringify(body));
  }
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select date || ' ' || stage || ' ' || mode || ' ' || left(message, 200) from followup_runs order by created_at desc limit 6\"" 2>&1 | sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/***/g' | sed 's/^/PUBLIC: 기록 /'
docker compose logs --since 30h worker 2>&1 | grep -iE "teams|webhook" | tail -5 | sed -E 's#https?://[^ ]+#<url>#g' | sed 's/^/PUBLIC: 로그 /'
echo "결과: 완료"
