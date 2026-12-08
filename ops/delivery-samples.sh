# 배송 이벤트 원문 구조 확인(유형별 최근 2건 — 전화번호 형태는 가림)
cd /opt/robot-system
for t in notifyRobotTaskState notifyRobotMoveState notifyRobotState notifyCustomCall notifyDeliveryTask notifyRobotStatus serviceDeviceStatusChange notifyDoorsState; do
  docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select to_char(received_at at time zone 'Asia/Seoul','MM-DD HH24:MI') || ' ' || left(payload::text, 700) from delivery_events where msg_type='$t' order by received_at desc limit 2\"" | sed -E 's/01[0-9]{8,9}/***/g; s/"(phone[A-Za-z]*)":"[^"]*"/"\1":"***"/g' | sed "s/^/PUBLIC: [$t] /"
done
echo "결과: 완료"
