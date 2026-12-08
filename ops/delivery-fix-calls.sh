# 소식 끊김(실패)으로 닫힌 호출 구간을 '완료(끝 신호 없음)'로 고친다(PUDU 클라우드는 호출 끝 신호를 보내지 않음)
cd /opt/robot-system
n=$(docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -c \"update delivery_legs set status='Complete', complete_type='NO_END' where mode='Call' and status='Failed' and complete_type='NO_UPDATE' returning 1\"" | wc -l)
echo "PUBLIC: 고친 호출 구간 ${n}건"
echo "결과: 완료"
