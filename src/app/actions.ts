"use server";

import { cookies, headers } from "next/headers";
import { agentMode } from "@/lib/delivery/agent";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { CleanMode, CommandType, NotifyChannel, NotifyKind, ReportComments, ReportContent, Role, Severity } from "@/lib/domain/types";
import { cookieOptions, createSession, getCurrentAuth, getCurrentUser, getOptionalUser, SESSION_COOKIE } from "@/lib/auth/session";
import { AppError, errorMessage, ForbiddenError, ValidationError } from "@/lib/util/errors";
import { describeCommandResult, issueCommand, type IssueCommandInput } from "@/lib/services/commands";
import * as incidents from "@/lib/services/incidents";
import * as tasks from "@/lib/services/tasks";
import * as reports from "@/lib/services/reports";
import * as notifySvc from "@/lib/services/notify";
import * as admin from "@/lib/services/admin";
import * as auth from "@/lib/services/auth";
import { addManualInspection, completeInspection } from "@/lib/services/robots";
import { resetDatabase, seedDatabase } from "@/lib/db/seed";
import { buildSampleStore } from "@/lib/sample/seed";
import { nowIso } from "@/lib/util/time";

/**
 * 서버 액션. 모든 액션은 서버에서 현재 사용자를 다시 읽고 서비스 계층의 인가 검증을 거친다.
 * (서버 액션은 직접 POST 로도 호출될 수 있으므로 UI 숨김에 의존하지 않는다.)
 */
export type ActionResult = { ok: true; message?: string; id?: string; link?: string } | { ok: false; error: string };

async function run(fn: () => Promise<{ message?: string; id?: string; link?: string } | void>): Promise<ActionResult> {
  try {
    const r = await fn();
    revalidatePath("/", "layout");
    return { ok: true, message: r?.message, id: r?.id, link: r?.link };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] 처리 오류:", e);
    return { ok: false, error: errorMessage(e) };
  }
}

// ---- 인증 ----
export async function loginAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");
  const next = String(formData.get("next") ?? "/");
  const ua = (await headers()).get("user-agent") ?? "";
  const res = await auth.login(email, password, ua, { kind: "web" });
  if (!res.ok) return { ok: false, error: res.error };
  const jar = await cookies();
  jar.set(SESSION_COOKIE, res.token, cookieOptions());
  redirect(next.startsWith("/") && !next.startsWith("//") ? next : "/");
}

export async function logoutAction(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  const user = await getOptionalUser();
  await auth.logout(token, user ? { id: user.id, name: user.name } : null, "web");
  jar.set(SESSION_COOKIE, "", { ...cookieOptions(), maxAge: 0 });
  redirect("/login");
}

export async function acceptInviteAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const token = String(formData.get("token") ?? "");
  try {
    await auth.acceptInvite(token, String(formData.get("password") ?? ""), String(formData.get("password2") ?? ""));
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
  redirect("/login?set=1");
}

export async function changePasswordAction(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const user = await getCurrentUser();
  return run(async () => {
    await auth.changePassword({ id: user.id, name: user.name }, String(formData.get("current") ?? ""), String(formData.get("next") ?? ""), String(formData.get("next2") ?? ""));
    return { message: "비밀번호를 변경했습니다." };
  });
}

// ---- 샘플 데이터 ----
export async function resetSampleAction(): Promise<ActionResult> {
  return run(async () => {
    const user = await getCurrentUser();
    if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 초기화할 수 있습니다.");
    if (process.env.ALLOW_SAMPLE_RESET !== "true") throw new ForbiddenError("이 환경에서는 샘플 데이터 초기화가 비활성화되어 있습니다(ALLOW_SAMPLE_RESET).");
    await resetDatabase();
    await seedDatabase(buildSampleStore(nowIso()), process.env.SAMPLE_USER_PASSWORD ?? "sample1234!");
    // 세션 테이블도 비워졌으므로, 샘플에 같은 ID 가 있으면 현재 관리자의 세션을 다시 만든다.
    const ua = (await headers()).get("user-agent") ?? "";
    const created = await createSession(user.id, ua, { kind: "web" });
    (await cookies()).set(SESSION_COOKIE, created.token, cookieOptions());
    return { message: "샘플 데이터를 초기화했습니다. 다른 사용자는 다시 로그인해야 합니다." };
  });
}

export async function issueCommandAction(input: IssueCommandInput): Promise<ActionResult> {
  return run(async () => {
    const { user, session } = await getCurrentAuth();
    // 입구·기기는 서버의 세션에서 정한다(클라이언트가 보낸 값은 쓰지 않는다)
    const cmd = await issueCommand(user, { ...input, origin: { channel: session.kind, device: session.deviceName, sessionId: session.id } });
    return { message: describeCommandResult(user, cmd), id: cmd.id };
  });
}

