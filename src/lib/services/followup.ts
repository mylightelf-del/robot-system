import { and, desc, eq } from "drizzle-orm";
import type { User } from "@/lib/domain/types";
import { getDb, schema } from "@/lib/db/client";
import { collectAll } from "@/lib/followup/collect";
import { evening, eveningCard, loadState, midday, middayCard, morning, morningCard, openIssues, overdueIssues, overdueLines, weeklyCard, weeklySummary, askSummary, issueAge, type Draft, type FollowupConfig, type FollowupState, type MailOutcome, type Reply, type Source, type VendorMailStatus } from "@/lib/followup/engine";
import { mailPort, type MailMessage, type MailPort } from "@/lib/followup/mail";
import { periodDefault, weekdayMon0 } from "@/lib/followup/rules";
import { deliver as notifyDeliver } from "@/lib/notify/notifier";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/util/errors";
import { newId } from "@/lib/util/random";
import { nowIso } from "@/lib/util/time";
import { audit } from "./audit";

/**
 * 청소로봇 오류 후속조치(docs/26) — 07시 리포트·로봇사 문의 / 14시 중간 경과·재문의 / 16시 처리 결과.
 * 모드(설정 mode):
 *  - off    : 돌지 않음
 *  - shadow : 수집·판정만 하고 결과를 화면에 남김(메일·Teams 없음, 상태 저장 안 함) — 클라우드 예약 작업과 대조하는 기간
 *  - draft  : Teams 게시 + Gmail 임시보관함에 초안(사람이 확인·발송)
 *  - send   : Teams 게시 + 정해진 양식으로 자동 발송(사용자 결정 2026-12-01)
 */
export type FollowupMode = "off" | "shadow" | "draft" | "send";
export type Stage = "morning" | "midday" | "evening";
export interface FollowupSettings extends FollowupConfig {
  mode: FollowupMode;
  times: Record<Stage, string>; // "HH:MM" 한국시간
  /** Teams 게시 실패 때 대체 보고 받을 주소(본인) */
  alertTo: string;
  /** 미조치(조치완료·종결 아님) N일 이상이면 14시에 묶어서 알림. 받는 사람: Teams 개인(회사 메일 주소) 또는 메일. */
  escalateDays: number;
  escalateTo: { channel: "TEAMS" | "EMAIL"; address: string }[];
  /** 금요일 16시 주간 정리 카드 */
  weekly: boolean;
}

/** 로봇 표기(robot_ops.py ROWS, 2026-11-25). 연락처·인사말·서명은 저장소에 두지 않는다(DB 설정). */
export const DEFAULT_SETTINGS: FollowupSettings = {
  mode: "off",
  times: { morning: "06:51", midday: "13:51", evening: "15:51" },
  alertTo: "",
  escalateDays: 3,
  escalateTo: [],
  weekly: true,
  vendors: {
    bib: { name: "라이노스(BIB)", to: [], greet: "", label: "포항 체인지업그라운드 J40" },
    cz: { name: "클린텍(세노봇)", to: [], greet: "", label: "포스코센터 주차장 L4" },
    pudu: { name: "VD로보틱스(PUDU)", to: [], greet: "", label: "PUDU CC1·MT1" },
  },
  siteContacts: {},
  rows: [
    ["포스코E&C", "분당 느티", "1공구 B1F", "pudu", { name: "느티마을4단지(poscoenc)" }],
    ["포스코E&C", "", "단기-#1 (미배치)", "pudu", { name: "1단지 1번" }],
    ["포스코E&C", "", "단기-#2 (아산 탕정)", "pudu", { name: "1단지 2번" }],
    ["포스코E&C", "", "단기-#3 (아산 탕정)", "pudu", { name: "2단지 1번" }],
    ["포스코센터", "로비", "1F 전용", "pudu", { name: "1층" }],
    ["포스코센터", "로비", "B1, 2F", "pudu", { name: "2층" }],
    ["포스코센터", "주차장", "B2F", "cz", { deviceId: 1759813469358414, plate: "L4-05408" }],
    ["포스코센터", "주차장", "B3~6F", "cz", { deviceId: 1775273786969413, plate: "L4-05590" }],
    ["체인지업그라운드 포항", "4F", "건식", "bib", { deviceName: "CG_2" }],
    ["체인지업그라운드 포항", "로비", "습식", "bib", { deviceName: "CG_1" }],
  ],
  sign: "",
  senderIntro: "",
  subjectPrefix: "[포스코와이드] 청소로봇 장애 문의",
  siteSubject: "[스마트FM] 청소로봇 운행 현황",
};

