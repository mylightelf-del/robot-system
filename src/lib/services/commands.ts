import { isLiveRobot, READ_ONLY_VENDORS } from "@/lib/vendors";
import { and, desc, eq, gt, inArray, notInArray } from "drizzle-orm";
import type { Command, CommandOrigin, CommandType, User } from "@/lib/domain/types";
import { ALLOWED_BY_STATUS } from "@/lib/domain/commands";
import { accessibleSiteIds, assertActive, assertCommandAllowed, assertRobotAccess, assertSiteAccess, isCustomer } from "@/lib/auth/authz";
import { getDb, schema } from "@/lib/db/client";
import { getRobot, getStatus, listSitesByIds, listUsers, listZonesByFloor, loadSettings, robotMapFloor, type DbLike } from "@/lib/db/repo";
import { getAdapter } from "@/lib/vendors";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/util/errors";
import { newId } from "@/lib/util/random";
import { addMinutes, nowIso } from "@/lib/util/time";
import { audit } from "./audit";

export interface IssueCommandInput {
  robotId: string;
  type: CommandType;
  params?: Record<string, unknown>;
  /** 샘플 시뮬레이션 시나리오. 실제 어댑터에서는 무시된다. */
  simulation?: "NORMAL" | "LOST_RESPONSE" | "REJECTED";
  /** 같은 버튼 중복 클릭 방지용 클라이언트 키(선택. 앱 API 는 필수). */
  idempotencyKey?: string;
  /** 어느 입구(웹/앱)·기기에서 낸 명령인지. 명령 행과 감사 기록에 남는다. */
  origin?: CommandOrigin;
}

const PENDING: Command["state"][] = ["REQUESTED", "ACCEPTED", "EXECUTING"];
const START_LIKE: Command["type"][] = ["START_TASK", "RESUME", "AREA_CLEAN"];
/** 실제 로봇에 명령을 보낼 때 허용하는 상태 나이(폴링 60초 주기의 5배). */
const LIVE_STATUS_MAX_AGE_MS = 5 * 60_000;

/**
 * 영역 청소 명령 검증: 지도 버전 일치, 모서리 좌표 존재, 다각형이 지도 범위 안, L 시리즈는 SWEEP 만.
 * 하나라도 어긋나면 전송하지 않는다.
 */
export async function validateAreaParams(robotId: string, params: Record<string, unknown>, db: DbLike = getDb()): Promise<{ zoneIds: string[]; polygon: [number, number][] | null; mapVersionId: string }> {
  const robot = await getRobot(robotId, db);
  if (!robot) throw new NotFoundError();
  const status = await getStatus(robot.id, db);
  // 지금 쓰는 지도가 걸린 층 기준(층을 지도별로 나눈 사업장). 구역도 그 층 것만 허용한다.
  const { floor, map: m } = await robotMapFloor(robot, status?.mapVersionId, db);
  const map = m!;
  const mapVersionId = String(params.mapVersionId ?? "");
  if (mapVersionId !== map.id) throw new ValidationError("요청한 지도 버전이 현재 지도 버전과 다릅니다. 지도를 새로 고친 뒤 다시 지정하세요.");
  if (status?.mapVersionId && status.mapVersionId !== map.id) throw new ValidationError("로봇이 보고한 지도 버전이 현재 지도와 다릅니다(지도 버전 불일치). 로봇 지도 동기화 후 가능합니다.");
  if (!map.corners) throw new ValidationError("이 지도는 모서리 좌표가 없어(구형 지도) 좌표 변환을 검증할 수 없습니다. 영역 명령을 차단합니다.");
  const mode = String(params.mode ?? "SWEEP");
  if (robot.model === "L4" && mode !== "SWEEP") throw new ValidationError("L 시리즈 임시 작업은 SWEEP 모드만 가능합니다.");
  const zoneIds = Array.isArray(params.zoneIds) ? (params.zoneIds as string[]) : [];
  const polygon = Array.isArray(params.polygon) ? (params.polygon as [number, number][]) : null;
  if (zoneIds.length === 0 && (!polygon || polygon.length < 3)) throw new ValidationError("구역을 선택하거나 사용자 정의 영역(점 3개 이상)을 지정하세요.");
  const floorZones = await listZonesByFloor(floor.id, db);
  for (const z of zoneIds) {
    if (!floorZones.some((x) => x.id === z)) throw new ValidationError("다른 층/사업장의 구역은 지정할 수 없습니다.");
  }
  if (polygon) {
    for (const [x, y] of polygon) {
      if (!(x >= 0 && x <= map.widthPx && y >= 0 && y <= map.heightPx)) throw new ValidationError("사용자 정의 영역이 지도 범위를 벗어났습니다.");
    }
  }
  return { zoneIds, polygon, mapVersionId };
}

