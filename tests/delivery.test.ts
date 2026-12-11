import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { AgentClient, AgentCommander } from "@/lib/delivery/agent";
import { agentMockState, agentMockTransport, MOCK_DEVICE_ID, MOCK_ROBOT } from "@/lib/delivery/mock";
import { setDeliveryHideEmergencyStop, callDeliveryRobot, checkStuckRobots, closeStaleLegs, deliveryStatsRange, deleteDeliveryPreset, dispatchDelivery, getDeliveryHealth, getDeliveryStats, getDeliveryView, listDeliveryPresets, recordDeliverySync, saveDeliveryPreset, sendDeliveryPreset, ingestAgentNotify, processDeliveryEvents, saveDeliveryRecipients, sendDeliveryReminders, setDeliveryRobotSite, syncDeliveryCatalog, syncDeliveryState } from "@/lib/services/delivery";
import { POST as notifyPOST } from "@/app/api/webhooks/pudu-agent/route";
import { getDb, resetAndSeed, schema, user } from "./helpers";

const db = () => getDb();
const client = () => new AgentClient(agentMockTransport, MOCK_DEVICE_ID);

let seq = 0;
function deliveryMsg(status: string, at: number, dest = "2601", extra: Record<string, unknown> = {}) {
  seq += 1;
  return { msgId: `m-${seq}`, msgType: "notifyDeliveryTask", robotId: MOCK_ROBOT.id, groupId: "MOCK-GROUP", deviceId: MOCK_DEVICE_ID, timestamp: at, data: { deliveryMode: "General", trays: [{ destinations: [{ destination: dest, type: "manual", status, estimatedTime: 60000, spendTime: 30000, ...extra }] }] } };
}

describe("배송로봇 에이전트 — 조회 전용 클라이언트", () => {
  it("호출·배송 지시·조작 명령 경로는 요청 전에 막는다", async () => {
    const c = client() as unknown as { call: (m: string, p: string) => Promise<unknown> };
    agentMockState.requests.length = 0;
    for (const p of ["/api/robot/call", "/api/robot/cancel/call", "/api/robot/delivery/task", "/api/robot/custom/call", "/api/robot/action"]) {
      await expect(c.call("POST", p)).rejects.toThrow(/조회 전용/);
    }
    expect(agentMockState.requests).toEqual([]);
  });
});

describe("배송 지시 — 로봇 무응답·시간 초과 안내", () => {
  it("10004 는 '배송 화면' 안내, 시간 초과는 연결 실패가 아니라 응답 시간 초과로 알린다", async () => {
    const no = new AgentCommander({ send: async () => ({ status: 200, json: { code: 10004, msg: "Error: timeout no resp" } }) }, "DEV");
    await expect(no.delivery("R1", [[{ destination: "227", id: "t1" }]], { sort: "fixed", executeTask: true })).rejects.toThrow(/배송\(임무 편집\)/);
    await expect(no.call("R1", { name: "227", type: "table" })).rejects.toThrow(/호출에 응답하지/);
    const slow = new AgentCommander({ send: async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); } }, "DEV");
    await expect(slow.delivery("R1", [[{ destination: "227", id: "t1" }]], { sort: "fixed", executeTask: true })).rejects.toThrow(/응답 시간 초과/);
  });
});

