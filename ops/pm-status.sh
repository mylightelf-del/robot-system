# 점검 현황(건수만): 단계별 미완료·완료, 소모품 교체 건
cd /opt/robot-system
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "
select '"'"'PUBLIC: '"'"' || coalesce(stage,'"'"'(수기)'"'"') || '"'"' 미완료 '"'"' || count(*) filter (where done_at is null) || '"'"' · 완료 '"'"' || count(*) filter (where done_at is not null) from inspections group by stage order by 1;
select '"'"'PUBLIC: 소모품 '"'"' || item || '"'"' '"'"' || count(*) || '"'"'건'"'"' from inspections where stage='"'"'CONSUMABLE'"'"' and done_at is null group by item order by 1;
select '"'"'PUBLIC: 가장 이른 주간 예정 '"'"' || to_char(min(due_at) at time zone '"'"'Asia/Seoul'"'"','"'"'MM-DD'"'"') from inspections where stage='"'"'WEEKLY'"'"' and done_at is null;"'
echo "결과: 완료"
