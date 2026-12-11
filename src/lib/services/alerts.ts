import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { getNotificationSetting, loadSettings, type DbLike } from "@/lib/db/repo";
import { KAKAO_USER_PREFIX, notifyRecipients } from "@/lib/notify/notifier";
import type { NotificationRecipient, Vendor } from "@/lib/domain/types";
import { vendorMode } from "@/lib/vendors";
import { formatDateTime, nowIso } from "@/lib/util/time";

/**
 * 운영 알림(장애 외): 워커가 10분마다 돌린다. 모두 "같은 대상에 한 번만"(notification_logs 의 kind+refId 로 판단, 억제 기록도 포함).
 * - 예정 작업 미실행: 자동 판정으로 MISSED 가 된 계획 회차(최근 MISSED_LOOKBACK_HOURS 안)를 사업장 수신자에게 통보.
 *   판정 때 로봇이 오프라인(전원 꺼짐·통신 끊김)이면 보내지 않고 '억제: 로봇 오프라인'으로 남긴다(다시 켜져도 지난 회차를 뒤늦게 보내지 않음).
 * - 장기간 무실적: 사업장 설정 noActivityHours > 0 이면, 그 시간 동안 실적(종료 시각 기준)이 없는 사용 중인 실제 로봇을 통보. 로봇당 하루 한 번.
 * 사용 중지된 사업장·로봇은 제외한다.
 */
export const MISSED_LOOKBACK_HOURS = 24;
const NO_ACTIVITY_REPEAT_HOURS = 24;

function base(): string {
  return (process.env.APP_BASE_URL || "").replace(/\/$/, "");
}

async function alreadyNotified(kind: "MISSED_RUN" | "NO_ACTIVITY" | "CONSUMABLE" | "DATA_LOSS", refIds: string[], since: string | null, db: DbLike): Promise<Set<string>> {
  if (refIds.length === 0) return new Set();
  const rows = await db
    .select({ refId: schema.notificationLogs.refId })
    .from(schema.notificationLogs)
    .where(and(eq(schema.notificationLogs.kind, kind), inArray(schema.notificationLogs.refId, refIds), ...(since ? [gte(schema.notificationLogs.at, since)] : [])));
  return new Set(rows.map((r) => r.refId!).filter(Boolean));
}

