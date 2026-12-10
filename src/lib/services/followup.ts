import { and, desc, eq } from "drizzle-orm";
import type { User } from "@/lib/domain/types";
import { getDb, schema } from "@/lib/db/client";
import { collectAll } from "@/lib/followup/collect";
import { card, DEFAULT_TEMPLATES, evening, eveningCard, loadState, tb, TEMPLATE_VARS, type RowOpts, type RowSpec, midday, middayCard, morning, morningCard, openIssues, overdueIssues, overdueLines, weeklyCard, weeklySummary, askSummary, issueAge, type Draft, type FollowupConfig, type FollowupState, type MailOutcome, type Reply, type Source, type VendorMailStatus } from "@/lib/followup/engine";
import { getSecret as getSecretValue } from "@/lib/followup/secrets";
import { getMailPort, type MailMessage, type MailPort } from "@/lib/followup/mail";
import { addDays, DEFAULT_JUDGE, periodDefault, weekdayMon0 } from "@/lib/followup/rules";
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
  /** 금요일 16시 주간 정리 카드(옛 값 — weeklyDay 가 있으면 그걸 씀) */
  weekly: boolean;
  /** 단계별 모드(없으면 mode) */
  stageModes?: Partial<Record<Stage, FollowupMode>>;
  /** 실행 요일(0=월 … 6=일). 기본 월~금 */
  days?: number[];
  /** 단계 끄기(false 면 그 단계 실행 안 함) */
  stageEnabled?: Partial<Record<Stage, boolean>>;
  /** 쉬는 날(YYYY-MM-DD) — 그날은 실행 안 하고 다음 실행일에 묶어서 보고 */
  holidays?: string[];
  /** 미조치 알림 단계(있으면 escalateDays/To 대신). 예: [{days:3,to:[담당자]},{days:7,to:[상급자]}] */
  escalateLevels?: { days: number; to: { channel: "TEAMS" | "EMAIL"; address: string }[] }[];
  /** 주간 정리 요일(0=월…6=일, 그 요일 16시). null 이면 끔 */
  weeklyDay?: number | null;
  /** 월간 정리(매월 첫 실행일 16시, 지난달) */
  monthly?: boolean;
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
/** 설정에서 파생: 실행 요일·쉬는 날·단계 모드·미조치 단계·주간 요일. */
export const runDays = (s: FollowupSettings) => s.days ?? [0, 1, 2, 3, 4];
export const isRunDay = (s: FollowupSettings, d: string) => runDays(s).includes(weekdayMon0(d)) && !(s.holidays ?? []).includes(d);
export const stageMode = (s: FollowupSettings, st: Stage): FollowupMode => (s.mode === "off" ? "off" : (s.stageModes?.[st] ?? s.mode));
export const escalateLevels = (s: FollowupSettings) => s.escalateLevels ?? (s.escalateTo.length ? [{ days: s.escalateDays, to: s.escalateTo }] : []);
export const weeklyDayOf = (s: FollowupSettings) => (s.weeklyDay !== undefined ? s.weeklyDay : s.weekly ? 4 : null);
/** 보고 기간: 직전 실행일(쉬는 날·실행 안 하는 요일 건너뜀)부터 어제까지 — 월요일은 금~일, 공휴일 다음 날은 그 앞 실행일부터. */
export function periodFor(s: FollowupSettings, today: string): { start: string; end: string } {
  const end = addDays(today, -1);
  let prev = end;
  for (let i = 0; i < 14 && !isRunDay(s, prev); i++) prev = addDays(prev, -1);
  if (!isRunDay(s, prev)) return periodDefault(today);
  return { start: prev, end };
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
async function deliver(port: MailPort | null, mode: FollowupMode, d: { vendor: string; to: string[]; cc?: string[]; subject: string; body: string; threadId?: string | null; inReplyTo?: string | null }): Promise<MailOutcome & { threadId?: string | null; messageId?: string }> {
  if (!port) return { vendor: d.vendor, sent: false, error: "Gmail 미연결" };
  if (!d.to.length) return { vendor: d.vendor, sent: false, error: "받는 사람 미설정" };
  const subject = d.inReplyTo && !/^Re:/i.test(d.subject) ? `Re: ${d.subject}` : d.subject;
  try {
    if (mode === "send") {
      const r = await port.send({ to: d.to, cc: d.cc, subject, text: d.body, inReplyTo: d.inReplyTo });
      return { vendor: d.vendor, sent: true, threadId: r.threadId ?? d.threadId ?? null, messageId: r.messageId };
    }
    const r = await port.draft({ to: d.to, cc: d.cc, subject, text: d.body, inReplyTo: d.inReplyTo });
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
async function postTeams(cardJson: unknown, port: MailPort | null, s: FollowupSettings, subject: string, channel: "morning" | "midday" | "evening" | "summary" | null = null): Promise<string> {
  try {
    if (posterOverride) await posterOverride(cardJson);
    else {
      const { getSecret } = await import("@/lib/followup/secrets");
      const byStage = channel ? await getSecret(({ morning: "teamsWebhookMorning", midday: "teamsWebhookMidday", evening: "teamsWebhookEvening", summary: "teamsWebhookSummary" } as const)[channel]) : null;
      const url = byStage || (await getSecret("teamsWebhook"));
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
      const who = [...info.to.map((a) => `to:${a}`), ...[...VENDOR_DOMAIN(info.to), ...(info.replyDomains ?? [])].map((d) => `from:${d}`)].join(" OR ");
      const found = await port.search(`subject:(청소로봇 장애 문의) newer_than:14d (${who})`, true);
      const tid = found.at(-1)?.threadId;
      msgs = tid ? found.filter((m) => m.threadId === tid) : [];
    }
    if (!msgs.length) {
      out[v] = { sent: false, replied: false };
      continue;
    }
    const domains = [...VENDOR_DOMAIN(info.to), ...(info.replyDomains ?? [])];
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

export async function runFollowupStage(stage: Stage, opts: { today?: string; mode?: FollowupMode; runId?: string; user?: User; testTo?: string } = {}): Promise<StageResult> {
  const s0 = await getFollowupSettings();
  // 시험 발송: 모든 메일을 본인 주소로만(참조 없음), Teams 는 본인 개인 알림, 상태 저장 안 함
  const s: FollowupSettings = opts.testTo
    ? { ...s0, alertTo: opts.testTo, vendors: Object.fromEntries(Object.entries(s0.vendors).map(([k, v]) => [k, { ...v, to: [opts.testTo!], cc: [] }])) as unknown as FollowupSettings["vendors"], siteContacts: Object.fromEntries(Object.entries(s0.siteContacts).map(([k, v]) => [k, { ...v, to: [opts.testTo!], cc: [] }])), escalateLevels: escalateLevels(s0).map((l) => ({ ...l, to: [{ channel: "EMAIL" as const, address: opts.testTo! }] })) }
    : s0;
  const mode = opts.testTo ? "send" : (opts.mode ?? stageMode(s, stage));
  const today = opts.today ?? kstToday();
  const runId = opts.runId ?? `${today}-${stage}`;
  if (mode === "off") return { ok: false, message: "후속조치가 꺼져 있습니다(설정 mode=off).", output: {} };
  const live = mode === "draft" || mode === "send";
  const state = await getFollowupState();
  const port = live ? await getMailPort() : null;
  const post = async (cardJson: unknown, subject: string, ch: "morning" | "midday" | "evening" | "summary") => (opts.testTo ? await testPost(cardJson, opts.testTo, subject) : await postTeams(cardJson, port, s, subject, ch));
  let r: StageResult;
  try {
    if (stage === "morning") {
      const { start, end } = periodFor(s, today);
      const data = await collectAll(s, start, end);
      const m = morning(state, s, data, today, start, end);
      const outcomes: MailOutcome[] = [];
      for (const d of m.drafts) {
        if (!live) continue;
        const th = d.kind === "vendor" ? state.threads[d.vendor as Source] : undefined;
        const inReplyTo = d.reply_thread_id && port ? await lastMessageId(port, d.reply_thread_id, th?.message_id) : null;
        const o = await deliver(port, mode, { vendor: d.vendor, to: d.to, cc: d.cc, subject: d.subject, body: d.body, threadId: d.reply_thread_id, inReplyTo });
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
      const posted = live ? await post(cardJson, `${m.report.period} 운행 특이사항`, "morning") : "모의(게시 안 함)";
      const faults = m.drafts.filter((d) => d.kind === "vendor").reduce((n, d) => n + d.issue_ids.length, 0);
      r = { ok: true, message: `${m.report.period} 수집 · 로봇사 문의 ${faults}건 · 메일 ${outcomes.filter((o) => o.sent).length}발송/${outcomes.filter((o) => o.url).length}초안/${outcomes.filter((o) => o.error).length}실패 · ${posted}${Object.keys(m.report.errors).length ? ` · 데이터 미확보 ${Object.keys(m.report.errors).join(",")}` : ""}`, output: { markdown: m.markdown, report: m.report, drafts: m.drafts.map(stripBody), outcomes, card: cardJson } };
    } else if (stage === "midday") {
      const mail: Record<string, VendorMailStatus | { sent: boolean }> = live && port ? { ...(await checkVendorMail(port, s, state)), ...(await checkSiteMail(port, s, state, today)) } : {};
      const mid = midday(state, s, mail, today);
      const outcomes: MailOutcome[] = [];
      for (const rm of mid.reminders) {
        if (!live) continue;
        const inReplyTo = port ? await lastMessageId(port, rm.thread_id, (mail[rm.vendor] as VendorMailStatus | undefined)?.message_id) : null;
        const o = await deliver(port, mode, { vendor: rm.vendor, to: rm.to, cc: rm.cc, subject: rm.subject, body: rm.body, threadId: rm.thread_id, inReplyTo });
        outcomes.push(o);
        if ((o.sent || o.url) && o.messageId && state.threads[rm.vendor]) state.threads[rm.vendor]!.message_id = o.messageId;
        if (o.sent || o.url) for (const id of rm.issue_ids) {
          const iss = state.issues.find((i) => i.id === id);
          if (iss) iss.asks = [...(iss.asks ?? []), { date: today, kind: "재문의", how: mode === "send" ? "send" : "draft" }];
        }
      }
      for (const v of mid.vendors.filter((x) => x.replied)) for (const i of openIssues(state, v.vendor)) if (i.status === "회신 받음" && !i.replied_on) i.replied_on = today;
      // 미조치 알림: 단계마다(예: 3일 담당자, 7일 상급자) 그 기준일 이상인 건을 묶어서
      const levels = escalateLevels(s);
      const overdue = overdueIssues(state, today, levels.length ? Math.min(...levels.map((l) => l.days)) : s.escalateDays);
      let escalated = "";
      if (live) {
        const base = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
        for (const lv of levels) {
          const list = overdueIssues(state, today, lv.days);
          if (!list.length || !lv.to.length) continue;
          const msg = { subject: `[오류 후속조치] 미조치 ${lv.days}일 이상 ${list.length}건`, title: `로봇사 미조치 ${lv.days}일 이상 ${list.length}건`, lines: overdueLines(list, today), url: `${base}/followup`, tone: "attention" as const };
          const res = await Promise.all(lv.to.map((r) => notifyDeliver(r, msg).catch((e) => ({ status: "FAILED", reason: (e as Error).message }))));
          escalated += ` · 미조치 ${lv.days}일+ ${list.length}건 알림 ${res.filter((x) => x.status !== "FAILED").length}/${res.length}`;
        }
      }
      const cardJson = middayCard(state, s, today, mid, outcomes);
      const posted = live ? await post(cardJson, "14:00 중간 경과", "midday") : "모의(게시 안 함)";
      r = { ok: true, message: `재문의 ${mid.reminders.length}건 · 로봇사 미발송 ${mid.unsent.length}건 · ${posted}${escalated}${live && !port ? " · Gmail 미연결(확인 생략)" : ""}`, output: { mail, mid, outcomes, card: cardJson, overdue: overdue.map((i) => i.id) } };
    } else {
      if (live && port) await checkVendorMail(port, s, state).catch(() => ({})); // 회신 원문 최신화(화면 표시용)
      const replies = await todaysReplies(today);
      const ev = evening(state, s, replies, today);
      if (!ev) r = { ok: false, message: "오늘 07시 리포트가 없어 16시 정리를 하지 않았습니다.", output: {} };
      else {
        const outcomes: MailOutcome[] = [];
        for (const d of ev.sdrafts) if (live) outcomes.push(await deliver(port, mode, { vendor: d.vendor, to: d.to, cc: d.cc, subject: d.subject, body: d.body }));
        const cardJson = eveningCard(ev.body, ev.sdrafts, outcomes, s);
        const posted = live ? await post(cardJson, `${ev.report.period} 조치사항`, "evening") : "모의(게시 안 함)";
        // 주간 정리(설정 요일) · 월간 정리(매월 첫 실행일 — 지난달)
        let weekly: unknown = null;
        let weeklyMsg = "";
        if (weeklyDayOf(s) === weekdayMon0(today)) {
          weekly = weeklyCard(weeklySummary(state, today), s, today);
          weeklyMsg = ` · 주간 정리 ${live ? await post(weekly, "주간 정리", "summary") : "모의"}`;
        }
        if (s.monthly && isFirstRunDayOfMonth(s, today)) {
          const prevEnd = addDays(today.slice(0, 8) + "01", -1);
          const monthly = weeklyCard(weeklySummary(state, prevEnd, prevEnd.slice(0, 8) + "01", "월간"), s, today);
          weeklyMsg += ` · 월간 정리 ${live ? await post(monthly, "월간 정리", "summary") : "모의"}`;
        }
        r = { ok: true, message: `회신 반영 ${ev.done.length}건 · 미처리 ${openIssues(state).filter((i) => i.status !== "조치완료").length}건 · 현장 메일 ${ev.sdrafts.length}건 · ${posted}${weeklyMsg}`, output: { done: ev.done, sdrafts: ev.sdrafts.map(stripBody), outcomes, card: cardJson, weekly } };
      }
    }
  } catch (e) {
    r = { ok: false, message: `실패: ${(e as Error).message}`.slice(0, 500), output: {} };
  }
  // 모의(shadow)·시험 발송은 상태를 저장하지 않는다
  if (live && r.ok && !opts.testTo) await writeStore("state", state);
  await recordRun(runId, today, stage, mode, r);
  if (opts.user) await audit(opts.user, { siteId: null, robotId: null, action: `FOLLOWUP:RUN_${stage.toUpperCase()}`, params: { mode, today }, result: r.ok ? "OK" : "ERROR", detail: r.message.slice(0, 500), vendorTraceId: null });
  return r;
}
const stripBody = (d: Draft) => ({ ...d, body: d.body }); // 본문은 화면 미리보기에 쓴다(DB 에만 — 공개 로그에 출력하지 않음)

/** 워커: 1분마다. 월~금 정해진 시각이 지났고 오늘 그 단계가 아직이면 실행(3시간 지나면 건너뜀). */
/**
 * 지난 기간 문의(수동): 정기 07시가 놓친 기간(예: 로봇 이름 변경으로 「운행 기록 없음」이던 날)의 고장을
 * 한 로봇사·지정 로봇만 다시 판정해 이슈 등록 + 로봇사 문의 메일(기본 초안). Teams 게시·현장 메일·다른 업체 상태는 건드리지 않는다.
 * robots 는 설정 줄의 로봇 표기(3번째 칸) 또는 식별자 이름(deviceName·plate·name) 중 하나와 같으면 대상.
 */
export async function followupAskPast(opts: { source: Source; start: string; end: string; robots?: string[]; mode?: "draft" | "send"; today?: string }): Promise<{ message: string; issues: { id: string; title: string; recur: boolean }[] }> {
  const s = await getFollowupSettings();
  const today = opts.today ?? kstToday();
  if (!(opts.start <= opts.end && opts.end < today)) throw new ValidationError("기간은 어제 이전이어야 합니다");
  const want = new Set(opts.robots ?? []);
  const rows = s.rows.filter((r) => r[3] === opts.source && (!want.size || want.has(r[2]) || Object.values(r[4]).some((v) => want.has(String(v)))));
  if (!rows.length) throw new ValidationError("대상 로봇이 설정에 없습니다");
  const vendor = s.vendors[opts.source];
  if (!vendor || vendor.enabled === false) throw new ValidationError("로봇사 설정이 없습니다");
  const cfg: FollowupSettings = { ...s, rows, vendors: { [opts.source]: vendor } as FollowupSettings["vendors"], siteContacts: {} };
  const data = await collectAll(cfg, opts.start, opts.end);
  if (data.errors[opts.source]) throw new ValidationError(`데이터 미확보: ${data.errors[opts.source]}`);
  const state = await getFollowupState();
  const work = structuredClone(state);
  const m = morning(work, cfg, data, today, opts.start, opts.end);
  const d = m.drafts.find((x) => x.kind === "vendor" && x.vendor === opts.source);
  if (!d) return { message: "고장 판정 없음 — 문의할 건이 없습니다", issues: [] };
  // 판정 결과 중 이번 업체 이슈만 실제 상태에 반영(번호표·신규 이슈·재발생 기록). 보고서·종결 처리 등 나머지는 버린다.
  state.seq = work.seq;
  for (const id of d.issue_ids) {
    const w = work.issues.find((i) => i.id === id)!;
    const cur = state.issues.find((i) => i.id === id);
    if (cur) Object.assign(cur, { dates: w.dates, count: w.count, recurred: w.recurred, status: w.status });
    else state.issues.push(w);
  }
  const mode = opts.mode ?? "draft";
  const port = await getMailPort();
  const th = state.threads[opts.source];
  const inReplyTo = d.reply_thread_id && port ? await lastMessageId(port, d.reply_thread_id, th?.message_id) : null;
  const o = await deliver(port, mode, { vendor: d.vendor, to: d.to, cc: d.cc, subject: d.subject, body: d.body, threadId: d.reply_thread_id, inReplyTo });
  if (o.error) throw new ValidationError(`메일 ${mode === "send" ? "발송" : "초안"} 실패: ${o.error}`);
  for (const id of d.issue_ids) {
    const iss = state.issues.find((i) => i.id === id);
    if (iss) iss.asks = [...(iss.asks ?? []), { date: today, kind: iss.created === today ? "문의" : "재발생 문의", how: mode }];
  }
  if (o.messageId) state.threads[opts.source] = { thread_id: o.threadId ?? th?.thread_id ?? "", subject: d.subject.replace(/^(Re:\s*)+/i, ""), message_id: o.messageId };
  await writeStore("state", state);
  const issues = d.issue_ids.map((id) => {
    const i = state.issues.find((x) => x.id === id)!;
    return { id, title: i.title, recur: i.created !== today };
  });
  return { message: `${m.report.period} ${vendor.name} 문의 ${issues.length}건 · ${mode === "send" ? "발송" : "초안"} 완료`, issues };
}

export async function followupTick(now = new Date()): Promise<StageResult | null> {
  const s = await getFollowupSettings();
  if (s.mode === "off") return null;
  const wall = kstNow(now);
  const today = wall.slice(0, 10);
  if (!isRunDay(s, today)) return null;
  const hm = wall.slice(11, 16);
  for (const stage of ["morning", "midday", "evening"] as Stage[]) {
    if (s.stageEnabled?.[stage] === false || stageMode(s, stage) === "off") continue;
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
/** 이번 달에서 오늘이 첫 실행일인지(그 전 실행일이 지난달). */
function isFirstRunDayOfMonth(s: FollowupSettings, today: string): boolean {
  for (let d = addDays(today, -1); d.slice(0, 7) === today.slice(0, 7); d = addDays(d, -1)) if (isRunDay(s, d)) return false;
  return true;
}
/** 시험 발송용 Teams: 본인 개인 알림(카드 글자만). */
async function testPost(cardJson: unknown, to: string, subject: string): Promise<string> {
  const r = await notifyDeliver({ channel: "EMAIL", address: to }, { subject: `[시험] ${subject}`, title: `[시험] ${subject} — Teams 카드 내용`, lines: cardText(cardJson).split("\n").slice(0, 60), url: `${(process.env.APP_BASE_URL || "").replace(/\/$/, "")}/followup` }).catch((e) => ({ status: "FAILED", reason: (e as Error).message }));
  return `Teams 카드 → 본인 메일(${r.status})`;
}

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
    gmail: !!(await getMailPort()),
    teams: !!(await getSecretValue("teamsWebhook")),
    accounts: { bib: !!(await getSecretValue("bibUser")) && !!(await getSecretValue("bibPassword")), cz: !!(await getSecretValue("czUser")) && !!(await getSecretValue("czPassword")) },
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


const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const splitMails = (s: string | string[]) => (Array.isArray(s) ? s : s.split(/[,;\s]+/)).map((x) => x.trim()).filter(Boolean);
const mails = (s: string | string[], what: string) => {
  const list = splitMails(s);
  const bad = list.filter((a) => !EMAIL_RE.test(a));
  if (bad.length) throw new ValidationError(`${what} 메일 주소 형식 오류: ${bad.join(", ")}`);
  return list;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MODES: FollowupMode[] = ["off", "shadow", "draft", "send"];
const STAGES: Stage[] = ["morning", "midday", "evening"];
const clip = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);

/** 설정 탭 섹션(docs/28). */
export type SettingsSection = "ops" | "rows" | "vendors" | "sites" | "judge" | "mail" | "alerts";

/**
 * 설정 탭 한 섹션 저장(본사 관리자). 검증 뒤 config 의 해당 키만 바꾼다(다른 섹션에 영향 없음). 감사 기록에 섹션 이름만.
 */
export async function saveFollowupSection(user: User, section: SettingsSection, input: Record<string, unknown>): Promise<string> {
  assertHq(user);
  const cur = await getFollowupSettings();
  const patch: Partial<FollowupSettings> = {};
  if (section === "ops") {
    const mode = input.mode as FollowupMode;
    if (!MODES.includes(mode)) throw new ValidationError("실행 모드 값 오류");
    const stageModes: Partial<Record<Stage, FollowupMode>> = {};
    for (const st of STAGES) {
      const m = (input.stageModes as Record<string, string> | undefined)?.[st];
      if (m && m !== "same") {
        if (!MODES.includes(m as FollowupMode)) throw new ValidationError("단계 모드 값 오류");
        stageModes[st] = m as FollowupMode;
      }
    }
    const days = ((input.days as number[]) ?? []).map(Number).filter((d) => d >= 0 && d <= 6);
    if (!days.length) throw new ValidationError("실행 요일을 하나 이상 고르세요.");
    const times = input.times as Record<Stage, string>;
    for (const st of STAGES) if (!HM_RE.test(times?.[st] ?? "")) throw new ValidationError("시각은 HH:MM");
    const holidays = [...new Set(String(input.holidays ?? "").split(/[\s,]+/).filter(Boolean))].sort();
    const badH = holidays.filter((d) => !DATE_RE.test(d) || Number.isNaN(new Date(d).getTime()));
    if (badH.length) throw new ValidationError(`쉬는 날 형식 오류(YYYY-MM-DD): ${badH.join(", ")}`);
    const stageEnabled = Object.fromEntries(STAGES.map((st) => [st, (input.stageEnabled as Record<string, boolean>)?.[st] !== false]));
    const merged = { ...cur, mode, stageModes };
    if (STAGES.some((st) => ["draft", "send"].includes(stageMode(merged, st))) && settingsProblems(cur).length) throw new ValidationError(`초안·자동 발송 전에 채울 것: ${settingsProblems(cur).join(", ")}`);
    Object.assign(patch, { mode, stageModes, days: [...new Set(days)].sort(), times, holidays, stageEnabled });
  } else if (section === "rows") {
    const rows = (input.rows as RowSpec[]) ?? [];
    if (!rows.length) throw new ValidationError("로봇 표가 비어 있습니다.");
    const out: RowSpec[] = rows.map((r, i) => {
      const [site, zone, robot, src, ident, opts] = r;
      if (!clip(site, 40) || !clip(robot, 40)) throw new ValidationError(`${i + 1}번째 줄: 현장·로봇 이름은 필수`);
      if (!["pudu", "cz", "bib"].includes(src)) throw new ValidationError(`${i + 1}번째 줄: 데이터 종류 오류`);
      const id: Record<string, string | number> = {};
      if (src === "pudu") id.name = clip(ident?.name, 80);
      if (src === "cz") {
        id.deviceId = Number(ident?.deviceId);
        id.plate = clip(ident?.plate, 30);
        if (!Number.isFinite(id.deviceId as number) || !id.plate) throw new ValidationError(`${i + 1}번째 줄: CZ 장비 ID·번호판 필수`);
      }
      if (src === "bib") id.deviceName = clip(ident?.deviceName, 40);
      if (Object.values(id).some((v) => v === "")) throw new ValidationError(`${i + 1}번째 줄: 연결 대상 필수`);
      const o: RowOpts = {};
      if (opts?.excluded) o.excluded = true;
      for (const k of ["excludeFrom", "excludeTo"] as const) {
        const v = clip(opts?.[k], 10);
        if (v) {
          if (!DATE_RE.test(v)) throw new ValidationError(`${i + 1}번째 줄: 제외 기간은 YYYY-MM-DD`);
          o[k] = v;
        }
      }
      return [clip(site, 40), clip(zone, 40), clip(robot, 40), src, id, ...(Object.keys(o).length ? [o] : [])] as RowSpec;
    });
    patch.rows = out;
    // 현장 이름이 바뀐 경우 현장 담당자 연결도 함께(같은 순서의 옛 현장 이름 → 새 이름)
    const renamed = new Map<string, string>();
    cur.rows.forEach((r, i) => out[i] && out[i][0] !== r[0] && renamed.set(r[0], out[i][0]));
    if (renamed.size) patch.siteContacts = Object.fromEntries(Object.entries(cur.siteContacts).map(([k, c]) => [renamed.get(k) ?? k, { ...c, name: renamed.get(k) ?? c.name }]));
  } else if (section === "vendors") {
    const vendors = { ...cur.vendors };
    for (const [k, v0] of Object.entries((input.vendors as Record<string, Record<string, unknown>>) ?? {})) {
      if (!(k in vendors)) continue;
      const name = clip(v0.name, 40) || vendors[k as Source].name;
      vendors[k as Source] = { ...vendors[k as Source], name, label: clip(v0.label, 60) || vendors[k as Source].label, to: mails(v0.to as string, name), cc: mails((v0.cc as string) ?? "", `${name} 참조`), greet: clip(v0.greet, 40), enabled: v0.enabled !== false, replyDomains: splitMails((v0.replyDomains as string) ?? "").map((d) => d.replace(/^@/, "").toLowerCase()) };
    }
    Object.assign(patch, { vendors, subjectPrefix: clip(input.subjectPrefix, 60) || cur.subjectPrefix });
  } else if (section === "sites") {
    const names = new Set(cur.rows.map((r) => r[0]));
    const siteContacts: FollowupSettings["siteContacts"] = {};
    for (const s0 of (input.sites as Record<string, unknown>[]) ?? []) {
      const name = clip(s0.name, 40);
      if (!name) continue;
      if (!names.has(name)) throw new ValidationError(`현장 「${name}」 이 로봇 표에 없습니다.`);
      const to = mails(s0.to as string, `${name} 담당자`);
      if (!to.length) throw new ValidationError(`${name} 담당자 메일 주소를 넣어 주세요.`);
      siteContacts[name] = { key: (clip(s0.key, 30) || `site_${Object.keys(siteContacts).length + 1}`).replace(/[^a-z0-9_]/gi, "_"), name, to, cc: mails((s0.cc as string) ?? "", `${name} 참조`), greet: clip(s0.greet, 40), morning: s0.morning !== false, evening: s0.evening !== false };
    }
    Object.assign(patch, { siteContacts, siteSubject: clip(input.siteSubject, 60) || cur.siteSubject });
  } else if (section === "judge") {
    const kw = [...new Set(String(input.opsKeywords ?? "").split(/\n|,/).map((x) => x.trim()).filter(Boolean))];
    if (!kw.length) throw new ValidationError("「운영」 단어를 하나 이상 두세요.");
    const nr = (input.noRunDays as Record<string, number[]>) ?? {};
    const near = Number(input.nearOpsMinutes);
    const close = Number(input.closeAfterDays);
    if (!(near >= 0 && near <= 120)) throw new ValidationError("근접 판단 시간은 0~120분");
    if (!(close >= 1 && close <= 14)) throw new ValidationError("종결 기준은 1~14일");
    patch.judge = { opsKeywords: kw, noRunDays: { bib: (nr.bib ?? []).map(Number), cz: (nr.cz ?? []).map(Number), pudu: (nr.pudu ?? []).map(Number) }, nearOpsMinutes: near, bibTaskFailFault: input.bibTaskFailFault !== false, czStopMessageFault: input.czStopMessageFault !== false, puduShowIncomplete: input.puduShowIncomplete !== false };
    patch.closeAfterDays = Math.round(close);
  } else if (section === "mail") {
    const tpl = (input.templates as Record<string, string>) ?? {};
    const templates: Partial<FollowupSettings["templates"] & object> = {};
    for (const k of ["vendorAsk", "reAsk", "siteMorning", "siteEvening"] as const) {
      const v = String(tpl[k] ?? "").replace(/\r\n/g, "\n").slice(0, 3000);
      if (!v.trim()) continue; // 비우면 기본 문구
      if (!v.includes("{목록}")) throw new ValidationError("메일 틀에는 {목록} 이 들어가야 합니다(문의 건 목록 자리).");
      templates[k] = v;
    }
    const max = input.reAskMax === "" || input.reAskMax === null || input.reAskMax === undefined ? null : Number(input.reAskMax);
    if (max !== null && !(Number.isInteger(max) && max >= 1 && max <= 20)) throw new ValidationError("재문의 최대 횟수는 1~20 또는 비움(제한 없음)");
    Object.assign(patch, { templates, senderIntro: clip(input.senderIntro, 60), sign: clip(input.sign, 100), reAsk: { enabled: input.reAskEnabled !== false, max } });
  } else if (section === "alerts") {
    const levels = ((input.levels as { days: unknown; to: string }[]) ?? [])
      .filter((l) => String(l.to ?? "").trim())
      .map((l) => {
        const days = Number(l.days);
        if (!(Number.isInteger(days) && days >= 1 && days <= 60)) throw new ValidationError("미조치 기준일은 1~60");
        const to = String(l.to)
          .split(/\n+/)
          .map((x) => x.trim())
          .filter(Boolean)
          .map((line) => {
            const m = /^메일\s*:\s*(.+)$/.exec(line);
            const address = (m ? m[1] : line).trim();
            if (!EMAIL_RE.test(address)) throw new ValidationError(`알림 받는 사람 형식 오류: ${line}`);
            return { channel: (m ? "EMAIL" : "TEAMS") as "EMAIL" | "TEAMS", address };
          });
        return { days, to };
      })
      .sort((a, b) => a.days - b.days);
    const wd = input.weeklyDay === "" || input.weeklyDay === null ? null : Number(input.weeklyDay);
    if (wd !== null && !(wd >= 0 && wd <= 6)) throw new ValidationError("주간 정리 요일 오류");
    const alertTo = clip(input.alertTo, 120);
    if (alertTo && !EMAIL_RE.test(alertTo)) throw new ValidationError("대체 보고 주소 형식 오류");
    Object.assign(patch, { escalateLevels: levels, weeklyDay: wd, monthly: input.monthly === true, alertTo, card: { hideNormal: input.hideNormal === true, showOps: input.showOps !== false } });
  } else throw new ValidationError("알 수 없는 설정 묶음");
  const stored = (await readStore<Partial<FollowupSettings>>("config")) ?? {};
  await writeStore("config", { ...stored, ...patch });
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:SETTINGS", params: { section }, result: "OK", detail: null, vendorTraceId: null });
  return section;
}

/** 설정 탭 화면 데이터(본사 관리자 — 연락처 포함, 비밀값은 상태만). */
export async function getFollowupSettingsTab(user: User) {
  assertHq(user);
  const s = await getFollowupSettings();
  const { secretStatus, secretKeyReady } = await import("@/lib/followup/secrets");
  const robots = await db().select({ id: schema.robots.id, name: schema.robots.name, vendor: schema.robots.vendor, active: schema.robots.active }).from(schema.robots).where(eq(schema.robots.vendor, "PUDU"));
  return {
    s: { ...s, judge: { ...DEFAULT_JUDGE, ...(s.judge ?? {}) }, templates: { ...DEFAULT_TEMPLATES, ...(s.templates ?? {}) }, escalateLevels: escalateLevels(s), weeklyDay: weeklyDayOf(s), days: runDays(s), card: s.card ?? { hideNormal: false, showOps: true }, reAsk: s.reAsk ?? { enabled: true, max: null }, closeAfterDays: s.closeAfterDays ?? 1, stageEnabled: s.stageEnabled ?? {}, stageModes: s.stageModes ?? {}, holidays: s.holidays ?? [] },
    defaults: { templates: DEFAULT_TEMPLATES, judge: DEFAULT_JUDGE },
    templateVars: TEMPLATE_VARS,
    puduRobots: robots.filter((r) => r.active).map((r) => r.name).sort(),
    secrets: await secretStatus(),
    keyReady: secretKeyReady(),
  };
}

/** 계정·비밀값 바꾸기(본사 관리자). 빈 값이면 화면 값 지움(서버 .env 값으로 돌아감). */
export async function saveFollowupSecret(user: User, name: string, value: string): Promise<void> {
  assertHq(user);
  const { SECRET_NAMES, setSecret } = await import("@/lib/followup/secrets");
  if (!(name in SECRET_NAMES)) throw new ValidationError("항목 오류");
  if (name === "gmailUser" && value.trim() && !EMAIL_RE.test(value.trim())) throw new ValidationError("Gmail 주소 형식 오류");
  if (name.startsWith("teamsWebhook") && value.trim() && !/^https:\/\//.test(value.trim())) throw new ValidationError("웹훅 주소는 https:// 로 시작");
  try {
    await setSecret(name as keyof typeof SECRET_NAMES, name === "gmailPassword" ? value.replace(/\s+/g, "") : value);
  } catch (e) {
    throw new ValidationError((e as Error).message);
  }
  await audit(user, { siteId: null, robotId: null, action: "FOLLOWUP:SECRET", params: { name, cleared: !value.trim() }, result: "OK", detail: null, vendorTraceId: null });
}

/** 연결 시험(본사 관리자): 결과 문장만. */
export async function testFollowupConnection(user: User, what: "gmail" | "teams" | "bib" | "cz"): Promise<string> {
  assertHq(user);
  const clean = (m: string) => m.replace(/[^\s]+@[^\s]+/g, "***").slice(0, 160);
  try {
    if (what === "gmail") {
      const port = await getMailPort();
      if (!port) return "Gmail 계정이 없습니다.";
      const n = (await port.search("in:sent newer_than:7d")).length;
      return `Gmail 연결 OK — 최근 7일 보낸 메일 ${n}통`;
    }
    if (what === "teams") {
      const s = await getFollowupSettings();
      const r = await postTeams(card([tb("✅ Wide One 오류 후속조치 — Teams 연결 시험", { weight: "Bolder" }), tb(`${user.name} 님이 설정 화면에서 보낸 시험 게시입니다.`, { size: "Small" })]), null, s, "연결 시험");
      return r === "Teams 게시" ? "Teams 시험 게시 OK(채널을 확인하세요)" : r;
    }
    const { fetchBib, fetchCz } = await import("@/lib/followup/collect");
    const d = kstToday();
    if (what === "bib") {
      const r = await fetchBib(d, d);
      return `BIB 로그인 OK — 오늘 작업 ${r.tasks.length}건·경보 ${r.alarms.length}건`;
    }
    const s = await getFollowupSettings();
    const ids = s.rows.filter((r) => r[3] === "cz").map((r) => String(r[4].deviceId));
    const r = await fetchCz(d, d, ids.slice(0, 1));
    return `CZ 로그인 OK — 조회 장비 ${Object.keys(r).length}대`;
  } catch (e) {
    return `실패 — ${clean((e as Error).message)}`;
  }
}

/** 나에게 시험 발송: 지금 데이터로 단계를 돌려 메일·카드를 본인 주소로만(상태 저장 안 함). */
export async function followupTestSend(user: User, stage: Stage): Promise<string> {
  assertHq(user);
  if (!user.email) throw new ValidationError("내 계정에 메일 주소가 없습니다.");
  const today = kstToday();
  const r = await runFollowupStage(stage, { today, runId: `${today}-${stage}-test-${Date.now()}`, user, testTo: user.email });
  return r.message;
}

/** 지금 실제 실행(본사 관리자): 오늘 그 단계가 이미 돌았으면 force 없이는 거절. */
export async function followupRunNow(user: User, stage: Stage, force: boolean): Promise<string> {
  assertHq(user);
  const today = kstToday();
  const s = await getFollowupSettings();
  const mode = stageMode(s, stage);
  if (mode === "off") throw new ValidationError("그 단계는 꺼져 있습니다.");
  const done = await db().query.followupRuns.findFirst({ where: eq(schema.followupRuns.id, `${today}-${stage}`) });
  if (done && !force) throw new ValidationError(`오늘 ${stage === "morning" ? "07시" : stage === "midday" ? "14시" : "16시"} 단계가 이미 실행됐습니다(같은 메일이 다시 나갈 수 있음). 그래도 하려면 다시 실행을 확인하세요.`);
  const r = await runFollowupStage(stage, { today, runId: done ? `${today}-${stage}-again-${Date.now()}` : undefined, user });
  if (!r.ok) throw new ValidationError(r.message);
  return r.message;
}
