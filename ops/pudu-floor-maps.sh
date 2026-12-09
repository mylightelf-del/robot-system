# PUDU 지도별 층 자동 가져오기 결과 확인(워커 로그 + 지도 불일치 로봇)
cd /opt/robot-system
docker compose logs --since 30m worker 2>&1 | grep -E "PUDU 지도별 층" | tail -5 | sed 's/^/PUBLIC: /'
bash ops/map-mismatch.sh | grep PUBLIC
docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"select '새 층 ' || f.name || ' (' || s.name || ')' from floors f join sites s on s.id=f.site_id join audit_logs a on a.action='FLOOR:CREATE' and a.params->>'floorId'=f.id and a.params->>'auto'='true'\"" 2>&1 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
