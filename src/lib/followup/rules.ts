/**
 * 청소로봇 오류 후속조치 — 판정 규칙(robot_ops.py v3 의 수집 후 판정 부분을 그대로 옮김, docs/26).
 * 판정 기준(2026-11-13 확정): 특이사항 표는 에러와 「운행 기록 없음」만, 로봇사 문의는 로봇 고장만, 사람 조작·소모품·환경 사유는 (운영).
 * 날짜는 모두 한국시간 달력 날짜 문자열 "YYYY-MM-DD".
 */

export type NoteKind = "fault" | "fault-linked" | "ops" | "norun";
export interface Note {
  text: string;
  kind: NoteKind;
  key: string | null;
  title: string;
  ts?: string;
  issue?: string;
  recur?: boolean;
}

/** 로봇 고장이 아닌 사유(사람 조작·소모품·환경) → 로봇사 문의에서 제외, Teams 에만 '운영' 표시 */
export const OPS_KEYWORDS = ["비상 정지", "비상정지", "긴급 정지", "긴급정지", "수동", "배터리", "청수", "오수", "물 부족", "물이 부족", "급수", "세제", "경로가 막혀"];
export const BIB_RESULT: Record<number, string> = { 1: "성공", 2: "실패", 4: "취소", 5: "부분 성공" };
/** 정기 휴무(요일 0=월 … 6=일) — 포항 BIB 토·일, 주차장 L4 토요일 밤 */
export const NO_RUN_DAYS: Record<string, number[]> = { bib: [5, 6], cz: [5], pudu: [] };

/** 판정 기준(설정 탭 E — docs/28). 기본값 = 2026-11-13 확정 기준. */
export interface JudgeConfig {
  opsKeywords: string[];
  noRunDays: Record<string, number[]>;
  /** 원인 불명 이상을 운영으로 보는 운영 사유와의 시간 차(분) */
  nearOpsMinutes: number;
  /** BIB: 경보 없는 작업 실패·부분 성공을 고장(문의)으로 */
  bibTaskFailFault: boolean;
  /** CZ: 수동 중지 + 고장 메시지를 고장(문의)으로 */
  czStopMessageFault: boolean;
  /** PUDU: 작업 중단(완료율 미달)을 표에 (운영)으로 표시 */
  puduShowIncomplete: boolean;
}
export const DEFAULT_JUDGE: JudgeConfig = { opsKeywords: OPS_KEYWORDS, noRunDays: NO_RUN_DAYS, nearOpsMinutes: 5, bibTaskFailFault: true, czStopMessageFault: true, puduShowIncomplete: true };
export const isOps = (text: string | null | undefined, keywords: string[] = OPS_KEYWORDS) => keywords.some((k) => k && (text ?? "").includes(k));
export const note = (text: string, kind: NoteKind, key: string | null = null, title?: string): Note => ({ text, kind, key, title: title ?? text });

/** 날짜 → 요일(0=월). */
export function weekdayMon0(d: string): number {
  return (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7;
}
export function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
export function dateRange(a: string, b: string): string[] {
  const out: string[] = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}
/** ISO(UTC 포함) → 한국시간 "YYYY-MM-DD HH:MM:SS". */
export function kstString(iso: string): string {
  return new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}
export const kstDate = (iso: string) => kstString(iso).slice(0, 10);
/** 한국시간 날짜의 0시/23:59:59 를 ms 로. */
export function kstMs(d: string, end = false): number {
  return new Date(`${d}T${end ? "23:59:59" : "00:00:00"}+09:00`).getTime();
}
/** 시각 라벨: 1일 보고면 HH:MM, 기간이면 MM/DD HH:MM. 입력은 한국시간 "YYYY-MM-DD HH:MM.." */
export function tl(s: string, start: string, end: string): string {
  const x = s.replace("T", " ");
  return start === end ? x.slice(11, 16) : `${x.slice(5, 7)}/${x.slice(8, 10)} ${x.slice(11, 16)}`;
}
const md = (d: string) => `${d.slice(5, 7)}/${d.slice(8, 10)}`;
export const periodLabel = (start: string, end: string) => (start === end ? md(end) : `${md(start)}~${md(end)}`);

/** 기본 기간: 어제(월요일은 금~일). */
export function periodDefault(today: string): { start: string; end: string } {
  const end = addDays(today, -1);
  return { start: weekdayMon0(today) === 0 ? addDays(end, -2) : end, end };
}

// ------------------------------------------------------------------ BIB(계정 수집 형식)
export interface BibTask {
  deviceName: string;
  /** 기기 일련번호 — 앱에서 이름을 바꿔도 그대로(2026-11-25 CG_2→CG_건식, CG_1→CG_습식 이름 변경으로 이름 대조가 끊긴 뒤 이것으로 찾는다) */
  deviceSn?: string;
  /** 시작·끝 시각(ISO, 중국 시간 +08:00). startTimeStr 은 한국시간 문자열("… UTC+9:00") */
  startTime?: string;
  endTime?: string;
  taskName: string;
  startTimeStr: string;
  endTimeStr?: string | null;
  executeResult: number;
}
export interface BibAlarm {
  deviceName?: string;
  deviceSn?: string;
  errorCode: string | number;
  eventName: string;
  /** 중국 시간(+08:00) ISO — 한국시간으로 바꿔 쓴다 */
  createTime: string;
}

/** BIB 시각 → 한국시간 "YYYY-MM-DD HH:MM:SS". 시간대(+08:00·Z)가 붙은 ISO 는 바꾸고, 없으면 이미 한국시간으로 본다. */
export function bibKst(s: string | null | undefined): string {
  if (!s) return "";
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s.trim()) && s.includes("T")) return kstString(s);
  return s.replace("T", " ").replace(/\s*UTC.*$/, "").slice(0, 19);
}

