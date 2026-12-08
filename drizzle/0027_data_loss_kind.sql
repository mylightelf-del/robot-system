-- W3-12 데이터 수신 끊김 통보(kind DATA_LOSS): 장애 통보(INCIDENT)를 받는 기존 수신자에게 기본으로 켠다(관리 화면에서 끌 수 있음).
-- 고객 계정 수신자는 발송 때 서버가 따로 걸러 보내지 않는다(src/lib/services/alerts.ts notifyDataLoss).
UPDATE "notification_recipients"
SET "kinds" = "kinds" || '["DATA_LOSS"]'::jsonb
WHERE "kinds" @> '["INCIDENT"]'::jsonb AND NOT ("kinds" @> '["DATA_LOSS"]'::jsonb);
