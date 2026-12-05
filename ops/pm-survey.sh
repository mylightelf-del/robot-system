# 점검 기본안용 조사: 기종별 운영 대수, 제조사 API 소모품 항목·잔여 수명(이름만, 개인정보 없음)
cd /opt/robot-system
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "
select '"'"'PUBLIC: 기종 '"'"' || vendor || '"'"' '"'"' || model || '"'"' '"'"' || count(*) || '"'"'대'"'"' from robots where active group by vendor, model order by vendor, model;
select '"'"'PUBLIC: 소모품 '"'"' || r.vendor || '"'"' '"'"' || r.model || '"'"' | '"'"' || m.name || '"'"' | 잔여 '"'"' || coalesce(round(min(m.remaining_pct))::text,'"'"'-'"'"') || '"'"'~'"'"' || coalesce(round(max(m.remaining_pct))::text,'"'"'-'"'"') || '"'"'%'"'"' from maintenance_items m join robots r on r.id=m.robot_id where r.active group by r.vendor, r.model, m.name order by 1;
select '"'"'PUBLIC: 점검 기록 '"'"' || count(*) || '"'"'건'"'"' from inspections;"'
echo "결과: 완료"