export async function notifyMissedRuns(now: string = nowIso(), db: DbLike = getDb()): Promise<number> {
  const since = new Date(new Date(now).getTime() - MISSED_LOOKBACK_HOURS * 3600_000).toISOString();
  const rows = await db
    .select({ p: schema.plannedRuns, taskName: schema.registeredTasks.name, robotName: schema.robots.name, robotActive: schema.robots.active, robotOnline: schema.robotStatus.online, site: schema.sites })
    .from(schema.plannedRuns)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.plannedRuns.siteId))
    .leftJoin(schema.registeredTasks, eq(schema.registeredTasks.id, schema.plannedRuns.taskId))
    .leftJoin(schema.robots, eq(schema.robots.id, schema.plannedRuns.robotId))
    .leftJoin(schema.robotStatus, eq(schema.robotStatus.robotId, schema.plannedRuns.robotId))
    .where(and(eq(schema.plannedRuns.status, "MISSED"), gte(schema.plannedRuns.plannedAt, since), isNull(schema.sites.retiredAt), sql`${schema.plannedRuns.reason} like '%자동 판정%'`));
  if (rows.length === 0) return 0;
  const done = await alreadyNotified("MISSED_RUN", rows.map((r) => r.p.id), null, db);
  let sent = 0;
  for (const r of rows) {
    if (done.has(r.p.id) || r.robotActive === false) continue;
    if (r.robotOnline === false) {
      await db.insert(schema.notificationLogs).values({ id: `ntf-${r.p.id}-offline`, at: now, channel: "EMAIL", recipient: "-", status: "SUPPRESSED", reason: "예정 작업 미실행 — 억제: 로봇 오프라인", kind: "MISSED_RUN", refId: r.p.id, incidentId: null });
      continue;
    }
    const setting = await getNotificationSetting(r.site.id, db);
    const tz = r.site.timezone;
    const logs = await notifyRecipients(setting, r.site.id, now, tz, { kind: "MISSED_RUN", label: "예정 작업 미실행", refId: r.p.id }, async () => ({
      subject: `[청소로봇 미실행] ${r.site.name} ${r.robotName ?? r.p.robotId} — ${r.taskName ?? r.p.taskId}`.slice(0, 150),
      title: `[예정 작업 미실행] ${r.site.name} · ${r.robotName ?? r.p.robotId}`,
      lines: [`사업장: ${r.site.name}`, `로봇: ${r.robotName ?? r.p.robotId}`, `작업: ${r.taskName ?? r.p.taskId}`, `예정: ${formatDateTime(r.p.plannedAt, tz)}`, `판정: ${r.p.reason ?? "실적 없음"}`, "안내: 로봇 상태·현장 상황을 확인하세요. 늦게 들어온 실적은 48시간 안에 자동으로 다시 맞춥니다."],
      url: `${base()}/tasks?site=${encodeURIComponent(r.site.id)}`,
    }));
    if (logs.length === 0) {
      // 수신자가 없으면 '통보 없음' 기록을 남겨 같은 회차를 다시 보지 않는다
      await db.insert(schema.notificationLogs).values({ id: `ntf-${r.p.id}-none`, at: now, channel: "EMAIL", recipient: "-", status: "SUPPRESSED", reason: "예정 작업 미실행 — 억제: 수신자 없음", kind: "MISSED_RUN", refId: r.p.id, incidentId: null });
      continue;
    }
    await db.insert(schema.notificationLogs).values(logs.map((l) => ({ ...l, incidentId: null })));
    if (logs.some((l) => l.status === "SENT" || l.status === "MOCK_SENT")) sent += 1;
  }
  return sent;
}

export async function notifyNoActivity(now: string = nowIso(), db: DbLike = getDb()): Promise<number> {
  const settings = await db.select().from(schema.notificationSettings).where(sql`${schema.notificationSettings.noActivityHours} > 0`);
  if (settings.length === 0) return 0;
  const sites = await db.select().from(schema.sites).where(and(inArray(schema.sites.id, settings.map((s) => s.siteId)), isNull(schema.sites.retiredAt)));
  let sent = 0;
  const repeatSince = new Date(new Date(now).getTime() - NO_ACTIVITY_REPEAT_HOURS * 3600_000).toISOString();
  for (const site of sites) {
    const hours = settings.find((s) => s.siteId === site.id)!.noActivityHours;
    const cutoff = new Date(new Date(now).getTime() - hours * 3600_000).toISOString();
    const robots = await db
      .select()
      .from(schema.robots)
      .where(and(eq(schema.robots.siteId, site.id), eq(schema.robots.active, true), sql`${schema.robots.vendorMeta}->>'source' = 'api'`));
    if (robots.length === 0) continue;
    const done = await alreadyNotified("NO_ACTIVITY", robots.map((r) => r.id), repeatSince, db);
    for (const robot of robots) {
      if (done.has(robot.id)) continue;
      const [last] = await db.select({ endedAt: schema.actualRuns.endedAt }).from(schema.actualRuns).where(eq(schema.actualRuns.robotId, robot.id)).orderBy(desc(schema.actualRuns.endedAt)).limit(1);
      // 실적이 한 번도 없는 로봇(등록 직후)은 통보하지 않는다 — 등록 뒤 첫 실적 전에 오해를 만들지 않도록
      if (!last) continue;
      if (last.endedAt >= cutoff) continue;
      const setting = await getNotificationSetting(site.id, db);
      const tz = site.timezone;
      const idleHours = Math.round((new Date(now).getTime() - new Date(last.endedAt).getTime()) / 3600_000);
      const logs = await notifyRecipients(setting, site.id, now, tz, { kind: "NO_ACTIVITY", label: "장기간 무실적", refId: robot.id }, async () => ({
        subject: `[청소로봇 무실적] ${site.name} ${robot.name} — ${idleHours}시간 동안 청소 실적 없음`.slice(0, 150),
        title: `[장기간 무실적] ${site.name} · ${robot.name}`,
        lines: [`사업장: ${site.name}`, `로봇: ${robot.name}`, `마지막 실적: ${formatDateTime(last.endedAt, tz)} (${idleHours}시간 전)`, `기준: ${hours}시간 동안 실적 없음(사업장 알림 설정)`, "안내: 예약이 꺼져 있거나 로봇이 멈춰 있을 수 있습니다. 로봇 상태와 예약을 확인하세요."],
        url: `${base()}/robots/${encodeURIComponent(robot.id)}`,
      }));
      if (logs.length === 0) continue;
      await db.insert(schema.notificationLogs).values(logs.map((l) => ({ ...l, incidentId: null })));
      if (logs.some((l) => l.status === "SENT" || l.status === "MOCK_SENT")) sent += 1;
    }
  }
  return sent;
}