// ---- 장애 ----
export async function ackIncidentAction(id: string): Promise<ActionResult> {
  return run(async () => incidents.acknowledgeIncident(await getCurrentUser(), id));
}
export async function assignIncidentAction(id: string, assigneeId: string): Promise<ActionResult> {
  return run(async () => incidents.assignIncident(await getCurrentUser(), id, assigneeId));
}
export async function addIncidentActionAction(id: string, note: string, internal: boolean): Promise<ActionResult> {
  return run(async () => incidents.addIncidentAction(await getCurrentUser(), id, note, internal));
}
export async function revertIncidentAction(id: string, reason: string): Promise<ActionResult> {
  return run(async () => {
    const r = await incidents.revertIncidentStep(await getCurrentUser(), id, reason);
    return { message: `되돌렸습니다 (${r.from} → ${r.to})` };
  });
}
export async function cancelIncidentActionAction(actionId: string, reason: string): Promise<ActionResult> {
  return run(async () => incidents.deleteIncidentAction(await getCurrentUser(), actionId, reason));
}
export async function dismissIncidentsAction(ids: string[], reason: string): Promise<ActionResult> {
  return run(async () => {
    const n = await incidents.dismissIncidents(await getCurrentUser(), ids, reason);
    return { message: `알림 ${n}건을 삭제했습니다(삭제한 알림 보기에서 확인).` };
  });
}
export async function restoreIncidentAction(id: string): Promise<ActionResult> {
  return run(async () => incidents.restoreIncident(await getCurrentUser(), id));
}
export async function resolveIncidentAction(id: string, note: string): Promise<ActionResult> {
  return run(async () => incidents.resolveIncident(await getCurrentUser(), id, note));
}
export async function simulateIncidentAction(robotId: string, code: string, severity: Severity, vendorEventId: string | null): Promise<ActionResult> {
  return run(async () => {
    const inc = await incidents.simulateIncident(await getCurrentUser(), robotId, code, severity, vendorEventId);
    return { message: inc ? "장애 발생을 시뮬레이션했습니다(알림은 모의 발송)." : "중복 이벤트 ID — 무시했습니다." };
  });
}

// ---- 작업·일정 ----
export async function cancelPlannedAction(id: string, reason: string): Promise<ActionResult> {
  return run(async () => tasks.cancelPlannedRun(await getCurrentUser(), id, reason));
}
export async function toggleScheduleAction(id: string, enabled: boolean): Promise<ActionResult> {
  return run(async () => tasks.toggleSchedule(await getCurrentUser(), id, enabled));
}
export async function createTaskAction(input: { robotId: string; name: string; zoneIds: string[]; mode: CleanMode }): Promise<ActionResult> {
  return run(async () => void (await tasks.createTask(await getCurrentUser(), input)));
}
export async function createScheduleAction(input: { taskId: string; daysOfWeek: number[]; time: string }): Promise<ActionResult> {
  return run(async () => void (await tasks.createSchedule(await getCurrentUser(), input)));
}

// ---- 보고서 ----
export async function createDraftAction(siteId: string, periodKey: string): Promise<ActionResult> {
  return run(async () => {
    const r = await reports.createDraft(await getCurrentUser(), siteId, periodKey);
    return { id: r.id, message: `초안 v${r.version} 생성` };
  });
}
export async function createNextVersionAction(reportId: string): Promise<ActionResult> {
  return run(async () => {
    const r = await reports.createNextVersion(await getCurrentUser(), reportId);
    return { id: r.id, message: `새 버전 v${r.version} 생성` };
  });
}
export async function recomputeDraftAction(id: string): Promise<ActionResult> {
  return run(async () => reports.recomputeDraft(await getCurrentUser(), id));
}
export async function updateCommentsAction(id: string, comments: Partial<ReportComments>): Promise<ActionResult> {
  return run(async () => reports.updateComments(await getCurrentUser(), id, comments));
}
export async function submitReviewAction(id: string): Promise<ActionResult> {
  return run(async () => reports.submitForReview(await getCurrentUser(), id));
}
export async function returnToDraftAction(id: string, reason: string): Promise<ActionResult> {
  return run(async () => reports.returnToDraft(await getCurrentUser(), id, reason));
}
export async function confirmReportAction(id: string): Promise<ActionResult> {
  return run(async () => reports.confirmReport(await getCurrentUser(), id));
}
export async function publishReportAction(id: string): Promise<ActionResult> {
  return run(async () => reports.publishReport(await getCurrentUser(), id));
}
export async function adjustNumberAction(id: string, key: string, value: number | null): Promise<ActionResult> {
  return run(async () => {
    await reports.adjustNumber(await getCurrentUser(), id, key, value);
    return { message: value === null ? "원래 값으로 되돌렸습니다." : "수정했습니다." };
  });
}
export async function updateContentAction(id: string, content: ReportContent): Promise<ActionResult> {
  return run(async () => {
    await reports.updateContent(await getCurrentUser(), id, content);
    return { message: "저장했습니다." };
  });
}
export async function updatePhotoCaptionAction(photoId: string, caption: string): Promise<ActionResult> {
  return run(async () => reports.updatePhotoCaption(await getCurrentUser(), photoId, caption));
}
export async function deletePhotoAction(photoId: string): Promise<ActionResult> {
  return run(async () => reports.deletePhoto(await getCurrentUser(), photoId));
}

// ---- 점검 ----
export async function completeInspectionAction(id: string, note: string): Promise<ActionResult> {
  return run(async () => void (await completeInspection(await getCurrentUser(), id, note)));
}
export async function addManualInspectionAction(robotId: string, item: string): Promise<ActionResult> {
  return run(async () => void (await addManualInspection(await getCurrentUser(), robotId, item)));
}