describe("배송 도착 알림(모의 에이전트)", () => {
  beforeAll(() => {
    process.env.PUDU_AGENT_MODE = "mock";
    process.env.PUDU_AGENT_NOTIFY_TOKEN = "test-token-123";
    process.env.PUDU_AGENT_REMIND_MINUTES = "3";
  });
  afterAll(() => {
    delete process.env.PUDU_AGENT_MODE;
    delete process.env.PUDU_AGENT_NOTIFY_TOKEN;
  });
  beforeEach(async () => {
    await resetAndSeed();
  });

  it("목록·상태 동기화: 로봇이 사업장 미지정으로 등록되고 목적지·배터리를 받는다", async () => {
    expect((await syncDeliveryCatalog(client())).ok).toBe(true);
    const r = (await db().query.deliveryRobots.findFirst({ where: eq(schema.deliveryRobots.agentRobotId, MOCK_ROBOT.id) }))!;
    expect(r).toMatchObject({ siteId: null, name: MOCK_ROBOT.name, groupId: "MOCK-GROUP" });
    expect(r.destinations.map((d) => d.name)).toContain("2601");
    expect((await syncDeliveryState(client())).ok).toBe(true);
    const s = (await db().query.deliveryRobots.findFirst({ where: eq(schema.deliveryRobots.id, r.id) }))!;
    expect(s.lastState).toMatchObject({ robotState: "FREE", robotPower: 87 });
    expect(s.lastSeenAt).not.toBeNull();
  });

  it("수신 라우트: 토큰이 없거나 틀리면 401, 같은 msgId 는 한 번만 저장, 연동을 끄면 503", async () => {
    const post = (body: unknown, token?: string) => notifyPOST(new Request(`http://x/api/webhooks/pudu-agent${token ? `?token=${token}` : ""}`, { method: "POST", body: JSON.stringify(body) }));
    const m = deliveryMsg("Await", Date.now());
    expect((await post(m)).status).toBe(401);
    expect((await post(m, "wrong-token-xyz")).status).toBe(401);
    const ok = await post(m, "test-token-123");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ code: 0, data: { stored: true } });
    expect(await (await post(m, "test-token-123")).json()).toMatchObject({ data: { duplicate: true } });
    process.env.PUDU_AGENT_MODE = "unconfigured";
    expect((await post(deliveryMsg("Await", Date.now()), "test-token-123")).status).toBe(503);
    process.env.PUDU_AGENT_MODE = "mock";
  });

  it("도착 → 목적지 수신자에게 한 번 알림, 미수령이면 재알림 1회, 완료 후에는 알리지 않음", async () => {
    const hq = await user("u-hq");
    await syncDeliveryCatalog(client());
    const robot = (await db().query.deliveryRobots.findFirst({ where: eq(schema.deliveryRobots.agentRobotId, MOCK_ROBOT.id) }))!;

    // 사업장 미지정: 도착해도 보낼 곳이 없다는 기록만 남는다
    const t0 = Date.now() - 20 * 60_000;
    await ingestAgentNotify(deliveryMsg("OnTheWay", t0, "2602"));
    await ingestAgentNotify(deliveryMsg("Arrived", t0 + 60_000, "2602"));
    await processDeliveryEvents();
    const noSite = (await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.destination, "2602")))[0];
    expect(noSite.notifyResult).toContain("사업장 미지정");

    await setDeliveryRobotSite(hq, robot.id, "site-01");
    await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "2601", userIds: ["u-hq", "u-site-a"], channels: ["EMAIL"] });

    const t1 = Date.now() - 10 * 60_000;
    for (const [st, dt] of [["Await", 0], ["OnTheWay", 10_000], ["Arrived", 60_000]] as const) await ingestAgentNotify(deliveryMsg(st, t1 + dt));
    // 같은 도착 알림이 다시 와도(전체 트레이 재통보) 한 번만
    await ingestAgentNotify(deliveryMsg("Arrived", t1 + 61_000));
    // 늦게 온 옛 알림(대기)은 상태를 되돌리지 않는다
    await ingestAgentNotify(deliveryMsg("Await", t1 - 5_000));
    expect((await processDeliveryEvents()).counts.errors).toBe(0);
    const legs = await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.destination, "2601"));
    expect(legs.length).toBe(1);
    expect(legs[0]).toMatchObject({ status: "Arrived", siteId: "site-01", source: "manual" });
    expect(legs[0].notifiedAt).not.toBeNull();
    const logs = await db().select().from(schema.notificationLogs).where(and(eq(schema.notificationLogs.kind, "DELIVERY"), eq(schema.notificationLogs.refId, legs[0].id)));
    expect(logs.length).toBe(2); // 두 직원 × 메일
    expect(logs.every((l) => l.channel === "EMAIL" && (l.status === "MOCK_SENT" || l.status === "SENT"))).toBe(true);

    // 3분 넘게 미수령 → 재알림 1회
    expect(await sendDeliveryReminders()).toBe(1);
    expect(await sendDeliveryReminders()).toBe(0);
    expect((await db().select().from(schema.notificationLogs).where(eq(schema.notificationLogs.refId, legs[0].id))).length).toBe(4);

    // 완료(빈 트레이 감지)
    await ingestAgentNotify(deliveryMsg("Complete", t1 + 5 * 60_000, "2601", { completeType: "TRAY_EMPTY" }));
    await processDeliveryEvents();
    const done = (await db().query.deliveryLegs.findFirst({ where: eq(schema.deliveryLegs.id, legs[0].id) }))!;
    expect(done).toMatchObject({ status: "Complete", completeType: "TRAY_EMPTY" });

    // 다음 배송(같은 목적지)은 새 구간, 기본 수신자('*') 로 대체 발송
    await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "*", userIds: ["u-hq"], channels: ["EMAIL"] });
    await ingestAgentNotify(deliveryMsg("Arrived", Date.now(), "회의실A"));
    await processDeliveryEvents();
    const other = (await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.destination, "회의실A")))[0];
    expect(other.notifyResult).toContain("메일");
    expect((await db().select().from(schema.notificationLogs).where(eq(schema.notificationLogs.refId, other.id))).length).toBe(1);
  });

  it("화면: 고객 계정은 볼 수 없고, 현장 담당자는 자기 사업장 로봇만 본다", async () => {
    await syncDeliveryCatalog(client());
    await expect(getDeliveryView(await user("u-cust-1"))).rejects.toThrow(/본사·현장/);
    const hqView = await getDeliveryView(await user("u-hq"));
    expect(hqView.robots.length).toBe(1); // 미지정 로봇은 본사만
    const siteView = await getDeliveryView(await user("u-site-a"));
    expect(siteView.robots.length).toBe(0);
    expect(siteView.admin).toBe(false);
  });

  describe("배송 지시·주문별 수신자·취소/막힘/오류 알림", () => {
    const setup = async () => {
      const hq = await user("u-hq");
      await syncDeliveryCatalog(client());
      await syncDeliveryState(client());
      await setDeliveryRobotSite(hq, "DR-MOCKFLASH01", "site-01");
      agentMockState.commands.length = 0;
      return hq;
    };

    it("배송 보내기: 트레이별 목적지·ID 로 전송, 지시한 받는 사람에게 도착 알림, 취소되면 취소 알림", async () => {
      const hq = await setup();
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "2601", userIds: ["u-hq"], channels: ["EMAIL"] });
      const r = await dispatchDelivery(hq, { robotId: "DR-MOCKFLASH01", trays: [{ destination: "2601", recipientUserIds: ["u-site-a"] }, { destination: "2602" }] });
      expect(agentMockState.commands.length).toBe(1);
      const body = agentMockState.commands[0].body as { robotId: string; type: string; deliverySort: string; executeTask: boolean; trays: { destinations: { destination: string; id: string }[] }[] };
      expect(body).toMatchObject({ robotId: MOCK_ROBOT.id, type: "new", deliverySort: "fixed", executeTask: true });
      expect(body.trays.map((t) => t.destinations[0].destination)).toEqual(["2601", "2602"]);
      const order = (await db().select().from(schema.deliveryOrders).where(eq(schema.deliveryOrders.id, r.id)))[0];
      expect(order.status).toBe("ACCEPTED");
      // 중복 클릭 방지
      await expect(dispatchDelivery(hq, { robotId: "DR-MOCKFLASH01", trays: [{ destination: "2603" }] })).rejects.toThrow(/방금 보낸/);
      // 도착: 지시할 때 고른 사람(u-site-a)에게 — 목적지 수신자(u-hq)가 아니라
      const ref = body.trays[0].destinations[0].id;
      await ingestAgentNotify(deliveryMsg("Arrived", Date.now() - 1000, "2601", { id: ref, type: "remote" }));
      await processDeliveryEvents();
      const leg = (await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.taskRef, ref)))[0];
      expect(leg.notifyResult).toContain("이현장");
      expect(leg.notifyResult).not.toContain("김본사");
      // 두 번째 트레이 취소 → 취소 알림(2602 는 목적지 수신자가 없으므로 기본 수신자도 없으면 안 감)
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "*", userIds: ["u-hq"], channels: ["EMAIL"] });
      const ref2 = body.trays[1].destinations[0].id;
      await ingestAgentNotify(deliveryMsg("OnTheWay", Date.now() - 900, "2602", { id: ref2 }));
      await ingestAgentNotify(deliveryMsg("Cancel", Date.now() - 800, "2602", { id: ref2 }));
      await processDeliveryEvents();
      const c = (await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.taskRef, ref2)))[0];
      expect(c.status).toBe("Cancel");
      expect(c.notifyResult).toContain("취소 알림");
      expect((await db().select().from(schema.notificationLogs).where(eq(schema.notificationLogs.refId, `${c.id}:cancel`))).length).toBe(1);
      // 취소·완료된 배송은 재알림하지 않고, 도착 알림 받은 미수령 건만 재알림
      expect(await sendDeliveryReminders(new Date(Date.now() + 10 * 60_000).toISOString())).toBe(1);
    });

    it("거부: 고객·사업장 원격 제어 꺼짐(감사 DENIED)·없는 목적지·로봇 배송 중·에이전트 거부(실패 기록)", async () => {
      const hq = await setup();
      await expect(dispatchDelivery(await user("u-cust-1"), { robotId: "DR-MOCKFLASH01", trays: [{ destination: "2601" }] })).rejects.toThrow();
      await expect(dispatchDelivery(hq, { robotId: "DR-MOCKFLASH01", trays: [{ destination: "없는곳" }] })).rejects.toThrow(/지도에 없는/);
      await db().update(schema.sites).set({ remoteControlEnabled: false }).where(eq(schema.sites.id, "site-01"));
      await expect(dispatchDelivery(hq, { robotId: "DR-MOCKFLASH01", trays: [{ destination: "2601" }] })).rejects.toThrow(/원격 제어/);
      const denied = await db().select().from(schema.auditLogs).where(and(eq(schema.auditLogs.action, "DELIVERY:DELIVERY"), eq(schema.auditLogs.result, "DENIED")));
      expect(denied.some((a) => a.detail === "사업장 원격 제어 꺼짐")).toBe(true);
      await db().update(schema.sites).set({ remoteControlEnabled: true }).where(eq(schema.sites.id, "site-01"));
      const r = (await db().query.deliveryRobots.findFirst({ where: eq(schema.deliveryRobots.id, "DR-MOCKFLASH01") }))!;
      await db().update(schema.deliveryRobots).set({ lastState: { ...(r.lastState ?? {}), robotState: "BUSY" } }).where(eq(schema.deliveryRobots.id, r.id));
      await expect(dispatchDelivery(hq, { robotId: "DR-MOCKFLASH01", trays: [{ destination: "2601" }] })).rejects.toThrow(/배송 중/);
      // 호출은 배송 중에도 가능(끝난 뒤 수행). 에이전트가 거부하면 실패로 기록하고 오류
      agentMockState.rejectNext = true;
      await expect(callDeliveryRobot(hq, { robotId: "DR-MOCKFLASH01", destination: "2601" })).rejects.toThrow();
      const failed = (await db().select().from(schema.deliveryOrders).where(eq(schema.deliveryOrders.status, "FAILED")))[0];
      expect(failed.kind).toBe("CALL");
      expect(agentMockState.commands.every((c) => c.path !== "/api/robot/action" && c.path !== "/api/robot/custom/call")).toBe(true);
    });

    it("막힘은 정해진 시간 넘게 이어질 때 한 번, 운행 오류는 바로 한 번 — 기본 수신자에게", async () => {
      const hq = await setup();
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "*", userIds: ["u-hq"], channels: ["EMAIL"] });
      const t = Date.now() - 5 * 60_000;
      await ingestAgentNotify({ msgId: "mv1", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t, data: { state: "Stuck", errors: [] } });
      await processDeliveryEvents();
      expect(await checkStuckRobots()).toBe(1);
      expect(await checkStuckRobots()).toBe(0);
      await ingestAgentNotify({ msgId: "mv2", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 60_000, data: { state: "Moving" } });
      await ingestAgentNotify({ msgId: "mv3", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 120_000, data: { state: "Error", errors: [{ errorType: "LaserError", level: "Error", detail: "레이저 이상" }] } });
      await ingestAgentNotify({ msgId: "mv4", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 130_000, data: { state: "Error", errors: [] } });
      await processDeliveryEvents();
      const logs = await db().select().from(schema.notificationLogs).where(eq(schema.notificationLogs.kind, "DELIVERY"));
      expect(logs.filter((l) => l.refId?.includes(":STUCK:")).length).toBe(1);
      expect(logs.filter((l) => l.refId?.includes(":ERROR:")).length).toBe(1);
    });
    it("비상정지 버튼(EmergencyKeyPressed)만 눌린 오류: 기본은 알리지 않고, 설정을 끄면 운행 오류로 알린다", async () => {
      const hq = await setup();
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "*", userIds: ["u-hq"], channels: ["EMAIL"] });
      const estop = { state: "Error", errors: [{ level: "Event", detail: "EmergencyKeyPressed", errorType: "WheelErrorRight" }] };
      const t = Date.now() - 5 * 60_000;
      await ingestAgentNotify({ msgId: "es1", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t, data: estop });
      await processDeliveryEvents();
      const errLogs = async () => (await db().select().from(schema.notificationLogs).where(eq(schema.notificationLogs.kind, "DELIVERY"))).filter((l) => l.refId?.includes(":ERROR:")).length;
      expect(await errLogs()).toBe(0);
      const r = (await db().query.deliveryRobots.findFirst({ where: eq(schema.deliveryRobots.agentRobotId, MOCK_ROBOT.id) }))!;
      expect(r.lastState).toMatchObject({ moveState: "Error", emergencyStop: true });
      // 비상정지 중 진짜 오류가 오면 알린다
      await ingestAgentNotify({ msgId: "es2", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 10_000, data: { state: "Error", errors: [{ errorType: "LaserError", detail: "레이저 이상" }] } });
      await processDeliveryEvents();
      expect(await errLogs()).toBe(1);
      // 설정을 끄면 비상정지도 운행 오류로 알린다
      await setDeliveryHideEmergencyStop(hq, false);
      await ingestAgentNotify({ msgId: "es3", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 20_000, data: { state: "Moving" } });
      await ingestAgentNotify({ msgId: "es4", msgType: "notifyRobotMoveState", robotId: MOCK_ROBOT.id, timestamp: t + 30_000, data: estop });
      await processDeliveryEvents();
      expect(await errLogs()).toBe(2);
      await expect(setDeliveryHideEmergencyStop(await user("u-site-a"), true)).rejects.toThrow();
    });
  });

  describe("연결 상태·통계·즐겨찾기", () => {
    it("연결 상태: 목록 성공·상태 실패를 기록하고 단계별로 보여 준다", async () => {
      const hq = await user("u-hq");
      await recordDeliverySync({ job: "catalog", ok: true, detail: "그룹 1 · 로봇 1" });
      await recordDeliverySync({ job: "state", ok: false, detail: "code 10004 timeout no resp" });
      const h = await getDeliveryHealth(hq);
      expect(h.catalog?.lastError).toBeNull();
      expect(h.state?.lastError).toContain("10004");
      expect(h.state?.lastOkAt).toBeNull();
      expect(h.eventsTotal).toBe(0);
      await recordDeliverySync({ job: "state", ok: true, detail: "로봇 1대 중 응답 1" });
      expect((await getDeliveryHealth(hq)).state?.lastError).toBeNull();
      await expect(getDeliveryHealth(await user("u-cust-1"))).rejects.toThrow();
    });

    it("통계: 건수·완료·취소·평균 이동/수령 대기·목적지별", async () => {
      const hq = await user("u-hq");
      await syncDeliveryCatalog(client());
      await setDeliveryRobotSite(hq, "DR-MOCKFLASH01", "site-01");
      const t = Date.now() - 3 * 3600_000;
      for (const [st, dt] of [["OnTheWay", 0], ["Arrived", 4 * 60_000], ["Complete", 6 * 60_000]] as const) await ingestAgentNotify(deliveryMsg(st, t + dt, "2601"));
      for (const [st, dt] of [["OnTheWay", 10 * 60_000], ["Cancel", 11 * 60_000]] as const) await ingestAgentNotify(deliveryMsg(st, t + dt, "2602"));
      await processDeliveryEvents();
      const s = await getDeliveryStats(hq, { days: 7 });
      expect(s).toMatchObject({ total: 2, completed: 1, cancelled: 1, avgTravelMin: 4, avgWaitMin: 2 });
      expect(s.destinations.find((d) => d.destination === "2602")?.cancels).toBe(1);
      expect(s.daily.length).toBe(7);
      expect(s.hourly.reduce((a, b) => a + b, 0)).toBe(2);
    });

    it("주문 배송(OrderDelivery): 작업 상태만 와도 기록 — 도착 알림, 미수령 복귀(Fail)는 실패로, 옛 알림은 알리지 않음", async () => {
      const hq = await user("u-hq");
      await syncDeliveryCatalog(client());
      await setDeliveryRobotSite(hq, "DR-MOCKFLASH01", "site-01");
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "10층", userIds: ["u-hq"], channels: ["EMAIL"] });
      const task = (state: string, at: number, name = "10층", type = "OrderDelivery") => {
        seq += 1;
        return { msgId: `ts-${seq}`, msgType: "notifyRobotTaskState", robotId: MOCK_ROBOT.id, timestamp: at, data: { tasks: [{ name, type, state }] } };
      };
      const t = Date.now() - 10 * 60_000;
      await ingestAgentNotify(task("Ongoing", t));
      await ingestAgentNotify(task("Arrive", t + 3 * 60_000));
      await ingestAgentNotify(task("Ongoing", t, "A", "BackHome")); // 복귀는 배송 아님
      await ingestAgentNotify(task("Ongoing", t, "9층", "RoomDelivery")); // 객실 배송은 notifyDeliveryTask 로 기록(중복 방지)
      expect((await processDeliveryEvents()).counts.errors).toBe(0);
      let legs = await db().select().from(schema.deliveryLegs);
      expect(legs.length).toBe(1);
      expect(legs[0]).toMatchObject({ destination: "10층", mode: "OrderDelivery", status: "Arrived" });
      expect(legs[0].notifiedAt).not.toBeNull();
      await ingestAgentNotify(task("Fail", t + 8 * 60_000));
      await processDeliveryEvents();
      legs = await db().select().from(schema.deliveryLegs);
      expect(legs[0]).toMatchObject({ status: "Failed", completeType: "FAIL" });
      expect(await sendDeliveryReminders()).toBe(0);

      // 이틀 전 알림을 뒤늦게 처리(재처리·밀린 알림): 기록은 만들되 알리지 않는다
      const old = Date.now() - 2 * 86400_000;
      await ingestAgentNotify(task("Ongoing", old, "8층"));
      await ingestAgentNotify(task("Arrive", old + 60_000, "8층"));
      await ingestAgentNotify(task("Complete", old + 2 * 60_000, "8층"));
      await processDeliveryEvents();
      const l8 = (await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.destination, "8층")))[0];
      expect(l8).toMatchObject({ status: "Complete", notifiedAt: null });

      const s = await getDeliveryStats(hq, { days: 7 });
      expect(s).toMatchObject({ total: 2, completed: 1, failed: 1, avgWaitMin: 1 });
      expect(s.kinds["주문 배송"]).toBe(2);
    });

    it("호출(notifyCustomCall)은 호출 기록으로 남기고 도착 알림은 보내지 않는다", async () => {
      const hq = await user("u-hq");
      await syncDeliveryCatalog(client());
      await setDeliveryRobotSite(hq, "DR-MOCKFLASH01", "site-01");
      await saveDeliveryRecipients(hq, { siteId: "site-01", destination: "*", userIds: ["u-hq"], channels: ["EMAIL"] });
      const t = Date.now() - 5 * 60_000;
      for (const [state, dt] of [["Call_Success", 0], ["ARRIVE", 60_000], ["Call_Complete", 120_000]] as const) {
        seq += 1;
        await ingestAgentNotify({ msgId: `cc-${seq}`, msgType: "notifyCustomCall", robotId: MOCK_ROBOT.id, timestamp: t + dt, data: { state, point: "로비", taskId: "T9" } });
      }
      await processDeliveryEvents();
      const legs = await db().select().from(schema.deliveryLegs);
      expect(legs.length).toBe(1);
      expect(legs[0]).toMatchObject({ destination: "로비", mode: "Call", status: "Complete", taskRef: "call:T9", notifiedAt: null });
    });

    it("소식이 끊긴 구간은 12시간 뒤 실패(NO_UPDATE)로 닫는다", async () => {
      await syncDeliveryCatalog(client());
      const t = Date.now() - 13 * 3600_000;
      await ingestAgentNotify(deliveryMsg("OnTheWay", t, "2601"));
      await ingestAgentNotify(deliveryMsg("OnTheWay", Date.now() - 60_000, "2602"));
      await processDeliveryEvents();
      expect(await closeStaleLegs()).toBe(1);
      const legs = await db().select().from(schema.deliveryLegs);
      expect(legs.find((l) => l.destination === "2601")).toMatchObject({ status: "Failed", completeType: "NO_UPDATE" });
      expect(legs.find((l) => l.destination === "2602")?.status).toBe("OnTheWay");
      // 호출은 끝 신호가 없어도 실패가 아니라 완료(NO_END)
      seq += 1;
      await ingestAgentNotify({ msgId: `cc-${seq}`, msgType: "notifyCustomCall", robotId: MOCK_ROBOT.id, timestamp: t, data: { state: "Call_Success", point: "231", taskId: "X1" } });
      await processDeliveryEvents();
      expect(await closeStaleLegs()).toBe(1);
      expect((await db().select().from(schema.deliveryLegs).where(eq(schema.deliveryLegs.destination, "231")))[0]).toMatchObject({ status: "Complete", completeType: "NO_END" });
    });

    it("통계 기간: 1·7·30일 버튼(오늘 포함, 서울 날짜)과 직접 지정(뒤바뀜·최대 366일)", () => {
      const now = "2026-12-08T03:00:00.000Z"; // 서울 12-08 12:00
      expect(deliveryStatsRange({ days: 1 }, now)).toMatchObject({ from: "2026-12-08", to: "2026-12-08", days: 1, sinceIso: "2026-12-07T15:00:00.000Z", untilIso: "2026-12-08T15:00:00.000Z", custom: false });
      expect(deliveryStatsRange({ days: 7 }, now)).toMatchObject({ from: "2026-12-02", days: 7 });
      expect(deliveryStatsRange({ days: 30 }, now)).toMatchObject({ from: "2026-11-09", days: 30 });
      expect(deliveryStatsRange({ days: 5 }, now).days).toBe(7);
      expect(deliveryStatsRange({ from: "2026-12-05", to: "2026-12-01" }, now)).toMatchObject({ from: "2026-12-01", to: "2026-12-05", days: 5, custom: true });
      expect(deliveryStatsRange({ from: "2024-01-01", to: "2026-12-08" }, now).days).toBe(366);
      expect(deliveryStatsRange({ from: "bad" }, now)).toMatchObject({ custom: false, days: 7 });
    });

    it("즐겨찾기: 저장 → 같은 사업장 로봇으로 보내기(지시 조건 동일) → 삭제, 권한 없는 사람은 못 바꿈", async () => {
      const hq = await user("u-hq");
      await syncDeliveryCatalog(client());
      await syncDeliveryState(client());
      await setDeliveryRobotSite(hq, "DR-MOCKFLASH01", "site-01");
      agentMockState.commands.length = 0;
      const { id } = await saveDeliveryPreset(hq, { siteId: "site-01", name: "오전 우편", trays: [{ destination: "2601", recipientUserIds: ["u-site-a"] }, { destination: "2603" }] });
      expect((await listDeliveryPresets(hq, ["site-01"])).map((p) => p.name)).toEqual(["오전 우편"]);
      await expect(saveDeliveryPreset(await user("u-site-b"), { siteId: "site-01", name: "x", trays: [{ destination: "2601" }] })).rejects.toThrow(/권한/);
      await sendDeliveryPreset(hq, id, "DR-MOCKFLASH01");
      const body = agentMockState.commands[0].body as { trays: { destinations: { destination: string }[] }[] };
      expect(body.trays.map((t) => t.destinations[0].destination)).toEqual(["2601", "2603"]);
      const order = (await db().select().from(schema.deliveryOrders))[0];
      expect(order.trays[0].recipientUserIds).toEqual(["u-site-a"]);
      await deleteDeliveryPreset(hq, id);
      expect(await listDeliveryPresets(hq, ["site-01"])).toEqual([]);
    });
  });
});