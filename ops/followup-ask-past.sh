# 지난 기간 로봇사 문의 초안(수동). 봉인 없이 인자만: 아래 ASK 값을 바꿔 쓴다. 출력은 관리번호·제목만(연락처·본문 없음).
# 2026-12-10: BIB 이름 변경으로 놓친 12/07~12/09 CG_건식(설정 표기 CG_2) 고장 → BIB 초안.
cd /opt/robot-system
ASK='{"source":"bib","start":"2026-12-07","end":"2026-12-09","robots":["CG_2"],"mode":"draft"}'
docker compose exec -T -e ASK="$ASK" worker npx tsx -e '
(async () => {
  const { followupAskPast } = await import("./src/lib/services/followup");
  const r = await followupAskPast(JSON.parse(process.env.ASK));
  console.log("PUBLIC:", r.message);
  for (const i of r.issues) console.log("PUBLIC:", i.id, i.recur ? "(재발생)" : "(신규)", i.title);
  process.exit(0);
})().catch((e) => { console.log("PUBLIC: 오류", e.message); process.exit(1); });' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
