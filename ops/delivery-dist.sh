# 배송 이벤트 분포(12/01 이후): 작업 종류·이동 목적지·문 대상·호출 상태 — 목적지 이름만
cd /opt/robot-system
q() { docker compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -At -F ' | ' -c \"$1\"" | sed "s/^/PUBLIC: $2 /"; }
q "select t->>'type', t->>'state', count(*), to_char(max(received_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from delivery_events, jsonb_array_elements(payload->'data'->'tasks') t where msg_type='notifyRobotTaskState' group by 1,2 order by 4 desc limit 15" "[작업]"
q "select payload->'data'->>'name', count(*), to_char(max(received_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from delivery_events where msg_type='notifyRobotMoveState' and payload->'data'->>'state'='Arrive' group by 1 order by 3 desc limit 15" "[도착 지점]"
q "select payload->'data'->>'targetName', count(*), to_char(max(received_at) at time zone 'Asia/Seoul','MM-DD HH24:MI') from delivery_events where msg_type='notifyDoorsState' group by 1 order by 3 desc limit 10" "[문 대상]"
q "select robot_id_x, state, count(*), to_char(max(r) at time zone 'Asia/Seoul','MM-DD HH24:MI') from (select payload->>'robotId' robot_id_x, payload->'data'->>'state' state, received_at r from delivery_events where msg_type='notifyCustomCall') x group by 1,2 order by 4 desc" "[호출]"
q "select to_char(received_at at time zone 'Asia/Seoul','YYYY-MM-DD'), count(*) filter (where msg_type='notifyDeliveryTask'), count(*) filter (where msg_type='notifyCustomCall'), count(*) filter (where msg_type='notifyRobotTaskState') from delivery_events where received_at > now() - interval '21 days' group by 1 order by 1" "[일자별 배송·호출·작업]"
echo "결과: 완료"
