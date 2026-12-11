# 배포 전 점검 — 조회 전용(설정·DB 변경 없음).
# 운영 DB 에 적용된 마이그레이션 수·마지막 적용 시각, 컨테이너 상태, 디스크 여유, 최근 백업, 최근 worker 오류 수를 본다.
# 공개 기록: 숫자·시각·컨테이너 이름만.
cd /opt/robot-system
U=$(grep -E '^POSTGRES_USER=' .env | cut -d= -f2-); U=${U:-robot}
D=$(grep -E '^POSTGRES_DB=' .env | cut -d= -f2-); D=${D:-robot_control}
M=$(docker compose exec -T db psql -U "$U" -d "$D" -Atc "select count(*)||' 개 · 마지막 적용 '||to_char(to_timestamp(max(created_at)/1000) at time zone 'Asia/Seoul','YYYY-MM-DD HH24:MI')||' KST' from drizzle.__drizzle_migrations" 2>/dev/null)
echo "PUBLIC: 운영 DB 마이그레이션 ${M:-조회 실패}"
echo "PUBLIC: 서버 코드의 마이그레이션 파일 $(ls drizzle/*.sql 2>/dev/null | wc -l)개 · 마지막 $(ls drizzle/*.sql 2>/dev/null | tail -1 | xargs -r basename)"
docker compose ps --format '{{.Service}} {{.State}} {{.Status}}' 2>/dev/null | sed 's/^/PUBLIC: 컨테이너 /'
echo "PUBLIC: 디스크 $(df -h / | awk 'NR==2{print "사용 "$3" / 전체 "$2" (여유 "$4", "$5" 사용)"}')"
echo "PUBLIC: docker 빌드 캐시 $(docker system df --format '{{.Type}} {{.Size}} 회수가능 {{.Reclaimable}}' 2>/dev/null | grep -i 'build' | cut -d' ' -f2-)"
L=$(ls -t backups/robot_control-*.sql.gz 2>/dev/null | head -1)
[ -n "$L" ] && echo "PUBLIC: 최근 백업 $(basename "$L") · $(du -h "$L" | cut -f1)" || echo "PUBLIC: 최근 백업 없음"
echo "PUBLIC: worker 최근 1시간 루프 오류(루프 이름별 건수, 본문은 찍지 않음):"
docker compose logs worker --since 1h --no-color 2>/dev/null | grep -oE '\[worker\] [a-z0-9-]+ 오류' | sort | uniq -c | sort -rn | head -10 | sed 's/^/PUBLIC:   /'
echo "결과: 완료"
