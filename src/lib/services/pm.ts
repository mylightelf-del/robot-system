import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import type { User } from "@/lib/domain/types";
import { accessibleSiteIds, assertActive, assertSiteAccess, isCustomer } from "@/lib/auth/authz";
import { getDb, schema } from "@/lib/db/client";
import type { DbLike } from "@/lib/db/repo";
import { DEFAULT_PM_SETTINGS, PM_STAGES, STAGE_INTERVAL, STAGE_LABEL, TEMPLATES, templateFor, type PmSettings, type PmStage } from "@/lib/pm/templates";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/util/errors";
import { newId } from "@/lib/util/random";
import { nowIso } from "@/lib/util/time";
import { audit } from "./audit";

/**
 * 점검(PM) 관리(docs/27, W5-2~W5-5).
 * - 계획 = 기종 템플릿(주간 7·월간 30·분기 90일) + 로봇별 예외(pm_overrides: 끄기·주기 변경).
 * - 예정 생성(워커 1시간마다, 멱등): 로봇·단계마다 미완료 건이 없고 「마지막 완료일(없으면 오늘) + 주기」가 미리 만들 기간 안이면 1건.
 * - 소모품 교체: 제조사 API 잔여 수명 ≤ 기준(%) 이면 「소모품 교체: 항목」 1건(같은 미완료 건이 있으면 생략).
 * - 지연 = 미완료 && 예정일 + 단계별 유예일 < 지금.
 */
const DAY = 86400_000;

export async function getPmSettings(db: DbLike = getDb()): Promise<PmSettings> {
  const row = await db.query.pmSettings.findFirst({ where: eq(schema.pmSettings.id, "default") });
  const d = (row?.data ?? {}) as Partial<PmSettings>;
  return { ...DEFAULT_PM_SETTINGS, ...d, grace: { ...DEFAULT_PM_SETTINGS.grace, ...(d.grace ?? {}) } };
}

export function isOverdue(i: { doneAt: string | null; dueAt: string; stage?: string | null }, s: PmSettings, now: string): boolean {
  if (i.doneAt) return false;
  // 단계 없는 수기·옛 점검은 예정일이 지나면 바로 지연(종전 규칙)
  const grace = i.stage ? (s.grace[i.stage as PmStage] ?? 0) : 0;
  return new Date(i.dueAt).getTime() + grace * DAY < new Date(now).getTime();
}

/** 로봇의 단계별 계획(템플릿 + 예외). */
export async function robotPlan(robot: { id: string; model: string }, db: DbLike = getDb()) {
  const tpl = templateFor(robot.model);
  if (!tpl) return [];
  const ov = await db.select().from(schema.pmOverrides).where(eq(schema.pmOverrides.robotId, robot.id));
  return PM_STAGES.map((stage) => {
    const o = ov.find((x) => x.stage === stage);
    return { stage, label: STAGE_LABEL[stage], items: tpl[stage as Exclude<PmStage, "CONSUMABLE">], intervalDays: o?.intervalDays ?? STAGE_INTERVAL[stage as Exclude<PmStage, "CONSUMABLE">], enabled: o ? o.enabled : true, note: o?.note ?? null };
  });
}

/** 워커: 예정 점검·소모품 교체 점검 만들기(멱등). 만든 건수. */
export async function generatePmInspections(now: string = nowIso(), db: DbLike = getDb()): Promise<{ created: number; consumables: number }> {
  const s = await getPmSettings(db);
  const robots = await db
    .select({ r: schema.robots })
    .from(schema.robots)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.robots.siteId))
    .where(and(eq(schema.robots.active, true), isNull(schema.sites.retiredAt)));
  let created = 0;
  let consumables = 0;
  const nowMs = new Date(now).getTime();
  for (const { r } of robots) {
    const plan = await robotPlan(r, db);
    if (!plan.length) continue;
    const mine = await db.select().from(schema.inspections).where(and(eq(schema.inspections.robotId, r.id)));
    for (const p of plan) {
      if (!p.enabled) continue;
      const rows = mine.filter((i) => i.stage === p.stage);
      if (rows.some((i) => !i.doneAt)) continue;
      const lastDone = rows.map((i) => i.doneAt!).sort().at(-1);
      const due = new Date((lastDone ? new Date(lastDone).getTime() : nowMs) + p.intervalDays * DAY);
      if (due.getTime() > nowMs + s.horizonDays * DAY) continue;
      await db.insert(schema.inspections).values({ id: newId("insp"), siteId: r.siteId, robotId: r.id, item: p.label, dueAt: due.toISOString(), doneAt: null, doneBy: null, note: null, stage: p.stage, checklist: p.items.map((label) => ({ label, ok: false })) });
      created += 1;
    }
    // 소모품 교체(API 잔여 수명)
    const low = await db.select().from(schema.maintenanceItems).where(eq(schema.maintenanceItems.robotId, r.id));
    for (const m of low) {
      if (m.remainingPct === null || m.remainingPct > s.consumablePct) continue;
      const name = m.name.replace(/\s*잔여 수명$/, "");
      const item = `${STAGE_LABEL.CONSUMABLE}: ${name}`;
      if (mine.some((i) => i.stage === "CONSUMABLE" && i.item === item && !i.doneAt)) continue;
      await db.insert(schema.inspections).values({ id: newId("insp"), siteId: r.siteId, robotId: r.id, item, dueAt: now, doneAt: null, doneBy: null, note: `잔여 ${Math.round(m.remainingPct)}% (기준 ${s.consumablePct}% 이하)`, stage: "CONSUMABLE", checklist: [{ label: `${name} 교체`, ok: false }, { label: "교체 뒤 로봇에서 잔여 수명 초기화", ok: false }] });
      consumables += 1;
    }
  }
  return { created, consumables };
}

