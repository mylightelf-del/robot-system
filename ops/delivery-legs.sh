# 배송 구간 집계(날짜·종류·상태별 건수만)
cd /opt/robot-system
q() { docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"$1\"" 2>&1; }
q "select d || ' ' || m || ' ' || st || ' ' || coalesce(ct,'') || ' ' || n from (select to_char(first_seen_at::timestamptz at time zone 'Asia/Seoul','MM-DD') d, coalesce(nullif(mode,''),'-') m, status st, complete_type ct, count(*) n from delivery_legs where first_seen_at >= '2026-11-25' group by 1,2,3,4) x order by 1" | sed 's/^/PUBLIC: /'
q "select 'open ' || to_char(last_event_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI') || ' ' || mode || ' ' || status || ' ' || destination from delivery_legs where status in ('Await','OnTheWay','Arrived') order by last_event_at" | sed 's/^/PUBLIC: /'
q "select 'robot ' || id || ' site=' || coalesce(site_id,'(미지정)') || ' src=' || source from delivery_robots" | sed 's/^/PUBLIC: /'
docker compose logs --since 30m worker 2>&1 | grep -E "소식 끊긴|배송 재알림" | tail -3 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
