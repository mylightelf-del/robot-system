# 배송 진단(공개 기록: 건수·시각·종류만 — 받는 사람·번호 없음)
cd /opt/robot-system
q() { docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -F ' | ' -c \"$1\"" | sed 's/^/PUBLIC: /'; }
echo "PUBLIC: == 배송로봇"
q "select name, source, coalesce(site_id,'(미지정)'), coalesce(to_char(last_seen_at at time zone 'Asia/Seoul','MM-DD HH24:MI'),'-'), coalesce(last_state->>'robotState','-') from delivery_robots order by name"
echo "PUBLIC: == 수신 이벤트(유형별, 최근 수신·처리 오류)"
q "select msg_type, count(*), to_char(max(received_at) at time zone 'Asia/Seoul','MM-DD HH24:MI'), count(*) filter (where processed_at is null) as 미처리, count(*) filter (where process_error is not null) as 오류 from delivery_events group by msg_type order by 3 desc"
echo "PUBLIC: == 최근 오류 5건"
q "select to_char(received_at at time zone 'Asia/Seoul','MM-DD HH24:MI'), msg_type, left(process_error,120) from delivery_events where process_error is not null order by received_at desc limit 5"
echo "PUBLIC: == 배송 구간(legs)"
q "select status, count(*), to_char(max(last_event_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from delivery_legs group by status"
echo "PUBLIC: == 지시(orders)"
q "select kind, status, count(*), to_char(max(requested_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from delivery_orders group by kind, status"
q "select to_char(requested_at at time zone 'Asia/Seoul','MM-DD HH24:MI'), kind, status, left(message,80) from delivery_orders order by requested_at desc limit 5"
echo "PUBLIC: == PUDU 원본 콜백(vendor_events) 배송 관련 유형"
q "select event_type, count(*), to_char(max(received_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from vendor_events where event_type ilike '%deliver%' or event_type ilike '%call%' or event_type ilike '%pose%' or event_type ilike '%robotStatus%' group by event_type order by 3 desc limit 12"
echo "PUBLIC: == 동기화 상태"
q "select id, coalesce(to_char(last_ok_at at time zone 'Asia/Seoul','MM-DD HH24:MI'),'-'), coalesce(left(last_error,100),'정상') from vendor_sync_state where id like 'PUDU:delivery%'"
echo "PUBLIC: == 에이전트 컨테이너"
docker compose ps pudu-agent --format '{{.Name}} {{.State}} {{.Status}}' 2>/dev/null | sed 's/^/PUBLIC: /'
docker compose logs pudu-agent --since 6h --no-color 2>/dev/null | grep -ciE "notify|msgType" | sed 's/^/PUBLIC: 에이전트 6시간 알림 로그 줄 수 /'
grep -E '^(PUDU_AGENT_MODE|PUDU_DELIVERY_SHOP_IDS)=' .env | sed 's/=.*/=(설정됨)/;s/^/PUBLIC: /'
echo "결과: 완료"
