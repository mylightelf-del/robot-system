import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { setFollowupHttpForTest } from "@/lib/followup/collect";
import { setMailPortForTest, type MailMessage, type MailPort, type OutMail } from "@/lib/followup/mail";
import { closeFollowupIssue, followupAskPast, followupTick, getFollowupState, getFollowupView, importFollowup, runFollowupStage, saveFollowupReply, setFollowupMode, setFollowupPosterForTest } from "@/lib/services/followup";
import { getDb, resetAndSeed, schema, user } from "./helpers";

/** 후속조치 서비스 — 가짜 Gmail·Teams·BIB/CZ(실제 전송 없음), PUDU 는 시험 DB. */
const ME = "me@example.invalid";
class FakeMail implements MailPort {
  address = ME;
  sent: (OutMail & { messageId: string })[] = [];
  drafts: OutMail[] = [];
  extra: MailMessage[] = [];
  n = 0;
  async send(m: OutMail) {
    const messageId = `<m${++this.n}@x>`;
    this.sent.push({ ...m, messageId });
    return { messageId, threadId: "T-" + (m.inReplyTo ?? messageId) };
  }
  async draft(m: OutMail) {
    this.drafts.push(m);
    return { messageId: `<d${++this.n}@x>`, url: "https://mail.example/draft" };
  }
  private all(): MailMessage[] {
    return [...this.sent.map((s) => ({ messageId: s.messageId, threadId: "T-" + (s.inReplyTo ?? s.messageId), from: ME, to: s.to, subject: s.subject, date: "2026-12-01T00:00:00.000Z", sentByMe: true })), ...this.extra];
  }
  async search(q: string) {
    return this.all().filter((m) => (q.includes("운행 현황") ? m.subject.includes("운행 현황") && m.sentByMe : m.subject.includes("장애 문의")));
  }
  async thread(id: string) {
    return this.all().filter((m) => m.threadId === id);
  }
}
let mail: FakeMail;
let posted: unknown[] = [];
let failTeams = false;

const config = {
  vendors: {
    bib: { name: "가짜B", to: ["b@vendor-b.invalid"], greet: "B 님", label: "포항 J40" },
    cz: { name: "가짜C", to: ["c@vendor-c.invalid"], greet: "C 님", label: "주차장" },
    pudu: { name: "가짜P", to: ["p@vendor-p.invalid"], greet: "P 님", label: "PUDU" },
  },
  siteContacts: { 시험현장: { key: "site_test", name: "시험현장", to: ["s@site.invalid"], greet: "현장 대리님" } },
  sign: "시험 서명",
  senderIntro: "시험팀 담당자",
  alertTo: ME,
};

