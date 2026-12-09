import { describe, expect, it } from "vitest";
import { evening, loadState, midday, morning, morningCard, type FollowupConfig } from "@/lib/followup/engine";
import { judgeBib, judgeCz, judgePudu, periodDefault, tl } from "@/lib/followup/rules";

/** 후속조치 엔진(robot_ops.py v3 이관) — 가짜 연락처·데이터만. */
const cfg: FollowupConfig = {
  vendors: {
    bib: { name: "가짜로봇사B", to: ["b@example.invalid"], greet: "B 님", label: "포항 J40" },
    cz: { name: "가짜로봇사C", to: ["c@example.invalid"], greet: "C 님", label: "주차장 L4" },
    pudu: { name: "가짜로봇사P", to: ["p@example.invalid"], greet: "P 님", label: "PUDU" },
  },
  siteContacts: { 시험현장: { key: "site_test", name: "시험현장", to: ["s@example.invalid"], greet: "현장 대리님" } },
  rows: [
    ["시험현장", "로비", "1F", "pudu", { name: "1층" }],
    ["시험현장", "주차장", "B2F", "cz", { deviceId: 11, plate: "L4-T1" }],
    ["포항", "4F", "건식", "bib", { deviceName: "CG_2" }],
  ],
  sign: "서명",
  senderIntro: "시험팀 담당자",
  subjectPrefix: "[시험] 장애 문의",
  siteSubject: "[시험] 운행 현황",
};

