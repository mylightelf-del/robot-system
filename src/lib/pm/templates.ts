/**
 * 점검(PM) 기종별 기본 항목·주기(docs/27, 2026-12-05 사용자 확정).
 * 일상 점검은 Wide One 에 기록하지 않는다(현장 체크리스트로만 보여 줌). 주간·월간·분기만 예정 생성·완료 기록.
 * 제조사 매뉴얼 확인 전 일반 기준 — 제조사 권장값을 받으면 여기서 바꾼다.
 */
export type PmStage = "WEEKLY" | "MONTHLY" | "QUARTERLY" | "CONSUMABLE";
export type PlanStage = Exclude<PmStage, "CONSUMABLE">;
export const PM_STAGES: PlanStage[] = ["WEEKLY", "MONTHLY", "QUARTERLY"];
export const STAGE_LABEL: Record<PmStage, string> = { WEEKLY: "주간 점검", MONTHLY: "월간 점검", QUARTERLY: "제조사 정기 점검", CONSUMABLE: "소모품 교체" };
export const STAGE_INTERVAL: Record<Exclude<PmStage, "CONSUMABLE">, number> = { WEEKLY: 7, MONTHLY: 30, QUARTERLY: 90 };

export interface ModelTemplate {
  key: string;
  label: string;
  daily: string[];
  WEEKLY: string[];
  MONTHLY: string[];
  QUARTERLY: string[];
}

export const TEMPLATES: ModelTemplate[] = [
  {
    key: "CC1",
    label: "PUDU CC1 Pro",
    daily: ["청수 보충", "오수 비우기·탱크 헹굼", "먼지통 비우기", "석션 헤드 이물 제거", "충전 확인"],
    WEEKLY: ["스크러빙·스위핑·사이드 브러시 머리카락·실 제거", "오수탱크 필터 세척", "센서(라이다·카메라·초음파) 창 닦기", "바퀴 이물 확인"],
    MONTHLY: ["소모품 잔여 수명 확인", "걸레·석션 헤드 접착 스트립 상태", "충전 접점 청소", "배관·밸브 막힘 확인", "범퍼·외관 손상 확인", "예약 작업·지도 정상 확인"],
    QUARTERLY: ["펌웨어 버전 확인", "배터리 상태", "구동부·바퀴 마모", "제조사 조치 내용 기록"],
  },
  {
    key: "MT1",
    label: "PUDU MT1",
    daily: ["쓰레기통 비우기", "충전 확인"],
    WEEKLY: ["롤러 브러시·좌우 사이드 브러시 이물 제거", "공기 필터 털기", "센서 창 닦기", "바퀴 이물 확인"],
    MONTHLY: ["소모품 잔여 수명 확인(공기 필터·롤러 고무·밀봉 고무·브러시)", "충전 접점 청소", "범퍼·외관 손상 확인", "예약 작업·지도 정상 확인"],
    QUARTERLY: ["펌웨어 버전 확인", "배터리 상태", "구동부·바퀴 마모", "제조사 조치 내용 기록"],
  },
  {
    key: "L4",
    label: "CENOBOT L4",
    daily: ["청수·세제 보충", "오수 배출·탱크 세척", "스퀴지 블레이드 이물 확인", "패드 상태 확인", "충전 확인"],
    WEEKLY: ["회수(오수)탱크 필터 세척", "청수탱크 필터 세척", "진공 호스 막힘 확인", "센서 창 닦기", "바퀴 이물 확인"],
    MONTHLY: ["소모품 잔여 수명 확인(패드·필터·진공 호스·스퀴지·세제)", "스퀴지 블레이드 마모 확인", "배터리·충전기 상태", "세제 재고 확인"],
    QUARTERLY: ["펌웨어 버전 확인", "배터리 상태", "구동부·브러시 모터 점검", "제조사 조치 내용 기록"],
  },
  {
    key: "J40",
    label: "BIB J40",
    daily: ["(습식) 청수 보충·오수 배출 / (건식) 먼지통 비우기", "충전 확인"],
    WEEKLY: ["브러시·필터 이물 제거", "센서 창 닦기", "바퀴 이물 확인"],
    MONTHLY: ["소모품 상태 수기 확인(브러시·필터·스퀴지 교체 여부·날짜 기록)", "배터리·충전 상태", "외관 손상 확인"],
    QUARTERLY: ["펌웨어 버전 확인", "배터리 상태", "구동부 점검", "제조사 조치 내용 기록"],
  },
];

/** 로봇 모델 문자열 → 템플릿(CC1_PRO→CC1, MT1_VAC→MT1 …). 없으면 null(점검 계획 없음). */
export function templateFor(model: string): ModelTemplate | null {
  const m = model.toUpperCase();
  return TEMPLATES.find((t) => m.startsWith(t.key)) ?? null;
}

export interface PmSettings {
  /** 지연으로 보는 유예일(예정일 + N일) */
  grace: Record<PmStage, number>;
  /** 소모품 교체 점검을 만드는 잔여 수명(%) 이하 */
  consumablePct: number;
  /** 며칠 앞까지 예정 건을 미리 만들지 */
  horizonDays: number;
}
export const DEFAULT_PM_SETTINGS: PmSettings = { grace: { WEEKLY: 2, MONTHLY: 7, QUARTERLY: 14, CONSUMABLE: 14 }, consumablePct: 20, horizonDays: 14 };
