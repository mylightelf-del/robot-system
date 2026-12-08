# 12/01 이후 받은 작업 상태(주문 배송)·호출 알림을 다시 처리해 배송 기록을 채운다.
# 30분 넘은 알림이라 도착·취소 알림은 나가지 않는다(applyLeg 의 NOTIFY_FRESH_MS). 개인정보 없이 건수만 출력.
cd /opt/robot-system
q() { docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"$1\""; }
echo "PUBLIC: 재처리 대상 $(q "update delivery_events set processed_at = null, process_error = null where msg_type in ('notifyRobotTaskState','notifyCustomCall') and received_at >= '2026-11-30 15:00+00' returning 1" | wc -l)건"
for i in $(seq 1 40); do
  left=$(q "select count(*) from delivery_events where processed_at is null")
  [ "$left" = "0" ] && break
  sleep 5
done
echo "PUBLIC: 남은 미처리 ${left}건"
q "select to_char(first_seen_at at time zone 'Asia/Seoul','MM-DD') || ' ' || mode || ' ' || status || ' ' || count(*) from delivery_legs where first_seen_at >= '2026-11-25' group by 1 order by 1" | sed 's/^/PUBLIC: /'
q "select 'oldest-open ' || count(*) from delivery_legs where status in ('Await','OnTheWay','Arrived')" | sed 's/^/PUBLIC: /'
q "select 'errors ' || count(*) from delivery_events where process_error is not null and received_at >= '2026-11-30 15:00+00'" | sed 's/^/PUBLIC: /'
echo "결과: 완료"