const db = () => getDb();
async function readStore<T>(id: string): Promise<T | null> {
  const row = await db().query.followupStore.findFirst({ where: eq(schema.followupStore.id, id) });
  return (row?.data as T) ?? null;
}
async function writeStore(id: string, data: unknown): Promise<void> {
  await db().insert(schema.followupStore).values({ id, data, updatedAt: nowIso() }).onConflictDoUpdate({ target: schema.followupStore.id, set: { data, updatedAt: nowIso() } });
}
export async function getFollowupSettings(): Promise<FollowupSettings> {
  const s = (await readStore<Partial<FollowupSettings>>("config")) ?? {};
  return { ...DEFAULT_SETTINGS, ...s, times: { ...DEFAULT_SETTINGS.times, ...(s.times ?? {}) }, vendors: { ...DEFAULT_SETTINGS.vendors, ...(s.vendors ?? {}) } as FollowupSettings["vendors"] };
}
export async function getFollowupState(): Promise<FollowupState> {
  return loadState(await readStore<FollowupState>("state"));
}

/** 설정이 발송 가능한 상태인지(받는 사람·인사말·서명) — 빠진 것을 사람이 읽을 문장으로. */
export function settingsProblems(s: FollowupSettings): string[] {
  const p: string[] = [];
  for (const [k, v] of Object.entries(s.vendors)) if (!v.to.length || !v.greet) p.push(`${v.name || k}: 받는 사람·인사말 없음`);
  if (!Object.keys(s.siteContacts).length) p.push("현장 담당자 없음");
  if (!s.sign || !s.senderIntro) p.push("서명·보내는 사람 없음");
  return p;
}

// ------------------------------------------------------------------ 날짜
export const kstNow = (now = new Date()) => new Date(now.getTime() + 9 * 3600_000).toISOString(); // "YYYY-MM-DDTHH:MM…" 한국 벽시계
export const kstToday = (now = new Date()) => kstNow(now).slice(0, 10);

// ------------------------------------------------------------------ 메일 처리
async function lastMessageId(port: MailPort, threadId: string | undefined | null, known?: string): Promise<string | null> {
  if (known) return known;
  if (!threadId) return null;
  const msgs = await port.thread(threadId).catch(() => []);
  return msgs.at(-1)?.messageId ?? null;
}

/** 초안·발송. 결과(카드 표시용)와, 로봇사 메일이면 스레드 정보를 돌려준다. */
async function deliver(port: MailPort | null, mode: FollowupMode, d: { vendor: string; to: string[]; subject: string; body: string; threadId?: string | null; inReplyTo?: string | null }): Promise<MailOutcome & { threadId?: string | null; messageId?: string }> {
  if (!port) return { vendor: d.vendor, sent: false, error: "Gmail 미연결" };
  if (!d.to.length) return { vendor: d.vendor, sent: false, error: "받는 사람 미설정" };
  const subject = d.inReplyTo && !/^Re:/i.test(d.subject) ? `Re: ${d.subject}` : d.subject;
  try {
    if (mode === "send") {
      const r = await port.send({ to: d.to, subject, text: d.body, inReplyTo: d.inReplyTo });
      return { vendor: d.vendor, sent: true, threadId: r.threadId ?? d.threadId ?? null, messageId: r.messageId };
    }
    const r = await port.draft({ to: d.to, subject, text: d.body, inReplyTo: d.inReplyTo });
    return { vendor: d.vendor, sent: false, url: r.url, messageId: r.messageId, threadId: d.threadId ?? null };
  } catch (e) {
    return { vendor: d.vendor, sent: false, error: (e as Error).message.slice(0, 120) };
  }
}

