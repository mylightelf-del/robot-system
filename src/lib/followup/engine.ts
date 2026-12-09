/**
 * 청소로봇 오류 후속조치 — 상태·이슈·메일 본문·Teams 카드(robot_ops.py v3 의 morning/midday/evening/card 를 그대로 옮김, docs/26).
 * 네트워크·DB 를 쓰지 않는 순수 함수만 둔다(시험 가능). 상태 모양은 state.json 과 같다(이관·대조 쉬움).
 * 연락처(이름·메일)는 저장소에 두지 않는다 — 운영 DB 설정(FollowupConfig)에서 받는다.
 */
import { DEFAULT_JUDGE, type JudgeConfig, judgeBib, judgeCz, judgePudu, periodLabel, type BibAlarm, type BibTask, type CzMission, type Note, type WbIncident, type WbRobot, type WbRun } from "./rules";

export type Source = "bib" | "cz" | "pudu";
export interface VendorInfo {
  name: string;
  to: string[];
  greet: string;
  label: string;
  /** 참조(CC) */
  cc?: string[];
  /** 문의 메일 켜기(끄면 표에만 표시). 기본 켜짐 */
  enabled?: boolean;
  /** 회신으로 인정할 도메인(받는 주소 도메인 외 추가) */
  replyDomains?: string[];
}
export interface SiteContact {
  key: string;
  name: string;
  to: string[];
  greet: string;
  cc?: string[];
  /** 07시 특이사항 메일(기본 켜짐) */
  morning?: boolean;
  /** 16시 처리 결과 메일(기본 켜짐) */
  evening?: boolean;
}
/** 행 옵션: 리포트 제외, 제외 기간(그 기간과 겹치는 보고에서는 행을 뺀다 — 공사·휴관). */
export interface RowOpts {
  excluded?: boolean;
  excludeFrom?: string;
  excludeTo?: string;
}
/** (현장, 구역, 로봇, 소스, 식별자[, 옵션]) — 구역이 빈칸이면 로봇명만 표시 */
export type RowSpec = [string, string, string, Source, Record<string, string | number>, RowOpts?];

