# 후속조치 Gmail 연결 확인(로그인만, 메일 보내지 않음). 주소·비밀번호는 찍지 않는다.
cd /opt/robot-system
docker compose exec -T worker npx tsx -e '
(async () => {
  const u = process.env.FOLLOWUP_GMAIL_USER, p = (process.env.FOLLOWUP_GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
  if (!u || !p) { console.log("PUBLIC: Gmail 설정 없음"); process.exit(1); }
  const clean = (m) => String(m).replace(/[^\s]+@[^\s]+/g, "***").slice(0, 160);
  try {
    const nodemailer = (await import("nodemailer")).default;
    await nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: u, pass: p } }).verify();
    console.log("PUBLIC: SMTP(보내기) 로그인 OK");
  } catch (e) { console.log("PUBLIC: SMTP 실패 —", clean(e.message)); }
  try {
    const { mailPort } = await import("./src/lib/followup/mail");
    const hits = await mailPort().search("in:sent newer_than:7d");
    console.log("PUBLIC: IMAP(읽기) 로그인 OK — 최근 7일 보낸 메일", hits.length + "통");
  } catch (e) { console.log("PUBLIC: IMAP 실패 —", clean(e.message)); }
  process.exit(0);
})();' 2>&1 | grep "^PUBLIC:"
echo "결과: 완료"
