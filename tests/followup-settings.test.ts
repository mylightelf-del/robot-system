import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { loadState, morning, midday, rowSkipped, fillTemplate, type FollowupConfig } from "@/lib/followup/engine";
import { setFollowupHttpForTest } from "@/lib/followup/collect";
import { setMailPortForTest, type MailMessage, type MailPort, type OutMail } from "@/lib/followup/mail";
import { getSecret, secretStatus } from "@/lib/followup/secrets";
import { followupTick, getFollowupSettings, getFollowupState, importFollowup, periodFor, runFollowupStage, saveFollowupSecret, saveFollowupSection, setFollowupPosterForTest, type FollowupSettings } from "@/lib/services/followup";
import { getDb, resetAndSeed, schema, user } from "./helpers";

/** 설정 탭(docs/28): 섹션 저장·검증, 쉬는 날·기간, 양식·제외·종결·CC·재문의 제한, 미조치 단계, 계정 암호화, 시험 발송. */
const base: FollowupConfig = {
  vendors: { bib: { name: "B", to: ["b@vb.invalid"], greet: "B님", label: "J40" }, cz: { name: "C", to: ["c@vc.invalid"], greet: "C님", label: "L4" }, pudu: { name: "P", to: ["p@vp.invalid"], greet: "P님", label: "PUDU", cc: ["boss@vp.invalid"] } },
  siteContacts: { 현장: { key: "site_x", name: "현장", to: ["s@site.invalid"], greet: "S님" } },
  rows: [["현장", "", "1F", "pudu", { name: "R" }], ["현장", "", "2F", "pudu", { name: "R2" }, { excludeFrom: "2026-11-01", excludeTo: "2026-11-30" }]],
  sign: "서명",
  senderIntro: "보내는이",
  subjectPrefix: "[문의]",
  siteSubject: "[현황]",
};
const data = (fault: boolean) => ({ pudu: { robots: [{ id: "R", name: "R" }, { id: "R2", name: "R2" }], runs: [{ robotId: "R", startedAt: "2026-11-30T00:00:00Z", result: "COMPLETED", completionPct: 100 }], incidents: fault ? [{ robotId: "R", occurredAt: "2026-11-30T01:00:00Z", message: "위치 인식 실패", occurrences: 1 }] : [] }, errors: {} });

describe("엔진 설정값", () => {
  it("양식 틀·제외 기간·CC·로봇사 끄기·종결 기준일·재문의 최대", () => {
    expect(fillTemplate("{인사말} {없는키} {목록}", { 인사말: "안녕", 목록: "A" })).toBe("안녕 {없는키} A");
    expect(rowSkipped({ excludeFrom: "2026-11-01", excludeTo: "2026-11-30" }, "2026-11-30", "2026-11-30")).toBe(true);
    expect(rowSkipped({ excludeFrom: "2026-11-01", excludeTo: "2026-11-30" }, "2026-12-01", "2026-12-01")).toBe(false);
    const s = loadState({});
    const cfg: FollowupConfig = { ...base, templates: { vendorAsk: "{인사말} / {건수}건 / {목록} / {서명}" }, closeAfterDays: 2, reAsk: { enabled: true, max: 1 } };
    const m = morning(s, cfg, data(true), "2026-12-01", "2026-11-30", "2026-11-30");
    expect(m.report.rows.map((r) => r.robot)).toEqual(["1F"]); // 2F 는 제외 기간
    const v = m.drafts.find((d) => d.kind === "vendor")!;
    expect(v.body.startsWith("P님 / 1건 / [1201-01]")).toBe(true);
    expect(v.cc).toEqual(["boss@vp.invalid"]);
    expect(morning(loadState({}), { ...base, vendors: { ...base.vendors, pudu: { ...base.vendors.pudu, enabled: false } } }, data(true), "2026-12-01", "2026-11-30", "2026-11-30").drafts.filter((d) => d.kind === "vendor")).toEqual([]);
    // 재문의 최대 1회: 1회 했으면 더 안 함
    s.issues[0].status = "회신 대기";
    s.issues[0].asks = [{ date: "2026-12-01", kind: "재문의", how: "send" }];
    expect(midday(s, cfg, { pudu: { sent: true, replied: false, thread_id: "T", subject: "x" } }, "2026-12-02").reminders).toEqual([]);
    // 종결 기준 2일: 다음 날은 아직, 이틀 뒤 종결
    s.issues[0].status = "조치완료";
    s.issues[0].done_on = "2026-12-02";
    morning(s, cfg, data(false), "2026-12-03", "2026-12-02", "2026-12-02");
    expect(s.issues[0].status).toBe("조치완료");
    morning(s, cfg, data(false), "2026-12-04", "2026-12-03", "2026-12-03");
    expect(s.issues[0].status).toBe("종결");
  });
});