/** 메일 양식 틀(설정 탭 F). 자리표시자: {인사말} {보내는사람} {기간} {건수} {목록} {서명} {현장} {집계} */
export interface MailTemplates {
  vendorAsk: string;
  reAsk: string;
  siteMorning: string;
  siteEvening: string;
}
export const DEFAULT_TEMPLATES: MailTemplates = {
  vendorAsk: "{인사말}, 안녕하세요. {보내는사람}입니다.\n\n{기간} 운행 중 아래 {건수}건이 확인되어 원인과 조치 계획을 여쭙니다.\n\n{목록}\n\n건별로 ① 원인 ② 조치 내용 ③ 조치 완료(예정)일을 회신 부탁드립니다.\n앞의 관리번호를 함께 적어 주시면 정리에 도움이 됩니다.\n\n감사합니다.\n{서명}",
  reAsk: "{인사말}, 오전에 문의드린 아래 건의 회신이 아직 없어 다시 여쭙니다.\n\n{목록}\n\n오늘 오후 4시 내부 보고 전에 원인·조치 계획을 회신 부탁드립니다.\n\n감사합니다.\n{서명}",
  siteMorning: "{인사말}, 안녕하세요. {보내는사람}입니다.\n\n{기간} {현장} 청소로봇 운행 결과를 알려드립니다.\n\n{목록}\n\n※ [관리번호]가 붙은 건은 로봇 고장으로 판단되어 로봇사에 원인·조치를 문의했습니다.\n※ (운영) 표시는 비상정지·물/배터리 부족 등 현장 운영 사유입니다. 현장에서 한 번 확인 부탁드립니다.\n※ 조치 결과는 오후 4시에 다시 공유드리겠습니다.\n\n감사합니다.\n{서명}",
  siteEvening: "{인사말}, 안녕하세요. {보내는사람}입니다.\n\n{기간} {현장} 청소로봇 특이사항에 대한 로봇사 처리 결과를 알려드립니다.\n({집계})\n\n{목록}\n\n※ 처리 완료 건은 내일 운행에서 재발생이 없으면 종결됩니다.\n※ 회신 대기 건은 로봇사에 재문의 중이며, 결과가 나오면 다시 공유드리겠습니다.\n\n감사합니다.\n{서명}",
};
export const TEMPLATE_VARS = ["인사말", "보내는사람", "기간", "건수", "목록", "서명", "현장", "집계"];
/** 틀 채우기: {키} → 값(없는 키는 그대로 둠). */
export function fillTemplate(tpl: string, vars: Record<string, string | number>): string {
  return tpl.replace(/\{([^{}]+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
/** 행이 이 보고 기간에 빠지는지(리포트 제외 또는 제외 기간이 기간과 겹침). */
export function rowSkipped(opts: RowOpts | undefined, start: string, end: string): boolean {
  if (!opts) return false;
  if (opts.excluded) return true;
  if (opts.excludeFrom || opts.excludeTo) return (opts.excludeFrom ?? "0000-00-00") <= end && start <= (opts.excludeTo ?? "9999-12-31");
  return false;
}
export interface FollowupConfig {
  vendors: Record<Source, VendorInfo>;
  siteContacts: Record<string, SiteContact>;
  rows: RowSpec[];
  sign: string;
  /** 인사말의 보내는 사람(예: 「○○사 ○○팀 홍길동」 — 「…입니다.」 앞). 이름은 저장소에 두지 않고 DB 설정에. */
  senderIntro: string;
  subjectPrefix: string;
  siteSubject: string;
  judge?: JudgeConfig;
  templates?: Partial<MailTemplates>;
  /** 조치완료 뒤 며칠 동안 재발생이 없으면 종결(기본 1 = 다음 날) */
  closeAfterDays?: number;
  /** 재문의: 끄기·최대 횟수(이슈별). 기본 켜짐·제한 없음 */
  reAsk?: { enabled: boolean; max: number | null };
  /** Teams 카드 표시: 정상 운행 행 숨기기·운영 사유 표시 */
  card?: { hideNormal: boolean; showOps: boolean };
}
const tplOf = (cfg: FollowupConfig): MailTemplates => ({ ...DEFAULT_TEMPLATES, ...(cfg.templates ?? {}) });

export interface Issue {
  id: string;
  vendor: Source;
  site: string;
  zone: string;
  robot: string;
  key: string;
  title: string;
  detail: string;
  first: string;
  dates: string[];
  count: number;
  created: string;
  status: string; // 문의 예정 | 회신 대기 | 회신 받음 | 원인확인중 | 조치예정 | 조치완료 | 종결
  action: string;
  eta: string;
  reply_at: string;
  sent_at: string;
  recurred: string;
  cause?: string;
  done_on?: string;
  closed_on?: string;
  /** 제조사 AS 요청 이력(서버 이관 후): 문의·재발생 문의·재문의 날짜와 방식. */
  asks?: { date: string; kind: "문의" | "재발생 문의" | "재문의"; how: "send" | "draft" }[];
  /** 로봇사 회신을 처음 확인한 날(14·16시 Gmail 확인). */
  replied_on?: string;
}
export interface Row {
  site: string;
  zone: string;
  robot: string;
  source: Source;
  notes: Note[] | null;
}
export interface Report {
  date: string;
  start: string;
  end: string;
  period: string;
  rows: Row[];
  errors: Record<string, string>;
}
export interface Thread {
  thread_id: string;
  subject: string;
  /** 서버 메일 연동: 마지막으로 보낸(또는 초안) 메시지의 Message-ID — 답장 머리(In-Reply-To)에 쓴다 */
  message_id?: string;
}
export interface FollowupState {
  seq: Record<string, number>;
  issues: Issue[];
  threads: Partial<Record<Source, Thread>>;
  reports: Record<string, Report>;
  site_mail?: Record<string, Record<string, boolean>>;
}
export interface Draft {
  kind: "vendor" | "site";
  vendor: string; // bib|cz|pudu|site_<key>
  vendor_name: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  reply_thread_id: string | null;
  issue_ids: string[];
  new: number;
  recur: number;
  site?: string;
}
export interface Collected {
  bib?: { tasks: BibTask[]; alarms: BibAlarm[] };
  cz?: Record<string, CzMission[]>;
  pudu?: { robots: WbRobot[]; runs: WbRun[]; incidents: WbIncident[] };
  errors: Record<string, string>;
}
export type Reply = { status?: string; cause?: string; action?: string; eta?: string; reply_at?: string };

export const where = (r: { zone?: string; robot: string }) => `${r.zone ?? ""} ${r.robot}`.trim();
export function loadState(s: Partial<FollowupState> | null | undefined): FollowupState {
  return { seq: s?.seq ?? {}, issues: s?.issues ?? [], threads: s?.threads ?? {}, reports: s?.reports ?? {}, site_mail: s?.site_mail ?? {} };
}
export function newId(state: FollowupState, today: string): string {
  const k = today.slice(5, 7) + today.slice(8, 10);
  state.seq[k] = (state.seq[k] ?? 0) + 1;
  return `${k}-${String(state.seq[k]).padStart(2, "0")}`;
}
export const openIssues = (state: FollowupState, vendor?: string) => state.issues.filter((i) => i.status !== "종결" && (vendor === undefined || i.vendor === vendor));

// ------------------------------------------------------------------ morning
export function morning(state: FollowupState, cfg: FollowupConfig, data: Collected, today: string, start: string, end: string): { report: Report; drafts: Draft[]; markdown: string } {
  const j = { ...DEFAULT_JUDGE, ...(cfg.judge ?? {}) };
  const rows: Row[] = cfg.rows.filter((r) => !rowSkipped(r[5], start, end)).map(([site, zone, robot, src, ident]) => {
    let notes: Note[] | null = null;
    if (!(src in data.errors)) {
      if (src === "bib") notes = judgeBib({ name: String(ident.deviceName ?? ""), sn: ident.deviceSn ? String(ident.deviceSn) : undefined }, data.bib?.tasks ?? [], data.bib?.alarms ?? [], start, end, j);
      else if (src === "cz") notes = judgeCz(String(ident.plate), data.cz?.[String(ident.deviceId)] ?? [], start, end, j);
      else notes = judgePudu(String(ident.name), data.pudu ?? { robots: [], runs: [], incidents: [] }, start, end, j);
    }
    return { site, zone, robot, source: src, notes };
  });

  // 이슈 등록 / 재발생
  const period = periodLabel(start, end);
  for (const r of rows) {
    for (const n of r.notes ?? []) {
      if (n.kind !== "fault") continue;
      const ex = openIssues(state, r.source).find((i) => i.key === n.key);
      if (ex) {
        if (!ex.dates.includes(period)) {
          ex.dates.push(period);
          ex.count += 1;
          ex.recurred = period;
        }
        n.issue = ex.id;
        n.recur = ex.created !== today;
      } else {
        const id = newId(state, today);
        state.issues.push({ id, vendor: r.source, site: r.site, zone: r.zone, robot: r.robot, key: n.key!, title: n.title, detail: n.text, first: period, dates: [period], count: 1, created: today, status: "문의 예정", action: "", eta: "", reply_at: "", sent_at: "", recurred: "" });
        n.issue = id;
        n.recur = false;
      }
    }
  }
  // '조치완료' 건: 재발생하면 다시 문의, 조치완료 뒤 N일(기본 1 = 다음 날) 재발생 없으면 종결
  const hit = new Set(rows.flatMap((r) => (r.notes ?? []).map((n) => n.issue)));
  const closeAfter = Math.max(1, cfg.closeAfterDays ?? 1);
  for (const i of state.issues) {
    if (i.status !== "조치완료") continue;
    if (hit.has(i.id)) {
      i.status = "문의 예정";
      i.action = `(조치 후 재발생) ${i.action}`;
    } else if (!i.done_on || daysBetween(i.done_on, today) >= closeAfter) {
      i.status = "종결";
      i.closed_on = today;
    }
  }
  // 미처리 건이 없는 업체는 다음 문의를 새 메일로
  for (const v of Object.keys(state.threads) as Source[]) if (!openIssues(state, v).length) delete state.threads[v];

  // 업체별 메일 본문
  const drafts: Draft[] = [];
  for (const [v, info] of Object.entries(cfg.vendors) as [Source, VendorInfo][]) {
    if (info.enabled === false) continue;
    const items: [Row, Note][] = rows.filter((r) => r.source === v).flatMap((r) => (r.notes ?? []).filter((n) => n.kind === "fault").map((n) => [r, n] as [Row, Note]));
    if (!items.length) continue;
    const th = state.threads[v];
    const seen = new Map<string, [Row, Note, string[]]>();
    for (const [r, n] of items) {
      if (!seen.has(n.issue!)) seen.set(n.issue!, [r, n, []]);
      seen.get(n.issue!)![2].push(n.text);
    }
    const lines: string[] = [];
    for (const [iid, [r, n, texts]] of seen) {
      const iss = state.issues.find((i) => i.id === iid)!;
      const rec = n.recur ? ` (재발생, 누적 ${iss.count}일)` : "";
      lines.push(`[${iid}]${rec} ${r.site} ${where(r)} — ${texts.join(" / ")}`);
    }
    const uniq = [...seen.values()].map(([r, n]) => [r, n] as [Row, Note]);
    const newCnt = uniq.filter(([, n]) => !n.recur).length;
    const body = fillTemplate(tplOf(cfg).vendorAsk, { 인사말: info.greet, 보내는사람: cfg.senderIntro, 기간: period, 건수: uniq.length, 목록: lines.join("\n"), 서명: cfg.sign });
    const reply = !!th?.thread_id;
    const subject = reply ? th!.subject : `${cfg.subjectPrefix} ${end.slice(5, 7)}/${end.slice(8, 10)} — ${info.label}`;
    drafts.push({ kind: "vendor", vendor: v, vendor_name: info.name, to: info.to, cc: info.cc ?? [], subject, reply_thread_id: reply ? th!.thread_id : null, body, issue_ids: uniq.map(([, n]) => n.issue!), new: newCnt, recur: uniq.length - newCnt });
  }

  const report: Report = { date: today, start, end, period, rows, errors: data.errors };
  state.reports = { [today]: report }; // 당일 것만 보관
  for (const d of siteMail(report, state, cfg, "morning")) drafts.push({ ...d, kind: "site", reply_thread_id: null, issue_ids: [], new: 0, recur: 0 });
  return { report, drafts, markdown: renderMd(report) };
}

export function noteLine(r: Row): string {
  if (r.notes === null) return "(데이터 미확보)";
  if (!r.notes.length) return "정상 운행";
  return r.notes.map((n) => (n.kind === "fault" ? `[${n.issue ?? ""}] ${n.text}` + (n.recur ? " ↻재발생" : "") : n.kind === "ops" ? `${n.text} (운영)` : n.text)).join("; ");
}
export function renderMd(report: Report): string {
  const out = [`### ${report.period} 바닥청소로봇 운행 특이사항`, "", "| 현장 | 구역·로봇 | 특이사항 |", "|---|---|---|"];
  let prev: string | null = null;
  for (const r of report.rows) {
    out.push(`| ${r.site !== prev ? r.site : ""} | ${where(r)} | ${noteLine(r)} |`);
    prev = r.site;
  }
  if (Object.keys(report.errors).length) out.push("", "> 데이터 미확보: " + Object.entries(report.errors).map(([k, v]) => `${k} (${v.slice(0, 80)})`).join(", "));
  return out.join("\n");
}

// ------------------------------------------------------------------ Teams 카드 조각
type Block = Record<string, unknown>;
export const tb = (text: string, kw: Record<string, unknown> = {}): Block => ({ type: "TextBlock", text, wrap: true, ...kw });
type Cell = string | (string | [string, string | null])[];
export function noteLines(r: Row): [string, string | null][] {
  if (r.notes === null) return [["(데이터 미확보)", "Warning"]];
  if (!r.notes.length) return [["정상 운행", null]];
  return r.notes.map((n) =>
    n.kind === "fault" ? [`[${n.issue ?? ""}] ${n.text}` + (n.recur ? " ↻재발생" : ""), "Attention"] : n.kind === "fault-linked" ? [n.text, "Attention"] : n.kind === "ops" ? [`${n.text} (운영)`, "Warning"] : [n.text, "Warning"],
  );
}
export function rowCells(cells: Cell[], widths: string[], header = false, colors?: (string | null)[]): Block {
  const cols = cells.map((c, i) => {
    const lines = Array.isArray(c) ? c : [c];
    const items = (lines.length ? lines : [""]).map((ln) => {
      const [txt, col] = Array.isArray(ln) ? ln : [ln, colors ? colors[i] : null];
      const b = tb(txt, { size: "Small", weight: header ? "Bolder" : "Default" });
      if (col) b.color = col;
      return b;
    });
    return { type: "Column", width: widths[i], items };
  });
  const cs: Block = { type: "ColumnSet", columns: cols, spacing: "Small", separator: true };
  if (header) cs.style = "emphasis";
  return cs;
}
export function card(body: Block[], actions?: Block[]) {
  const c: Block = { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", msteams: { width: "Full" }, body };
  if (actions?.length) c.actions = actions;
  return { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: c }] };
}
export const issueAction = (i: Issue) =>
  `[${i.id}] ${i.status}` + (i.cause ? ` — 원인: ${i.cause}` : "") + (i.action ? ` / 조치: ${i.action}` : "") + (i.eta ? ` (완료 ${i.eta})` : "");
export function resultLines(i: Issue, indent = "    "): string[] {
  const st = ({ "문의 예정": "로봇사 문의 중", "회신 대기": "로봇사 회신 대기", "회신 받음": "회신 받음(내용 확인 중)", 조치완료: "처리 완료", 조치예정: "조치 예정", 원인확인중: "원인 확인 중" } as Record<string, string>)[i.status] ?? i.status;
  const res = st + (i.eta ? ` (${i.status === "조치완료" ? "완료" : "완료 예정"} ${i.eta})` : "");
  const out = i.cause ? [`${indent}└ 원인 : ${i.cause}`] : [];
  if (i.action) out.push(`${indent}└ 조치 : ${i.action}`);
  out.push(`${indent}└ 결과 : ${res}`);
  return out;
}
export function tally(issues: Issue[]): string {
  const c = { 조치완료: 0, 조치예정: 0, 대기: 0 };
  for (const i of issues) c[i.status === "조치완료" ? "조치완료" : ["조치예정", "원인확인중", "회신 받음"].includes(i.status) ? "조치예정" : "대기"] += 1;
  return `처리 완료 ${c.조치완료}건 · 조치 예정 ${c.조치예정}건 · 회신 대기 ${c.대기}건`;
}
function rowActions(r: Row, state: FollowupState): string[] {
  const acts: string[] = [];
  for (const n of r.notes ?? []) {
    const iss = n.issue ? state.issues.find((i) => i.id === n.issue) : undefined;
    if (iss) acts.push(issueAction(iss));
  }
  return [...new Set(acts)];
}
export function reportTable(report: Report, state?: FollowupState, withAction = false, view?: FollowupConfig["card"]): Block[] {
  const W = ["2", "2", "5", ...(withAction ? ["4"] : [])];
  const body = [rowCells(["현장", "구역·로봇", "특이사항", ...(withAction ? ["조치사항"] : [])], W, true)];
  let prev: string | null = null;
  // 표시 옵션(설정 탭 G): 운영 사유 숨기기 → 그 행은 고장·운행 없음만, 정상 운행 행 숨기기
  const rowsShown = report.rows
    .map((r) => (view && !view.showOps && r.notes ? { ...r, notes: r.notes.filter((n) => n.kind !== "ops") } : r))
    .filter((r) => !(view?.hideNormal && r.notes && r.notes.length === 0));
  if (!rowsShown.length) body.push(rowCells(["", "", "모든 로봇 정상 운행"], W));
  for (const r of rowsShown) {
    const cells: Cell[] = [r.site !== prev ? r.site : "", where(r), noteLines(r)];
    const colors: (string | null)[] = [null, null, null];
    if (withAction) {
      const acts = rowActions(r, state!);
      const good = acts.length > 0 && acts.every((x) => x.includes("조치완료"));
      cells.push(acts.map((x) => [x, good ? "Good" : null] as [string, string | null]));
      colors.push(null);
    }
    body.push(rowCells(cells, W, false, colors));
    prev = r.site;
  }
  return body;
}

// ------------------------------------------------------------------ 현장 담당자 메일
export function siteMail(report: Report, state: FollowupState, cfg: FollowupConfig, when: "morning" | "evening"): Omit<Draft, "kind" | "reply_thread_id" | "issue_ids" | "new" | "recur">[] {
  const out: Omit<Draft, "kind" | "reply_thread_id" | "issue_ids" | "new" | "recur">[] = [];
  for (const [site, c] of Object.entries(cfg.siteContacts)) {
    const rows = report.rows.filter((r) => r.site === site);
    if (!rows.length) continue;
    const hasIssue = rows.some((r) => r.notes && r.notes.length);
    const siteIssues = state.issues.filter((i) => i.site === site && i.status !== "종결");
    if (when === "morning" && (!hasIssue || c.morning === false)) continue;
    if (when === "evening" && c.evening === false) continue;
    if (when === "evening" && !siteIssues.length && !rows.some((r) => (r.notes ?? []).some((n) => n.issue))) continue;
    const lines: string[] = [];
    for (const r of rows) {
      lines.push(`· ${where(r)} : ` + noteLines(r).map(([t]) => t).join(" / "));
      if (when === "evening") {
        for (const iid of [...new Set((r.notes ?? []).map((n) => n.issue).filter((x): x is string => !!x))]) {
          const iss = state.issues.find((i) => i.id === iid);
          if (iss) lines.push(...resultLines(iss));
        }
      }
    }
    let tally_ = "", subj: string;
    if (when === "morning") {
      subj = `${cfg.siteSubject} ${report.period} — ${site} 특이사항`;
    } else {
      const shown = new Set(rows.flatMap((r) => (r.notes ?? []).map((n) => n.issue).filter((x): x is string => !!x)));
      const extra = siteIssues.filter((i) => !shown.has(i.id));
      if (extra.length) {
        lines.push("· 이전 미처리 건");
        for (const i of extra) {
          lines.push(`  [${i.id}] ${where(i)} — ${i.title}`);
          lines.push(...resultLines(i));
        }
      }
      const alli = state.issues.filter((i) => shown.has(i.id) || extra.includes(i));
      tally_ = tally(alli);
      subj = `${cfg.siteSubject} ${report.period} — ${site} 처리 결과`;
    }
    const body = fillTemplate(when === "morning" ? tplOf(cfg).siteMorning : tplOf(cfg).siteEvening, { 인사말: c.greet, 보내는사람: cfg.senderIntro, 기간: report.period, 현장: site, 목록: lines.join("\n"), 집계: tally_, 서명: cfg.sign });
    out.push({ vendor: c.key, vendor_name: `${site} 현장 담당자`, to: c.to, cc: c.cc ?? [], subject: subj, body, site });
  }
  return out;
}

/** 메일 처리 표시(서버 연동): 자동 발송이면 "발송 완료", 초안이면 버튼 링크. */
export interface MailOutcome {
  vendor: string;
  sent: boolean;
  url?: string | null;
  error?: string | null;
}
function mailLine(d: Pick<Draft, "vendor" | "vendor_name">, outcomes: MailOutcome[], actions: Block[], label: string): [string, string | undefined] {
  const o = outcomes.find((x) => x.vendor === d.vendor);
  if (o?.sent) return ["발송 완료 ✅", "Good"];
  if (o?.url) {
    actions.push({ type: "Action.OpenUrl", title: `${label} 열기`, url: o.url });
    return ["초안 준비됨 (버튼으로 열어 '보내기')", undefined];
  }
  return [o?.error ? `⚠ 메일 처리 실패 — ${o.error}` : "⚠ 초안 링크 없음 (Gmail 임시보관함에서 확인)", "Warning"];
}

export function morningCard(report: Report, drafts: Draft[], state: FollowupState, outcomes: MailOutcome[], cfg: FollowupConfig) {
  const body: Block[] = [
    tb(`🤖 ${report.period} 바닥청소로봇 운행 특이사항`, { size: "Large", weight: "Bolder" }),
    tb("빨간색 = 로봇 고장(로봇사 문의 대상, [관리번호]) · 주황색 = 운영 사유(문의 대상 아님)", { size: "Small", isSubtle: true }),
    ...reportTable(report, undefined, false, cfg.card),
  ];
  if (Object.keys(report.errors).length) body.push(tb("⚠ 데이터 미확보: " + Object.keys(report.errors).join(", "), { color: "Warning", size: "Small" }));
  const actions: Block[] = [];
  const vd = drafts.filter((d) => d.kind === "vendor");
  const sd = drafts.filter((d) => d.kind === "site");
  body.push(tb(vd.length ? "📨 로봇사 문의" : "📨 로봇사 문의 대상 없음", { weight: "Bolder", spacing: "Large" }));
  for (const d of vd) {
    const [st, color] = mailLine(d, outcomes, actions, `${d.vendor_name} 초안`);
    body.push(tb(`• ${d.vendor_name}: ${d.issue_ids.length}건 (신규 ${d.new} · 재발생 ${d.recur})` + (d.reply_thread_id ? " — 기존 메일에 답장" : "") + ` — ${st}`, { size: "Small", ...(color ? { color } : {}) }));
  }
  if (sd.length) {
    body.push(tb("🏢 현장 담당자 공유 — 자기 현장 운행 결과", { weight: "Bolder", spacing: "Large" }));
    for (const d of sd) {
      const [st, color] = mailLine(d, outcomes, actions, `${d.site} 담당자 초안`);
      body.push(tb(`• ${d.site} ${whoOf(cfg, d)} — ${st}`, { size: "Small", ...(color ? { color } : {}) }));
    }
  }
  const asked = new Set(vd.flatMap((d) => d.issue_ids));
  const oi = openIssues(state).filter((i) => i.status !== "문의 예정" || !asked.has(i.id));
  if (oi.length) body.push(tb(`미처리 이슈 ${oi.length}건: ` + oi.slice(0, 8).map((i) => `[${i.id}] ${i.robot} ${i.title}`).join(", "), { size: "Small", isSubtle: true }));
  return card(body, actions);
}
const whoOf = (cfg: FollowupConfig, d: Pick<Draft, "vendor" | "vendor_name">) => Object.values(cfg.siteContacts).find((c) => c.key === d.vendor)?.greet.replace("님", "") || d.vendor_name;

// ------------------------------------------------------------------ midday (14:00)
export interface VendorMailStatus {
  sent: boolean;
  replied: boolean;
  thread_id?: string;
  subject?: string;
  message_id?: string;
}
export function midday(state: FollowupState, cfg: FollowupConfig, mail: Record<string, VendorMailStatus | { sent: boolean }>, today: string) {
  const reminders: { vendor: Source; vendor_name: string; to: string[]; cc?: string[]; thread_id?: string; subject: string; issue_ids: string[]; body: string }[] = [];
  const unsent: Source[] = [];
  for (const [v, m0] of Object.entries(mail)) {
    if (!(v in cfg.vendors)) continue;
    const m = m0 as VendorMailStatus;
    const iss = openIssues(state, v);
    if (!iss.length) continue;
    if (m.thread_id) state.threads[v as Source] = { thread_id: m.thread_id, subject: m.subject ?? "", message_id: m.message_id };
    if (!m.sent) {
      unsent.push(v as Source);
      continue;
    }
    for (const i of iss) {
      if (i.status === "문의 예정") {
        i.status = "회신 대기";
        i.sent_at = i.sent_at || today;
      }
    }
    if (m.replied) {
      for (const i of iss) if (i.status === "회신 대기") i.status = "회신 받음";
      continue;
    }
    const ra = cfg.reAsk ?? { enabled: true, max: null };
    const reAsks = (i: Issue) => i.asks?.filter((a) => a.kind === "재문의").length ?? 0;
    const waiting = iss.filter((i) => i.status === "회신 대기" && ra.enabled && (ra.max === null || reAsks(i) < ra.max));
    if (!waiting.length) continue;
    const info = cfg.vendors[v as Source];
    if (info.enabled === false) continue;
    const lines = waiting.map((i) => `[${i.id}] ${i.site} ${where(i)} — ${i.title}`).join("\n");
    reminders.push({ vendor: v as Source, vendor_name: info.name, to: info.to, thread_id: m.thread_id, subject: m.subject ?? "", cc: info.cc ?? [], issue_ids: waiting.map((i) => i.id), body: fillTemplate(tplOf(cfg).reAsk, { 인사말: info.greet, 보내는사람: cfg.senderIntro, 목록: lines, 건수: waiting.length, 서명: cfg.sign }) });
  }
  const sites: { key: string; site: string; who: string; sent: boolean }[] = [];
  for (const [site, c] of Object.entries(cfg.siteContacts)) {
    const m = mail[c.key];
    if (m) sites.push({ key: c.key, site, who: c.greet.replace("님", ""), sent: !!m.sent });
  }
  state.site_mail = { ...(state.site_mail ?? {}), [today]: Object.fromEntries(sites.map((x) => [x.key, x.sent])) };
  return { reminders, unsent, sites, vendors: Object.entries(mail).filter(([v]) => v in cfg.vendors).map(([v, m]) => ({ vendor: v, sent: !!m.sent, replied: !!(m as VendorMailStatus).replied })) };
}

export function parseFirst(period: string, today: string): string | null {
  const m = /^(\d{2})\/(\d{2})/.exec(period);
  if (!m) return null;
  const y = Number(today.slice(0, 4));
  const d = `${y}-${m[1]}-${m[2]}`;
  return d <= today ? d : `${y - 1}-${m[1]}-${m[2]}`;
}
export const daysBetween = (a: string, b: string) => Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86400_000);

export function middayCard(state: FollowupState, cfg: FollowupConfig, today: string, mid: ReturnType<typeof midday>, outcomes: MailOutcome[]) {
  const rep = state.reports[today];
  const body: Block[] = [tb(`⏰ 14:00 중간 경과${rep ? ` (${rep.period} 운행분)` : ""}`, { size: "Large", weight: "Bolder" })];
  const actions: Block[] = [];
  const oi = openIssues(state).sort((a, b) => a.id.localeCompare(b.id));
  body.push(tb(oi.length ? `🔧 로봇사 문의 건 — ${tally(oi)}` : "🔧 로봇사 문의 건 — 미처리 이슈 없음 ✅", { weight: "Bolder", spacing: "Medium", ...(oi.length ? {} : { color: "Good" }) }));
  if (oi.length) {
    const W = ["2", "5", "4", "2"];
    body.push(rowCells(["관리번호", "로봇·내용", "현재 상태", "경과"], W, true));
    for (const i of oi) {
      const first = parseFirst(i.first, today);
      const days = first ? daysBetween(first, today) : 0;
      let st = ({ "문의 예정": "메일 미발송", "회신 대기": mid.reminders.some((r) => r.issue_ids.includes(i.id)) ? "회신 대기(재문의)" : "회신 대기", "회신 받음": "회신 받음 — 16시 정리" } as Record<string, string>)[i.status] ?? i.status;
      st += (i.action ? ` — ${i.action}` : "") + (i.eta ? ` (${i.eta})` : "");
      const bad = i.status === "문의 예정" || i.status === "회신 대기";
      body.push(rowCells([i.id, `${i.site} ${where(i)} — ${i.title}`, st, `${days}일째`], W, false, [null, null, bad ? "Attention" : i.status === "조치완료" ? "Good" : null, days >= 3 ? "Attention" : null]));
    }
  }
  for (const r of mid.reminders) {
    const [st, color] = mailLine({ vendor: r.vendor, vendor_name: r.vendor_name }, outcomes, actions, `${r.vendor_name} 재문의`);
    body.push(tb(`• ${r.vendor_name}: 미회신 ${r.issue_ids.length}건 — 재문의 ${st}`, { size: "Small", color: color ?? "Attention" }));
  }
  for (const v of mid.unsent) body.push(tb(`• ${cfg.vendors[v].name}: 오전 문의 메일 미발송 (Gmail 임시보관함 확인)`, { color: "Warning", size: "Small" }));
  if (mid.sites.length) {
    body.push(tb("🏢 현장 담당자 공유 (07시 운행 결과 메일)", { weight: "Bolder", spacing: "Large" }));
    for (const x of mid.sites) body.push(tb(`• ${x.site} ${x.who} — ` + (x.sent ? "발송 완료 ✅" : "미발송 (Gmail 임시보관함 확인)"), { size: "Small", color: x.sent ? "Good" : "Warning" }));
  }
  body.push(tb("※ 로봇사 회신 내용과 조치 결과는 16시에 정리해 다시 게시합니다.", { size: "Small", isSubtle: true, spacing: "Medium" }));
  return card(body, actions);
}

// ------------------------------------------------------------------ evening (16:00)
/** replies: 화면에서 입력한 오늘 회신(관리번호별). 회신이 없는 이슈는 넣지 않는다 → 「회신 대기」. */
export function evening(state: FollowupState, cfg: FollowupConfig, replies: Record<string, Reply>, today: string, fallbackReport?: Report) {
  for (const [iid, x] of Object.entries(replies)) {
    const i = state.issues.find((y) => y.id === iid);
    if (!i) continue;
    i.status = x.status || i.status;
    if (x.cause) i.cause = x.cause;
    if (x.action) i.action = x.action;
    if (i.status === "조치완료") i.done_on = today;
    if (x.eta) i.eta = x.eta;
    if (x.reply_at) i.reply_at = x.reply_at;
  }
  const report = state.reports[today] ?? fallbackReport;
  if (!report) return null;
  const body: Block[] = [tb(`🛠 ${report.period} 바닥청소로봇 조치사항 (16:00 취합)`, { size: "Large", weight: "Bolder" }), ...reportTable(report, state, true, cfg.card)];
  const done = state.issues.filter((i) => i.id in replies);
  body.push(tb(done.length ? `✅ 오늘 처리 결과 — ${tally(done)}` : "✅ 오늘 처리 결과 — 로봇사 회신 없음", { weight: "Bolder", spacing: "Large", color: done.length ? "Good" : "Default" }));
  if (done.length) {
    const W = ["2", "3", "3", "4", "2"];
    body.push(rowCells(["관리번호", "로봇·내용", "원인", "조치", "결과"], W, true));
    for (const i of [...done].sort((a, b) => a.id.localeCompare(b.id))) {
      const ok = i.status === "조치완료";
      body.push(rowCells([i.id, `${i.site} ${where(i)} — ${i.title}`, i.cause || "-", i.action || "-", i.status + (i.eta ? ` (${i.eta})` : "")], W, false, [null, null, null, null, ok ? "Good" : null]));
    }
  }
  const oi = openIssues(state).filter((i) => i.status !== "조치완료").sort((a, b) => a.id.localeCompare(b.id));
  if (oi.length) {
    body.push(tb(`⚠ 미처리 이슈 ${oi.length}건`, { weight: "Bolder", color: "Attention", spacing: "Large" }));
    const W = ["2", "4", "4", "2"];
    body.push(rowCells(["관리번호", "로봇·내용", "상태·조치", "경과"], W, true));
    for (const i of oi) {
      const first = parseFirst(i.first, today);
      const days = first ? daysBetween(first, today) : 0;
      const noReply = i.status === "회신 대기" || i.status === "문의 예정";
      body.push(rowCells([i.id, `${i.site} ${where(i)} — ${i.title}` + (i.count > 1 ? ` (재발생 ${i.count}일)` : ""), i.status + (i.action ? ` — ${i.action}` : "") + (i.eta ? ` (완료예정 ${i.eta})` : ""), `${days}일째`], W, false, [null, null, noReply ? "Attention" : null, days >= 3 ? "Attention" : null]));
    }
  } else body.push(tb("미처리 이슈 없음 ✅", { color: "Good", spacing: "Large" }));
  const sdrafts: Draft[] = siteMail(report, state, cfg, "evening").map((d) => ({ ...d, kind: "site", reply_thread_id: null, issue_ids: [], new: 0, recur: 0 }));
  return { report, body, sdrafts, done: done.map((i) => i.id) };
}
export function eveningCard(body: Block[], sdrafts: Draft[], outcomes: MailOutcome[], cfg: FollowupConfig) {
  const actions: Block[] = [];
  const b = [...body];
  if (sdrafts.length) {
    b.push(tb("🏢 현장 담당자 처리 결과 공유", { weight: "Bolder", spacing: "Large" }));
    for (const d of sdrafts) {
      const [st, color] = mailLine(d, outcomes, actions, `${d.site} 담당자 초안`);
      b.push(tb(`• ${d.site} ${whoOf(cfg, d)} — ${st}`, { size: "Small", ...(color ? { color } : {}) }));
    }
  }
  return card(b, actions);
}

// ------------------------------------------------------------------ 보강(서버 이관 후, docs/26 W9-8)
/** 이슈 경과일(처음 발생 기간의 첫날 기준). */
export function issueAge(i: Issue, today: string): number {
  const first = parseFirst(i.first, today);
  return first ? daysBetween(first, today) : 0;
}

/** 미조치 N일 이상(조치완료·종결 아님) — 담당자·상급자 알림용 한 묶음. */
export function overdueIssues(state: FollowupState, today: string, days: number): Issue[] {
  return openIssues(state)
    .filter((i) => i.status !== "조치완료" && issueAge(i, today) >= days)
    .sort((a, b) => issueAge(b, today) - issueAge(a, today) || a.id.localeCompare(b.id));
}
export function overdueLines(list: Issue[], today: string): string[] {
  return list.map((i) => `[${i.id}] ${i.site} ${where(i)} — ${i.title} · ${i.status} · ${issueAge(i, today)}일째` + ((i.asks?.filter((a) => a.kind === "재문의").length ?? 0) ? ` · 재문의 ${i.asks!.filter((a) => a.kind === "재문의").length}회` : ""));
}

/** AS 요청 이력 한 줄(화면·주간 정리). */
export function askSummary(i: Issue): string {
  const a = i.asks ?? [];
  const md = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}`;
  const first = a.find((x) => x.kind !== "재문의");
  const re = a.filter((x) => x.kind === "재문의").length;
  return [first ? `문의 ${md(first.date)}` : i.sent_at ? `문의 ${md(i.sent_at)}` : "문의 전", re ? `재문의 ${re}회` : "", i.replied_on ? `회신 ${md(i.replied_on)}` : i.reply_at ? `회신 ${i.reply_at}` : "회신 없음"].filter(Boolean).join(" · ");
}

/** 주간 정리(금요일 16시): 이번 주 월~오늘. */
export function weeklySummary(state: FollowupState, today: string, from?: string, kind: "주간" | "월간" = "주간") {
  const wd = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = from ?? new Date(new Date(`${today}T00:00:00Z`).getTime() - wd * 86400_000).toISOString().slice(0, 10);
  const inWeek = (d?: string) => !!d && monday <= d && d <= today;
  const created = state.issues.filter((i) => inWeek(i.created));
  const closed = state.issues.filter((i) => inWeek(i.closed_on));
  const open = openIssues(state);
  const vendors = [...new Set([...created, ...closed, ...open].map((i) => i.vendor))].sort();
  const rows = vendors.map((v) => {
    const c = closed.filter((i) => i.vendor === v);
    const spans = c.map((i) => daysBetween(i.created, i.closed_on!)).filter((n) => n >= 0);
    return {
      vendor: v,
      created: created.filter((i) => i.vendor === v).length,
      closed: c.length,
      open: open.filter((i) => i.vendor === v).length,
      avgDays: spans.length ? Math.round((spans.reduce((s, n) => s + n, 0) / spans.length) * 10) / 10 : null,
      reasks: [...created, ...open].filter((i) => i.vendor === v).reduce((s, i) => s + (i.asks?.filter((a) => a.kind === "재문의" && inWeek(a.date)).length ?? 0), 0),
    };
  });
  const recurring = [...new Map([...created, ...open].filter((i) => i.count >= 2).map((i) => [i.id, i])).values()].sort((a, b) => b.count - a.count).slice(0, 8);
  const period = `${monday.slice(5, 7)}/${monday.slice(8, 10)}~${today.slice(5, 7)}/${today.slice(8, 10)}`;
  return { period, monday, created, closed, open, rows, recurring, kind };
}

export function weeklyCard(w: ReturnType<typeof weeklySummary>, cfg: FollowupConfig, today: string) {
  const name = (v: string) => cfg.vendors[v as Source]?.name ?? v;
  const body: Block[] = [
    tb(`📊 ${w.period} 바닥청소로봇 ${w.kind} 정리`, { size: "Large", weight: "Bolder" }),
    tb(`신규 ${w.created.length}건 · 종결 ${w.closed.length}건 · 미처리 ${w.open.length}건`, { weight: "Bolder" }),
  ];
  if (w.rows.length) {
    const W = ["4", "2", "2", "2", "3", "2"];
    body.push(rowCells(["로봇사", "신규", "종결", "미처리", "평균 처리일", "재문의"], W, true));
    for (const r of w.rows) body.push(rowCells([name(r.vendor), String(r.created), String(r.closed), String(r.open), r.avgDays === null ? "-" : `${r.avgDays}일`, String(r.reasks)], W, false, [null, null, null, r.open ? "Attention" : null, null, r.reasks ? "Warning" : null]));
  }
  if (w.recurring.length) {
    body.push(tb("🔁 반복 고장", { weight: "Bolder", spacing: "Large" }));
    for (const i of w.recurring) body.push(tb(`• [${i.id}] ${i.site} ${where(i)} — ${i.title} (${i.count}일 발생, ${i.status})`, { size: "Small" }));
  }
  const old = w.open.filter((i) => i.status !== "조치완료").sort((a, b) => issueAge(b, today) - issueAge(a, today)).slice(0, 8);
  if (old.length) {
    body.push(tb("⏳ 오래된 미처리", { weight: "Bolder", spacing: "Large", color: "Attention" }));
    for (const i of old) body.push(tb(`• [${i.id}] ${i.site} ${where(i)} — ${i.title} · ${issueAge(i, today)}일째 · ${askSummary(i)}`, { size: "Small" }));
  }
  return card(body);
}
