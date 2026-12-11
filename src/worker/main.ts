/**
 * 백그라운드 워커 프로세스.
 * - 샘플 모드: 시뮬레이션 틱(명령 상태 전이·하트비트)을 주기적으로 실행한다.
 * - 공통: 만료 세션 정리.
 * - 3단계 이후: 제조사 상태 주기 조회, Webhook 후속 처리, 예약 실행기, 알림 발송이 여기에 추가된다.
 * 실행: npm run worker  (DATABASE_URL 필요)
 */
import { closeDb } from "@/lib/db/client";
import { bibEnabled, syncBibCatalog, syncBibMaps, syncBibStatus } from "./bib";
import { purgeExpiredSessions } from "@/lib/auth/session";
import { simulationTick } from "./simulation";
import { processPuduEvents, puduLiveEnabled, PUDU_WINDOW_HOURS, syncPuduCatalog, syncPuduErrors, syncPuduPlannedRuns, syncPuduReports, syncPuduStatus } from "./pudu";
import { createPuduApi } from "@/lib/vendors/pudu/puduAdapter";
import { cenobotsDryRun, cenobotsEnabled, processCenobotsEvents, syncCenobotsCatalog, syncCenobotsErrors, syncCenobotsMaps, syncCenobotsPlannedRuns, syncCenobotsReports, syncCenobotsStatus } from "./cenobots";
import { createCenobotsApi } from "@/lib/vendors/cenobots/cenobotsAdapter";
import { agentMode } from "@/lib/delivery/agent";
import { checkStuckRobots, closeStaleLegs, createAgentClient, deliveryShopIds, openPlatformEnabled, processDeliveryEvents, recordDeliverySync, sendDeliveryReminders, syncDeliveryCatalog, syncDeliveryState, syncOpenPlatformCatalog, syncOpenPlatformState } from "@/lib/services/delivery";
import { vendorModes } from "@/lib/vendors";
import { purgeOldVendorEvents, writeHeartbeat } from "@/lib/ops/heartbeat";
import { autoCreateScheduledDrafts } from "@/lib/services/reports";
import { escalateOverdueIncidents } from "@/lib/services/incidents";
import { notifyConsumables, notifyDataLoss, notifyMissedRuns, notifyNoActivity } from "@/lib/services/alerts";
import { keepKakaoLinksAlive } from "@/lib/notify/kakao";
import { channelModes } from "@/lib/notify/notifier";
import { followupTick } from "@/lib/services/followup";
import { generatePmInspections } from "@/lib/services/pm";
import { syncPuduFloorMaps } from "@/lib/services/sites";

const tickSeconds = Number(process.env.SIMULATION_TICK_SECONDS ?? 2);
const vendorMode = process.env.VENDOR_MODE || "sample";
// 샘플 모드인 제조사가 하나라도 있으면(또는 샘플 적재 로봇이 남아 있을 수 있으므로) 시뮬레이션 틱을 돈다. 실제 연동 로봇은 틱에서 제외된다.
const anySample = Object.values(vendorModes()).some((m) => m === "sample");
let stopping = false;

function log(msg: string) {
  console.log(`[worker ${new Date().toISOString()}] ${msg}`);
}