export async function issueCommand(user: User, input: IssueCommandInput): Promise<Command> {
  const db = getDb();
  const robot = await assertRobotAccess(user, input.robotId, db);
  const type = input.type;
  const now = nowIso();
  const settings = await loadSettings(db);
  const origin: CommandOrigin = input.origin ?? { channel: "web", device: "", sessionId: null };
  /** 감사 기록 파라미터: 명령 파라미터 + 입구(웹/앱)·기기. */
  const auditParams = (p: Record<string, unknown>) => ({ ...p, origin });

  // 0) 사용 중지된 로봇 · 사업장 원격 제어 스위치(본사 관리자가 켜고 끈다) — 역할과 무관하게 거부, 감사 기록
  if (!robot.active) {
    await audit(user, { siteId: robot.siteId, robotId: robot.id, action: `COMMAND:${type}`, params: auditParams(input.params ?? {}), result: "DENIED", detail: "사용 중지된 로봇", vendorTraceId: null }, db);
    throw new ForbiddenError("사용 중지된 로봇입니다. 고급 설정에서 다시 사용 처리한 뒤 명령할 수 있습니다.");
  }
  const site = await db.query.sites.findFirst({ where: eq(schema.sites.id, robot.siteId) });
  // 조회 전용 제조사(CENOBOTS·BIB): 운영 사업장에서는 원격 제어 스위치가 켜져 있어도 명령을 만들지 않는다(요청 범위 docs/22). 샘플 사업장의 가상 로봇만 시뮬레이션 허용.
  if (READ_ONLY_VENDORS.has(robot.vendor) && !site?.isSample) {
    await audit(user, { siteId: robot.siteId, robotId: robot.id, action: `COMMAND:${type}`, params: auditParams(input.params ?? {}), result: "DENIED", detail: "조회 전용 제조사", vendorTraceId: null }, db);
    throw new ForbiddenError("이 제조사 로봇은 조회 전용으로 연동되어 있어 명령을 보낼 수 없습니다.");
  }
  if (!site?.remoteControlEnabled) {
    await audit(user, { siteId: robot.siteId, robotId: robot.id, action: `COMMAND:${type}`, params: auditParams(input.params ?? {}), result: "DENIED", detail: "사업장 원격 제어 꺼짐", vendorTraceId: null }, db);
    throw new ForbiddenError("이 사업장은 원격 제어가 꺼져 있습니다. 본사 관리자가 관리 설정 → 원격 제어에서 켤 수 있습니다.");
  }
  // 1) 권한(역할·사업장·명령별) — 거부도 감사 기록에 남긴다.
  try {
    await assertCommandAllowed(user, robot.siteId, type, db);
  } catch (e) {
    await audit(user, { siteId: robot.siteId, robotId: robot.id, action: `COMMAND:${type}`, params: auditParams(input.params ?? {}), result: "DENIED", detail: (e as Error).message, vendorTraceId: null }, db);
    throw e;
  }

  // 2) 로봇 지원 여부 · 상태 전이 규칙
  if (!robot.supportedCommands.includes(type)) throw new ValidationError("이 로봇(모델)은 해당 명령을 지원하지 않습니다.");
  const status = await getStatus(robot.id, db);
  const common = status?.common ?? "UNKNOWN";
  if (!ALLOWED_BY_STATUS[common]?.includes(type)) {
    throw new ValidationError(`현재 상태(${common})에서는 '${type}' 명령을 보낼 수 없습니다.`);
  }
  // 실제 로봇: 상태가 오래되면(폴링 실패 등) 화면의 상태를 믿고 보내지 않는다
  if (isLiveRobot(robot)) {
    const age = status?.lastReceivedAt ? Date.now() - new Date(status.lastReceivedAt).getTime() : Infinity;
    if (age > LIVE_STATUS_MAX_AGE_MS) throw new ValidationError(`로봇 상태가 ${Number.isFinite(age) ? `${Math.round(age / 60000)}분` : "한 번도"} 갱신되지 않아 명령을 보내지 않습니다. 상태가 갱신된 뒤 다시 시도하세요.`);
  }

  // 3) 중복 클릭 · 동시 명령 충돌 방지 (선 조작 우선: 처리 중 명령이 있으면 역할과 무관하게 거부)
  if (input.idempotencyKey) {
    const dup = await db.query.commands.findFirst({ where: eq(schema.commands.idempotencyKey, input.idempotencyKey) });
    if (dup) throw new ConflictError("같은 요청이 이미 처리되었습니다(중복 클릭).");
  }
  const pending = await db.query.commands.findFirst({
    where: and(eq(schema.commands.robotId, robot.id), inArray(schema.commands.state, PENDING), notInArray(schema.commands.type, ["START_TASK", "RESUME", "AREA_CLEAN"]), gt(schema.commands.expiresAt, now)),
  });
  if (pending) {
    const who = (await listUsers(db)).find((u) => u.id === pending.userId)?.name ?? pending.userId;
    throw new ConflictError(`${who} 의 '${pending.type}' 명령이 처리 중입니다. 결과 확인 후 다시 시도하세요.`);
  }
  // 시작 계열(작업 시작·재개·구역 청소)끼리는 아직 실행 확인 전(요청·접수)이거나 결과 불명인 것이 있으면 또 보내지 않는다(동시 시작·즉시 재전송 방지).
  // 실행이 확인된(EXECUTING) 시작은 막지 않는다 — 일시정지 뒤 재개처럼 정상 흐름이다.
  if (START_LIKE.includes(type)) {
    const startPending = await db.query.commands.findFirst({
      where: and(eq(schema.commands.robotId, robot.id), inArray(schema.commands.state, ["REQUESTED", "ACCEPTED", "UNKNOWN"]), inArray(schema.commands.type, START_LIKE), gt(schema.commands.expiresAt, now)),
    });
    if (startPending) {
      const who = (await listUsers(db)).find((u) => u.id === startPending.userId)?.name ?? startPending.userId;
      throw new ConflictError(`${who} 의 '${startPending.type}' 명령이 ${startPending.state === "UNKNOWN" ? "결과 불명 상태입니다(로봇 상태 확인 후 만료되면 다시)" : "처리 중입니다"}. 결과 확인 후 다시 시도하세요.`);
    }
  }

  // 4) 명령별 파라미터 검증
  const params: Record<string, unknown> = { ...(input.params ?? {}) };
  if (type === "START_TASK") {
    const task = await db.query.registeredTasks.findFirst({ where: and(eq(schema.registeredTasks.id, String(params.taskId ?? "")), eq(schema.registeredTasks.robotId, robot.id)) });
    if (!task) throw new ValidationError("이 로봇에 등록된 작업만 실행할 수 있습니다.");
  }
  if (type === "AREA_CLEAN") {
    const v = await validateAreaParams(robot.id, params, db);
    params.zoneIds = v.zoneIds;
    params.polygon = v.polygon;
  }

  // 5) 명령 기록(요청) → 어댑터 전송 → 접수/거부/결과불명
  const adapter = getAdapter(robot);
  const cmd: Command = {
    id: newId("cmd"),
    userId: user.id,
    siteId: robot.siteId,
    robotId: robot.id,
    type,
    params,
    requestedAt: now,
    expiresAt: addMinutes(now, settings.commandExpiryMinutes),
    state: "REQUESTED",
    stateChangedAt: now,
    message: null,
    vendorTraceId: null,
    simulation: adapter.isSimulation ? (input.simulation ?? "NORMAL") : null,
    origin,
  };
  try {
    await db.insert(schema.commands).values({ ...cmd, idempotencyKey: input.idempotencyKey ?? null });
  } catch (e) {
    // 동시 요청이 멱등 키 유일 제약에 걸린 경우
    if (String((e as Error).message).includes("commands_idempotency_key")) throw new ConflictError("같은 요청이 이미 처리되었습니다(중복 클릭).");
    throw e;
  }

  let result: "OK" | "ERROR" = "OK";
  try {
    const res = await adapter.sendCommand(robot, cmd);
    cmd.vendorTraceId = res.vendorTraceId;
    cmd.stateChangedAt = nowIso();
    if (res.outcome === "ACCEPTED") {
      cmd.state = "ACCEPTED";
      cmd.message = `${res.message ?? "접수"} — 실행 확인 전(HTTP 접수만 완료)`;
    } else if (res.outcome === "REJECTED") {
      cmd.state = "FAILED";
      cmd.message = res.message ?? "제조사 거부";
      result = "ERROR";
    } else {
      cmd.state = "UNKNOWN";
      cmd.message = `${res.message ?? "응답 유실"} — 로봇 상태/작업 이력 확인 후 재시도 판단`;
      result = "ERROR";
    }
  } catch (e) {
    cmd.state = "UNKNOWN";
    cmd.stateChangedAt = nowIso();
    cmd.message = `전송 중 오류: ${(e as Error).message} — 결과 불명`;
    result = "ERROR";
  }
  await db.update(schema.commands).set({ state: cmd.state, stateChangedAt: cmd.stateChangedAt, message: cmd.message, vendorTraceId: cmd.vendorTraceId }).where(eq(schema.commands.id, cmd.id));
  await audit(user, { siteId: robot.siteId, robotId: robot.id, action: `COMMAND:${type}`, params: auditParams(params), result, detail: cmd.message, vendorTraceId: cmd.vendorTraceId }, db);
  return cmd;
}