// ------------------------------------------------------------------ Teams
type Poster = (card: unknown) => Promise<void>;
let posterOverride: Poster | null = null;
export function setFollowupPosterForTest(p: Poster | null): void {
  posterOverride = p;
}
async function postTeams(cardJson: unknown, port: MailPort | null, s: FollowupSettings, subject: string): Promise<string> {
  try {
    if (posterOverride) await posterOverride(cardJson);
    else {
      const url = process.env.FOLLOWUP_TEAMS_WEBHOOK;
      if (!url) throw new Error("Teams 웹훅 미설정");
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cardJson), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`Teams HTTP ${res.status}`);
    }
    return "Teams 게시";
  } catch (e) {
    // 대체 보고: 본인 주소로 같은 내용(원 업무 규칙의 유일한 직접 발송 예외)
    if (port && s.alertTo) {
      try {
        await port.send({ to: [s.alertTo], subject: `[로봇 일일 모니터링] ${subject}`, text: `Teams 게시 실패(${(e as Error).message}) — 같은 내용을 메일로 보냅니다.\n\n${cardText(cardJson)}` });
        return `Teams 실패 → 본인 메일 보고(${(e as Error).message})`;
      } catch {
        /* 아래 */
      }
    }
    return `Teams 실패(${(e as Error).message})`;
  }
}
/** 카드의 글자만 줄로(대체 보고 메일용). */
function cardText(c: unknown): string {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (o.type === "TextBlock" && typeof o.text === "string") out.push(o.text);
      else if (o.type === "ColumnSet" && Array.isArray(o.columns)) {
        out.push((o.columns as { items: { text?: string }[] }[]).map((col) => col.items.map((i) => i.text ?? "").join(" / ")).join(" | "));
        return;
      }
      for (const [k, v] of Object.entries(o)) if (k !== "text") walk(v);
    }
  };
  walk(c);
  return out.join("\n");
}

// ------------------------------------------------------------------ Gmail 확인(14·16시)
const VENDOR_DOMAIN = (to: string[]) => to.map((a) => a.split("@")[1]).filter(Boolean);

async function checkVendorMail(port: MailPort, s: FollowupSettings, state: FollowupState): Promise<Record<string, VendorMailStatus>> {
  const out: Record<string, VendorMailStatus> = {};
  for (const [v, info] of Object.entries(s.vendors) as [Source, FollowupSettings["vendors"][Source]][]) {
    if (!openIssues(state, v).length || !info.to.length) continue;
    const th = state.threads[v];
    let msgs: MailMessage[] = th?.thread_id ? await port.thread(th.thread_id, true) : [];
    if (!msgs.length) {
      const who = [...info.to.map((a) => `to:${a}`), ...VENDOR_DOMAIN(info.to).map((d) => `from:${d}`)].join(" OR ");
      const found = await port.search(`subject:(청소로봇 장애 문의) newer_than:14d (${who})`, true);
      const tid = found.at(-1)?.threadId;
      msgs = tid ? found.filter((m) => m.threadId === tid) : [];
    }
    if (!msgs.length) {
      out[v] = { sent: false, replied: false };
      continue;
    }
    const domains = VENDOR_DOMAIN(info.to);
    const lastMine = msgs.filter((m) => m.sentByMe).at(-1);
    const replies = msgs.filter((m) => !m.sentByMe && domains.some((d) => m.from.endsWith(`@${d}`)));
    for (const r of replies) {
      if (!r.messageId) continue;
      await db().insert(schema.followupMessages).values({ id: r.messageId, vendor: v, threadId: r.threadId, fromAddr: r.from, subject: r.subject, at: r.date, text: r.text ?? "" }).onConflictDoNothing();
    }
    const first = msgs[0];
    out[v] = { sent: !!lastMine, replied: !!lastMine && replies.some((r) => r.date > lastMine.date), thread_id: first.threadId ?? undefined, subject: first.subject.replace(/^(Re:\s*)+/i, ""), message_id: msgs.at(-1)?.messageId };
  }
  return out;
}

async function checkSiteMail(port: MailPort, s: FollowupSettings, state: FollowupState, today: string): Promise<Record<string, { sent: boolean }>> {
  const out: Record<string, { sent: boolean }> = {};
  const rep = state.reports[today];
  for (const [site, c] of Object.entries(s.siteContacts)) {
    // 07시에 그 현장 초안·메일을 만들었을 때만 확인(특이사항이 있던 현장)
    if (!rep?.rows.some((r) => r.site === site && r.notes && r.notes.length)) continue;
    const hit = await port.search(`in:sent subject:(청소로봇 운행 현황) ${c.to.map((a) => `to:${a}`).join(" OR ")} newer_than:1d`).catch(() => []);
    out[c.key] = { sent: hit.length > 0 };
  }
  return out;
}