export const CONSUMABLE_REPEAT_DAYS = 7;

/**
 * 소모품·점검 통보(kind CONSUMABLE): 잔여 수명 LOW_CONSUMABLE_PCT 미만인 항목(7일에 한 번), 기한이 지난 점검 항목(한 번).
 * 사용 중지 로봇·사업장 제외. 수신자가 이 종류를 받도록 설정돼 있어야 한다.
 */
export async function notifyConsumables(now: string = nowIso(), db: DbLike = getDb()): Promise<number> {
  const { LOW_CONSUMABLE_PCT } = await import("./maintenance");
  const robots = await db
    .select({ r: schema.robots, site: schema.sites })
    .from(schema.robots)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.robots.siteId))
    .where(and(eq(schema.robots.active, true), isNull(schema.sites.retiredAt)));
  if (robots.length === 0) return 0;
  const robotIds = robots.map((x) => x.r.id);
  const low = await db.select().from(schema.maintenanceItems).where(and(inArray(schema.maintenanceItems.robotId, robotIds), sql`${schema.maintenanceItems.remainingPct} is not null and ${schema.maintenanceItems.remainingPct} < ${LOW_CONSUMABLE_PCT}`));
  // 지연 = 예정일 + 단계별 유예일(docs/27: 주간 2·월간 7·분기 14·소모품 14일)이 지남
  const { getPmSettings, isOverdue } = await import("./pm");
  const pmS = await getPmSettings(db);
  const overdue = (await db.select().from(schema.inspections).where(and(inArray(schema.inspections.robotId, robotIds), isNull(schema.inspections.doneAt), sql`${schema.inspections.dueAt} < ${now}`))).filter((i) => isOverdue(i, pmS, now));
  const refs = [...low.map((m) => `cons:${m.robotId}:${m.name}`), ...overdue.map((i) => `insp:${i.id}`)];
  if (refs.length === 0) return 0;
  const repeatSince = new Date(new Date(now).getTime() - CONSUMABLE_REPEAT_DAYS * 86400_000).toISOString();
  const doneLow = await alreadyNotified("CONSUMABLE", low.map((m) => `cons:${m.robotId}:${m.name}`), repeatSince, db);
  const doneInsp = await alreadyNotified("CONSUMABLE", overdue.map((i) => `insp:${i.id}`), null, db);
  let sent = 0;
  const send = async (robotId: string, refId: string, subject: string, title: string, lines: string[]) => {
    const rb = robots.find((x) => x.r.id === robotId)!;
    const setting = await getNotificationSetting(rb.site.id, db);
    const logs = await notifyRecipients(setting, rb.site.id, now, rb.site.timezone, { kind: "CONSUMABLE", label: "소모품·점검", refId }, async () => ({ subject: subject.slice(0, 150), title, lines, url: `${base()}/robots/${encodeURIComponent(robotId)}` }));
    if (logs.length === 0) {
      await db.insert(schema.notificationLogs).values({ id: `ntf-${refId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}-${Date.now().toString(36)}`, at: now, channel: "EMAIL", recipient: "-", status: "SUPPRESSED", reason: "소모품·점검 — 억제: 수신자 없음", kind: "CONSUMABLE", refId, incidentId: null });
      return;
    }
    await db.insert(schema.notificationLogs).values(logs.map((l) => ({ ...l, incidentId: null })));
    if (logs.some((l) => l.status === "SENT" || l.status === "MOCK_SENT")) sent += 1;
  };
  for (const m of low) {
    const ref = `cons:${m.robotId}:${m.name}`;
    if (doneLow.has(ref)) continue;
    const rb = robots.find((x) => x.r.id === m.robotId)!;
    await send(m.robotId, ref, `[청소로봇 소모품] ${rb.site.name} ${rb.r.name} — ${m.name} ${Math.round(m.remainingPct ?? 0)}%`, `[소모품 교체 필요] ${rb.site.name} · ${rb.r.name}`, [`사업장: ${rb.site.name}`, `로봇: ${rb.r.name}`, `항목: ${m.name}`, `잔여: ${Math.round(m.remainingPct ?? 0)}% (기준 ${LOW_CONSUMABLE_PCT}% 미만)`, "안내: 교체 부품을 준비하고 교체 뒤 로봇에서 잔여 수명을 초기화하세요."]);
  }
  for (const i of overdue) {
    const ref = `insp:${i.id}`;
    if (doneInsp.has(ref)) continue;
    const rb = robots.find((x) => x.r.id === i.robotId)!;
    await send(i.robotId, ref, `[청소로봇 점검 기한] ${rb.site.name} ${rb.r.name} — ${i.item}`, `[점검 기한 지남] ${rb.site.name} · ${rb.r.name}`, [`사업장: ${rb.site.name}`, `로봇: ${rb.r.name}`, `점검 항목: ${i.item}`, `기한: ${formatDateTime(i.dueAt, rb.site.timezone)}`, "안내: 점검을 마치면 Wide One 「점검」 화면에서 완료 처리하세요."]);
  }
  return sent;
}