async function loop(name: string, intervalMs: number, fn: () => Promise<void>) {
  while (!stopping) {
    const started = Date.now();
    try {
      await fn();
    } catch (e) {
      console.error(`[worker] ${name} 오류:`, e);
    }
    const wait = Math.max(200, intervalMs - (Date.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  }
}

async function main() {
  log(`시작 — VENDOR_MODE=${vendorMode}, 제조사별 ${JSON.stringify(vendorModes())}, 알림 ${JSON.stringify(channelModes())}, tick=${tickSeconds}s`);
  const jobs: Promise<void>[] = [];
  if (anySample) {
    jobs.push(
      loop("simulation", tickSeconds * 1000, async () => {
        const r = await simulationTick();
        if (r.commands || r.runs) log(`시뮬레이션: 명령 ${r.commands} · 실적 ${r.runs} · 상태 ${r.statuses}`);
      }),
    );
  }
  if (puduLiveEnabled()) {
    const api = createPuduApi();
    const statusSec = Number(process.env.PUDU_POLL_STATUS_SECONDS ?? 60);
    const reportsMin = Number(process.env.PUDU_POLL_REPORTS_MINUTES ?? 10);
    const catalogMin = Number(process.env.PUDU_POLL_CATALOG_MINUTES ?? 60);
    log(`PUDU live: 상태 ${statusSec}s · 보고서/장애 ${reportsMin}m · 작업/예약/소모품 ${catalogMin}m · 콜백 처리 5s`);
    const report = (r: { job: string; ok: boolean; detail: string }) => log(`PUDU ${r.job}: ${r.ok ? "OK" : "실패"} — ${r.detail}`);
    jobs.push(loop("pudu-status", statusSec * 1000, async () => report(await syncPuduStatus())));
    jobs.push(
      loop("pudu-reports", reportsMin * 60_000, async () => {
        report(await syncPuduReports(api, PUDU_WINDOW_HOURS));
        report(await syncPuduErrors(api, PUDU_WINDOW_HOURS));
        // 예약 → 계획 회차(오늘·내일) 생성과 지난 회차의 수행/미실행 판정. 보고서 동기화 뒤에 돈다.
        report(await syncPuduPlannedRuns());
      }),
    );
    jobs.push(loop("pudu-catalog", catalogMin * 60_000, async () => report(await syncPuduCatalog(api))));
    // 층을 지도별로 나누기: 로봇이 쓰는 지도가 사업장 어느 층에도 없으면 그 지도의 층을 만들어 가져온다(10분)
    jobs.push(
      loop("pudu-floor-maps", 10 * 60_000, async () => {
        const r = await syncPuduFloorMaps();
        if (r.imported || !r.ok) log(r.detail);
      }),
    );
    jobs.push(
      loop("pudu-events", 5000, async () => {
        const r = await processPuduEvents();
        if (r.counts?.events) report(r);
      }),
    );
  } else if (vendorMode !== "sample") {
    log("live 모드이지만 PUDU 키가 설정되지 않았습니다(PUDU_API_APP_KEY/SECRET/CLUSTER).");
  }
  // 점검(PM, docs/27): 예정·소모품 교체 점검 만들기(멱등) — 1시간마다
  jobs.push(
    loop("pm-generate", 3600_000, async () => {
      const r = await generatePmInspections();
      if (r.created || r.consumables) log(`점검 예정 생성: 정기 ${r.created}건 · 소모품 ${r.consumables}건`);
    }),
  );
  // 청소로봇 오류 후속조치(docs/26): 월~금 07·14·16시 단계. 모드는 화면 설정(off 면 아무것도 안 함).
  jobs.push(
    loop("followup", 60_000, async () => {
      const r = await followupTick();
      if (r) log(`후속조치: ${r.ok ? "OK" : "실패"} — ${r.message}`);
    }),
  );
  // BIB(라이노스 Rhiverse) — 조회 전용(docs/22 §6). 접속 정보가 없거나 BIB_MODE=unconfigured 면 끔.
  if (bibEnabled()) {
    const bStatusSec = Number(process.env.BIB_POLL_STATUS_SECONDS ?? 60);
    const bCatalogMin = Number(process.env.BIB_POLL_CATALOG_MINUTES ?? 60);
    log(`BIB live: 상태 ${bStatusSec}s · 로봇 목록/등록 작업 ${bCatalogMin}m`);
    const reportB = (r: { job: string; ok: boolean; detail: string }) => log(`BIB ${r.job}: ${r.ok ? "OK" : "실패"} — ${r.detail}`);
    jobs.push(
      loop("bib-catalog", bCatalogMin * 60_000, async () => {
        reportB(await syncBibCatalog());
        reportB(await syncBibMaps());
      }),
    );
    jobs.push(
      loop("bib-status", bStatusSec * 1000, async () => {
        const r = await syncBibStatus();
        if (!r.ok) reportB(r);
      }),
    );
  }
  // CENOBOTS(CZ Robots) — 조회 전용. CENOBOTS_MODE=mock 이면 픽스처(운영 서버에서는 dry-run), unconfigured 면 끔.
  if (cenobotsEnabled()) {
    const api = createCenobotsApi();
    const statusSec = Number(process.env.CENOBOTS_POLL_STATUS_SECONDS ?? 60);
    const reportsMin = Number(process.env.CENOBOTS_POLL_REPORTS_MINUTES ?? 10);
    const catalogMin = Number(process.env.CENOBOTS_POLL_CATALOG_MINUTES ?? 60);
    log(`CENOBOTS ${vendorModes().CENOBOTS}${cenobotsDryRun() ? "(dry-run: 운영 DB 적재 안 함)" : ""}: 상태 ${statusSec}s · 작업 이력/장애 ${reportsMin}m · 장비/예약/소모품 ${catalogMin}m · 웹훅 처리 5s`);
    const report = (r: { job: string; ok: boolean; detail: string }) => log(`CENOBOTS ${r.job}: ${r.ok ? "OK" : "실패"} — ${r.detail}`);
    jobs.push(
      loop("cenobots-catalog", catalogMin * 60_000, async () => {
        report(await syncCenobotsCatalog(api));
        report(await syncCenobotsMaps(api));
      }),
    );
    jobs.push(loop("cenobots-status", statusSec * 1000, async () => report(await syncCenobotsStatus())));
    jobs.push(
      loop("cenobots-reports", reportsMin * 60_000, async () => {
        report(await syncCenobotsReports(api));
        report(await syncCenobotsErrors(api));
        report(await syncCenobotsPlannedRuns());
      }),
    );
    jobs.push(
      loop("cenobots-events", 5000, async () => {
        const r = await processCenobotsEvents();
        if (r.counts?.events) report(r);
      }),
    );
  }
  // 배송로봇 — 도착 알림(docs/23). 구형: PUDU 에이전트(PUDU_AGENT_MODE=mock|live). 신형: 오픈플랫폼(PUDU_DELIVERY_SHOP_IDS, PUDU 키 live).
  const agentOn = agentMode() !== "unconfigured";
  const opOn = openPlatformEnabled() && puduLiveEnabled();
  const dlog = (r: { job: string; ok: boolean; detail: string }) => log(`DELIVERY ${r.job}: ${r.ok ? "OK" : "실패"} — ${r.detail}`);
  if (agentOn) {
    const client = createAgentClient();
    log(`배송 에이전트 ${agentMode()}: 목록 10m · 상태 60s`);
    jobs.push(
      loop("delivery-catalog", 10 * 60_000, async () => {
        const r = await syncDeliveryCatalog(client);
        await recordDeliverySync(r);
        dlog(r);
      }),
    );
    jobs.push(
      loop("delivery-state", 60_000, async () => {
        const r = await syncDeliveryState(client);
        await recordDeliverySync(r);
        if (!r.ok) dlog(r);
      }),
    );
  }
  if (opOn) {
    log(`배송 신형(오픈플랫폼): 매장 ${deliveryShopIds().length}곳 · 목록 10m · 상태 60s`);
    jobs.push(
      loop("delivery-op-catalog", 10 * 60_000, async () => {
        const r = await syncOpenPlatformCatalog();
        await recordDeliverySync(r);
        dlog(r);
      }),
    );
    jobs.push(
      loop("delivery-op-state", 60_000, async () => {
        const r = await syncOpenPlatformState();
        await recordDeliverySync(r);
        if (!r.ok) dlog(r);
      }),
    );
  }
  if (agentOn || opOn) {
    log("배송 알림 처리 3s · 재알림·막힘 30s");
    jobs.push(
      loop("delivery-events", 3000, async () => {
        const r = await processDeliveryEvents();
        if (r.counts.events) dlog(r);
      }),
    );
    jobs.push(
      loop("delivery-remind", 30_000, async () => {
        const n = await sendDeliveryReminders();
        const st = await checkStuckRobots();
        const stale = await closeStaleLegs();
        if (n || st || stale) log(`배송 재알림 ${n}건 · 막힘 알림 ${st}건 · 소식 끊긴 구간 종료 ${stale}건`);
      }),
    );
  }
  jobs.push(
    loop("sessions", 60_000, async () => {
      const n = await purgeExpiredSessions();
      if (n) log(`만료 세션 ${n}건 정리`);
    }),
  );
  // 보고서 초안은 담당자가 일정표의 버튼으로 만든다(사용자 결정 2026-10-30). REPORT_AUTO_DRAFT=true 일 때만 자동 작성.
  if (process.env.REPORT_AUTO_DRAFT === "true") {
    jobs.push(
      loop("report-schedule", 10 * 60_000, async () => {
        const r = await autoCreateScheduledDrafts();
        if (r.created.length) log(`보고서 초안 자동 작성 ${r.created.length}건: ${r.created.join(", ")}`);
      }),
    );
  }
  // 미조치 확대 통보(5분): 사업장 설정 시간을 넘긴 미확인 장애를 한 번 통보
  jobs.push(
    loop("escalation", 5 * 60_000, async () => {
      const n = await escalateOverdueIncidents();
      if (n) log(`미조치 확대 통보 ${n}건`);
    }),
  );
  // 운영 알림(10분): 예정 작업 미실행(자동 판정) 1회 통보, 사업장 설정에 따른 장기간 무실적 로봇 통보(로봇당 하루 1회)
  jobs.push(
    loop("alerts", 10 * 60_000, async () => {
      const missed = await notifyMissedRuns();
      const idle = await notifyNoActivity();
      const cons = await notifyConsumables();
      if (missed || idle || cons) log(`운영 알림: 미실행 ${missed}건 · 무실적 ${idle}건 · 소모품/점검 ${cons}건`);
    }),
  );
  // 데이터 수신 끊김(2분, W3-12): 실제 연동 로봇의 마지막 수신이 운영 설정 「수신 지연 기준」을 넘으면 사업장별 1회 통보, 복구도 1회.
  // 워커 시작 직후 5분은 건너뛴다(배포·재시작 동안 쌓인 지연을 첫 폴링 전에 끊김으로 오인하지 않도록).
  const dataLossFrom = Date.now() + 5 * 60_000;
  jobs.push(
    loop("data-loss", 2 * 60_000, async () => {
      if (Date.now() < dataLossFrom) return;
      const r = await notifyDataLoss();
      if (r.lost || r.recovered) log(`데이터 수신: 끊김 통보 ${r.lost}건 · 복구 통보 ${r.recovered}건`);
    }),
  );
  // 카카오톡 연결 유지(하루 1회): 만료가 가까운 리프레시 토큰 갱신
  jobs.push(
    loop("kakao-keepalive", 24 * 3600_000, async () => {
      const r = await keepKakaoLinksAlive();
      if (r.refreshed || r.failed) log(`카카오 토큰 갱신 ${r.refreshed}건, 실패 ${r.failed}건`);
    }),
  );
  // 생존 신호(30초): /api/health 가 이 값의 나이로 워커 생사를 알린다
  jobs.push(loop("heartbeat", 30_000, async () => writeHeartbeat({ modes: vendorModes(), pid: process.pid })));
  // 보관 정책(하루 1회): 처리 끝난 콜백 원문 정리
  jobs.push(
    loop("retention", 24 * 3600_000, async () => {
      const n = await purgeOldVendorEvents();
      if (n) log(`보관 기간 지난 콜백 원문 ${n}건 삭제`);
    }),
  );
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log("종료 중…");
    await new Promise((r) => setTimeout(r, 500));
    await closeDb();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await Promise.all(jobs);
}

main().catch((e) => {
  console.error("[worker] 치명적 오류:", e);
  process.exit(1);
});