// ------------------------------------------------------------------ 단계 실행
export interface StageResult {
  ok: boolean;
  message: string;
  output: Record<string, unknown>;
}

async function recordRun(id: string, date: string, stage: Stage, mode: FollowupMode, r: StageResult): Promise<void> {
  await db().insert(schema.followupRuns).values({ id, date, stage, mode, ok: r.ok, message: r.message.slice(0, 1000), output: r.output, createdAt: nowIso() }).onConflictDoUpdate({ target: schema.followupRuns.id, set: { mode, ok: r.ok, message: r.message.slice(0, 1000), output: r.output, createdAt: nowIso() } });
}

export async function runFollowupStage(stage: Stage, opts: { today?: string; mode?: FollowupMode; runId?: string; user?: User } = {}): Promise<StageResult> {
  const s = await getFollowupSettings();
  const mode = opts.mode ?? s.mode;
  const today = opts.today ?? kstToday();
  const runId = opts.runId ?? `${today}-${stage}`;
  if (mode === "off") return { ok: false, message: "후속조치가 꺼져 있습니다(설정 mode=off).", output: {} };
  const live = mode === "draft" || mode === "send";
  const state = await getFollowupState();
  const port = live ? mailPort() : null;
  let r: StageResult;
  try {
    if (stage === "morning") {
      const { start, end } = periodDefault(today);
      const data = await collectAll(s, start, end);
      const m = morning(state, s, data, today, start, end);
      const outcomes: MailOutcome[] = [];
      for (const d of m.drafts) {
        if (!live) continue;
        const th = d.kind === "vendor" ? state.threads[d.vendor as Source] : undefined;
        const inReplyTo = d.reply_thread_id && port ? await lastMessageId(port, d.reply_thread_id, th?.message_id) : null;
        const o = await deliver(port, mode, { vendor: d.vendor, to: d.to, subject: d.subject, body: d.body, threadId: d.reply_thread_id, inReplyTo });
        outcomes.push(o);
        if (d.kind === "vendor" && (o.sent || o.url)) {
          for (const id of d.issue_ids) {
            const iss = state.issues.find((i) => i.id === id);
            if (iss) iss.asks = [...(iss.asks ?? []), { date: today, kind: iss.created === today ? "문의" : "재발생 문의", how: mode === "send" ? "send" : "draft" }];
          }
        }
        if (d.kind === "vendor" && (o.sent || o.url) && o.messageId) state.threads[d.vendor as Source] = { thread_id: o.threadId ?? th?.thread_id ?? "", subject: d.subject.replace(/^(Re:\s*)+/i, ""), message_id: o.messageId };
      }
      const cardJson = morningCard(m.report, m.drafts, state, outcomes, s);
      const posted = live ? await postTeams(cardJson, port, s, `${m.report.period} 운행 특이사항`) : "모의(게시 안 함)";
      const faults = m.drafts.filter((d) => d.kind === "vendor").reduce((n, d) => n + d.issue_ids.length, 0);
      r = { ok: true, message: `${m.report.period} 수집 · 로봇사 문의 ${faults}건 · 메일 ${outcomes.filter((o) => o.sent).length}발송/${outcomes.filter((o) => o.url).length}초안/${outcomes.filter((o) => o.error).length}실패 · ${posted}${Object.keys(m.report.errors).length ? ` · 데이터 미확보 ${Object.keys(m.report.errors).join(",")}` : ""}`, output: { markdown: m.markdown, report: m.report, drafts: m.drafts.map(stripBody), outcomes, card: cardJson } };
    } else if (stage === "midday") {
      const mail: Record<string, VendorMailStatus | { sent: boolean }> = live && port ? { ...(await checkVendorMail(port, s, state)), ...(await checkSiteMail(port, s, state, today)) } : {};
      const mid = midday(state, s, mail, today);
      const outcomes: MailOutcome[] = [];
      for (const rm of mid.reminders) {
        if (!live) continue;
        const inReplyTo = port ? await lastMessageId(port, rm.thread_id, (mail[rm.vendor] as VendorMailStatus | undefined)?.message_id) : null;
        const o = await deliver(port, mode, { vendor: rm.vendor, to: rm.to, subject: rm.subject, body: rm.body, threadId: rm.thread_id, inReplyTo });
        outcomes.push(o);
        if ((o.sent || o.url) && o.messageId && state.threads[rm.vendor]) state.threads[rm.vendor]!.message_id = o.messageId;
        if (o.sent || o.url) for (const id of rm.issue_ids) {
          const iss = state.issues.find((i) => i.id === id);
          if (iss) iss.asks = [...(iss.asks ?? []), { date: today, kind: "재문의", how: mode === "send" ? "send" : "draft" }];
        }
      }
      for (const v of mid.vendors.filter((x) => x.replied)) for (const i of openIssues(state, v.vendor)) if (i.status === "회신 받음" && !i.replied_on) i.replied_on = today;
      const overdue = overdueIssues(state, today, s.escalateDays);
      let escalated = "";
      if (live && overdue.length && s.escalateTo.length) {
        const base = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
        const msg = { subject: `[오류 후속조치] 미조치 ${s.escalateDays}일 이상 ${overdue.length}건`, title: `로봇사 미조치 ${s.escalateDays}일 이상 ${overdue.length}건`, lines: overdueLines(overdue, today), url: `${base}/followup`, tone: "attention" as const };
        const res = await Promise.all(s.escalateTo.map((r) => notifyDeliver(r, msg).catch((e) => ({ status: "FAILED", reason: (e as Error).message }))));
        escalated = ` · 미조치 ${overdue.length}건 알림 ${res.filter((x) => x.status !== "FAILED").length}/${res.length}`;
      }
      const cardJson = middayCard(state, s, today, mid, outcomes);
      const posted = live ? await postTeams(cardJson, port, s, "14:00 중간 경과") : "모의(게시 안 함)";
      r = { ok: true, message: `재문의 ${mid.reminders.length}건 · 로봇사 미발송 ${mid.unsent.length}건 · ${posted}${escalated}${live && !port ? " · Gmail 미연결(확인 생략)" : ""}`, output: { mail, mid, outcomes, card: cardJson, overdue: overdue.map((i) => i.id) } };
    } else {
      if (live && port) await checkVendorMail(port, s, state).catch(() => ({})); // 회신 원문 최신화(화면 표시용)
      const replies = await todaysReplies(today);
      const ev = evening(state, s, replies, today);
      if (!ev) r = { ok: false, message: "오늘 07시 리포트가 없어 16시 정리를 하지 않았습니다.", output: {} };
      else {
        const outcomes: MailOutcome[] = [];
        for (const d of ev.sdrafts) if (live) outcomes.push(await deliver(port, mode, { vendor: d.vendor, to: d.to, subject: d.subject, body: d.body }));
        const cardJson = eveningCard(ev.body, ev.sdrafts, outcomes, s);
        const posted = live ? await postTeams(cardJson, port, s, `${ev.report.period} 조치사항`) : "모의(게시 안 함)";
        // 금요일: 주간 정리 카드(별도 게시)
        let weekly: unknown = null;
        let weeklyMsg = "";
        if (s.weekly && weekdayMon0(today) === 4) {
          weekly = weeklyCard(weeklySummary(state, today), s, today);
          weeklyMsg = ` · 주간 정리 ${live ? await postTeams(weekly, port, s, "주간 정리") : "모의"}`;
        }
        r = { ok: true, message: `회신 반영 ${ev.done.length}건 · 미처리 ${openIssues(state).filter((i) => i.status !== "조치완료").length}건 · 현장 메일 ${ev.sdrafts.length}건 · ${posted}${weeklyMsg}`, output: { done: ev.done, sdrafts: ev.sdrafts.map(stripBody), outcomes, card: cardJson, weekly } };
      }
    }
  } catch (e) {
    r = { ok: false, message: `실패: ${(e as Error).message}`.slice(0, 500), output: {} };
  }
  // 모의(shadow)는 상태를 저장하지 않는다 — 클라우드 예약 작업이 원본인 기간
  if (live && r.ok) await writeStore("state", state);
  await recordRun(runId, today, stage, mode, r);
  if (opts.user) await audit(opts.user, { siteId: null, robotId: null, action: `FOLLOWUP:RUN_${stage.toUpperCase()}`, params: { mode, today }, result: r.ok ? "OK" : "ERROR", detail: r.message.slice(0, 500), vendorTraceId: null });
  return r;
}
const stripBody = (d: Draft) => ({ ...d, body: d.body }); // 본문은 화면 미리보기에 쓴다(DB 에만 — 공개 로그에 출력하지 않음)

