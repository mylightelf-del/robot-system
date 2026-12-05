# 사업장 ID·이름 목록(공개 기록 — 사업장 이름만, 개인정보 없음)
cd /opt/robot-system
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select '"'"'PUBLIC: '"'"' || id || '"'"' = '"'"' || name from sites order by id;"'
echo "결과: 완료"
