# 지도 그림 없이 자동으로 만들어진 빈 층 삭제(자동 생성 + 로봇 없음 + 현재 지도가 샘플). 건수만 출력.
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At" <<'SQL' 2>&1 | sed 's/^/PUBLIC: /'
begin;
create temp table empty_floors as
  select f.id from floors f
  join audit_logs a on a.action='FLOOR:CREATE' and a.params->>'floorId'=f.id and a.params->>'auto'='true'
  join map_versions m on m.id=f.current_map_version_id
  where m.vendor is null and not exists (select 1 from robots r where r.floor_id=f.id);
delete from zones where floor_id in (select id from empty_floors);
delete from map_images where map_version_id in (select id from map_versions where floor_id in (select id from empty_floors));
delete from map_versions where floor_id in (select id from empty_floors);
delete from floors where id in (select id from empty_floors) returning '삭제한 빈 층 ' || name;
commit;
SQL
echo "결과: 완료"