describe("판정 규칙", () => {
  it("기간: 월요일은 금~일, 그 외 어제 · 시각 라벨", () => {
    expect(periodDefault("2026-11-30")).toEqual({ start: "2026-11-27", end: "2026-11-29" });
    expect(periodDefault("2026-12-01")).toEqual({ start: "2026-11-30", end: "2026-11-30" });
    expect(tl("2026-11-30 09:05:00", "2026-11-30", "2026-11-30")).toBe("09:05");
    expect(tl("2026-11-28 09:05:00", "2026-11-27", "2026-11-29")).toBe("11/28 09:05");
  });

  it("BIB: 경보는 이름별 1줄(횟수), 운영 사유는 (운영), 경보 없는 실패는 고장, 주말은 운행 없음 아님", () => {
    const alarms = [
      { deviceName: "CG_2", errorCode: 7, eventName: "서보 통신 시간 초과", createTime: "2026-11-30 10:00:00" },
      { deviceName: "CG_2", errorCode: 7, eventName: "서보 통신 시간 초과", createTime: "2026-11-30 11:00:00" },
      { deviceName: "CG_2", errorCode: 9, eventName: "청수 부족", createTime: "2026-11-30 12:00:00" },
    ];
    const tasks = [{ deviceName: "CG_2", taskName: "4F 진공", startTimeStr: "2026-11-30 13:00:00", endTimeStr: "2026-11-30 13:30:00", executeResult: 2 }];
    const n = judgeBib("CG_2", tasks, alarms, "2026-11-30", "2026-11-30");
    expect(n.map((x) => [x.kind, x.text])).toEqual([
      ["fault", "경보 10:00 서보 통신 시간 초과 (2회)"],
      ["ops", "경보 12:00 청수 부족"],
      ["fault", "13:00 4F 진공 실패"],
    ]);
    expect(n[0].key).toBe("bib|CG_2|ALARM7");
    expect(judgeBib("CG_2", [], [], "2026-11-28", "2026-11-29")).toEqual([]); // 토·일 휴무
    expect(judgeBib("CG_2", [], [], "2026-11-30", "2026-11-30")[0].text).toBe("운행 기록 없음");
  });

  it("BIB: 일련번호로 찾기(앱에서 이름이 바뀌어도), 경보 시각 중국 시간 → 한국시간, 기간 밖 제외", () => {
    // 2026-11-25 무렵 앱 이름 CG_2 → CG_건식. 설정은 옛 표기 CG_2 + 일련번호.
    const alarms = [
      { deviceName: "CG_건식", deviceSn: "SN-A", errorCode: 7, eventName: "서보 통신 시간 초과", createTime: "2026-11-30T09:30:45.000+08:00" },
      { deviceName: "CG_건식", deviceSn: "SN-A", errorCode: 8, eventName: "모터 과전류", createTime: "2026-11-29T22:00:00.000+08:00" }, // 한국 11/29 23:00 → 기간 밖
      { deviceName: "CG_습식", deviceSn: "SN-B", errorCode: 7, eventName: "서보 통신 시간 초과", createTime: "2026-11-30T09:00:00.000+08:00" },
    ];
    const tasks = [
      { deviceName: "CG_건식", deviceSn: "SN-A", taskName: "4F 진공", startTime: "2026-11-30T12:00:00.000+08:00", endTime: "2026-11-30T12:30:00.000+08:00", startTimeStr: "2026-11-30 13:00:00 UTC+9:00", endTimeStr: "2026-11-30 13:30:00 UTC+9:00", executeResult: 1 },
      { deviceName: "CG_건식", deviceSn: "SN-A", taskName: "4F 진공", startTimeStr: "2026-11-29 13:00:00 UTC+9:00", endTimeStr: "2026-11-29 13:30:00 UTC+9:00", executeResult: 2 }, // 전날 → 제외
    ];
    const n = judgeBib({ name: "CG_2", sn: "SN-A" }, tasks, alarms, "2026-11-30", "2026-11-30");
    expect(n.map((x) => [x.kind, x.text])).toEqual([["fault", "경보 10:30 서보 통신 시간 초과"]]);
    expect(n[0].key).toBe("bib|CG_2|ALARM7"); // 이슈 키는 설정 표기 그대로(이어받기)
    // 이름만 있으면 옛 이름으로는 못 찾아 운행 기록 없음(이번 문제의 재현)
    expect(judgeBib("CG_2", tasks, alarms, "2026-11-30", "2026-11-30")[0].text).toBe("운행 기록 없음");
    // 작업만 있고 경보·실패 없으면 정상(빈 목록)
    expect(judgeBib({ name: "CG_2", sn: "SN-A" }, tasks, [], "2026-11-30", "2026-11-30")).toEqual([]);
  });

  it("CZ: 비정상 종료는 사유로 키, 운영 사유·수동 중지 구분, 토요일은 운행 없음 아님", () => {
    const ms = (h: number) => new Date(`2026-11-30T${String(h).padStart(2, "0")}:00:00+09:00`).getTime();
    const n = judgeCz("L4-T1", [
      { startTimeStamp: ms(1), sceneName: "POSCO B2F", status: "ABEND", abendSubReason: "진공 압력이 너무 낮음" },
      { startTimeStamp: ms(2), sceneName: "POSCO B2F", status: "ABEND", abendSubReason: "비상 정지 버튼" },
      { startTimeStamp: ms(3), sceneName: "POSCO B2F", status: "STOP", abendSubReason: "" },
      { startTimeStamp: ms(4), sceneName: "POSCO B2F", status: "DONE" },
    ], "2026-11-30", "2026-11-30");
    expect(n.map((x) => [x.kind, x.text])).toEqual([
      ["fault", "B2F 비정상 종료 — 진공 압력이 너무 낮음"],
      ["ops", "B2F 비정상 종료 — 비상 정지 버튼"],
    ]);
    expect(n[0].key).toBe("cz|L4-T1|진공 압력이 너무 낮음");
    expect(judgeCz("L4-T1", [], "2026-11-28", "2026-11-28")).toEqual([]);
  });

  it("PUDU: 원인 불명 이상은 5분 안 운영 사유면 운영, 중단은 운영, 취소만이면 운행 기록 없음", () => {
    const wb = {
      robots: [{ id: "R1", name: "1층" }],
      runs: [
        { robotId: "R1", startedAt: "2026-11-30T00:00:00Z", result: "INCOMPLETE", completionPct: 40 },
        { robotId: "R1", startedAt: "2026-11-30T03:00:00Z", result: "ABORTED", completionPct: 0 },
      ],
      incidents: [
        { robotId: "R1", occurredAt: "2026-11-30T01:00:00Z", message: "배터리 부족으로 복귀합니다.", occurrences: 1 },
        { robotId: "R1", occurredAt: "2026-11-30T01:02:00Z", message: "로봇에 이상이 발생하여 확인 중입니다.", occurrences: 1 },
        { robotId: "R1", occurredAt: "2026-11-30T02:00:00Z", message: "위치 인식에 실패하여 작업이 중단되었습니다.", occurrences: 3 },
      ],
    };
    const n = judgePudu("1층", wb, "2026-11-30", "2026-11-30");
    expect(n.map((x) => [x.kind, x.text])).toEqual([
      ["ops", "09:00 작업 중단 (완료율 40%)"],
      ["ops", "10:00 배터리 부족으로 복귀합니다"],
      ["ops", "10:02 로봇에 이상이 발생하여 확인 중입니다"],
      ["fault", "11:00 위치 인식에 실패하여 작업이 중단되었습니다 (3회)"],
    ]);
    expect(judgePudu("1층", { ...wb, runs: [wb.runs[1]], incidents: [] }, "2026-11-30", "2026-11-30")[0].text).toBe("운행 기록 없음");
    expect(judgePudu("없는로봇", wb, "2026-11-30", "2026-11-30")[0].text).toBe("Wide One에 로봇 없음");
  });
});

