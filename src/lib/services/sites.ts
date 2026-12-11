import { and, eq, inArray, sql } from "drizzle-orm";
import type { User, Vendor, MapPoint } from "@/lib/domain/types";
import { getDb, schema } from "@/lib/db/client";
import { getFloor } from "@/lib/db/repo";
import { isDateKey } from "@/lib/reports/schedule";
import { assertActive, assertAdmin, canAccessSite } from "@/lib/auth/authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/util/errors";
import { nowIso } from "@/lib/util/time";
import { newId } from "@/lib/util/random";

import { audit } from "./audit";
import { createPuduApi } from "@/lib/vendors/pudu/puduAdapter";
import type { PuduMapDetail, PuduMapListItem, PuduMapElement } from "@/lib/vendors/pudu/api";

/**
 * 사업장·층·지도 관리(본사 관리자 전용). 운영 준비 단계: 샘플 적재 없이 실제 사업장을 화면에서 만든다.
 * - 사업장 생성 시 알림 설정 행을 함께 만든다(기본 중복 억제 30분·에스컬레이션 60분).
 * - 층 생성 시 빈 지도 v1(이미지 없음·모서리 없음)을 만든다. 제조사 지도를 가져오면 새 버전이 되고 현재 지도로 바뀐다.
 * - 삭제는 로봇·층이 없을 때만(이력 보존).
 */

const DEFAULT_MAP_W = 1200;
const DEFAULT_MAP_H = 800;

/** ID 는 URL 경로에 쓰이므로 ASCII 만 쓴다(한글 ID 는 경로 인코딩 문제로 접근 차단이 났던 실기 사례). 한글 이름이면 짧은 난수 ID. */
function slug(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return base.length >= 3 ? base.slice(0, 24) : `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, "0")}`;
}

