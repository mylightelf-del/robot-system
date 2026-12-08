# 주문 배송·직행 작업 이벤트 원문 몇 건(목적지·상태만)
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select to_char(received_at at time zone 'Asia/Seoul','MM-DD HH24:MI:SS') || ' ' || msg_type || ' ' || (payload->'data')::text from delivery_events where received_at between '2026-12-08 06:30+00' and '2026-12-08 07:15+00' and msg_type in ('notifyRobotTaskState','notifyRobotMoveState','notifyRobotState','notifyDeliveryTask','notifyDoorsState') order by received_at limit 60\"" | sed -E 's/01[0-9]{8,9}/***/g; s/"(phone[A-Za-z]*)":"[^"]*"/"\1":"***"/g' | sed 's/^/PUBLIC: /'
echo "결과: 완료"