/**
 * 데이터 수신 끊김 통보(kind DATA_LOSS, W3-12): 실제 연동 로봇(vendorMeta.source = api, 사용 중)의 마지막 수신(lastReceivedAt)이
 * 운영 설정 「수신 지연 기준」(staleThresholdMinutes)을 넘으면 사업장별로 묶어 한 번 통보하고, 다시 들어오면 복구를 한 번 통보한다.
 * lastReceivedAt 은 제조사 서버가 응답한 시각이라 로봇이 꺼져 있어도(오프라인) 갱신된다 → 멈췄다면 로봇 고장이 아니라
 * 키·권한·제조사 서버 등 연동 문제다(2026-12-08 CENOBOT 키에서 우리 장비가 빠진 사고를 14시간 뒤에야 안 것이 계기).
 * 같은 끊김은 refId `loss|로봇|끊기기 전 마지막 수신` 으로 한 번만, 복구는 `recover|…` 로 한 번만. 고객 계정에는 보내지 않는다(내부 연동 정보).
 * 처음 수신 전(lastReceivedAt 없음) 로봇, 워커가 지금 폴링하지 않는 제조사(연동을 일부러 끈 경우 등)의 로봇은 대상이 아니다.
 * 수신 시간대 밖이라 아무에게도 못 보냈으면 기록하지 않고 다음 주기에 다시 본다(새벽 끊김이 아침에 전달되도록).
 */
export const DATA_LOSS_MIN_MINUTES = 10;
const DATA_LOSS_RECOVERY_LOOKBACK_DAYS = 7;
const lossRef = (robotId: string, last: string) => `loss|${robotId}|${last}`;

/** 워커가 지금 상태를 폴링하는 제조사(worker/main.ts 의 켜짐 조건과 같다). 운영의 CENOBOT mock 은 DB 에 적재하지 않으므로 제외. */
export function polledVendors(): Vendor[] {
  const out: Vendor[] = [];
  if (vendorMode("PUDU") === "live") out.push("PUDU");
  if (vendorMode("BIB") === "live") out.push("BIB");
  const cz = vendorMode("CENOBOTS");
  if (cz === "live" || (cz === "mock" && process.env.APP_ENV !== "production")) out.push("CENOBOTS");
  return out;
}