export async function createSite(user: User, input: { name: string; address: string; timezone?: string }): Promise<{ id: string }> {
  assertActive(user);
  assertAdmin(user);
  const name = input.name.trim();
  if (name.length < 2) throw new ValidationError("사업장 이름은 2자 이상이어야 합니다.");
  const timezone = (input.timezone ?? "Asia/Seoul").trim() || "Asia/Seoul";
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    throw new ValidationError(`시간대 형식이 올바르지 않습니다: ${timezone} (예: Asia/Seoul)`);
  }
  const db = getDb();
  if (await db.query.sites.findFirst({ where: eq(schema.sites.name, name) })) throw new ConflictError("같은 이름의 사업장이 이미 있습니다.");
  let id = `site-${slug(name)}`;
  if (await db.query.sites.findFirst({ where: eq(schema.sites.id, id) })) id = `${id}-${newId("x").slice(-4)}`;
  await db.transaction(async (tx) => {
    await tx.insert(schema.sites).values({ id, name, address: input.address.trim(), timezone, isSample: false });
    await tx.insert(schema.notificationSettings).values({ siteId: id, dedupeMinutes: 30, escalateAfterMinutes: 60 }).onConflictDoNothing();
    await audit(user, { siteId: id, robotId: null, action: "SITE:CREATE", params: { name, timezone }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
  return { id };
}

export async function updateSite(user: User, siteId: string, input: { name?: string; address?: string; timezone?: string; installedOn?: string | null }): Promise<void> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const site = await db.query.sites.findFirst({ where: eq(schema.sites.id, siteId) });
  if (!site) throw new NotFoundError("사업장을 찾을 수 없습니다.");
  const patch: Partial<typeof site> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name.length < 2) throw new ValidationError("사업장 이름은 2자 이상이어야 합니다.");
    patch.name = name;
  }
  if (input.address !== undefined) patch.address = input.address.trim();
  if (input.timezone !== undefined) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: input.timezone });
    } catch {
      throw new ValidationError(`시간대 형식이 올바르지 않습니다: ${input.timezone}`);
    }
    patch.timezone = input.timezone;
  }
  if (input.installedOn !== undefined) {
    // 설치일 = 보고서 일정의 기준(D0). 빈 값이면 해제(자동 작성 중지). 이미 만든 보고서는 그대로 둔다.
    const v = (input.installedOn ?? "").trim();
    if (v && !isDateKey(v)) throw new ValidationError("설치일은 YYYY-MM-DD 형식의 날짜여야 합니다.");
    patch.installedOn = v || null;
  }
  await db.transaction(async (tx) => {
    await tx.update(schema.sites).set(patch).where(eq(schema.sites.id, siteId));
    await audit(user, { siteId, robotId: null, action: "SITE:UPDATE", params: patch, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
}

export async function deleteSite(user: User, siteId: string): Promise<void> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const site = await db.query.sites.findFirst({ where: eq(schema.sites.id, siteId) });
  if (!site) throw new NotFoundError("사업장을 찾을 수 없습니다.");
  const floors = await db.select({ id: schema.floors.id }).from(schema.floors).where(eq(schema.floors.siteId, siteId));
  if (floors.length) throw new ConflictError("층이 남아 있는 사업장은 삭제할 수 없습니다. 층을 먼저 삭제하세요.");
  const robots = await db.select({ id: schema.robots.id }).from(schema.robots).where(eq(schema.robots.siteId, siteId));
  if (robots.length) throw new ConflictError("로봇이 배치된 사업장은 삭제할 수 없습니다.");
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.actualRuns).where(eq(schema.actualRuns.siteId, siteId));
  if (n > 0) throw new ConflictError("실적 이력이 있는 사업장은 삭제할 수 없습니다(이력 보존).");
  await db.transaction(async (tx) => {
    await tx.delete(schema.notificationRecipients).where(eq(schema.notificationRecipients.siteId, siteId));
    await tx.delete(schema.notificationSettings).where(eq(schema.notificationSettings.siteId, siteId));
    await tx.delete(schema.sitePermissions).where(eq(schema.sitePermissions.siteId, siteId));
    await tx.delete(schema.sites).where(eq(schema.sites.id, siteId));
    await audit(user, { siteId: null, robotId: null, action: "SITE:DELETE", params: { siteId, name: site.name }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
}

export async function createFloor(user: User, siteId: string, name: string): Promise<{ id: string }> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const site = await db.query.sites.findFirst({ where: eq(schema.sites.id, siteId) });
  if (!site) throw new NotFoundError("사업장을 찾을 수 없습니다.");
  const floorName = name.trim();
  if (!floorName) throw new ValidationError("층 이름을 입력하세요(예: 1층, B1).");
  if (await db.query.floors.findFirst({ where: and(eq(schema.floors.siteId, siteId), eq(schema.floors.name, floorName)) })) throw new ConflictError("같은 이름의 층이 이미 있습니다.");
  const floorId = `${siteId}-${slug(floorName)}`;
  const mapId = `${floorId}-map-v1`;
  await db.transaction(async (tx) => {
    await tx.insert(schema.floors).values({ id: floorId, siteId, name: floorName, currentMapVersionId: mapId });
    await tx.insert(schema.mapVersions).values({ id: mapId, floorId, version: 1, widthPx: DEFAULT_MAP_W, heightPx: DEFAULT_MAP_H, corners: null });
    await audit(user, { siteId, robotId: null, action: "FLOOR:CREATE", params: { floorId, name: floorName }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
  return { id: floorId };
}

export async function renameFloor(user: User, floorId: string, name: string): Promise<void> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const floor = await db.query.floors.findFirst({ where: eq(schema.floors.id, floorId) });
  if (!floor) throw new NotFoundError("층을 찾을 수 없습니다.");
  const floorName = name.trim();
  if (!floorName) throw new ValidationError("층 이름을 입력하세요.");
  await db.transaction(async (tx) => {
    await tx.update(schema.floors).set({ name: floorName }).where(eq(schema.floors.id, floorId));
    await audit(user, { siteId: floor.siteId, robotId: null, action: "FLOOR:RENAME", params: { floorId, name: floorName }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
}

export async function deleteFloor(user: User, floorId: string): Promise<void> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const floor = await db.query.floors.findFirst({ where: eq(schema.floors.id, floorId) });
  if (!floor) throw new NotFoundError("층을 찾을 수 없습니다.");
  const robots = await db.select({ id: schema.robots.id }).from(schema.robots).where(eq(schema.robots.floorId, floorId));
  if (robots.length) throw new ConflictError("로봇이 배치된 층은 삭제할 수 없습니다. 로봇을 먼저 이동하세요.");
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.actualRuns).where(eq(schema.actualRuns.floorId, floorId));
  if (n > 0) throw new ConflictError("실적 이력이 있는 층은 삭제할 수 없습니다(이력 보존).");
  // 설치 보고서에 지도가 실린 층은 지도·이미지를 보존해야 하므로 삭제하지 않는다(보고서는 보존 기한 없음)
  const [inReport] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.reportVersions)
    .where(sql`${schema.reportVersions.aggregates} -> 'installation' -> 'maps' @> ${JSON.stringify([{ floorId }])}::jsonb`);
  if ((inReport?.n ?? 0) > 0) throw new ConflictError("보고서에 지도가 실린 층은 삭제할 수 없습니다(보고서 보존).");
  await db.transaction(async (tx) => {
    await tx.delete(schema.zones).where(eq(schema.zones.floorId, floorId));
    // floors.current_map_version_id 는 FK 가 아니므로 지도 버전을 먼저 지운 뒤 층을 지운다
    await tx.delete(schema.mapVersions).where(eq(schema.mapVersions.floorId, floorId));
    await tx.delete(schema.floors).where(eq(schema.floors.id, floorId));
    await audit(user, { siteId: floor.siteId, robotId: null, action: "FLOOR:DELETE", params: { floorId, name: floor.name }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
}

// ---- 제조사 지도 가져오기 (PUDU) ----

/** 이 사업장에 등록된 PUDU 로봇 중 하나로 매장 지도 목록을 조회한다(지도는 매장 단위). */
async function puduContextForSite(siteId: string): Promise<{ sn: string; shopId: string }> {
  const robots = await getDb()
    .select()
    .from(schema.robots)
    .where(and(eq(schema.robots.siteId, siteId), eq(schema.robots.vendor, "PUDU"), eq(schema.robots.active, true), sql`${schema.robots.vendorMeta}->>'source' = 'api'`));
  const r = robots.find((x) => x.vendorMeta?.shopId);
  if (!r) throw new ValidationError("이 사업장에 PUDU API 로 등록한 로봇이 없어 지도 목록을 조회할 수 없습니다. 먼저 로봇을 등록·배치하세요.");
  return { sn: r.vendorRobotId, shopId: String(r.vendorMeta!.shopId) };
}

/** 층 기준 PUDU 조회 대상: 그 층에 배치된 로봇(매장이 다를 수 있으므로) → 없으면 사업장의 로봇. */
async function puduContextForFloor(floor: { id: string; siteId: string }): Promise<{ sn: string; shopId: string }> {
  const robots = await getDb()
    .select()
    .from(schema.robots)
    .where(and(eq(schema.robots.floorId, floor.id), eq(schema.robots.vendor, "PUDU"), eq(schema.robots.active, true), sql`${schema.robots.vendorMeta}->>'source' = 'api'`));
  const r = robots.find((x) => x.vendorMeta?.shopId);
  return r ? { sn: r.vendorRobotId, shopId: String(r.vendorMeta!.shopId) } : puduContextForSite(floor.siteId);
}


/** 제조사 지도 요소 → 지점·금지 구역(px). 실기 유형: source(return_point)·charging_pile·chargeWorkStation·maintenance 는 [x,y,yaw](m, rad), forbidden 은 평면 폴리곤. */
export function extractMapElements(detail: PuduMapDetail, toPx: (x: number, y: number) => [number, number]): { points: MapPoint[]; forbidden: [number, number][][] } {
  const points: MapPoint[] = [];
  const forbidden: [number, number][][] = [];
  const typeOf = (e: PuduMapElement): MapPoint["type"] | null => {
    const t = e.type.toLowerCase();
    if (t === "charging_pile") return "CHARGING";
    if (t === "chargeworkstation") return "WORKSTATION";
    if (t === "maintenance") return "MAINTENANCE";
    if (t === "source") return "RETURN";
    return null;
  };
  for (const e of detail.element_list ?? []) {
    if (!Array.isArray(e.vector_list)) continue;
    if (e.type === "forbidden" && e.vector_list.length >= 6) {
      const poly: [number, number][] = [];
      for (let k = 0; k + 1 < e.vector_list.length; k += 2) poly.push(toPx(e.vector_list[k], e.vector_list[k + 1]));
      forbidden.push(poly);
      continue;
    }
    const t = typeOf(e);
    if (!t || e.vector_list.length < 2) continue;
    const [px, py] = toPx(e.vector_list[0], e.vector_list[1]);
    const yaw = typeof e.vector_list[2] === "number" ? Math.round((e.vector_list[2] * 180) / Math.PI) : null;
    points.push({ type: t, name: e.name || (t === "CHARGING" ? "충전소" : t === "WORKSTATION" ? "워크스테이션" : t === "MAINTENANCE" ? "유지보수 지점" : "반환 지점"), x: px, y: py, yawDeg: yaw, vendorType: e.type });
  }
  return { points, forbidden };
}

export async function listPuduMapsForSite(user: User, siteId: string): Promise<{ shopId: string; maps: PuduMapListItem[] }> {
  assertActive(user);
  assertAdmin(user);
  const ctx = await puduContextForSite(siteId);
  const page = await createPuduApi().listMaps(ctx.sn);
  const maps = (page.list ?? []).slice().sort((a, b) => Number(a.floor) - Number(b.floor) || a.name.localeCompare(b.name));
  return { shopId: String(page.shop_id ?? ctx.shopId), maps };
}

/** 다각형 면적(m², 신발끈 공식). 좌표는 [x1,y1,x2,y2,…]. */
export function polygonAreaM2(flat: number[]): number {
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.round(Math.abs(s) / 2 * 10) / 10;
}

/**
 * PUDU 지도를 이 층의 새 지도 버전으로 가져온다: 이미지 URL·해상도·원점·크기 저장, area 요소를 구역으로 변환(m → px).
 * 가져온 뒤 이 층의 현재 지도가 되고, 로봇 위치는 이 지도 위에 실제 좌표로 그려진다.
 */
export async function importPuduMap(user: User, floorId: string, mapName: string): Promise<{ mapVersionId: string; version: number; zones: number; imageStored: boolean; imageError?: string }> {
  assertActive(user);
  assertAdmin(user);
  return importPuduMapAs(user, floorId, mapName);
}

type MapActor = Pick<User, "id" | "name">;

async function importPuduMapAs(user: MapActor, floorId: string, mapName: string, shopHint?: string): Promise<{ mapVersionId: string; version: number; zones: number; imageStored: boolean; imageError?: string }> {
  const db = getDb();
  const floor = await db.query.floors.findFirst({ where: eq(schema.floors.id, floorId) });
  if (!floor) throw new NotFoundError("층을 찾을 수 없습니다.");
  const shopId = shopHint ?? (await puduContextForFloor(floor)).shopId;
  const detail: PuduMapDetail = await createPuduApi().mapDetail(shopId, mapName);
  if (!detail?.url || !detail.width || !detail.height || !detail.resolution || !Array.isArray(detail.origin) || detail.origin.length < 2) {
    throw new ValidationError("지도 상세 응답에 이미지·크기·해상도·원점이 모두 있지 않아 가져오지 않습니다.");
  }
  const origin: [number, number] = [Number(detail.origin[0]), Number(detail.origin[1])];
  const res = Number(detail.resolution);
  const existing = await db.select({ version: schema.mapVersions.version }).from(schema.mapVersions).where(eq(schema.mapVersions.floorId, floorId));
  const version = existing.reduce((m, r) => Math.max(m, r.version), 0) + 1;
  const mapVersionId = `${floorId}-map-v${version}`;
  const toPx = (x: number, y: number): [number, number] => [Math.round((x - origin[0]) / res), Math.round(detail.height - (y - origin[1]) / res)];
  const areas = (detail.element_list ?? []).filter((e) => e.type === "area" && Array.isArray(e.vector_list) && e.vector_list.length >= 6);
  const zoneRows = areas.map((a, i) => {
    const poly: [number, number][] = [];
    for (let k = 0; k + 1 < a.vector_list.length; k += 2) poly.push(toPx(a.vector_list[k], a.vector_list[k + 1]));
    return { id: `zone-${floorId}-v${version}-${i + 1}`, floorId, name: a.name || `구역 ${i + 1}`, polygon: poly, areaM2: polygonAreaM2(a.vector_list), vendorElementId: a.id };
  });
  const vendor: Vendor = "PUDU";
  const elements = extractMapElements(detail, toPx);
  await db.transaction(async (tx) => {
    await tx.insert(schema.mapVersions).values({
      id: mapVersionId,
      floorId,
      version,
      widthPx: detail.width,
      heightPx: detail.height,
      points: elements.points,
      forbidden: elements.forbidden,
      // 모서리(월드 m): 좌하 = 원점, 우상 = 원점 + 크기×해상도
      corners: { bl: [origin[0], origin[1]], tl: [origin[0], origin[1] + detail.height * res], tr: [origin[0] + detail.width * res, origin[1] + detail.height * res], br: [origin[0] + detail.width * res, origin[1]] },
      vendor,
      vendorMapName: detail.map_name || mapName,
      imageUrl: detail.url,
      resolution: res,
      origin,
    });
    // 구역은 층 단위로 관리하므로 기존(샘플/이전 지도) 구역을 새 지도의 구역으로 교체한다. 등록 작업의 zoneIds 는 비워 둔다(PUDU 작업은 제조사 작업 ID 기준).
    await tx.delete(schema.zones).where(eq(schema.zones.floorId, floorId));
    if (zoneRows.length) await tx.insert(schema.zones).values(zoneRows.map(({ vendorElementId, ...z }) => ({ ...z, vendorZoneId: vendorElementId ?? null })));
    await tx.update(schema.floors).set({ currentMapVersionId: mapVersionId }).where(eq(schema.floors.id, floorId));
    await audit(user, { siteId: floor.siteId, robotId: null, action: "FLOOR:IMPORT_VENDOR_MAP", params: { floorId, vendor, mapName, version, zones: zoneRows.length, width: detail.width, height: detail.height, resolution: res, origin }, result: "OK", detail: null, vendorTraceId: null }, tx);
  });
  // 이미지 자체 보관(실패해도 가져오기는 성공으로 두고 원본 URL 을 그대로 참조한다 — 관리 화면에서 다시 받기 가능)
  const stored = await storeMapImage(mapVersionId, detail.url);
  return { mapVersionId, version, zones: zoneRows.length, imageStored: stored.ok, imageError: stored.ok ? undefined : stored.error };
}

/** PUDU 지도 이름 → 층 이름: "-2#6#아산탕정지하2층_1" → "아산탕정지하2층_1"(# 앞의 층·건물 번호는 뗀다). */
export function puduFloorName(mapName: string): string {
  const parts = mapName.split("#").map((x) => x.trim()).filter(Boolean);
  return (parts[parts.length - 1] ?? mapName).slice(0, 60) || mapName;
}

/**
 * 층을 지도별로 나누기(사용자 결정 2026-12-09): PUDU 로봇이 쓰는 지도가 사업장 어느 층에도 없으면 그 지도의 층을 만들어 가져온다.
 * - 등록 층이 아직 제조사 지도가 없는 샘플 층이면 그 층에 가져온다(층을 늘리지 않음).
 * - 아니면 지도 이름으로 층(이름 = puduFloorName)을 찾고, 없으면 새로 만든다.
 * - 이 시스템의 층·지도만 바꾼다. 로봇의 등록 층·로봇 자체 지도는 바꾸지 않는다(로봇은 지금 쓰는 지도의 층에 보인다).
 * 대상: 상태 동기화가 '지도 불일치'(mapVersionId = "pudu:<이름>")로 남긴 로봇.
 */
export async function syncPuduFloorMaps(): Promise<{ ok: boolean; detail: string; imported: number; pending: string[] }> {
  const db = getDb();
  const actor: MapActor = { id: "system", name: "시스템(PUDU 지도 자동 가져오기)" };
  const rows = await db
    .select({ robot: schema.robots, mapVersionId: schema.robotStatus.mapVersionId })
    .from(schema.robots)
    .innerJoin(schema.robotStatus, eq(schema.robotStatus.robotId, schema.robots.id))
    .where(and(eq(schema.robots.vendor, "PUDU"), eq(schema.robots.active, true), sql`${schema.robotStatus.mapVersionId} like 'pudu:%'`));
  const notes: string[] = [];
  const pending: string[] = [];
  let imported = 0;
  const done = new Set<string>();
  for (const { robot, mapVersionId } of rows) {
    const mapName = String(mapVersionId).slice("pudu:".length);
    const key = `${robot.siteId}|${mapName}`;
    if (!mapName || done.has(key)) continue;
    done.add(key);
    try {
      const floors = await db.select().from(schema.floors).where(eq(schema.floors.siteId, robot.siteId));
      const maps = floors.length ? await db.select().from(schema.mapVersions).where(inArray(schema.mapVersions.id, floors.map((f) => f.currentMapVersionId))) : [];
      const mapOf = (f: { currentMapVersionId: string }) => maps.find((m) => m.id === f.currentMapVersionId);
      if (floors.some((f) => mapOf(f)?.vendor === "PUDU" && mapOf(f)?.vendorMapName === mapName)) continue; // 이미 있음(다음 상태 동기화 때 그 층에 그려진다)
      const shop = robot.vendorMeta?.shopId ? String(robot.vendorMeta.shopId) : (await puduContextForSite(robot.siteId)).shopId;
      // 클라우드에 지도 그림이 없으면(로봇에만 있는 지도 — 실측: url 없음·크기 0) 층을 만들지 않는다. 클라우드에 올라오면 다음 동기화 때 들어온다.
      const detail = await createPuduApi().mapDetail(shop, mapName);
      if (!detail?.url || !detail.width || !detail.height || !detail.resolution) {
        pending.push(puduFloorName(mapName));
        continue;
      }
      const home = floors.find((f) => f.id === robot.floorId);
      const name = puduFloorName(mapName);
      let floorId: string;
      if (home && !(mapOf(home)?.vendor && mapOf(home)?.imageUrl)) floorId = home.id;
      else {
        const same = floors.find((f) => f.name === name);
        if (same) floorId = same.id;
        else {
          floorId = `${robot.siteId}-${slug(name) || newId("fl").slice(-6)}`;
          if (floors.some((f) => f.id === floorId)) floorId = `${floorId}-${newId("x").slice(-4)}`;
          const mapId = `${floorId}-map-v1`;
          await db.transaction(async (tx) => {
            await tx.insert(schema.floors).values({ id: floorId, siteId: robot.siteId, name, currentMapVersionId: mapId });
            await tx.insert(schema.mapVersions).values({ id: mapId, floorId, version: 1, widthPx: DEFAULT_MAP_W, heightPx: DEFAULT_MAP_H, corners: null });
            await audit(actor, { siteId: robot.siteId, robotId: null, action: "FLOOR:CREATE", params: { floorId, name, auto: true, mapName }, result: "OK", detail: null, vendorTraceId: null }, tx);
          });
        }
      }
      const r = await importPuduMapAs(actor, floorId, mapName, shop);
      imported += 1;
      notes.push(`${name}: 가져옴 v${r.version}`);
    } catch (e) {
      notes.push(`${mapName}: 실패 — ${(e as Error).message}`);
    }
  }
  if (pending.length) notes.push(`클라우드에 지도 그림이 없어 대기 ${pending.length}개(${pending.join(", ")}) — 로봇에서 지도를 클라우드로 올려야 함`);
  return { ok: !notes.some((n) => n.includes("실패")), detail: `PUDU 지도별 층: 가져옴 ${imported}${notes.length ? ` · ${notes.join(" / ")}` : ""}`.slice(0, 900), imported, pending };
}

/**
 * 로봇이 지금 쓰는 지도로 층 지도 맞추기(이 시스템의 층 지도만 바꾼다 — 로봇 자체의 지도·층은 절대 바꾸지 않는다).
 * 1) 미리 보기(apply 없음): PUDU 로봇이 배치된 층마다 로봇들이 보고하는 지도 이름(상세 조회)을 모아 다수 지도를 고르고, 층의 현재 지도와 비교만 한다.
 * 2) 적용: 관리자가 고른 층(floorIds)만 그 지도를 가져온다. 로봇마다 지도가 다르면 결과에 알린다.
 */
export type AlignRow = { floorId: string; site: string; floor: string; current: string | null; map: string | null; status: "MATCH" | "DIFFERENT" | "NO_INFO" | "IMPORTED" | "FAILED"; result: string };
export async function alignFloorMapsToRobots(user: User, opts: { apply?: boolean; floorIds?: string[] } = {}): Promise<AlignRow[]> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const api = createPuduApi();
  const robots = await db
    .select()
    .from(schema.robots)
    .where(and(eq(schema.robots.vendor, "PUDU"), eq(schema.robots.active, true), sql`${schema.robots.vendorMeta}->>'source' = 'api'`));
  const byFloor = new Map<string, typeof robots>();
  for (const r of robots) byFloor.set(r.floorId, [...(byFloor.get(r.floorId) ?? []), r]);
  const out: AlignRow[] = [];
  for (const [floorId, rs] of byFloor) {
    if (opts.apply && !opts.floorIds?.includes(floorId)) continue;
    const floor = await db.query.floors.findFirst({ where: eq(schema.floors.id, floorId) });
    if (!floor) continue;
    const site = await db.query.sites.findFirst({ where: eq(schema.sites.id, floor.siteId) });
    const cur = await db.query.mapVersions.findFirst({ where: eq(schema.mapVersions.id, floor.currentMapVersionId) });
    const current = cur?.vendor === "PUDU" ? (cur.vendorMapName ?? null) : null;
    const names: string[] = [];
    for (const r of rs) {
      try {
        const d = await api.cleanDetail(r.vendorRobotId);
        const n = (d as { map?: { name?: string } }).map?.name;
        if (n) names.push(n);
      } catch {
        /* 조회 실패 로봇은 건너뛴다 */
      }
    }
    const row = { floorId, site: site?.name ?? floor.siteId, floor: floor.name, current };
    if (!names.length) {
      out.push({ ...row, map: null, status: "NO_INFO", result: "로봇이 지도 정보를 주지 않음(오프라인 등)" });
      continue;
    }
    const counts = new Map<string, number>();
    names.forEach((n) => counts.set(n, (counts.get(n) ?? 0) + 1));
    const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const note = counts.size > 1 ? ` (로봇마다 지도가 다름: ${[...counts.keys()].join(", ")})` : "";
    if (current === best[0]) {
      out.push({ ...row, map: best[0], status: "MATCH", result: `이미 맞음${note}` });
      continue;
    }
    if (!opts.apply) {
      out.push({ ...row, map: best[0], status: "DIFFERENT", result: `층 지도와 다름 — 적용하면 이 지도를 가져온다${note}` });
      continue;
    }
    try {
      const r = await importPuduMap(user, floorId, best[0]);
      out.push({ ...row, map: best[0], status: "IMPORTED", result: `가져옴 v${r.version} · 구역 ${r.zones}개 · 이미지 ${r.imageStored ? "보관" : `원격 참조(${r.imageError})`}${note}` });
    } catch (e) {
      out.push({ ...row, map: best[0], status: "FAILED", result: `실패: ${(e as Error).message}` });
    }
  }
  return out;
}

// ---- 지도 이미지 보관 ----
export const MAP_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const mapImagePath = (mapVersionId: string) => `/api/maps/${encodeURIComponent(mapVersionId)}`;

/** 원본 URL 에서 이미지를 내려받아 DB(map_images)에 두고 지도 버전의 imageUrl 을 우리 경로로 바꾼다. */
export async function storeMapImage(mapVersionId: string, sourceUrl: string): Promise<{ ok: true; size: number } | { ok: false; error: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(process.env.MAP_IMAGE_FETCH_TIMEOUT_MS ?? 30000));
    let res: Response;
    try {
      res = await fetch(sourceUrl, { signal: controller.signal, redirect: "follow" });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return { ok: false, error: `이미지 응답 HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    const headerType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    return await storeMapImageBytes(mapVersionId, buf, sourceUrl, headerType);
  } catch (e) {
    return { ok: false, error: (e as Error).name === "AbortError" ? "이미지 내려받기 시간 초과" : `이미지 내려받기 실패: ${(e as Error).message}` };
  }
}

/** 받은 이미지 바이트를 보관(BIB 는 BASE64 로 직접 준다). sourceUrl 은 다시 받기용(BASE64 면 "bib:<robotId>/<handle>" 같은 표시). */
export async function storeMapImageBytes(mapVersionId: string, buf: Buffer, sourceUrl: string, headerType = ""): Promise<{ ok: true; size: number } | { ok: false; error: string }> {
  if (buf.length === 0) return { ok: false, error: "빈 응답" };
  // 실기: PUDU S3 는 Content-Type 을 binary/octet-stream 으로 준다 → 파일 머리(매직 바이트)로 형식을 정한다
  const contentType = sniffImageType(buf) ?? (headerType.startsWith("image/") ? headerType : null);
  if (!contentType) return { ok: false, error: `이미지가 아닌 응답(${headerType || "형식 불명"})` };
  if (buf.length > MAP_IMAGE_MAX_BYTES) return { ok: false, error: `이미지가 너무 큼(${Math.round(buf.length / 1024 / 1024)}MB > 15MB)` };
  await getDb().transaction(async (tx) => {
    await tx
      .insert(schema.mapImages)
      .values({ mapVersionId, contentType, bytes: buf, size: buf.length, sourceUrl, fetchedAt: nowIso() })
      .onConflictDoUpdate({ target: schema.mapImages.mapVersionId, set: { contentType, bytes: buf, size: buf.length, sourceUrl, fetchedAt: nowIso() } });
    await tx.update(schema.mapVersions).set({ imageUrl: mapImagePath(mapVersionId) }).where(eq(schema.mapVersions.id, mapVersionId));
  });
  return { ok: true, size: buf.length };
}

/** PNG/GIF/JPEG/WebP 머리에서 크기(px) 읽기 — PNG·GIF 만(지도는 PNG). 모르면 null. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 10 && buf.subarray(0, 4).toString("ascii") === "GIF8") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  return null;
}

/** 현재 지도 버전의 지점(충전소 등)·금지 구역만 제조사에서 다시 받아 채운다(새 버전을 만들지 않음, 구역·이미지는 그대로). */
export async function refreshMapElements(user: User, mapVersionId: string): Promise<{ points: number; forbidden: number }> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const map = await db.query.mapVersions.findFirst({ where: eq(schema.mapVersions.id, mapVersionId) });
  if (!map) throw new NotFoundError("지도 버전을 찾을 수 없습니다.");
  if (map.vendor !== "PUDU" || !map.vendorMapName || !map.origin || !map.resolution) throw new ValidationError("제조사(PUDU) 지도를 가져온 층만 지점을 받을 수 있습니다.");
  const floor = await getFloor(map.floorId, db);
  if (!floor) throw new NotFoundError("층을 찾을 수 없습니다.");
  const ctx = await puduContextForFloor(floor);
  const detail = await createPuduApi().mapDetail(ctx.shopId, map.vendorMapName);
  const origin = map.origin;
  const res = map.resolution;
  const toPx = (x: number, y: number): [number, number] => [Math.round((x - origin[0]) / res), Math.round(map.heightPx - (y - origin[1]) / res)];
  const el = extractMapElements(detail, toPx);
  await db.update(schema.mapVersions).set({ points: el.points, forbidden: el.forbidden }).where(eq(schema.mapVersions.id, mapVersionId));
  await audit(user, { siteId: floor.siteId, robotId: null, action: "FLOOR:REFRESH_MAP_ELEMENTS", params: { mapVersionId, points: el.points.length, forbidden: el.forbidden.length }, result: "OK", detail: null, vendorTraceId: null }, db);
  return { points: el.points.length, forbidden: el.forbidden.length };
}

/** PNG/JPEG/WebP/GIF 매직 바이트로 형식 판별. */
export function sniffImageType(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) return "image/gif";
  return null;
}

/** 관리 화면 '이미지 다시 받기': 원본 URL(보관 행의 sourceUrl 또는 지도 버전의 원격 imageUrl)에서 재시도. */
export async function refetchMapImage(user: User, mapVersionId: string): Promise<{ size: number }> {
  assertActive(user);
  assertAdmin(user);
  const db = getDb();
  const map = await db.query.mapVersions.findFirst({ where: eq(schema.mapVersions.id, mapVersionId) });
  if (!map) throw new NotFoundError("지도 버전을 찾을 수 없습니다.");
  const stored = await db.query.mapImages.findFirst({ where: eq(schema.mapImages.mapVersionId, mapVersionId) });
  const source = stored?.sourceUrl ?? (map.imageUrl && !map.imageUrl.startsWith("/api/") ? map.imageUrl : null);
  if (!source) throw new ValidationError("원본 이미지 URL 이 없습니다(제조사 지도를 다시 가져오세요).");
  let r: Awaited<ReturnType<typeof storeMapImage>>;
  const bib = /^bib:([^/]+)\/(.+)$/.exec(source);
  if (bib) {
    // BIB 는 그림을 BASE64·URL 로 그때그때 준다 → 같은 지도(handle)를 다시 조회
    const m = await (await import("@/lib/vendors/bib/api")).createBibApi().localMap(bib[1], bib[2]);
    if (m.image.type === "BASE64") r = await storeMapImageBytes(mapVersionId, Buffer.from(m.image.data, "base64"), source, m.image.mimeType ?? "");
    else if (m.image.type === "URL") {
      r = await storeMapImage(mapVersionId, m.image.data);
      if (r.ok) await db.update(schema.mapImages).set({ sourceUrl: source }).where(eq(schema.mapImages.mapVersionId, mapVersionId));
    } else throw new ValidationError(`알 수 없는 그림 형식(${m.image.type})`);
  } else r = await storeMapImage(mapVersionId, source);
  if (!r.ok) throw new ValidationError(r.error);
  await audit(user, { siteId: null, robotId: null, action: "FLOOR:REFETCH_MAP_IMAGE", params: { mapVersionId, size: r.size }, result: "OK", detail: null, vendorTraceId: null });
  return { size: r.size };
}

/** 지도 이미지 서비스(/api/maps/<id>): 로그인 사용자이고 그 층의 사업장에 접근 권한이 있을 때만. */
export async function getMapImage(user: User, mapVersionId: string): Promise<{ contentType: string; bytes: Buffer; size: number; fetchedAt: string }> {
  assertActive(user);
  const db = getDb();
  const map = await db.query.mapVersions.findFirst({ where: eq(schema.mapVersions.id, mapVersionId) });
  if (!map) throw new NotFoundError("지도를 찾을 수 없습니다.");
  const floor = await db.query.floors.findFirst({ where: eq(schema.floors.id, map.floorId) });
  if (!floor || !(await canAccessSite(user, floor.siteId, db))) throw new ForbiddenError("해당 사업장에 대한 접근 권한이 없습니다.");
  const img = await db.query.mapImages.findFirst({ where: eq(schema.mapImages.mapVersionId, mapVersionId) });
  if (!img) throw new NotFoundError("보관된 지도 이미지가 없습니다.");
  return { contentType: img.contentType, bytes: img.bytes, size: img.size, fetchedAt: img.fetchedAt };
}