/** BIB 로봇 찾기: 일련번호가 있으면 일련번호로, 없으면 이름으로. dev 문자열은 이름(이슈 키에도 쓰는 표기). */
export type BibDevice = string | { name: string; sn?: string };

export function judgeBib(dev: BibDevice, tasks: BibTask[], alarms: BibAlarm[], start: string, end: string, j: JudgeConfig = DEFAULT_JUDGE): Note[] {
  const name = typeof dev === "string" ? dev : dev.name;
  const sn = typeof dev === "string" ? "" : (dev.sn ?? "").trim();
  const mine = (x: { deviceName?: string; deviceSn?: string }) => (sn ? x.deviceSn === sn : x.deviceName === name);
  const inPeriod = (k: string) => start <= k.slice(0, 10) && k.slice(0, 10) <= end;
  // 시각은 모두 한국시간으로 바꾸고, 기간 밖은 뺀다(조회 결과에 앞뒤 날짜가 섞여 오는 경우 대비).
  const my = tasks
    .filter(mine)
    .map((t) => ({ ...t, startTimeStr: t.startTime ? bibKst(t.startTime) : bibKst(t.startTimeStr), endTimeStr: t.endTime ? bibKst(t.endTime) : bibKst(t.endTimeStr) }))
    .filter((t) => inPeriod(t.startTimeStr))
    .sort((a, b) => a.startTimeStr.localeCompare(b.startTimeStr));
  const al = alarms
    .filter(mine)
    .map((a) => ({ ...a, createTime: bibKst(a.createTime) }))
    .filter((a) => inPeriod(a.createTime))
    .sort((a, b) => a.createTime.localeCompare(b.createTime));
  const dev_ = name;
  const notes: Note[] = [];
  // 경보: 같은 경보명은 기간 내 1줄(횟수 표기)
  const groups = new Map<string, BibAlarm[]>();
  for (const a of al) {
    const k = `${a.errorCode}\u0000${a.eventName}`;
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  for (const lst of groups.values()) {
    const { errorCode: code, eventName: name } = lst[0];
    const cnt = lst.length > 1 ? ` (${lst.length}회)` : "";
    const txt = `경보 ${tl(lst[0].createTime, start, end)} ${name}${cnt}`;
    notes.push(isOps(name, j.opsKeywords) ? note(txt, "ops") : note(txt, "fault", `bib|${dev_}|ALARM${code}`, `경보: ${name}`));
  }
  // 작업 실패·부분 성공: 작업 시간대의 경보로 원인 판단
  for (const t of my) {
    if (t.executeResult !== 2 && t.executeResult !== 5) continue;
    const s = t.startTimeStr.slice(0, 16);
    const e = (t.endTimeStr || t.startTimeStr).slice(0, 16);
    const inwin = al.filter((a) => {
      const c = a.createTime.replace("T", " ").slice(0, 16);
      return s <= c && c <= e;
    });
    const txt = `${tl(t.startTimeStr, start, end)} ${t.taskName} ${BIB_RESULT[t.executeResult]}`;
    if (inwin.length && inwin.every((a) => isOps(a.eventName, j.opsKeywords))) notes.push(note(`${txt} (원인: ${inwin[0].eventName})`, "ops"));
    else if (inwin.length) notes.push(note(`${txt} (원인 경보: ${inwin[0].eventName})`, "fault-linked"));
    else if (j.bibTaskFailFault) notes.push(note(txt, "fault", `bib|${dev_}|TASKFAIL`, "작업 실패(경보 없음)"));
    else notes.push(note(txt, "ops"));
  }
  if (!my.length && !al.length && dateRange(start, end).some((d) => !(j.noRunDays.bib ?? []).includes(weekdayMon0(d)))) notes.unshift(note("운행 기록 없음", "norun"));
  return notes;
}

// ------------------------------------------------------------------ CZ(운영포털 계정 수집 형식)
export interface CzMission {
  startTimeStamp: number;
  sceneName: string;
  status: string;
  statusDesc?: string;
  abendSubReason?: string | null;
  taskEndReason?: string | null;
}

export function judgeCz(plate: string, missions: CzMission[], start: string, end: string, j: JudgeConfig = DEFAULT_JUDGE): Note[] {
  const sd = (m: CzMission) => kstDate(new Date(m.startTimeStamp).toISOString());
  const my = missions.filter((m) => start <= sd(m) && sd(m) <= end).sort((a, b) => a.startTimeStamp - b.startTimeStamp);
  const notes: Note[] = [];
  for (const m of my) {
    const label = (start !== end ? `${md(sd(m))} ` : "") + m.sceneName.replace("POSCO ", "");
    const sub = (m.abendSubReason ?? "").trim();
    const endr = (m.taskEndReason ?? "").trim();
    if (m.status === "ABEND") {
      const reason = sub || endr;
      const txt = `${label} 비정상 종료 — ${reason}`;
      notes.push(isOps(reason, j.opsKeywords) ? note(txt, "ops") : note(txt, "fault", `cz|${plate}|${reason}`, `비정상 종료: ${reason}`));
    } else if (m.status === "STOP") {
      // 수동 중지지만 고장 메시지가 함께 남은 경우
      if (j.czStopMessageFault && sub && !isOps(sub, j.opsKeywords)) notes.push(note(`${label} 수동 중지 — 고장 메시지: ${sub}`, "fault", `cz|${plate}|${sub}`, `고장 메시지: ${sub}`));
    } else if (m.status !== "DONE") {
      notes.push(note(`${label} 상태 ${m.status} ${m.statusDesc ?? ""}`, "ops"));
    }
  }
  if (!my.length && dateRange(start, end).some((d) => !(j.noRunDays.cz ?? []).includes(weekdayMon0(d)))) notes.unshift(note("운행 기록 없음", "norun"));
  return notes;
}

// ------------------------------------------------------------------ PUDU(Wide One 데이터 — 공개 API v1 과 같은 모양)
export interface WbRobot {
  id: string;
  name: string;
}
export interface WbRun {
  robotId: string;
  startedAt: string;
  result: string;
  completionPct: number | null;
}
export interface WbIncident {
  robotId: string;
  occurredAt: string;
  message: string;
  occurrences: number | null;
}

export function judgePudu(name: string, wb: { robots: WbRobot[]; runs: WbRun[]; incidents: WbIncident[] }, start: string, end: string, j: JudgeConfig = DEFAULT_JUDGE): Note[] {
  const rid = wb.robots.find((r) => r.name === name)?.id;
  if (!rid) return [note("Wide One에 로봇 없음", "ops")];
  const inRange = (iso: string) => {
    const d = kstDate(iso);
    return start <= d && d <= end;
  };
  const my = wb.runs.filter((r) => r.robotId === rid && inRange(r.startedAt)).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const myi = wb.incidents.filter((i) => i.robotId === rid && inRange(i.occurredAt)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const notes: Note[] = [];
  // 장애: '로봇 이상(원인 불명)'은 5분 안에 운영 사유가 함께 났으면 운영으로 본다
  const opsTimes = myi.filter((i) => isOps(i.message, j.opsKeywords)).map((i) => new Date(i.occurredAt).getTime());
  const groups = new Map<string, WbIncident[]>();
  for (const i of myi) groups.set(i.message, [...(groups.get(i.message) ?? []), i]);
  for (const [msg, lst] of groups) {
    const n = lst.reduce((s, x) => s + (x.occurrences || 1), 0);
    const cnt = n > 1 ? ` (${n}회)` : "";
    const msgT = msg.replace(/\.+$/, "");
    const txt = `${tl(kstString(lst[0].occurredAt), start, end)} ${msgT}${cnt}`;
    const generic = msg.includes("이상이 발생하여 확인 중");
    const nearOps = generic && lst.every((x) => opsTimes.some((t) => Math.abs(new Date(x.occurredAt).getTime() - t) <= j.nearOpsMinutes * 60_000));
    const nt = isOps(msg, j.opsKeywords) || nearOps ? note(txt, "ops") : note(txt, "fault", `pudu|${name}|${msg}`, msgT);
    nt.ts = lst[0].occurredAt;
    notes.push(nt);
  }
  // 작업 중단(INCOMPLETE)은 운영 표시, 취소(ABORTED)는 표기하지 않음
  for (const r of my) {
    if (r.result === "INCOMPLETE" && j.puduShowIncomplete) {
      const nt = note(`${tl(kstString(r.startedAt), start, end)} 작업 중단 (완료율 ${r.completionPct || 0}%)`, "ops");
      nt.ts = r.startedAt;
      notes.push(nt);
    }
  }
  notes.sort((a, b) => new Date(a.ts!).getTime() - new Date(b.ts!).getTime());
  if (!my.some((r) => r.result !== "ABORTED")) notes.unshift(note("운행 기록 없음", "norun"));
  return notes;
}
