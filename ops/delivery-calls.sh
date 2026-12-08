# 신형 호출(notifyCustomCall) 순서 확인(지점·상태·작업 ID만)
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select to_char(received_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI:SS') || ' occ=' || coalesce(to_char(occurred_at::timestamptz at time zone 'Asia/Seoul','HH24:MI:SS'),'-') || ' ' || (payload->'data')::text from delivery_events where msg_type='notifyCustomCall' and received_at >= '2026-12-07' order by received_at limit 40\"" 2>&1 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
