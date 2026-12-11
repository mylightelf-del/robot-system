# PUDU 층 지도 이름 vs 로봇 보고 지도 이름 비교(이름·시각만)
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At" <<'SQL' 2>&1 | sed 's/^/PUBLIC: /'
select '층 ' || f.name || ' 지도이름=[' || coalesce(m.vendor_map_name,'-') || '] v' || m.version from floors f join map_versions m on m.id=f.current_map_version_id where m.vendor='PUDU' and f.site_id in (select site_id from robots where name in ('1단지 2번','2단지 1번'));
select '로봇 ' || r.name || ' 상태지도=[' || coalesce(s.map_version_id,'-') || '] 갱신=' || coalesce(to_char(s.last_received_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI'),'-') || ' 온라인=' || coalesce(s.online::text,'-') || ' 출처=' || left(regexp_replace(coalesce(s.raw,''),'[0-9]{6,}','*','g'),120) || ' 자료시각=' || coalesce(to_char(s.data_at::timestamptz at time zone 'Asia/Seoul','MM-DD HH24:MI'),'-') from robots r join robot_status s on s.robot_id=r.id where r.name in ('1단지 2번','2단지 1번');
SQL
echo "결과: 완료"