describe("후속조치 서비스", () => {
  beforeEach(async () => {
    await resetAndSeed();
    mail = new FakeMail();
    posted = [];
    failTeams = false;
    setMailPortForTest(mail);
    setFollowupPosterForTest(async (c) => {
      if (failTeams) throw new Error("HTTP 500");
      posted.push(c);
    });
    setFollowupHttpForTest(async () => {
      throw new Error("계정 미설정(시험)");
    });
    // 시험 DB 의 PUDU 로봇 하나를 표에 넣고, 11/30 장애 1건
    const robot = (await getDb().select().from(schema.robots).where(eq(schema.robots.vendor, "PUDU")))[0];
    await importFollowup("config", { ...config, rows: [["시험현장", "로비", "1F", "pudu", { name: robot.name }]] });
    await getDb().insert(schema.incidents).values({ id: "inc-fu-1", siteId: robot.siteId, robotId: robot.id, code: "LOC", severity: "HIGH", rawMessage: "", customerMessage: "위치 인식에 실패하여 작업이 중단되었습니다.", occurredAt: "2026-11-30T01:00:00.000Z", status: "OPEN" });
  });
  afterAll(() => {
    setMailPortForTest(null);
    setFollowupPosterForTest(null);
    setFollowupHttpForTest(null);
  });

  it("모의(shadow): 결과만 남기고 메일·Teams 없음, 상태 저장 안 함", async () => {
    const hq = await user("u-hq");
    await setFollowupMode(hq, "shadow");
    const r = await runFollowupStage("morning", { today: "2026-12-01" });
    expect(r.ok).toBe(true);
    expect(r.message).toContain("로봇사 문의 1건");
    expect(r.message).toContain("모의");
    expect(mail.sent.length + mail.drafts.length + posted.length).toBe(0);
    expect((await getFollowupState()).issues).toEqual([]);
    const v = await getFollowupView(hq, "2026-12-01");
    expect(v.runs[0].markdown).toContain("[1201-01]");
  });

  it("자동 발송: 07시 로봇사·현장 메일 발송 + Teams, 14시 회신 확인, 16시 화면 입력 반영 → 현장 처리 결과 메일", async () => {
    const hq = await user("u-hq");
    await setFollowupMode(hq, "send");
    const m = await runFollowupStage("morning", { today: "2026-12-01" });
    expect(m.message).toContain("메일 2발송");
    expect(mail.sent.map((x) => x.to[0])).toEqual(["p@vendor-p.invalid", "s@site.invalid"]); // 로봇사는 자사 건만, 현장은 자기 현장만
    expect(mail.sent[0].text).toContain("P 님, 안녕하세요. 시험팀 담당자입니다.");
    expect(posted).toHaveLength(1);
    let st = await getFollowupState();
    expect(st.issues[0]).toMatchObject({ id: "1201-01", status: "문의 예정" });
    expect(st.threads.pudu?.message_id).toBe("<m1@x>");

    // 로봇사 회신 도착
    mail.extra.push({ messageId: "<r1@vendor>", threadId: st.threads.pudu!.thread_id, from: "kim@vendor-p.invalid", to: [ME], subject: "Re: x", date: "2026-12-01T03:00:00.000Z", sentByMe: false, text: "센서 오염으로 청소했습니다" });
    const mid = await runFollowupStage("midday", { today: "2026-12-01" });
    expect(mid.message).toContain("재문의 0건");
    st = await getFollowupState();
    expect(st.issues[0].status).toBe("회신 받음");
    expect(await getDb().select().from(schema.followupMessages)).toHaveLength(1);

    await saveFollowupReply(hq, { issueId: "1201-01", status: "조치완료", cause: "센서 오염", action: "센서 청소", eta: "12/01" }, "2026-12-01");
    const ev = await runFollowupStage("evening", { today: "2026-12-01" });
    expect(ev.message).toContain("회신 반영 1건");
    st = await getFollowupState();
    expect(st.issues[0]).toMatchObject({ status: "조치완료", cause: "센서 오염", done_on: "2026-12-01" });
    expect(mail.sent.at(-1)!.subject).toContain("처리 결과");
    expect(mail.sent.at(-1)!.text).toContain("└ 원인 : 센서 오염");
    expect(posted).toHaveLength(3);
  });

  it("14시 미회신이면 같은 스레드로 재문의, Teams 실패 시 본인 메일로 대체 보고", async () => {
    const hq = await user("u-hq");
    await setFollowupMode(hq, "send");
    await runFollowupStage("morning", { today: "2026-12-01" });
    failTeams = true;
    const mid = await runFollowupStage("midday", { today: "2026-12-01" });
    expect(mid.message).toContain("재문의 1건");
    const re = mail.sent.find((x) => x.text.includes("다시 여쭙니다"))!;
    expect(re).toMatchObject({ inReplyTo: "<m1@x>", to: ["p@vendor-p.invalid"] });
    expect(re.subject.startsWith("Re: ")).toBe(true);
    expect(mid.message).toContain("본인 메일 보고");
    expect(mail.sent.at(-1)!.to).toEqual([ME]);
  });

  it("지난 기간 문의(수동): 그 업체·로봇만 판정해 이슈 등록 + 로봇사 초안 1건, Teams·현장 메일 없음", async () => {
    const r = await followupAskPast({ source: "pudu", start: "2026-11-30", end: "2026-11-30", robots: ["1F"], today: "2026-12-02" });
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0].id).toBe("1202-01");
    expect(mail.drafts).toHaveLength(1);
    expect(mail.drafts[0].to).toEqual(["p@vendor-p.invalid"]);
    expect(mail.drafts[0].text).toContain("[1202-01]");
    expect(mail.sent).toHaveLength(0);
    expect(posted).toHaveLength(0);
    const st = await getFollowupState();
    expect(st.issues[0]).toMatchObject({ id: "1202-01", vendor: "pudu", status: "문의 예정", first: "11/30" });
    expect(st.issues[0].asks?.[0]).toMatchObject({ date: "2026-12-02", how: "draft" });
    expect(st.threads.pudu?.message_id).toBeTruthy();
    expect(st.reports).toEqual({}); // 보고서는 건드리지 않음
    await expect(followupAskPast({ source: "pudu", start: "2026-12-02", end: "2026-12-02", today: "2026-12-02" })).rejects.toThrow(/어제 이전/);
  });

  it("초안 모드는 임시보관함에만, 설정이 덜 되면 켜지지 않음, 운영 사유 종결, 예약 시각", async () => {
    const hq = await user("u-hq");
    await importFollowup("config", { sign: "" });
    await expect(setFollowupMode(hq, "send")).rejects.toThrow(/서명/);
    await importFollowup("config", { sign: "시험 서명" });
    await setFollowupMode(hq, "draft");
    const r = await runFollowupStage("morning", { today: "2026-12-01" });
    expect(r.message).toContain("0발송/2초안");
    expect(mail.sent).toHaveLength(0);
    await closeFollowupIssue(hq, "1201-01", "운영상 문제 — 문의 불필요", "2026-12-01");
    expect((await getFollowupState()).issues[0]).toMatchObject({ status: "종결" });
    // 예약: 월~금 정해진 시각 이후 한 번(이미 돈 단계는 건너뜀), 주말은 안 돔
    expect(await followupTick(new Date("2026-12-01T04:52:00Z"))).not.toBeNull(); // 13:52 KST → midday
    expect(await followupTick(new Date("2026-12-01T04:53:00Z"))).toBeNull();
    expect(await followupTick(new Date("2026-12-05T04:52:00Z"))).toBeNull(); // 토요일
    await expect(saveFollowupReply(await user("u-site-a"), { issueId: "1201-01", status: "조치완료" })).rejects.toThrow(/본사 관리자/);
  });

  it("보강: AS 요청 이력(문의·재문의·회신일), 미조치 N일 알림(14시), 금요일 주간 정리", async () => {
    const hq = await user("u-hq");
    await importFollowup("config", { escalateDays: 1, escalateTo: [{ channel: "TEAMS", address: "boss@example.invalid" }] });
    await setFollowupMode(hq, "send");
    await runFollowupStage("morning", { today: "2026-12-01" });
    await runFollowupStage("midday", { today: "2026-12-01" }); // 미회신 → 재문의
    let i = (await getFollowupState()).issues[0];
    expect(i.asks?.map((a) => a.kind)).toEqual(["문의", "재문의"]);
    // 이틀 뒤(12/03) 14시: 11/30 발생 → 3일째 ≥ 1일 → 알림
    const mid = await runFollowupStage("midday", { today: "2026-12-03" });
    expect(mid.message).toMatch(/미조치 1일\+ 1건 알림 1\/1/);
    expect((mid.output as { overdue: string[] }).overdue).toEqual(["1201-01"]);
    // 회신 도착 → 회신일
    const st = await getFollowupState();
    mail.extra.push({ messageId: "<r9@v>", threadId: st.threads.pudu!.thread_id, from: "kim@vendor-p.invalid", to: [ME], subject: "Re: x", date: "2026-12-04T05:00:00.000Z", sentByMe: false, text: "확인 중" });
    await runFollowupStage("midday", { today: "2026-12-04" });
    i = (await getFollowupState()).issues[0];
    expect(i).toMatchObject({ status: "회신 받음", replied_on: "2026-12-04" });
    // 금요일(12/04) 16시: 처리 결과 + 주간 정리 카드 2장
    await runFollowupStage("morning", { today: "2026-12-04" });
    posted = [];
    const ev = await runFollowupStage("evening", { today: "2026-12-04" });
    expect(ev.message).toContain("주간 정리 Teams 게시");
    expect(posted).toHaveLength(2);
    expect(JSON.stringify(posted[1])).toContain("주간 정리");
    const v = await getFollowupView(hq, "2026-12-04");
    expect(v.open[0]).toMatchObject({ overdue: true });
    expect(v.open[0].ask).toContain("재문의");
  });
});
