# 후속조치 설정(연락처 등)·상태(state.json) 넣기: 봉인 값 = {"config": {...}, "state": {...}} (둘 중 하나만도 됨).
# 연락처·이슈 내용은 공개 기록에 찍지 않는다(건수만).
cd /opt/robot-system
[ -n "$SEALED_PAYLOAD" ] || { echo "PUBLIC: 봉인 값 없음"; exit 2; }
# 봉인 풀기: 512바이트 이하면 RSA-OAEP 직접, 크면 앞 512바이트(RSA 로 봉인한 AES 키 32+IV 16) + AES-256-CBC 본문.
unseal() {
  t=$(mktemp -d); base64 -d > "$t/all" 2>/dev/null || { rm -rf "$t"; return 1; }
  rsa() { openssl pkeyutl -decrypt -inkey .ops-seal.pem -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -in "$1" 2>/dev/null; }
  if [ "$(stat -c%s "$t/all")" -le 512 ]; then rsa "$t/all"; rc=$?
  else
    head -c 512 "$t/all" > "$t/k"; tail -c +513 "$t/all" > "$t/d"
    rsa "$t/k" > "$t/kv" && [ "$(stat -c%s "$t/kv")" -eq 48 ] || { rm -rf "$t"; return 1; }
    K=$(head -c 32 "$t/kv" | od -An -tx1 | tr -d ' \n'); IV=$(tail -c 16 "$t/kv" | od -An -tx1 | tr -d ' \n')
    openssl enc -d -aes-256-cbc -K "$K" -iv "$IV" -in "$t/d" 2>/dev/null; rc=$?
  fi
  rm -rf "$t"; return $rc
}
umask 077
echo "$SEALED_PAYLOAD" | unseal > /tmp/fu.json || { echo "PUBLIC: 풀기 실패"; rm -f /tmp/fu.json; exit 1; }
docker compose exec -T worker npx tsx -e '
let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", async () => {
  try {
    const d = JSON.parse(raw);
    const { importFollowup } = await import("./src/lib/services/followup");
    for (const k of ["config", "state"]) if (d[k]) console.log("PUBLIC:", k, "→", await importFollowup(k, d[k]));
    process.exit(0);
  } catch (e) { console.log("PUBLIC: 오류", e.message); process.exit(1); }
});' < /tmp/fu.json 2>&1 | grep "^PUBLIC:"
rm -f /tmp/fu.json
echo "결과: 완료"