// ---- 관리 설정 ----
export async function setUserActiveAction(targetId: string, active: boolean): Promise<ActionResult> {
  return run(async () => admin.setUserActive(await getCurrentUser(), targetId, active));
}
export async function setUserPermissionsAction(targetId: string, siteIds: string[], allowedCommands: CommandType[]): Promise<ActionResult> {
  return run(async () => admin.setUserSitePermissions(await getCurrentUser(), targetId, siteIds, allowedCommands));
}
export async function createUserAction(input: { name: string; email: string; role: Role; siteIds: string[]; allowedCommands: CommandType[] }): Promise<ActionResult> {
  return run(async () => {
    const r = await admin.createUser(await getCurrentUser(), input);
    return { message: "사용자를 등록했습니다. 아래 초대 링크를 본인에게 전달하세요(72시간 유효).", link: r.inviteLink, id: r.user.id };
  });
}
export async function reissueInviteAction(targetId: string): Promise<ActionResult> {
  return run(async () => {
    const link = await admin.reissueInvite(await getCurrentUser(), targetId);
    return { message: "초대 링크를 재발급했습니다(기존 세션 종료).", link };
  });
}
export async function addRecipientAction(siteId: string, input: { channel: NotifyChannel; address: string; minSeverity: Severity; hoursFrom: string; hoursTo: string; kinds?: NotifyKind[] }): Promise<ActionResult> {
  return run(async () => admin.addRecipient(await getCurrentUser(), siteId, input));
}
export async function updateRecipientAction(siteId: string, recipientId: string, patch: { kinds?: NotifyKind[]; minSeverity?: Severity; hoursFrom?: string; hoursTo?: string }): Promise<ActionResult> {
  return run(async () => admin.updateRecipient(await getCurrentUser(), siteId, recipientId, patch));
}
export async function subscribeMeAction(siteId: string, channel: NotifyChannel, kinds?: NotifyKind[]): Promise<ActionResult> {
  return run(async () => {
    await notifySvc.subscribeMe(await getCurrentUser(), siteId, channel, kinds);
    return { message: "이 사업장의 알림을 받습니다." };
  });
}
export async function updateMySubscriptionAction(recipientId: string, patch: { kinds?: NotifyKind[]; hoursFrom?: string; hoursTo?: string }): Promise<ActionResult> {
  return run(async () => notifySvc.updateMySubscription(await getCurrentUser(), recipientId, patch));
}
export async function unsubscribeMeAction(recipientId: string): Promise<ActionResult> {
  return run(async () => {
    await notifySvc.unsubscribeMe(await getCurrentUser(), recipientId);
    return { message: "알림 수신을 해제했습니다." };
  });
}
export async function deleteIncidentPhotoAction(photoId: string): Promise<ActionResult> {
  return run(async () => {
    await incidents.deleteIncidentPhoto(await getCurrentUser(), photoId);
    revalidatePath("/incidents");
  });
}
export async function refreshMapElementsAction(mapVersionId: string): Promise<ActionResult> {
  return run(async () => {
    const r = await sitesSvc.refreshMapElements(await getCurrentUser(), mapVersionId);
    revalidatePath("/admin/advanced");
    return { message: `지점 ${r.points}개 · 금지 구역 ${r.forbidden}개를 받았습니다. 사업장 관제 지도에 표시됩니다.` };
  });
}
export async function setSeverityOverrideAction(code: string, severity: Severity | null, note: string, applyOpen: boolean): Promise<ActionResult> {
  return run(async () => {
    const r = await incidents.setSeverityOverride(await getCurrentUser(), code, severity, { note, applyOpen });
    revalidatePath("/admin");
    return { message: severity ? `'${code}' 등급을 설정했습니다.${applyOpen ? ` 미조치 장애 ${r.updatedOpen}건에도 적용.` : ""}` : `'${code}' 등급 설정을 해제했습니다(제조사 등급으로 복귀).` };
  });
}
export async function createApiTokenAction(name: string, siteIds: string[]): Promise<ActionResult> {
  return run(async () => {
    const { createApiToken } = await import("@/lib/services/apiTokens");
    const r = await createApiToken(await getCurrentUser(), { name, siteIds });
    revalidatePath("/admin");
    // 토큰 값은 이 응답에만 담긴다(서버에는 해시만 저장). 화면이 한 번 보여 주고 다시 보여 주지 않는다.
    return { message: "토큰을 발급했습니다. 지금 복사하세요 — 다시 볼 수 없습니다.", id: r.token };
  });
}
export async function revokeApiTokenAction(tokenId: string, reason?: string): Promise<ActionResult> {
  return run(async () => {
    const { revokeApiToken } = await import("@/lib/services/apiTokens");
    await revokeApiToken(await getCurrentUser(), tokenId, reason);
    revalidatePath("/admin");
    return { message: "토큰을 폐기했습니다." };
  });
}
export async function sendReportAction(reportId: string): Promise<ActionResult> {
  return run(async () => {
    const { sendReportNotifications } = await import("@/lib/services/reportNotify");
    const c = await sendReportNotifications(await getCurrentUser(), reportId, "MANUAL");
    if (c.recipients === 0) return { message: "이 사업장에 등록된 수신자가 없습니다(관리 설정 → 알림 수신 설정)." };
    return { message: `발송 ${c.sent}건 · 억제 ${c.suppressed}건 · 실패 ${c.failed}건 (수신자 ${c.recipients}명)` };
  });
}
export async function removeRecipientAction(siteId: string, recipientId: string): Promise<ActionResult> {
  return run(async () => admin.removeRecipient(await getCurrentUser(), siteId, recipientId));
}
export async function updateThresholdsAction(siteId: string, dedupeMinutes: number, escalateAfterMinutes: number, noActivityHours?: number): Promise<ActionResult> {
  return run(async () => admin.updateNotificationThresholds(await getCurrentUser(), siteId, dedupeMinutes, escalateAfterMinutes, noActivityHours));
}
export async function relocateRobotAction(robotId: string, toSiteId: string, toFloorId: string, reason?: string): Promise<ActionResult> {
  return run(async () => admin.relocateRobot(await getCurrentUser(), robotId, toSiteId, toFloorId, reason));
}
export async function setRemoteControlAction(siteId: string, enabled: boolean, reason?: string): Promise<ActionResult> {
  return run(async () => {
    await admin.setRemoteControl(await getCurrentUser(), siteId, enabled, reason);
    return { message: enabled ? "원격 제어를 켰습니다." : "원격 제어를 껐습니다." };
  });
}
export async function setRobotActiveAction(robotId: string, active: boolean, reason?: string): Promise<ActionResult> {
  return run(async () => {
    await admin.setRobotActive(await getCurrentUser(), robotId, active, reason);
    return { message: active ? "로봇을 다시 사용합니다." : "로봇을 사용 중지했습니다. 운영 화면·동기화에서 빠지고 이력은 남습니다." };
  });
}
export async function retireSiteAction(siteId: string, reason?: string): Promise<ActionResult> {
  return run(async () => {
    const r = await admin.retireSite(await getCurrentUser(), siteId, reason);
    return { message: `사업장을 사용 중지했습니다(로봇 ${r.robots}대 중지, 예정 회차 ${r.cancelledPlannedRuns}건 취소). 이력은 남습니다.` };
  });
}
export async function restoreSiteAction(siteId: string, reason?: string): Promise<ActionResult> {
  return run(async () => {
    await admin.restoreSite(await getCurrentUser(), siteId, reason);
    return { message: "사업장을 다시 사용합니다. 로봇은 중지 상태이므로 필요한 로봇만 '로봇 사용 중지/재사용'에서 다시 켜세요." };
  });
}
export async function setSiteManagerCanConfirmAction(value: boolean): Promise<ActionResult> {
  return run(async () => admin.setSiteManagerCanConfirm(await getCurrentUser(), value));
}

