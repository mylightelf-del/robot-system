# 후속조치 실행 기록 요약(날짜·단계·모드·결과 한 줄). 메일 주소·전화번호는 가린다.
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select date || ' ' || stage || ' ' || mode || ' ' || case when ok then 'OK' else '실패' end || ' ' || to_char(created_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI') || ' | ' || left(message, 400) from followup_runs order by created_at\"" 2>&1 \
 | sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/***/g; s/01[0-9][- ]?[0-9]{3,4}[- ]?[0-9]{4}/***/g' | sed 's/^/PUBLIC: /'
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select 'settings ' || coalesce(data->>'mode','-') || ' stageModes=' || coalesce((data->'stageModes')::text,'-') || ' state갱신=' || (select to_char(updated_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI') from followup_store where id='state') from followup_store where id='config'\"" 2>&1 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