/** 명령 결과를 사용자에게 보여 줄 문구. 고객에게는 제조사 원문 오류를 보여 주지 않는다(상태 요약만). 웹 액션·앱 API 공통. */
export function describeCommandResult(user: Pick<User, "role">, cmd: Pick<Command, "state" | "message">): string {
  const customerMsg: Record<string, string> = { ACCEPTED: "접수됨 — 로봇 실행 확인 중", EXECUTING: "실행 중", COMPLETED: "완료", FAILED: "로봇이 명령을 수행하지 못했습니다. 담당자에게 문의하세요.", UNKNOWN: "결과를 확인하지 못했습니다. 잠시 뒤 로봇 상태를 확인하세요.", REQUESTED: "요청됨" };
  return isCustomer(user) ? (customerMsg[cmd.state] ?? cmd.state) : `${cmd.state}: ${cmd.message ?? ""}`;
}

/** 결과 불명 명령의 재시도 판단: 만료되었으면 재전송하지 않고 새 명령으로만 가능. */
export function canRetry(cmd: Command, now: string = nowIso()): { ok: boolean; reason: string } {
  if (cmd.state !== "UNKNOWN" && cmd.state !== "FAILED") return { ok: false, reason: "재시도 대상 상태가 아닙니다." };
  if (cmd.expiresAt <= now) return { ok: false, reason: "만료된 명령은 재전송하지 않습니다. 현재 로봇 상태를 확인하고 새 명령을 내리세요." };
  return { ok: true, reason: "로봇 상태·작업 이력을 확인한 뒤 재시도할 수 있습니다." };
}