// ---- 제조사 연동(PUDU) ----
export async function puduTestConnectionAction(): Promise<ActionResult & { robots?: Awaited<ReturnType<typeof admin.puduTestConnection>>["robots"] }> {
  try {
    const user = await getCurrentUser();
    const r = await admin.puduTestConnection(user);
    revalidatePath("/admin");
    return r.ok ? { ok: true, message: r.message, robots: r.robots } : { ok: false, error: r.message };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] PUDU 연결 확인 오류:", e);
    return { ok: false, error: e instanceof AppError ? e.message : `연결 실패: ${(e as Error).message}` };
  }
}
export async function puduImportRobotsAction(siteId: string, floorId: string, sns: string[]): Promise<ActionResult> {
  return run(async () => {
    const n = await admin.puduImportRobots(await getCurrentUser(), siteId, floorId, sns);
    return { message: `PUDU 로봇 ${n}대를 등록했습니다. 첫 상태는 워커 폴링 후 표시됩니다.` };
  });
}
export async function puduSyncNowAction(job: "status" | "reports" | "catalog" | "events"): Promise<ActionResult> {
  return run(async () => {
    const user = await getCurrentUser();
    if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 실행할 수 있습니다.");
    const w = await import("@/worker/pudu");
    const api = (await import("@/lib/vendors/pudu/puduAdapter")).createPuduApi();
    const r = job === "status" ? await w.syncPuduStatus() : job === "reports" ? await w.syncPuduReports(api) : job === "catalog" ? await w.syncPuduCatalog(api) : await w.processPuduEvents();
    if (!r.ok) throw new AppError(`${r.job} 실패: ${r.detail}`, "UNSUPPORTED");
    return { message: `${r.job}: ${r.detail}` };
  });
}