class FakeMail implements MailPort {
  address = "me@x.invalid";
  sent: OutMail[] = [];
  async send(m: OutMail) {
    this.sent.push(m);
    return { messageId: `<m${this.sent.length}@x>`, threadId: "T" };
  }
  async draft() {
    return { messageId: "<d@x>", url: "u" };
  }
  async search(): Promise<MailMessage[]> {
    return [];
  }
  async thread(): Promise<MailMessage[]> {
    return [];
  }
}

describe("설정 탭 서비스", () => {
  const keep = process.env.FOLLOWUP_SECRET_KEY;
  beforeAll(() => {
    process.env.FOLLOWUP_SECRET_KEY = randomBytes(32).toString("base64");
    setFollowupHttpForTest(async () => {
      throw new Error("시험");
    });
  });
  afterAll(() => {
    if (keep === undefined) delete process.env.FOLLOWUP_SECRET_KEY;
    else process.env.FOLLOWUP_SECRET_KEY = keep;
    setMailPortForTest(null);
    setFollowupPosterForTest(null);
    setFollowupHttpForTest(null);
  });
  beforeEach(async () => {
    await resetAndSeed();
  });

  it("섹션 저장·검증(운영·로봇 표·로봇사·현장·판정·양식·알림), 본사만", async () => {
    const hq = await user("u-hq");
    await expect(saveFollowupSection(await user("u-site-a"), "ops", {})).rejects.toThrow(/본사/);
    await saveFollowupSection(hq, "ops", { mode: "shadow", stageModes: { midday: "off" }, days: [0, 1, 2, 3, 4], times: { morning: "06:51", midday: "13:51", evening: "15:51" }, holidays: "2026-12-25\n2026-12-25", stageEnabled: { evening: false } });
    let s = await getFollowupSettings();
    expect(s).toMatchObject({ mode: "shadow", stageModes: { midday: "off" }, holidays: ["2026-12-25"], stageEnabled: { morning: true, midday: true, evening: false } });
    await expect(saveFollowupSection(hq, "ops", { mode: "shadow", days: [], times: s.times })).rejects.toThrow(/요일/);
    await expect(saveFollowupSection(hq, "ops", { mode: "send", days: [0], times: s.times })).rejects.toThrow(/채울 것/);

    await saveFollowupSection(hq, "rows", { rows: [["포스코센터", "로비", "1F", "pudu", { name: "1층" }], ["새현장", "", "X", "cz", { deviceId: "123", plate: "L4-1" }, { excluded: true }]] });
    s = await getFollowupSettings();
    expect(s.rows[1]).toEqual(["새현장", "", "X", "cz", { deviceId: 123, plate: "L4-1" }, { excluded: true }]);
    await expect(saveFollowupSection(hq, "rows", { rows: [["a", "", "b", "cz", {}]] })).rejects.toThrow(/CZ 장비/);

    await saveFollowupSection(hq, "vendors", { vendors: { pudu: { name: "VD", label: "PUDU", to: "a@x.invalid, b@x.invalid", cc: "c@x.invalid", greet: "님", enabled: true, replyDomains: "@Other.invalid" } }, subjectPrefix: "[새 제목]" });
    s = await getFollowupSettings();
    expect(s.vendors.pudu).toMatchObject({ to: ["a@x.invalid", "b@x.invalid"], cc: ["c@x.invalid"], replyDomains: ["other.invalid"] });
    expect(s.subjectPrefix).toBe("[새 제목]");
    await expect(saveFollowupSection(hq, "vendors", { vendors: { pudu: { to: "잘못" } } })).rejects.toThrow(/형식/);

    await saveFollowupSection(hq, "sites", { sites: [{ name: "새현장", to: "s@x.invalid", cc: "", greet: "님", morning: false }], siteSubject: "[현황]" });
    expect((await getFollowupSettings()).siteContacts.새현장).toMatchObject({ morning: false, evening: true });
    await expect(saveFollowupSection(hq, "sites", { sites: [{ name: "없는현장", to: "s@x.invalid" }] })).rejects.toThrow(/로봇 표에 없/);

    await saveFollowupSection(hq, "judge", { opsKeywords: "비상\n배터리\n배터리", noRunDays: { bib: [5, 6] }, nearOpsMinutes: 10, closeAfterDays: 2, bibTaskFailFault: false });
    s = await getFollowupSettings();
    expect(s.judge).toMatchObject({ opsKeywords: ["비상", "배터리"], nearOpsMinutes: 10, bibTaskFailFault: false });
    expect(s.closeAfterDays).toBe(2);

    await expect(saveFollowupSection(hq, "mail", { templates: { vendorAsk: "목록 없음" } })).rejects.toThrow(/\{목록\}/);
    await saveFollowupSection(hq, "mail", { templates: { vendorAsk: "{목록}" }, senderIntro: "나", sign: "서명", reAskEnabled: true, reAskMax: "3" });
    expect((await getFollowupSettings()).reAsk).toEqual({ enabled: true, max: 3 });

    await saveFollowupSection(hq, "alerts", { levels: [{ days: 7, to: "메일:boss@x.invalid" }, { days: 3, to: "me@x.invalid" }], weeklyDay: "4", monthly: true, alertTo: "", hideNormal: true, showOps: false });
    s = await getFollowupSettings();
    expect(s.escalateLevels).toEqual([{ days: 3, to: [{ channel: "TEAMS", address: "me@x.invalid" }] }, { days: 7, to: [{ channel: "EMAIL", address: "boss@x.invalid" }] }]);
    expect(s).toMatchObject({ weeklyDay: 4, monthly: true, card: { hideNormal: true, showOps: false } });
  });

  it("쉬는 날: 그날은 돌지 않고, 다음 실행일 보고는 그 전 실행일부터", async () => {
    const s = { ...(await getFollowupSettings()), holidays: ["2026-12-25"] } as FollowupSettings;
    // 12/25(금) 쉬는 날 → 월요일(12/28) 보고는 목요일(12/24)부터 일요일까지
    expect(periodFor(s, "2026-12-28")).toEqual({ start: "2026-12-24", end: "2026-12-27" });
    // 수요일(12/23) 쉬는 날 → 목요일 보고는 화·수
    expect(periodFor({ ...s, holidays: ["2026-12-23"] }, "2026-12-24")).toEqual({ start: "2026-12-22", end: "2026-12-23" });
    expect(periodFor(s, "2026-12-07")).toEqual({ start: "2026-12-04", end: "2026-12-06" }); // 평소 월요일 금~일
    expect(periodFor(s, "2026-12-02")).toEqual({ start: "2026-12-01", end: "2026-12-01" });
    await importFollowup("config", { mode: "shadow", holidays: ["2026-12-25"] });
    expect(await followupTick(new Date("2026-12-24T22:00:00Z"))).toBeNull(); // 12/25 07:00 KST
  });

  it("계정 암호화 저장: DB 값이 .env 보다 우선, 화면에는 상태만, 지우면 .env 로", async () => {
    const hq = await user("u-hq");
    process.env.FOLLOWUP_CZ_USER = "env-user";
    await saveFollowupSecret(hq, "czUser", "screen-user");
    expect(await getSecret("czUser")).toBe("screen-user");
    const raw = (await getDb().query.followupStore.findFirst({ where: eq(schema.followupStore.id, "secrets") }))!.data as Record<string, { v: string }>;
    expect(raw.czUser.v).not.toContain("screen-user"); // 암호화
    expect((await secretStatus()).find((x) => x.name === "czUser")).toMatchObject({ set: true, source: "화면" });
    await saveFollowupSecret(hq, "czUser", "");
    expect(await getSecret("czUser")).toBe("env-user");
    delete process.env.FOLLOWUP_CZ_USER;
    await expect(saveFollowupSecret(hq, "teamsWebhook", "http://x")).rejects.toThrow(/https/);
  });

  it("시험 발송: 모든 메일은 본인에게만(참조 없음), 상태 저장 안 함 · 미조치 알림 단계", async () => {
    const mail = new FakeMail();
    setMailPortForTest(mail);
    const posted: unknown[] = [];
    setFollowupPosterForTest(async (c) => {
      posted.push(c);
    });
    const robot = (await getDb().select().from(schema.robots).where(eq(schema.robots.vendor, "PUDU")))[0];
    await importFollowup("config", { ...base, mode: "shadow", rows: [["현장", "", "1F", "pudu", { name: robot.name }]] });
    await getDb().insert(schema.incidents).values({ id: "inc-s-1", siteId: robot.siteId, robotId: robot.id, code: "LOC", severity: "HIGH", rawMessage: "", customerMessage: "위치 인식 실패", occurredAt: "2026-11-30T01:00:00.000Z", status: "OPEN" });
    const r = await runFollowupStage("morning", { today: "2026-12-01", testTo: "me@x.invalid", runId: "t1" });
    expect(r.ok).toBe(true);
    expect(mail.sent.length).toBeGreaterThan(0);
    expect(mail.sent.every((m) => m.to.join() === "me@x.invalid" && !(m.cc ?? []).length)).toBe(true);
    expect(posted).toHaveLength(0); // Teams 대신 본인 메일
    expect((await getFollowupState()).issues).toEqual([]);
  });
});