/** 워커: 1분마다. 월~금 정해진 시각이 지났고 오늘 그 단계가 아직이면 실행(3시간 지나면 건너뜀). */
export async function followupTick(now = new Date()): Promise<StageResult | null> {
  const s = await getFollowupSettings();
  if (s.mode === "off") return null;
  const wall = kstNow(now);
  const today = wall.slice(0, 10);
  if (weekdayMon0(today) > 4) return null;
  const hm = wall.slice(11, 16);
  for (const stage of ["morning", "midday", "evening"] as Stage[]) {
    const at = s.times[stage];
    const late = minutes(hm) - minutes(at);
    if (late < 0 || late > 180) continue;
    const done = await db().query.followupRuns.findFirst({ where: eq(schema.followupRuns.id, `${today}-${stage}`) });
    if (done) continue;
    return runFollowupStage(stage, { today });
  }
  return null;
}
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

// ------------------------------------------------------------------ 회신 입력(화면) · 화면 데이터
async function todaysReplies(today: string): Promise<Record<string, Reply>> {
  const rows = await db().select().from(schema.followupReplies).where(eq(schema.followupReplies.date, today)).orderBy(schema.followupReplies.createdAt);
  const out: Record<string, Reply> = {};
  for (const r of rows) out[r.issueId] = { ...(out[r.issueId] ?? {}), ...Object.fromEntries(Object.entries({ status: r.status, cause: r.cause, action: r.action, eta: r.eta, reply_at: r.replyAt }).filter(([, v]) => v)) };
  return out;
}