// ---- 제조사 연동(CENOBOTS, 조회 전용) ----
import * as czAdmin from "@/lib/services/cenobotsAdmin";
export async function cenobotsTestConnectionAction(): Promise<ActionResult & { devices?: czAdmin.CenobotsDeviceRow[] }> {
  try {
    const r = await czAdmin.cenobotsTestConnection(await getCurrentUser());
    revalidatePath("/admin/advanced");
    return r.ok ? { ok: true, message: r.message, devices: r.devices } : { ok: false, error: r.message };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] CENOBOTS 연결 확인 오류:", e);
    return { ok: false, error: errorMessage(e) };
  }
}
export async function cenobotsImportRobotsAction(siteId: string, floorId: string, openIds: string[]): Promise<ActionResult> {
  return run(async () => {
    const n = await czAdmin.cenobotsImportRobots(await getCurrentUser(), siteId, floorId, openIds);
    revalidatePath("/admin/advanced");
    return { message: `CENOBOTS 로봇 ${n}대를 등록·연결했습니다. 첫 상태는 워커 조회 후 표시됩니다.` };
  });
}
export async function cenobotsSyncNowAction(job: "status" | "reports" | "catalog" | "events"): Promise<ActionResult> {
  return run(async () => {
    const user = await getCurrentUser();
    if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 실행할 수 있습니다.");
    const w = await import("@/worker/cenobots");
    if (!w.cenobotsEnabled()) throw new AppError("CENOBOTS 연동이 꺼져 있습니다(CENOBOTS_MODE).", "UNSUPPORTED");
    const api = (await import("@/lib/vendors/cenobots/cenobotsAdapter")).createCenobotsApi();
    const results = job === "status" ? [await w.syncCenobotsStatus()] : job === "reports" ? [await w.syncCenobotsReports(api), await w.syncCenobotsErrors(api), await w.syncCenobotsPlannedRuns()] : job === "catalog" ? [await w.syncCenobotsCatalog(api)] : [await w.processCenobotsEvents()];
    revalidatePath("/admin/advanced");
    const bad = results.find((r) => !r.ok);
    if (bad) throw new AppError(`${bad.job} 실패: ${bad.detail}`, "UNSUPPORTED");
    return { message: results.map((r) => `${r.job}: ${r.detail}`).join(" / ") };
  });
}
export async function cenobotsWebhookSelfTestAction(): Promise<ActionResult> {
  return run(async () => {
    const r = await czAdmin.cenobotsWebhookSelfTest(await getCurrentUser());
    if (!r.ok) throw new AppError(r.message, "UNSUPPORTED");
    return { message: r.message };
  });
}