export async function notifyDataLoss(now: string = nowIso(), db: DbLike = getDb(), vendors: Vendor[] = polledVendors()): Promise<{ lost: number; recovered: number }> {
  if (vendors.length === 0) return { lost: 0, recovered: 0 };
  const thresholdMin = Math.max((await loadSettings(db)).staleThresholdMinutes, DATA_LOSS_MIN_MINUTES);
  const cutoff = new Date(new Date(now).getTime() - thresholdMin * 60_000).toISOString();
  const rows = await db
    .select({ r: schema.robots, site: schema.sites, last: schema.robotStatus.lastReceivedAt })
    .from(schema.robots)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.robots.siteId))
    .innerJoin(schema.robotStatus, eq(schema.robotStatus.robotId, schema.robots.id))
    .where(and(eq(schema.robots.active, true), isNull(schema.sites.retiredAt), inArray(schema.robots.vendor, vendors), sql`${schema.robots.vendorMeta}->>'source' = 'api'`));
  const byId = new Map(rows.map((x) => [x.r.id, x]));

  // 고객 계정(이메일·user:아이디)에는 보내지 않는다
  const customers = await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(sql`${schema.users.role} like 'CUSTOMER%'`);
  const customerAddr = new Set(customers.flatMap((u) => [u.email.toLowerCase(), `${KAKAO_USER_PREFIX}${u.id}`]));
  const notCustomer = (r: Pick<NotificationRecipient, "address">) => (customerAddr.has(r.address.toLowerCase()) ? "고객 계정에는 내부 연동 알림을 보내지 않음" : null);

  const sendGroup = async (siteId: string, refs: string[], label: string, subject: string, title: string, lines: string[]): Promise<boolean> => {
    const site = rows.find((x) => x.site.id === siteId)!.site;
    const setting = await getNotificationSetting(siteId, db);
    const logs = await notifyRecipients(setting, siteId, now, site.timezone, { kind: "DATA_LOSS", label, refId: refs[0], extraSuppress: notCustomer }, async () => ({ subject: subject.slice(0, 150), title, lines, url: `${base()}/sites/${encodeURIComponent(siteId)}` }));
    // 보낼 수 있는 수신자가 시간대 밖이라 아무에게도 못 보냈으면 기록하지 않는다 → 시간대 안에 들어오면 그때 보낸다
    if (logs.length && logs.every((l) => l.status === "SUPPRESSED") && logs.some((l) => l.reason?.includes("수신 시간대"))) return false;
    // 묶음의 나머지 로봇(또는 수신자가 없을 때 전부)은 '통보함' 표시만 남겨 같은 끊김을 다시 보지 않는다
    const markers = (logs.length ? refs.slice(1) : refs).map((refId) => ({ id: `ntf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, at: now, channel: "EMAIL" as const, recipient: "-", status: "SUPPRESSED" as const, reason: `${label} — ${logs.length ? "같은 사업장 묶음 통보에 포함" : "억제: 수신자 없음"}`, kind: "DATA_LOSS" as const, refId, incidentId: null }));
    const all = [...logs.map((l) => ({ ...l, incidentId: null })), ...markers];
    if (all.length) await db.insert(schema.notificationLogs).values(all);
    return logs.some((l) => l.status === "SENT" || l.status === "MOCK_SENT");
  };
  const ago = (iso: string) => {
    const m = Math.round((new Date(now).getTime() - new Date(iso).getTime()) / 60_000);
    return m < 120 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
  };

  // 1) 새로 끊긴 로봇
  const lost = rows.filter((x) => x.last && x.last < cutoff);
  const doneLoss = await alreadyNotified("DATA_LOSS", lost.map((x) => lossRef(x.r.id, x.last!)), null, db);
  const fresh = lost.filter((x) => !doneLoss.has(lossRef(x.r.id, x.last!)));
  let lostSent = 0;
  for (const siteId of [...new Set(fresh.map((x) => x.site.id))]) {
    const g = fresh.filter((x) => x.site.id === siteId);
    const site = g[0].site;
    const vendors = [...new Set(g.map((x) => x.r.vendor))].join("·");
    const ok = await sendGroup(
      siteId,
      g.map((x) => lossRef(x.r.id, x.last!)),
      "데이터 수신 끊김",
      `[청소로봇 수신 끊김] ${site.name} — ${vendors} ${g.length}대 데이터가 ${thresholdMin}분 넘게 안 들어옴`,
      `[데이터 수신 끊김] ${site.name} · ${vendors} ${g.length}대`,
      [
        `사업장: ${site.name}`,
        ...g.map((x) => `로봇: ${x.r.name} (${x.r.vendor}) — 마지막 수신 ${formatDateTime(x.last!, site.timezone)} (${ago(x.last!)} 전)`),
        `기준: 마지막 수신 뒤 ${thresholdMin}분(운영 설정 「수신 지연 기준」)`,
        "안내: 로봇이 꺼진 것만으로는 생기지 않습니다(제조사 서버가 응답하면 오프라인이어도 수신됨). 제조사 API 키·권한·제조사 서버 장애를 확인하세요. 그동안 화면의 상태는 마지막 값이고 실적·장애가 들어오지 않습니다.",
      ],
    );
    if (ok) lostSent += 1;
  }

  // 2) 복구: 최근 끊김 통보 중 지금 다시 들어오는 로봇
  const since = new Date(new Date(now).getTime() - DATA_LOSS_RECOVERY_LOOKBACK_DAYS * 86400_000).toISOString();
  const lossLogs = await db
    .selectDistinct({ refId: schema.notificationLogs.refId })
    .from(schema.notificationLogs)
    .where(and(eq(schema.notificationLogs.kind, "DATA_LOSS"), gte(schema.notificationLogs.at, since), sql`${schema.notificationLogs.refId} like 'loss|%'`));
  const lossRefs = lossLogs.map((l) => l.refId!).filter(Boolean);
  const doneRec = await alreadyNotified("DATA_LOSS", lossRefs.map((r) => `recover|${r.slice(5)}`), null, db);
  const back = lossRefs
    .map((ref) => {
      const [, robotId, lostAt] = ref.split("|");
      const x = byId.get(robotId);
      return x && x.last && x.last > lostAt && x.last >= cutoff && !doneRec.has(`recover|${robotId}|${lostAt}`) ? { x, lostAt } : null;
    })
    .filter((v): v is NonNullable<typeof v> => !!v);
  let recSent = 0;
  for (const siteId of [...new Set(back.map((b) => b.x.site.id))]) {
    const g = back.filter((b) => b.x.site.id === siteId);
    const site = g[0].x.site;
    const vendors = [...new Set(g.map((b) => b.x.r.vendor))].join("·");
    const ok = await sendGroup(
      siteId,
      g.map((b) => `recover|${b.x.r.id}|${b.lostAt}`),
      "데이터 수신 복구",
      `[청소로봇 수신 복구] ${site.name} — ${vendors} ${g.length}대 데이터가 다시 들어옴`,
      `[데이터 수신 복구] ${site.name} · ${vendors} ${g.length}대`,
      [
        `사업장: ${site.name}`,
        ...g.map((b) => `로봇: ${b.x.r.name} (${b.x.r.vendor}) — 끊김 ${formatDateTime(b.lostAt, site.timezone)} → 복구 ${formatDateTime(b.x.last!, site.timezone)}`),
        "안내: 끊긴 동안의 작업 실적은 다음 동기화에서 최근 이력을 다시 읽어 채웁니다. 길게 끊겼다면 실적 화면에서 빠진 날이 없는지 확인하세요.",
      ],
    );
    if (ok) recSent += 1;
  }
  return { lost: lostSent, recovered: recSent };
}
