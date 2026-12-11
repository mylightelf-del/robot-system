# docker 빌드 캐시 정리 — 최근 24시간 안에 쓴 캐시는 남겨 다음 배포 빌드 속도를 지킨다.
# 실행 중 컨테이너·이미지·볼륨(DB)·backups 는 건드리지 않는다. 공개 기록: 용량 숫자만.
cd /opt/robot-system
b() { docker system df --format '{{.Type}} {{.Size}} 회수가능 {{.Reclaimable}}' | grep -i build | cut -d' ' -f2-; }
d() { df -h / | awk 'NR==2{print "여유 "$4" ("$5" 사용)"}'; }
echo "PUBLIC: 정리 전 빌드 캐시 $(b) · 디스크 $(d)"
R=$(docker builder prune -af --filter until=24h 2>&1 | grep -i 'total' | tail -1)
echo "PUBLIC: 정리 결과 ${R:-회수 없음}"
echo "PUBLIC: 정리 후 빌드 캐시 $(b) · 디스크 $(d)"
docker compose ps --format '{{.Service}} {{.State}}' | tr '\n' ' ' | sed 's/^/PUBLIC: 컨테이너 /'; echo
echo "PUBLIC: health $(curl -s http://127.0.0.1:3000/api/health | cut -c1-80)"
echo "결과: 완료"