// ---- 사업장·층·지도 (본사 관리자) ----
import * as sitesSvc from "@/lib/services/sites";
export async function alignFloorMapsAction(apply = false, floorIds: string[] = []): Promise<ActionResult & { rows?: sitesSvc.AlignRow[] }> {
  try {
    const rows = await sitesSvc.alignFloorMapsToRobots(await getCurrentUser(), { apply, floorIds });
    revalidatePath("/", "layout");
    return { ok: true, message: `층 ${rows.length}곳 확인`, rows };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] 처리 오류:", e);
    return { ok: false, error: errorMessage(e) };
  }
}
// ---- 알림(이메일·카카오톡) ----
const sendResultMessage = (r: { status: string; reason: string }) => (r.status === "SENT" ? `보냈습니다 — ${r.reason}` : r.status === "MOCK_SENT" ? `모의 발송으로 기록했습니다 — ${r.reason}` : `실패 — ${r.reason}`);
export async function testSelfNotifyAction(channel: NotifyChannel): Promise<ActionResult> {
  try {
    const r = await notifySvc.testSelf(await getCurrentUser(), channel);
    return r.status === "FAILED" ? { ok: false, error: sendResultMessage(r) } : { ok: true, message: sendResultMessage(r) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}
export async function testRecipientAction(siteId: string, recipientId: string): Promise<ActionResult> {
  try {
    const r = await notifySvc.testRecipient(await getCurrentUser(), siteId, recipientId);
    return r.status === "FAILED" ? { ok: false, error: sendResultMessage(r) } : { ok: true, message: sendResultMessage(r) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}
/** 내 계정 → 로그인된 기기 → 끊기(그 세션만. 앱이면 푸시 기기도 함께). */
export async function revokeMySessionAction(sessionId: string): Promise<ActionResult> {
  return run(async () => {
    await auth.revokeMySession(await getCurrentUser(), sessionId);
    return { message: "해당 기기의 로그인을 끊었습니다." };
  });
}
export async function unlinkKakaoAction(): Promise<ActionResult> {
  return run(async () => {
    await notifySvc.unlinkMyKakao(await getCurrentUser());
    return { message: "카카오톡 연결을 해제했습니다." };
  });
}
export async function createSiteAction(input: { name: string; address: string; timezone?: string }): Promise<ActionResult> {
  return run(async () => {
    const r = await sitesSvc.createSite(await getCurrentUser(), input);
    return { message: `사업장 '${input.name}' 을(를) 만들었습니다. 층을 추가하세요.`, id: r.id };
  });
}
export async function updateSiteAction(siteId: string, input: { name?: string; address?: string; timezone?: string; installedOn?: string | null }): Promise<ActionResult> {
  return run(async () => {
    await sitesSvc.updateSite(await getCurrentUser(), siteId, input);
    return { message: "사업장 정보를 저장했습니다." };
  });
}
export async function deleteSiteAction(siteId: string): Promise<ActionResult> {
  return run(async () => {
    await sitesSvc.deleteSite(await getCurrentUser(), siteId);
    return { message: "사업장을 삭제했습니다." };
  });
}
export async function createFloorAction(siteId: string, name: string): Promise<ActionResult> {
  return run(async () => {
    const r = await sitesSvc.createFloor(await getCurrentUser(), siteId, name);
    return { message: `층 '${name}' 을(를) 만들었습니다(빈 지도 v1).`, id: r.id };
  });
}
export async function renameFloorAction(floorId: string, name: string): Promise<ActionResult> {
  return run(async () => {
    await sitesSvc.renameFloor(await getCurrentUser(), floorId, name);
    return { message: "층 이름을 저장했습니다." };
  });
}
export async function deleteFloorAction(floorId: string): Promise<ActionResult> {
  return run(async () => {
    await sitesSvc.deleteFloor(await getCurrentUser(), floorId);
    return { message: "층을 삭제했습니다." };
  });
}
export async function listPuduMapsAction(siteId: string): Promise<ActionResult & { maps?: { name: string; floor: string; is_used?: number }[] }> {
  try {
    const r = await sitesSvc.listPuduMapsForSite(await getCurrentUser(), siteId);
    return { ok: true, message: `PUDU 매장 ${r.shopId} 의 지도 ${r.maps.length}개`, maps: r.maps };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] 처리 오류:", e);
    return { ok: false, error: errorMessage(e) };
  }
}
export async function importPuduMapAction(floorId: string, mapName: string): Promise<ActionResult> {
  return run(async () => {
    const r = await sitesSvc.importPuduMap(await getCurrentUser(), floorId, mapName);
    return { message: `지도 v${r.version} 으로 가져왔습니다(구역 ${r.zones}개). 로봇 위치는 다음 폴링부터 이 지도 위에 표시됩니다.`, id: r.mapVersionId };
  });
}
export async function refetchMapImageAction(mapVersionId: string): Promise<ActionResult> {
  return run(async () => {
    const r = await sitesSvc.refetchMapImage(await getCurrentUser(), mapVersionId);
    return { message: `지도 이미지를 다시 받아 보관했습니다(${Math.round(r.size / 1024)}KB).` };
  });
}
export async function puduCallbackSelfTestAction(): Promise<ActionResult> {
  return run(async () => {
    const r = await admin.puduCallbackSelfTest(await getCurrentUser());
    return { message: r.message };
  });
}

// ---- 배송로봇 도착 알림(docs/23) ----
import * as deliverySvc from "@/lib/services/delivery";
export async function setDeliveryRobotSiteAction(robotId: string, siteId: string | null): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.setDeliveryRobotSite(await getCurrentUser(), robotId, siteId);
    revalidatePath("/delivery");
    return { message: siteId ? "로봇의 사업장을 지정했습니다." : "사업장 지정을 해제했습니다." };
  });
}
export async function deliveryHideEmergencyStopAction(value: boolean): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.setDeliveryHideEmergencyStop(await getCurrentUser(), value);
    revalidatePath("/delivery");
    return { message: value ? "비상정지 버튼 알림·표시를 숨깁니다." : "비상정지 버튼도 운행 오류로 알리고 표시합니다." };
  });
}
export async function saveDeliveryRecipientsAction(input: { siteId: string; destination: string; userIds: string[]; channels: ("PUSH" | "EMAIL" | "KAKAO" | "TEAMS")[]; enabled?: boolean }): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.saveDeliveryRecipients(await getCurrentUser(), input);
    revalidatePath("/delivery");
    return { message: `'${input.destination}' 수신자를 저장했습니다.` };
  });
}
export async function deleteDeliveryRecipientsAction(id: string): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.deleteDeliveryRecipients(await getCurrentUser(), id);
    revalidatePath("/delivery");
    return { message: "삭제했습니다." };
  });
}
export async function deliverySyncNowAction(): Promise<ActionResult> {
  return run(async () => {
    const user = await getCurrentUser();
    if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 실행할 수 있습니다.");
    const results: { job: string; ok: boolean; detail: string }[] = [];
    if (agentMode() !== "unconfigured") {
      const client = deliverySvc.createAgentClient();
      results.push(await deliverySvc.syncDeliveryCatalog(client), await deliverySvc.syncDeliveryState(client));
    }
    if (deliverySvc.openPlatformEnabled()) results.push(await deliverySvc.syncOpenPlatformCatalog(), await deliverySvc.syncOpenPlatformState());
    if (!results.length) throw new AppError("배송로봇 연동이 꺼져 있습니다.", "UNSUPPORTED");
    for (const r of results) await deliverySvc.recordDeliverySync(r);
    revalidatePath("/delivery");
    const text = results.map((r) => `${r.job}: ${r.detail}`).join(" / ");
    if (results.some((r) => !r.ok)) throw new AppError(text, "UNSUPPORTED");
    return { message: text };
  });
}
export async function dispatchDeliveryAction(input: { robotId: string; trays: { destination: string; recipientUserIds?: string[]; recipientContactIds?: string[] }[]; sort?: "fixed" | "auto"; executeTask?: boolean }): Promise<ActionResult> {
  return run(async () => {
    const r = await deliverySvc.dispatchDelivery(await getCurrentUser(), input);
    revalidatePath("/delivery");
    return { message: `배송 지시 접수: ${input.trays.map((t) => t.destination).join(" → ")} (${r.message}). 출발·도착은 배송 기록에서 확인하세요.` };
  });
}
export async function callDeliveryRobotAction(robotId: string, destination: string): Promise<ActionResult> {
  return run(async () => {
    const r = await deliverySvc.callDeliveryRobot(await getCurrentUser(), { robotId, destination });
    revalidatePath("/delivery");
    return { message: `${destination} 로 호출 접수(${r.message}).` };
  });
}
export async function cancelDeliveryCallAction(robotId: string, destination: string): Promise<ActionResult> {
  return run(async () => {
    const r = await deliverySvc.cancelDeliveryCall(await getCurrentUser(), { robotId, destination });
    revalidatePath("/delivery");
    return { message: `${destination} 호출 취소 접수(${r.message}).` };
  });
}
export async function setMyPhoneAction(phone: string): Promise<ActionResult> {
  return run(async () => {
    const { setMyPhone } = await import("@/lib/services/notify");
    const p = await setMyPhone(await getCurrentUser(), phone);
    revalidatePath("/account");
    return { message: p ? "휴대폰 번호를 저장했습니다(카카오 알림톡 수신)." : "휴대폰 번호를 지웠습니다." };
  });
}
export async function saveDeliveryPresetAction(input: { siteId: string; name: string; trays: { destination: string; recipientUserIds?: string[]; recipientContactIds?: string[] }[]; sort?: "fixed" | "auto"; executeTask?: boolean }): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.saveDeliveryPreset(await getCurrentUser(), input);
    revalidatePath("/delivery");
    return { message: `즐겨찾기 '${input.name}' 을(를) 저장했습니다.` };
  });
}
export async function deleteDeliveryPresetAction(id: string): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.deleteDeliveryPreset(await getCurrentUser(), id);
    revalidatePath("/delivery");
    return { message: "즐겨찾기를 삭제했습니다." };
  });
}
export async function sendDeliveryPresetAction(presetId: string, robotId: string): Promise<ActionResult> {
  return run(async () => {
    const r = await deliverySvc.sendDeliveryPreset(await getCurrentUser(), presetId, robotId);
    revalidatePath("/delivery");
    return { message: `즐겨찾기로 배송 지시 접수(${r.message}).` };
  });
}

