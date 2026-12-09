# 후속조치 서버 state 의 이슈 목록(관리번호·업체·상태·횟수·문의 발송 여부만). 현장·연락처·내용은 찍지 않는다.
cd /opt/robot-system
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select i->>'id' || ' ' || coalesce(i->>'vendor','-') || ' ' || coalesce(i->>'status','-') || ' 횟수=' || coalesce(i->>'count','-') || ' 첫날=' || coalesce(i->>'first','-') || ' 문의발송=' || case when coalesce(i->>'sent_at','')='' then '아니오' else '예' end || ' 종결일=' || coalesce(nullif(i->>'closed_on',''),'-') from followup_store s, jsonb_array_elements(s.data->'issues') i where s.id='state' order by i->>'id'\"" 2>&1 | tail -n 30 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
