# 배포 후 알림 점검(W3-12 끊김 알림·미실행 오프라인 억제) — 조회 전용. 공개 기록: 숫자·상태·사유만.
cd /opt/robot-system
U=$(grep -E '^POSTGRES_USER=' .env | cut -d= -f2-); U=${U:-robot}
D=$(grep -E '^POSTGRES_DB=' .env | cut -d= -f2-); D=${D:-robot_control}
q() { docker compose exec -T db psql -U "$U" -d "$D" -Atc "$1" 2>/dev/null; }
echo "PUBLIC: worker 시작 후 $(docker inspect -f '{{.State.StartedAt}}' $(docker compose ps -q worker) | cut -c1-19)Z"
echo "PUBLIC: 끊김 알림 켜진 수신자 $(q "select count(*) from notification_recipients where kinds @> '[\"DATA_LOSS\"]'") / 전체 $(q "select count(*) from notification_recipients")"
q "select kind||' '||status||' '||coalesce(reason,'-')||' : '||count(*) from notification_logs where at > now() - interval '1 hour' and kind in ('DATA_LOSS','MISSED_RUN') group by 1 order by 1" | sed 's/^/PUBLIC: 최근 1시간 기록 /'
echo "PUBLIC: worker 루프 오류(최근 30분): $(docker compose logs worker --since 30m --no-color 2>/dev/null | grep -cE '\[worker\] [a-z0-9-]+ 오류')건"
docker compose logs worker --since 30m --no-color 2>/dev/null | grep -oE '\[worker\] [a-z0-9-]+ 오류' | sort | uniq -c | sed 's/^/PUBLIC:   /'
docker compose logs worker --since 30m --no-color 2>/dev/null | grep -oE '데이터 수신: 끊김 통보 [0-9]+건 · 복구 통보 [0-9]+건' | tail -3 | sed 's/^/PUBLIC: /'
echo "결과: 완료"