// ---- 로봇 현황·일정 지금 업데이트(본사 관리자, 2026-11-25) ----
export async function refreshRobotsNowAction(): Promise<ActionResult & { steps?: { name: string; ok: boolean; detail: string }[] }> {
  try {
    const { refreshRobotsAndSchedules } = await import("@/lib/services/refresh");
    const r = await refreshRobotsAndSchedules(await getCurrentUser());
    for (const p of ["/", "/robots", "/tasks", "/sites", "/delivery", "/admin/advanced"]) revalidatePath(p);
    const bad = r.steps.filter((s) => !s.ok);
    return bad.length === r.steps.length
      ? { ok: false, error: `업데이트 실패 — ${bad.map((s) => `${s.name}: ${s.detail}`).join(" / ")}`, steps: r.steps }
      : { ok: true, message: bad.length ? `일부만 업데이트됨(${r.steps.length - bad.length}/${r.steps.length})` : `업데이트 완료(${r.steps.length}단계)`, steps: r.steps };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[action] 지금 업데이트 오류:", e);
    return { ok: false, error: errorMessage(e) };
  }
}

// ---- 배송 받는 사람 명부(엑셀 올리기·수정·이름 즐겨찾기, 2026-11-26) ----
export async function importDeliveryContactsAction(formData: FormData): Promise<ActionResult> {
  return run(async () => {
    const siteId = String(formData.get("siteId") ?? "");
    const file = formData.get("file");
    if (!siteId) throw new AppError("사업장을 고르세요.", "VALIDATION");
    if (!(file instanceof File) || !file.size) throw new AppError("엑셀 파일을 고르세요.", "VALIDATION");
    if (file.size > 900 * 1024) throw new AppError("파일이 너무 큽니다(900KB 이하 — 명부 시트만 남겨 저장해 주세요).", "VALIDATION");
    const rows = await (await import("@/lib/delivery/contactsXlsx")).readContactsXlsx(await file.arrayBuffer());
    if (rows.length > 3000) throw new AppError("한 번에 3,000명까지 올릴 수 있습니다.", "VALIDATION");
    const r = await deliverySvc.importDeliveryContacts(await getCurrentUser(), siteId, rows);
    revalidatePath("/delivery");
    return { message: `명부 반영: 추가 ${r.added}명 · 갱신 ${r.updated}명${r.skipped.length ? ` · 건너뜀 ${r.skipped.length}명(이름·휴대폰 확인)` : ""}` };
  });
}
export async function createDeliveryContactAction(input: { siteId: string; name: string; phone: string; floor?: string; dept?: string; ext?: string; destination?: string }): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.createDeliveryContact(await getCurrentUser(), input);
    revalidatePath("/delivery");
    return { message: `${input.name.trim()} 을(를) 명부에 추가했습니다.` };
  });
}
export async function updateDeliveryContactAction(id: string, patch: { destination?: string | null; active?: boolean; name?: string; phone?: string; floor?: string | null; dept?: string | null; ext?: string | null }): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.updateDeliveryContact(await getCurrentUser(), id, patch);
    revalidatePath("/delivery");
    return { message: "저장했습니다." };
  });
}
export async function deleteDeliveryContactAction(id: string): Promise<ActionResult> {
  return run(async () => {
    await deliverySvc.deleteDeliveryContact(await getCurrentUser(), id);
    revalidatePath("/delivery");
    return { message: "명부에서 지웠습니다." };
  });
}
export async function addContactPresetsAction(contactIds: string[]): Promise<ActionResult> {
  return run(async () => {
    const r = await deliverySvc.addContactPresets(await getCurrentUser(), contactIds);
    revalidatePath("/delivery");
    return { message: `즐겨찾기 ${r.created}개 추가${r.skipped.length ? ` · 목적지 없는 ${r.skipped.length}명 제외(${r.skipped.slice(0, 3).join(", ")}${r.skipped.length > 3 ? " 등" : ""})` : ""}` };
  });
}

