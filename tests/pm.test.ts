import { beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { completePm, generatePmInspections, getPmSettings, isOverdue, listPm, setPmOverride, setPmSettings } from "@/lib/services/pm";
import { templateFor } from "@/lib/pm/templates";
import { getDb, resetAndSeed, schema, user } from "./helpers";

/** 점검(PM, docs/27) — 시험 DB 샘플 로봇(MT1·CC1·L4 계획 있음, BG1 계획 없음). */
const NOW = "2026-12-05T01:00:00.000Z";
const open = (robotId: string, stage: string) => getDb().select().from(schema.inspections).where(and(eq(schema.inspections.robotId, robotId), eq(schema.inspections.stage, stage), isNull(schema.inspections.doneAt)));

describe("점검(PM)", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  it("기종 템플릿: CC1_PRO→CC1, MT1·L4·J40, 그 밖(BG1)은 계획 없음", () => {
    expect(templateFor("CC1_PRO")?.key).toBe("CC1");
    expect(templateFor("MT1")?.key).toBe("MT1");
    expect(templateFor("J40")?.label).toBe("BIB J40");
    expect(templateFor("BG1")).toBeNull();
  });

  it("예정 생성: 주간은 7일 뒤(미리 만들 기간 14일 안), 월간·분기는 아직, 다시 돌려도 중복 없음, 소모품 20% 이하 1건", async () => {
    await getDb().insert(schema.maintenanceItems).values({ id: "mnt-t-1", robotId: "PW-R-001", name: "공기 필터 잔여 수명", remainingPct: 15, source: "API" });
    const r1 = await generatePmInspections(NOW);
    expect(r1.created).toBeGreaterThan(0);
    const w = await open("PW-R-001", "WEEKLY");
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ item: "주간 점검", dueAt: "2026-12-12T01:00:00.000Z" });
    expect(w[0].checklist?.length).toBeGreaterThan(2);
    expect(await open("PW-R-001", "MONTHLY")).toHaveLength(0);
    expect(await open("PW-R-004", "WEEKLY")).toHaveLength(0); // BG1
    const c = await open("PW-R-001", "CONSUMABLE");
    expect(c.map((x) => x.item)).toEqual(["소모품 교체: 공기 필터"]);
    const r2 = await generatePmInspections(NOW);
    expect(r2).toEqual({ created: 0, consumables: 0 });
  });

  it("목록(사업장 권한)·지연(유예일)·완료(체크 안 한 항목은 메모 필수)·다음 예정은 완료일 기준", async () => {
    await generatePmInspections(NOW);
    const siteUser = await user("u-site-a");
    const { rows } = await listPm(siteUser, { now: NOW });
    expect(rows.length).toBeGreaterThan(0);
    const allowed = new Set((await getDb().select().from(schema.sitePermissions).where(eq(schema.sitePermissions.userId, "u-site-a"))).map((p) => p.siteId));
    expect(rows.every((r) => allowed.has(r.siteId))).toBe(true);
    await expect(listPm(await user("u-cust-1"))).rejects.toThrow(/현장·본사/);

    const s = await getPmSettings();
    const due = { doneAt: null, dueAt: "2026-12-12T01:00:00.000Z", stage: "WEEKLY" };
    expect(isOverdue(due, s, "2026-12-13T01:00:00.000Z")).toBe(false); // +1일
    expect(isOverdue(due, s, "2026-12-14T02:00:00.000Z")).toBe(true); // +2일 지남

    const w = (await open("PW-R-001", "WEEKLY"))[0];
    const labels = w.checklist!.map((c) => c.label);
    await expect(completePm(siteUser, w.id, { checked: labels.slice(1), note: "" })).rejects.toThrow(/메모/);
    await completePm(siteUser, w.id, { checked: labels.slice(1), note: "브러시 마모 — 교체 요청" });
    const done = (await getDb().select().from(schema.inspections).where(eq(schema.inspections.id, w.id)))[0];
    expect(done.checklist?.filter((c) => !c.ok).map((c) => c.label)).toEqual([labels[0]]);
    const later = new Date(new Date(done.doneAt!).getTime() + 1000).toISOString();
    await generatePmInspections(later);
    const next = (await open("PW-R-001", "WEEKLY"))[0];
    expect(new Date(next.dueAt).getTime() - new Date(done.doneAt!).getTime()).toBe(7 * 86400_000);
  });

  it("로봇별 예외: 끄면 미완료 예정 정리·다시 안 만듦, 주기 변경, 기준 검증·본사만", async () => {
    const hq = await user("u-hq");
    await generatePmInspections(NOW);
    await setPmOverride(hq, "PW-R-001", "WEEKLY", { enabled: false, intervalDays: null });
    expect(await open("PW-R-001", "WEEKLY")).toHaveLength(0);
    await generatePmInspections(NOW);
    expect(await open("PW-R-001", "WEEKLY")).toHaveLength(0);
    await setPmOverride(hq, "PW-R-002", "MONTHLY", { enabled: true, intervalDays: 10 });
    await generatePmInspections(NOW);
    expect(await open("PW-R-002", "MONTHLY")).toHaveLength(1);
    await expect(setPmOverride(await user("u-site-a"), "PW-R-001", "WEEKLY", { enabled: true, intervalDays: null })).rejects.toThrow(/본사/);
    await expect(setPmSettings(hq, { grace: { WEEKLY: 99, MONTHLY: 7, QUARTERLY: 14, CONSUMABLE: 14 }, consumablePct: 20, horizonDays: 14 })).rejects.toThrow(/0~60/);
    await setPmSettings(hq, { grace: { WEEKLY: 1, MONTHLY: 3, QUARTERLY: 7, CONSUMABLE: 7 }, consumablePct: 30, horizonDays: 7 });
    expect((await getPmSettings()).consumablePct).toBe(30);
  });
});