describe("이슈·메일·카드 흐름", () => {
  const data = (fault: boolean) => ({
    pudu: { robots: [{ id: "R1", name: "1층" }], runs: [{ robotId: "R1", startedAt: "2026-11-30T00:00:00Z", result: "COMPLETED", completionPct: 100 }], incidents: fault ? [{ robotId: "R1", occurredAt: "2026-11-30T01:00:00Z", message: "위치 인식에 실패하여 작업이 중단되었습니다.", occurrences: 1 }] : [] },
    cz: { "11": [{ startTimeStamp: new Date("2026-11-30T10:00:00+09:00").getTime(), sceneName: "POSCO B2F", status: "DONE" }] },
    errors: { bib: "로그인 실패" },
  });

  it("07시: 고장 → 관리번호 신규, 로봇사 메일은 자사 건만, 현장 메일은 자기 현장만, BIB 미확보 표시", () => {
    const s = loadState({});
    const m = morning(s, cfg, data(true), "2026-12-01", "2026-11-30", "2026-11-30");
    expect(s.issues.map((i) => [i.id, i.status, i.vendor])).toEqual([["1201-01", "문의 예정", "pudu"]]);
    expect(m.drafts.map((d) => [d.kind, d.vendor, d.to[0]])).toEqual([["vendor", "pudu", "p@example.invalid"], ["site", "site_test", "s@example.invalid"]]);
    expect(m.drafts[0].subject).toBe("[시험] 장애 문의 11/30 — PUDU");
    expect(m.drafts[0].body).toContain("[1201-01] 시험현장 로비 1F — 10:00 위치 인식에 실패");
    expect(m.markdown).toContain("(데이터 미확보)");
    const c = morningCard(m.report, m.drafts, s, [{ vendor: "pudu", sent: true }, { vendor: "site_test", sent: false, url: "https://mail.example/d1" }], cfg) as unknown as { attachments: { content: { actions: { url: string }[] } }[] };
    expect(c.attachments[0].content.actions.map((a) => a.url)).toEqual(["https://mail.example/d1"]);
  });

  it("재발생 → 기존 번호·누적, 14시 발송·미회신 → 재문의, 16시 조치완료 → 다음 날 재발생 없으면 종결", () => {
    const s = loadState({});
    morning(s, cfg, data(true), "2026-12-01", "2026-11-30", "2026-11-30");
    s.threads.pudu = { thread_id: "T1", subject: "[시험] 장애 문의 11/30 — PUDU" };
    const m2 = morning(s, cfg, { ...data(true), pudu: { ...data(true).pudu, incidents: [{ robotId: "R1", occurredAt: "2026-12-01T01:00:00Z", message: "위치 인식에 실패하여 작업이 중단되었습니다.", occurrences: 1 }], runs: [{ robotId: "R1", startedAt: "2026-12-01T00:00:00Z", result: "COMPLETED", completionPct: 100 }] } }, "2026-12-02", "2026-12-01", "2026-12-01");
    expect(s.issues).toHaveLength(1);
    expect(s.issues[0]).toMatchObject({ id: "1201-01", count: 2, dates: ["11/30", "12/01"] });
    expect(m2.drafts[0]).toMatchObject({ reply_thread_id: "T1", subject: "[시험] 장애 문의 11/30 — PUDU", recur: 1 });

    const mid = midday(s, cfg, { pudu: { sent: true, replied: false, thread_id: "T1", subject: "S" } }, "2026-12-02");
    expect(s.issues[0].status).toBe("회신 대기");
    expect(mid.reminders.map((r) => r.issue_ids)).toEqual([["1201-01"]]);

    const ev = evening(s, cfg, { "1201-01": { status: "조치완료", cause: "센서 오염", action: "청소", eta: "12/02" } }, "2026-12-02")!;
    expect(ev.done).toEqual(["1201-01"]);
    expect(s.issues[0]).toMatchObject({ status: "조치완료", cause: "센서 오염", done_on: "2026-12-02" });
    morning(s, cfg, data(false), "2026-12-03", "2026-12-02", "2026-12-02");
    expect(s.issues[0]).toMatchObject({ status: "종결", closed_on: "2026-12-03" });
    expect(s.threads.pudu).toBeUndefined(); // 미처리 없으면 다음 문의는 새 메일
  });
});