export type PmStatus = "OVERDUE" | "DUE" | "DONE";
export interface PmRow {
  id: string;
  siteId: string;
  siteName: string;
  robotId: string;
  robotName: string;
  model: string;
  item: string;
  stage: string | null;
  dueAt: string;
  doneAt: string | null;
  doneByName: string | null;
  note: string | null;
  checklist: { label: string; ok: boolean }[];
  status: PmStatus;
}

/** 점검 목록(사용자 접근 사업장만): 지연·예정(미리 만들 기간 안) + 최근 30일 완료. */
export async function listPm(user: User, opts: { siteId?: string; now?: string } = {}): Promise<{ rows: PmRow[]; settings: PmSettings }> {
  assertActive(user);
  if (isCustomer(user)) throw new ForbiddenError("점검은 현장·본사 담당자만 볼 수 있습니다.");
  const db = getDb();
  const now = opts.now ?? nowIso();
  const s = await getPmSettings(db);
  let siteIds = await accessibleSiteIds(user, db);
  if (opts.siteId) siteIds = siteIds.filter((x) => x === opts.siteId);
  if (!siteIds.length) return { rows: [], settings: s };
  const since = new Date(new Date(now).getTime() - 30 * DAY).toISOString();
  const until = new Date(new Date(now).getTime() + s.horizonDays * DAY).toISOString();
  const rows = await db
    .select({ i: schema.inspections, r: schema.robots, site: schema.sites })
    .from(schema.inspections)
    .innerJoin(schema.robots, eq(schema.robots.id, schema.inspections.robotId))
    .innerJoin(schema.sites, eq(schema.sites.id, schema.inspections.siteId))
    .where(and(inArray(schema.inspections.siteId, siteIds), or(isNull(schema.inspections.doneAt), gte(schema.inspections.doneAt, since))));
  const users = await db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users);
  const out: PmRow[] = rows
    .filter(({ i }) => i.doneAt || i.dueAt <= until)
    .map(({ i, r, site }) => ({
      id: i.id,
      siteId: site.id,
      siteName: site.name,
      robotId: r.id,
      robotName: r.name,
      model: r.model,
      item: i.item,
      stage: i.stage ?? null,
      dueAt: i.dueAt,
      doneAt: i.doneAt,
      doneByName: i.doneBy ? (users.find((u) => u.id === i.doneBy)?.name ?? (i.doneBy === "system" ? "시스템" : i.doneBy)) : null,
      note: i.note,
      checklist: (i.checklist as { label: string; ok: boolean }[] | null) ?? [],
      status: i.doneAt ? "DONE" : isOverdue(i, s, now) ? "OVERDUE" : "DUE",
    }));
  const rank = { OVERDUE: 0, DUE: 1, DONE: 2 } as const;
  out.sort((a, b) => rank[a.status] - rank[b.status] || (a.status === "DONE" ? (b.doneAt ?? "").localeCompare(a.doneAt ?? "") : a.dueAt.localeCompare(b.dueAt)));
  return { rows: out, settings: s };
}