export interface CommandRow extends Command {
  userName: string;
  robotName: string;
  siteName: string;
}

export async function listCommands(user: User, opts: { siteId?: string; robotId?: string; limit?: number } = {}): Promise<CommandRow[]> {
  assertActive(user);
  const db = getDb();
  const siteIds = await accessibleSiteIds(user, db);
  if (opts.siteId) await assertSiteAccess(user, opts.siteId, db);
  const ids = opts.siteId ? [opts.siteId] : siteIds;
  if (ids.length === 0) return [];
  const customer = isCustomer(user);
  const rows = await db
    .select()
    .from(schema.commands)
    .where(and(inArray(schema.commands.siteId, ids), opts.robotId ? eq(schema.commands.robotId, opts.robotId) : undefined, customer ? eq(schema.commands.userId, user.id) : undefined))
    .orderBy(desc(schema.commands.requestedAt))
    .limit(opts.limit ?? 50);
  const users = new Map((await listUsers(db)).map((u) => [u.id, u.name]));
  const robotIds = Array.from(new Set(rows.map((r) => r.robotId)));
  const robots = robotIds.length ? new Map((await db.select({ id: schema.robots.id, name: schema.robots.name }).from(schema.robots).where(inArray(schema.robots.id, robotIds))).map((r) => [r.id, r.name])) : new Map<string, string>();
  const sites = new Map((await listSitesByIds(ids, db)).map((s) => [s.id, s.name]));
  return rows.map(({ idempotencyKey: _k, ...c }) => ({ ...c, userName: users.get(c.userId) ?? c.userId, robotName: robots.get(c.robotId) ?? c.robotId, siteName: sites.get(c.siteId) ?? c.siteId }));
}