const assertHq = (u: User) => {
  if (u.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 할 수 있습니다.");
};
export const REPLY_STATUSES = ["조치완료", "조치예정", "원인확인중"] as const;

export async function saveFollowupReply(user: User, input: { issueId: string; status: string; cause?: string; action?: string; eta?: string; replyAt?: string; source?: string }, today = kstToday()): Promise<void> {
  assertHq(user);
  const state = await getFollowupState();
  if (!state.issues.some((i) => i.id === input.issueId)) throw new NotFoundError("관리번호를 찾을 수 없습니다.");
  if (!(REPLY_STATUSES as readonly string[]).includes(input.status)) throw new ValidationError("상태는 조치완료·조치예정·원인확인중 중 하나입니다.");
  const eta = (input.eta ?? "").trim();
  if (eta && !/^\d{2}\/\d{2}$/.test(eta)) throw new ValidationError("완료(예정)일은 MM/DD 형식입니다.");
  const clip = (x?: string) => (x ?? "").trim().slice(0, 300) || null;
  await db().insert(schema.followupReplies).values({ id: newId("fur"), issueId: input.issueId, date: today, status: input.status, cause: clip(input.cause), action: clip(input.action), eta: eta || null, replyAt: clip(input.replyAt) ?? `${today.slice(5, 7)}/${today.slice(8, 10)} (화면 입력)`, source: input.source ?? "screen", userId: user.id, createdAt: nowIso() });
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:REPLY", params: { issueId: input.issueId, status: input.status }, result: "OK", detail: null, vendorTraceId: null });
}

/** "운영상 문제야, 문의 불필요" → 종결(사유 기록). */
export async function closeFollowupIssue(user: User, issueId: string, reason: string, today = kstToday()): Promise<void> {
  assertHq(user);
  if (!reason.trim()) throw new ValidationError("종결 사유를 적어 주세요.");
  const state = await getFollowupState();
  const i = state.issues.find((x) => x.id === issueId);
  if (!i) throw new NotFoundError("관리번호를 찾을 수 없습니다.");
  i.status = "종결";
  i.closed_on = today;
  i.action = `${i.action ? `${i.action} / ` : ""}종결 사유: ${reason.trim().slice(0, 200)}`;
  await writeStore("state", state);
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:CLOSE", params: { issueId }, result: "OK", detail: reason.slice(0, 200), vendorTraceId: null });
}

export async function setFollowupMode(user: User, mode: FollowupMode): Promise<void> {
  assertHq(user);
  if (!["off", "shadow", "draft", "send"].includes(mode)) throw new ValidationError("모드 값이 올바르지 않습니다.");
  const s = await getFollowupSettings();
  if ((mode === "draft" || mode === "send") && settingsProblems(s).length) throw new ValidationError(`설정이 덜 됐습니다: ${settingsProblems(s).join(", ")}`);
  const cur = (await readStore<Partial<FollowupSettings>>("config")) ?? {};
  await writeStore("config", { ...cur, mode });
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:MODE", params: { from: s.mode, to: mode }, result: "OK", detail: null, vendorTraceId: null });
}

/** 운영 이관: 설정(연락처 등)·상태(state.json)를 통째로 넣는다(운영 스크립트 — 사람 아님). */
export async function importFollowup(kind: "config" | "state", data: unknown): Promise<string> {
  if (kind === "state") {
    const s = loadState(data as FollowupState);
    if (!Array.isArray(s.issues)) throw new ValidationError("state 형식 오류");
    await writeStore("state", s);
    return `이슈 ${s.issues.length}건(미처리 ${openIssues(s).length}건)`;
  }
  const cur = (await readStore<Partial<FollowupSettings>>("config")) ?? {};
  const next = { ...cur, ...(data as object) };
  await writeStore("config", next);
  return `설정 항목 ${Object.keys(data as object).join(",")}`;
}

export async function getFollowupView(user: User, today = kstToday()) {
  assertHq(user);
  const [settings, state, runs, replies, messages] = await Promise.all([
    getFollowupSettings(),
    getFollowupState(),
    db().select().from(schema.followupRuns).orderBy(desc(schema.followupRuns.createdAt)).limit(30),
    db().select().from(schema.followupReplies).where(eq(schema.followupReplies.date, today)).orderBy(desc(schema.followupReplies.createdAt)),
    db().select().from(schema.followupMessages).orderBy(desc(schema.followupMessages.at)).limit(30),
  ]);
  return {
    today,
    mode: settings.mode,
    times: settings.times,
    problems: settingsProblems(settings),
    gmail: !!mailPort(),
    teams: !!process.env.FOLLOWUP_TEAMS_WEBHOOK,
    accounts: { bib: !!(process.env.FOLLOWUP_BIB_USER && process.env.FOLLOWUP_BIB_PW_ENC), cz: !!(process.env.FOLLOWUP_CZ_USER && process.env.FOLLOWUP_CZ_PW) },
    open: openIssues(state).sort((a, b) => a.id.localeCompare(b.id)).map((i) => ({ ...i, ask: askSummary(i), age: issueAge(i, today), overdue: i.status !== "조치완료" && issueAge(i, today) >= settings.escalateDays })),
    escalateDays: settings.escalateDays,
    recentClosed: state.issues.filter((i) => i.status === "종결").sort((a, b) => (b.closed_on ?? "").localeCompare(a.closed_on ?? "")).slice(0, 10),
    runs: runs.map((r) => ({ id: r.id, date: r.date, stage: r.stage, mode: r.mode, ok: r.ok, message: r.message, createdAt: r.createdAt, markdown: (r.output as { markdown?: string } | null)?.markdown ?? null, drafts: ((r.output as { drafts?: Draft[]; sdrafts?: Draft[] } | null)?.drafts ?? (r.output as { sdrafts?: Draft[] } | null)?.sdrafts ?? []).map((d) => ({ kind: d.kind, vendor: d.vendor_name, subject: d.subject, body: d.body })) })),
    replies,
    messages: messages.map((m) => ({ vendor: m.vendor, from: m.fromAddr, subject: m.subject, at: m.at, text: m.text.slice(0, 3000) })),
  };
}

export async function lastFollowupRun(stage: Stage, date: string) {
  return db().query.followupRuns.findFirst({ where: and(eq(schema.followupRuns.date, date), eq(schema.followupRuns.stage, stage)) });
}

export interface FollowupSettingsInput {
  vendors: Record<string, { to: string; greet: string }>;
  sites: { name: string; key: string; to: string; greet: string }[];
  sign: string;
  senderIntro: string;
  alertTo: string;
  times: Record<Stage, string>;
  escalateDays?: number;
  /** 한 줄에 하나: 회사 메일 주소(Teams 개인 알림) 또는 「메일:주소」 */
  escalateTo?: string;
  weekly?: boolean;
}
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const splitMails = (s: string) => s.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

/** 화면 「연락처·보내는 사람」 저장(본사 관리자). 저장소가 아니라 운영 DB 에만 남는다. */
export async function saveFollowupSettings(user: User, input: FollowupSettingsInput): Promise<void> {
  assertHq(user);
  const cur = await getFollowupSettings();
  const vendors = { ...cur.vendors };
  for (const [k, v] of Object.entries(input.vendors)) {
    if (!(k in vendors)) continue;
    const to = splitMails(v.to);
    const bad = to.filter((a) => !EMAIL_RE.test(a));
    if (bad.length) throw new ValidationError(`${vendors[k as Source].name} 메일 주소 형식 오류: ${bad.join(", ")}`);
    vendors[k as Source] = { ...vendors[k as Source], to, greet: v.greet.trim().slice(0, 40) };
  }
  const siteContacts: FollowupSettings["siteContacts"] = {};
  for (const s of input.sites) {
    const name = s.name.trim();
    if (!name) continue;
    if (!cur.rows.some((r) => r[0] === name)) throw new ValidationError(`현장 「${name}」 이 로봇 표에 없습니다(표의 현장 이름과 같게).`);
    const to = splitMails(s.to);
    const bad = to.filter((a) => !EMAIL_RE.test(a));
    if (!to.length || bad.length) throw new ValidationError(`${name} 담당자 메일 주소를 확인해 주세요.`);
    siteContacts[name] = { key: (s.key.trim() || `site_${Object.keys(siteContacts).length + 1}`).replace(/[^a-z0-9_]/gi, "_"), name, to, greet: s.greet.trim().slice(0, 40) };
  }
  const alertTo = input.alertTo.trim();
  if (alertTo && !EMAIL_RE.test(alertTo)) throw new ValidationError("대체 보고 주소 형식 오류");
  for (const [k, v] of Object.entries(input.times)) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new ValidationError(`${k} 시각은 HH:MM`);
  const stored = (await readStore<Partial<FollowupSettings>>("config")) ?? {};
  const escalateTo: FollowupSettings["escalateTo"] = [];
  for (const line of (input.escalateTo ?? "").split(/\n+/).map((x) => x.trim()).filter(Boolean)) {
    const mail = /^메일\s*:\s*(.+)$/.exec(line);
    const address = (mail ? mail[1] : line).trim();
    if (!EMAIL_RE.test(address)) throw new ValidationError(`미조치 알림 받는 사람 형식 오류: ${line}`);
    escalateTo.push({ channel: mail ? "EMAIL" : "TEAMS", address });
  }
  const escalateDays = Math.round(Number(input.escalateDays ?? cur.escalateDays));
  if (!(escalateDays >= 1 && escalateDays <= 30)) throw new ValidationError("미조치 알림 기준일은 1~30일");
  await writeStore("config", { ...stored, vendors, siteContacts, sign: input.sign.trim().slice(0, 100), senderIntro: input.senderIntro.trim().slice(0, 60), alertTo, times: input.times, escalateDays, escalateTo, weekly: input.weekly ?? cur.weekly });
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:SETTINGS", params: { vendors: Object.keys(vendors), sites: Object.keys(siteContacts) }, result: "OK", detail: null, vendorTraceId: null });
}

/** 화면 표시용 설정(메일 주소 포함 — 본사 관리자 화면에만). */
export async function getFollowupSettingsView(user: User) {
  assertHq(user);
  const s = await getFollowupSettings();
  return { vendors: Object.entries(s.vendors).map(([k, v]) => ({ key: k, name: v.name, to: v.to.join(", "), greet: v.greet, label: v.label })), sites: Object.values(s.siteContacts).map((c) => ({ name: c.name, key: c.key, to: c.to.join(", "), greet: c.greet })), siteNames: [...new Set(s.rows.map((r) => r[0]))], sign: s.sign, senderIntro: s.senderIntro, alertTo: s.alertTo, times: s.times, escalateDays: s.escalateDays, escalateTo: s.escalateTo.map((r) => (r.channel === "EMAIL" ? `메일:${r.address}` : r.address)).join("\n"), weekly: s.weekly };
}