/** 점검 완료(현장 담당자·본사): 체크 결과와 메모. 이상(체크 안 된 항목)이 있으면 메모 필수. */
export async function completePm(user: User, inspectionId: string, input: { checked: string[]; note: string }): Promise<void> {
  assertActive(user);
  if (isCustomer(user)) throw new ForbiddenError("점검 기록은 현장·본사 담당자만 입력할 수 있습니다.");
  const db = getDb();
  const insp = await db.query.inspections.findFirst({ where: eq(schema.inspections.id, inspectionId) });
  if (!insp) throw new NotFoundError("점검을 찾을 수 없습니다.");
  await assertSiteAccess(user, insp.siteId, db);
  if (insp.doneAt) throw new ValidationError("이미 완료된 점검입니다.");
  const list = ((insp.checklist as { label: string; ok: boolean }[] | null) ?? []).map((c) => ({ label: c.label, ok: input.checked.includes(c.label) }));
  const bad = list.filter((c) => !c.ok);
  const note = input.note.trim().slice(0, 500);
  if (bad.length && !note) throw new ValidationError(`체크하지 않은 항목(${bad.length}개)의 사유·이상 내용을 메모에 적어 주세요.`);
  await db.update(schema.inspections).set({ doneAt: nowIso(), doneBy: user.id, note: note || (insp.note ?? "이상 없음"), checklist: list.length ? list : null }).where(eq(schema.inspections.id, inspectionId));
  await audit(user, { siteId: insp.siteId, robotId: insp.robotId, action: "INSPECTION:DONE", params: { inspectionId, item: insp.item, issues: bad.map((c) => c.label) }, result: "OK", detail: note || null, vendorTraceId: null }, db);
}

/** 로봇별 예외(본사): 단계 끄기·주기 변경. intervalDays null 이면 기본 주기. */
export async function setPmOverride(user: User, robotId: string, stage: PmStage, input: { enabled: boolean; intervalDays: number | null; note?: string }): Promise<void> {
  if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 점검 계획을 바꿀 수 있습니다.");
  if (!(PM_STAGES as PmStage[]).includes(stage)) throw new ValidationError("단계 값 오류");
  if (input.intervalDays !== null && !(Number.isInteger(input.intervalDays) && input.intervalDays >= 1 && input.intervalDays <= 365)) throw new ValidationError("주기는 1~365일");
  const db = getDb();
  const robot = await db.query.robots.findFirst({ where: eq(schema.robots.id, robotId) });
  if (!robot) throw new NotFoundError("로봇 없음");
  const row = { robotId, stage, enabled: input.enabled, intervalDays: input.intervalDays, note: input.note?.trim().slice(0, 200) || null, updatedAt: nowIso() };
  await db.insert(schema.pmOverrides).values(row).onConflictDoUpdate({ target: [schema.pmOverrides.robotId, schema.pmOverrides.stage], set: row });
  // 끈 단계의 미완료 예정 건은 정리(완료 기록은 유지)
  if (!input.enabled) await db.delete(schema.inspections).where(and(eq(schema.inspections.robotId, robotId), eq(schema.inspections.stage, stage), isNull(schema.inspections.doneAt)));
  await audit(user, { siteId: robot.siteId, robotId, action: "PM:OVERRIDE", params: { stage, ...input }, result: "OK", detail: null, vendorTraceId: null }, db);
}

export async function setPmSettings(user: User, input: PmSettings): Promise<void> {
  if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 바꿀 수 있습니다.");
  const ok = (n: number, lo: number, hi: number) => Number.isFinite(n) && n >= lo && n <= hi;
  for (const [k, v] of Object.entries(input.grace)) if (!ok(v, 0, 60)) throw new ValidationError(`${STAGE_LABEL[k as PmStage]} 유예일은 0~60일`);
  if (!ok(input.consumablePct, 1, 90)) throw new ValidationError("소모품 기준은 1~90%");
  if (!ok(input.horizonDays, 0, 60)) throw new ValidationError("미리 만들 기간은 0~60일");
  const data = { grace: input.grace, consumablePct: Math.round(input.consumablePct), horizonDays: Math.round(input.horizonDays) };
  await getDb().insert(schema.pmSettings).values({ id: "default", data, updatedAt: nowIso() }).onConflictDoUpdate({ target: schema.pmSettings.id, set: { data, updatedAt: nowIso() } });
  await audit(user, { siteId: null, robotId: null, action: "PM:SETTINGS", params: data, result: "OK", detail: null, vendorTraceId: null });
}

/** 관리 화면: 로봇별 계획 표(본사). */
export async function pmPlanTable(user: User) {
  if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 볼 수 있습니다.");
  const db = getDb();
  const robots = await db
    .select({ r: schema.robots, site: schema.sites })
    .from(schema.robots)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.robots.siteId))
    .where(and(eq(schema.robots.active, true), isNull(schema.sites.retiredAt)));
  const out = [];
  for (const { r, site } of robots) {
    const plan = await robotPlan(r, db);
    if (plan.length) out.push({ robotId: r.id, robotName: r.name, siteName: site.name, model: r.model, plan: plan.map((p) => ({ stage: p.stage, label: p.label, intervalDays: p.intervalDays, enabled: p.enabled })) });
  }
  return out.sort((a, b) => a.siteName.localeCompare(b.siteName) || a.robotName.localeCompare(b.robotName));
}

/** 일상 점검표(기록 안 함 — 현장 체크리스트). */
export const dailyChecklists = () => TEMPLATES.map((t) => ({ label: t.label, items: t.daily }));