// ---- 청소로봇 오류 후속조치(docs/26, 본사 관리자) ----
export async function followupModeAction(mode: "off" | "shadow" | "draft" | "send"): Promise<ActionResult> {
  return run(async () => {
    const { setFollowupMode } = await import("@/lib/services/followup");
    await setFollowupMode(await getCurrentUser(), mode);
    return { message: `모드: ${({ off: "끔", shadow: "모의 실행", draft: "초안만", send: "자동 발송" } as const)[mode]}` };
  });
}
export async function followupReplyAction(input: { issueId: string; status: string; cause: string; action: string; eta: string }): Promise<ActionResult> {
  return run(async () => {
    const { saveFollowupReply } = await import("@/lib/services/followup");
    await saveFollowupReply(await getCurrentUser(), input);
    return { message: `${input.issueId} 회신 저장 — 16시 정리에 반영됩니다.` };
  });
}
export async function followupCloseAction(issueId: string, reason: string): Promise<ActionResult> {
  return run(async () => {
    const { closeFollowupIssue } = await import("@/lib/services/followup");
    await closeFollowupIssue(await getCurrentUser(), issueId, reason);
    return { message: `${issueId} 종결` };
  });
}
/** 지금 모의 실행(메일·Teams 없음, 상태 저장 없음) — 결과는 실행 기록에서 확인. */
export async function followupShadowRunAction(stage: "morning" | "midday" | "evening"): Promise<ActionResult> {
  return run(async () => {
    const user = await getCurrentUser();
    if (user.role !== "HQ_ADMIN") throw new ForbiddenError("본사 관리자만 할 수 있습니다.");
    const { runFollowupStage, kstToday } = await import("@/lib/services/followup");
    const today = kstToday();
    const r = await runFollowupStage(stage, { today, mode: "shadow", runId: `${today}-${stage}-try-${Date.now()}`, user });
    if (!r.ok) throw new ValidationError(r.message);
    return { message: r.message };
  });
}
export async function followupSectionAction(section: import("@/lib/services/followup").SettingsSection, input: Record<string, unknown>): Promise<ActionResult> {
  return run(async () => {
    const { saveFollowupSection } = await import("@/lib/services/followup");
    await saveFollowupSection(await getCurrentUser(), section, input);
    return { message: "저장 — 다음 실행부터 반영" };
  });
}
export async function followupSecretAction(name: string, value: string): Promise<ActionResult> {
  return run(async () => {
    const { saveFollowupSecret } = await import("@/lib/services/followup");
    await saveFollowupSecret(await getCurrentUser(), name, value);
    return { message: value.trim() ? "저장(암호화)" : "화면 값 지움 — 서버 기본값 사용" };
  });
}
export async function followupTestConnAction(what: "gmail" | "teams" | "bib" | "cz"): Promise<ActionResult> {
  return run(async () => {
    const { testFollowupConnection } = await import("@/lib/services/followup");
    const msg = await testFollowupConnection(await getCurrentUser(), what);
    if (msg.startsWith("실패") || msg.includes("없습니다")) throw new ValidationError(msg);
    return { message: msg };
  });
}
export async function followupTestSendAction(stage: "morning" | "midday" | "evening"): Promise<ActionResult> {
  return run(async () => {
    const { followupTestSend } = await import("@/lib/services/followup");
    return { message: `시험 발송: ${await followupTestSend(await getCurrentUser(), stage)}` };
  });
}
export async function followupRunNowAction(stage: "morning" | "midday" | "evening", force: boolean): Promise<ActionResult> {
  return run(async () => {
    const { followupRunNow } = await import("@/lib/services/followup");
    return { message: await followupRunNow(await getCurrentUser(), stage, force) };
  });
}

// ---- 점검(PM, docs/27) ----
export async function completePmAction(inspectionId: string, checked: string[], note: string): Promise<ActionResult> {
  return run(async () => {
    const { completePm } = await import("@/lib/services/pm");
    await completePm(await getCurrentUser(), inspectionId, { checked, note });
    return { message: "점검 완료 기록" };
  });
}
export async function setPmOverrideAction(robotId: string, stage: "WEEKLY" | "MONTHLY" | "QUARTERLY", enabled: boolean, intervalDays: number | null): Promise<ActionResult> {
  return run(async () => {
    const { setPmOverride } = await import("@/lib/services/pm");
    await setPmOverride(await getCurrentUser(), robotId, stage, { enabled, intervalDays });
    return { message: "점검 계획 저장" };
  });
}
export async function setPmSettingsAction(input: import("@/lib/pm/templates").PmSettings): Promise<ActionResult> {
  return run(async () => {
    const { setPmSettings } = await import("@/lib/services/pm");
    await setPmSettings(await getCurrentUser(), input);
    return { message: "기준 저장" };
  });
}
