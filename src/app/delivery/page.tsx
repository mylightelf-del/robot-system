import { getCurrentUser } from "@/lib/auth/session";
import { getDeliveryHealth, getDeliveryStats, getDeliveryView, listDeliveryPresets } from "@/lib/services/delivery";
import { AppError } from "@/lib/util/errors";
import { AccessDenied } from "@/components/AccessDenied";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Card, Empty, Notice, PageTitle, Stat } from "@/components/ui";
import { ContactsPanel, DeliverySyncButton, DispatchPanel, EmergencyStopToggle, RecipientsEditor, RobotSiteSelect } from "@/components/DeliveryPanels";
import { formatDateTime, formatDurationMin, formatTime, nowIso, relativeFromNow } from "@/lib/util/time";

const STATUS_KO: Record<string, string> = { Await: "대기", OnTheWay: "이동 중", Arrived: "도착", Complete: "완료", Cancel: "취소", Failed: "실패" };
const STATUS_TONE: Record<string, string> = { Await: "bg-gray-100 text-gray-700", OnTheWay: "bg-blue-50 text-blue-700", Arrived: "bg-amber-50 text-amber-800", Complete: "bg-emerald-50 text-emerald-700", Cancel: "bg-gray-100 text-gray-500", Failed: "bg-red-50 text-red-700" };
const MOVE_KO: Record<string, string> = { Idle: "출발지 대기", Moving: "이동 중", Approaching: "접근 중", Arrive: "도착", Stuck: "장애물", Pause: "일시정지", Avoid: "로봇 회피", Error: "이상" };
/** 배송 기록용 짧은 날짜·시각(서울): 12.09 08:58 */
function shortDateTime(iso: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.month}.${p.day} ${p.hour}:${p.minute}`;
}
const COMPLETE_KO: Record<string, string> = { TIMEOUT: "시간 초과", MENUAL: "로봇 화면", MANUAL: "로봇 화면", REMOTE: "원격", QRCODE: "QR", TRAY_EMPTY: "빈 트레이 감지", FAIL: "미수령 복귀", NO_UPDATE: "소식 끊김·자동 종료", NO_END: "끝 신호 없음" };

/** 배송 — 배송로봇 상태·배송 기록·도착 알림 수신자(docs/23). 청소 화면과 분리. */
export default async function DeliveryPage({ searchParams }: { searchParams: Promise<{ site?: string; sd?: string; sf?: string; st?: string }> }) {
  const user = await getCurrentUser();
  const sp = await searchParams;
  let v;
  try {
    v = await getDeliveryView(user, { siteId: sp.site || undefined });
  } catch (e) {
    return <AccessDenied reason={e instanceof AppError ? e.message : "접근할 수 없습니다."} />;
  }
  const health = await getDeliveryHealth(user);
  const stats = await getDeliveryStats(user, { siteId: sp.site || undefined, days: Number(sp.sd) || 7, from: sp.sf || undefined, to: sp.st || undefined });
  const statsHref = (days: number) => `/delivery?${new URLSearchParams({ ...(sp.site ? { site: sp.site } : {}), sd: String(days) }).toString()}#stats`;
  const presets = await listDeliveryPresets(user, v.sites.map((s) => s.id));
  const now = nowIso();
  const showConn = v.admin && (v.mode !== "unconfigured" || health.op.enabled);
  const siteName = (id: string | null) => (id ? (v.sites.find((s) => s.id === id)?.name ?? id) : "(미지정)");
  const robotName = (id: string) => v.robots.find((r) => r.id === id)?.name ?? id;
  // 상단 카드: 최근 7일(배송 기록과 같은 기간). 호출은 배송 건수·수령 대기에서 뺀다.
  const deliveries = v.legs.filter((l) => l.mode !== "Call");
  const calls = v.legs.length - deliveries.length;
  const doneCount = deliveries.filter((l) => l.status === "Complete").length;
  const failCount = deliveries.filter((l) => l.status === "Failed").length;
  const arrivedOpen = deliveries.filter((l) => l.arrivedAt && !l.completedAt && !l.cancelledAt);
  const onlineRobots = v.robots.filter((r) => r.lastSeenAt && new Date(now).getTime() - new Date(r.lastSeenAt).getTime() <= 5 * 60_000).length;
  const waits = deliveries.filter((l) => l.arrivedAt && l.completedAt && l.status === "Complete").map((l) => (new Date(l.completedAt!).getTime() - new Date(l.arrivedAt!).getTime()) / 60000);
  const avgWait = waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : null;
  const destinationsBySite: Record<string, string[]> = {};
  for (const r of v.robots) if (r.siteId) destinationsBySite[r.siteId] = Array.from(new Set([...(destinationsBySite[r.siteId] ?? []), ...r.destinations.map((d) => d.name)]));

  return (
    <>
      <AutoRefresh seconds={20} />
      <PageTitle title="배송" subtitle="배송로봇 상태 · 배송 보내기 · 배송 기록 · 도착 알림" right={v.admin ? <DeliverySyncButton /> : null} />
      {v.mode === "unconfigured" && !health.op.enabled && <div className="mb-3"><Notice tone="warn">배송로봇 연동이 꺼져 있습니다(구형 PUDU_AGENT_MODE · 신형 PUDU_DELIVERY_SHOP_IDS). 기록은 볼 수 있지만 새 도착 알림은 오지 않습니다.</Notice></div>}
      {v.mode === "mock" && <div className="mb-3"><Notice>모의(mock) 모드 — 에이전트 없이 시험 데이터로 동작합니다. 알림은 채널 설정에 따라 모의 발송될 수 있습니다.</Notice></div>}

      <div className="grid lg:grid-cols-3 gap-4 mb-4">
        {showConn && (
          <div className="lg:col-span-2 min-w-0">
          {showConn && (() => {
            const stepOk = (s: { lastOkAt: string | null; lastError: string | null } | null) => !!s && !!s.lastOkAt && !s.lastError;
            const syncDetail = (s: { lastOkAt: string | null; lastError: string | null } | null) => (s ? (s.lastError ? `${s.lastError}${s.lastOkAt ? ` · 마지막 성공 ${relativeFromNow(s.lastOkAt, now)}` : ""}` : `정상 · ${relativeFromNow(s.lastOkAt, now)}`) : "아직 실행 기록 없음");
            const opSteps = health.op.enabled
              ? [
                  { label: "신형: 클라우드 로봇 목록·지도", ok: stepOk(health.op.catalog), detail: `매장 ${health.op.shops}곳 · ${syncDetail(health.op.catalog)}` },
                  { label: "신형: 로봇 상태(클라우드)", ok: stepOk(health.op.state), detail: syncDetail(health.op.state) },
                ]
              : [];
            const agentSteps = v.mode === "unconfigured" ? [] : [
              { label: "에이전트·PUDU 클라우드", ok: stepOk(health.catalog), detail: health.catalog ? (health.catalog.lastError ?? `정상 · ${relativeFromNow(health.catalog.lastOkAt, now)}`) : "아직 실행 기록 없음" },
              { label: "로봇 응답(상태 조회)", ok: stepOk(health.state), detail: health.state ? (health.state.lastError ? `${health.state.lastError}${health.state.lastOkAt ? ` · 마지막 성공 ${relativeFromNow(health.state.lastOkAt, now)}` : " · 한 번도 성공 못 함"}` : `정상 · ${relativeFromNow(health.state.lastOkAt, now)}`) : "아직 실행 기록 없음" },
            ];
            const steps = [
              ...agentSteps,
              ...opSteps,
              { label: "알림 수신(로봇 → Wide One)", ok: health.eventsTotal > 0, detail: health.lastEventAt ? `마지막 ${relativeFromNow(health.lastEventAt, now)} · 24시간 ${health.events24h}건 · 누적 ${health.eventsTotal}건` : "아직 받은 알림 없음(배송·이동이 있어야 옴)" },
            ];
            const allOk = steps.every((x) => x.ok);
            return (
              <Card title="연결 상태" className="h-full" right={<span className={`text-xs rounded-full px-2 py-0.5 ${allOk ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>{allOk ? "정상" : "확인 필요"}</span>}>
                <ol className="space-y-1 text-sm">
                  {steps.map((x, i) => (
                    <li key={x.label} className="flex gap-2">
                      <span className={x.ok ? "text-emerald-600" : "text-amber-600"}>{x.ok ? "●" : "○"}</span>
                      <span className="min-w-0"><b>{i + 1}. {x.label}</b> <span className="text-xs text-gray-600 break-all">{x.detail}</span></span>
                    </li>
                  ))}
                </ol>
                {agentSteps.length > 1 && !agentSteps[1].ok && <p className="text-xs text-gray-500 mt-2">「로봇 응답」이 실패하면(10004 timeout) 로봇 전원·네트워크를 먼저 확인하고, 그래도 같으면 대리점에 장치의 API 권한을 확인합니다. 반복 확인은 1분마다 자동으로 합니다.</p>}
              </Card>
            );
          })()}
          </div>
        )}
      <Card title="배송로봇" className={showConn ? "h-full" : "lg:col-span-3"}>
        {v.robots.length === 0 ? (
          <Empty>등록된 배송로봇이 없습니다. 에이전트 연결 후 자동으로 나타납니다.</Empty>
        ) : (
          <ul className="divide-y text-sm max-h-72 overflow-y-auto pr-1">
            {v.robots.map((r) => {
              const s = (r.lastState ?? {}) as { robotState?: string; moveState?: string; robotPower?: number; chargeStage?: string; emergencyStop?: boolean };
              const move = s.moveState === "Error" && s.emergencyStop ? (v.hideEmergencyStop ? "정지(버튼)" : "비상정지 버튼") : s.moveState ? (MOVE_KO[s.moveState] ?? s.moveState) : "";
              const stale = !r.lastSeenAt || new Date(now).getTime() - new Date(r.lastSeenAt).getTime() > 5 * 60_000;
              return (
                <li key={r.id} className="py-2">
                  <div className="flex items-center gap-2">
                    <b>{r.name}</b>
                    <span className="text-[10px] rounded border px-1 text-gray-500">{r.source === "openplatform" ? "신형·클라우드" : "구형·에이전트"}</span>
                    <span className={`text-xs rounded-full px-2 ${stale ? "bg-gray-100 text-gray-500" : s.robotState === "BUSY" ? "bg-blue-50 text-blue-700" : "bg-emerald-50 text-emerald-700"}`}>{stale ? "미수신" : s.robotState === "BUSY" ? "배송 중" : "대기"}</span>
                    {typeof s.robotPower === "number" && <span className="text-xs text-gray-600">배터리 {s.robotPower}%</span>}
                  </div>
                  <div className="text-xs text-gray-500">
                    {move ? `${move} · ` : ""}마지막 수신 {r.lastSeenAt ? relativeFromNow(r.lastSeenAt, now) : "없음"} · 매장 {r.shopName || "-"}
                  </div>
                  <div className="text-xs mt-1">사업장: {v.admin ? <RobotSiteSelect robotId={r.id} siteId={r.siteId} sites={v.sites.map((s) => ({ id: s.id, name: s.name }))} /> : siteName(r.siteId)}</div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <Stat label="배송로봇(수신 중)" value={`${v.robots.length}대 (${onlineRobots})`} />
        <Stat label="배송(최근 7일)" value={`${deliveries.length}건`} hint={`완료 ${doneCount} · 실패 ${failCount}${calls ? ` · 호출 ${calls}` : ""}`} />
        <Stat label="도착 후 미수령(지금)" value={`${arrivedOpen.length}건`} tone={arrivedOpen.length ? "warn" : "default"} />
        <Stat label="평균 수령 대기(최근 7일)" value={avgWait === null ? "없음" : formatDurationMin(Math.round(avgWait))} />
      </div>

      <Card title="배송 기록 (최근 7일)" className="min-w-0">
        {v.legs.length === 0 ? (
          <Empty>배송 기록이 없습니다.</Empty>
        ) : (
          <div className="overflow-auto max-h-[28rem] border rounded">
            <table className="data [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:bg-white [&_thead_th]:z-10">
              <thead><tr><th>시작</th><th>로봇</th><th>목적지</th><th>상태</th><th>도착</th><th>완료</th><th>수령 대기</th><th>알림</th></tr></thead>
              <tbody>
                {v.legs.map((l) => {
                  const wait = l.arrivedAt ? ((l.completedAt ? new Date(l.completedAt) : l.cancelledAt ? new Date(l.cancelledAt) : new Date(now)).getTime() - new Date(l.arrivedAt).getTime()) / 60000 : null;
                  return (
                    <tr key={l.id}>
                      <td className="whitespace-nowrap">{shortDateTime(l.firstSeenAt)}</td>
                      <td className="whitespace-nowrap">{robotName(l.robotId)}</td>
                      <td className="whitespace-nowrap"><b>{l.destination}</b><div className="text-[11px] text-gray-500">{l.mode === "OrderDelivery" ? "주문 배송(로봇 화면)" : l.mode === "Call" ? "호출" : `트레이 ${l.trayIndex + 1}${l.source === "manual" ? " · 로봇 화면" : l.source === "remote" ? " · 원격" : ""}`}</div></td>
                      <td><span className={`whitespace-nowrap text-xs rounded-full px-2 py-0.5 ${STATUS_TONE[l.status] ?? ""}`}>{STATUS_KO[l.status] ?? l.status}</span></td>
                      <td className="whitespace-nowrap">{l.arrivedAt ? formatTime(l.arrivedAt) : "-"}</td>
                      <td className="whitespace-nowrap">{l.status === "Failed" ? <span className="text-red-700">{formatTime(l.completedAt ?? l.lastEventAt)} ({COMPLETE_KO[l.completeType ?? ""] ?? "실패"})</span> : l.completedAt ? `${formatTime(l.completedAt)}${l.completeType ? ` (${COMPLETE_KO[l.completeType] ?? l.completeType})` : ""}` : l.cancelledAt ? `취소 ${formatTime(l.cancelledAt)}` : "-"}</td>
                      <td className={wait !== null && !l.completedAt && !l.cancelledAt ? "text-amber-700" : l.status === "Failed" ? "text-gray-400" : ""}>{wait === null ? "-" : formatDurationMin(Math.max(0, Math.round(wait)))}</td>
                      <td className="text-xs min-w-[160px] max-w-[260px]">{l.mode === "Call" ? <span className="text-gray-400">호출은 알리지 않음</span> : l.notifiedAt ? <span title={l.notifyResult ?? ""}>{formatTime(l.notifiedAt)} · {l.notifyResult}</span> : <span className="text-gray-400">{l.arrivedAt ? (l.notifyResult ?? "보내지 않음") : "도착 전"}</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-gray-500 mt-2">도착하면 수신자(지시할 때 고른 사람 → 목적지 수신자 → 기본 수신자)에게 바로 알리고, {v.remindMinutes ? `${v.remindMinutes}분 안에 로봇 화면에서 확인(완료)이 없으면 한 번 더 알립니다(수령 알림만 재알림).` : "재알림은 꺼져 있습니다."} 배송이 취소되면 그 수신자에게, 로봇이 {v.stuckMinutes}분 넘게 막히거나 운행 오류로 멈추면 기본 수신자(*)에게 알립니다.</p>
      </Card>

      <div className="grid lg:grid-cols-2 gap-4 mt-4">
        <Card title="배송 보내기 · 이동" className="min-w-0 h-full">
          <DispatchPanel presets={presets.map((p) => ({ id: p.id, siteId: p.siteId, name: p.name, trays: p.trays, sort: p.sort, executeTask: p.executeTask }))} robots={v.dispatchable.map((r) => ({ id: r.id, name: r.name, siteId: r.siteId!, destinations: r.destinations.map((d) => d.name), busy: (r.lastState as { robotState?: string } | null)?.robotState === "BUSY" }))} users={v.users.map((u) => ({ id: u.id, name: u.name }))} contacts={v.contacts} />
          {v.robots.some((r) => r.siteId && !v.dispatchable.some((x) => x.id === r.id)) && <p className="text-xs text-amber-700 mt-2">사업장의 원격 제어가 꺼져 있으면 지시할 수 없습니다(관리 설정 → 원격 제어).</p>}
        </Card>
        <Card title={`배송 통계 (${stats.custom ? `${stats.from} ~ ${stats.to}` : stats.days === 1 ? "오늘" : `최근 ${stats.days}일`})`} className="min-w-0 h-full">
          <div id="stats" className="flex flex-wrap items-center gap-2 mb-3 text-sm">
            {[1, 7, 30].map((d) => (
              <a key={d} href={statsHref(d)} className={`rounded border px-3 py-1 ${!stats.custom && stats.days === d ? "bg-blue-600 text-white border-blue-600" : "bg-white hover:bg-gray-50"}`}>{d === 1 ? "1일(오늘)" : `${d}일`}</a>
            ))}
            <form action="/delivery#stats" className="flex flex-wrap items-center gap-1">
              {sp.site && <input type="hidden" name="site" value={sp.site} />}
              <span className="text-xs text-gray-500 ml-2">기간 지정</span>
              <input type="date" name="sf" defaultValue={stats.custom ? stats.from : ""} className="border rounded px-2 py-1 text-sm" required />
              <span>~</span>
              <input type="date" name="st" defaultValue={stats.custom ? stats.to : ""} className="border rounded px-2 py-1 text-sm" required />
              <button className="rounded border px-3 py-1 bg-white hover:bg-gray-50">조회</button>
            </form>
          </div>
          {stats.total === 0 ? (
            <Empty>이 기간에 통계를 낼 배송 기록이 없습니다.</Empty>
          ) : (
            <div className="space-y-3 text-sm">
              <div className="space-y-1">
                <div>배송 구간 <b>{stats.total}</b>건 · 완료 {stats.completed} · 실패 {stats.failed} · 취소 {stats.cancelled}</div>
                <div>평균 이동 시간 <b>{stats.avgTravelMin === null ? "없음" : `${stats.avgTravelMin}분`}</b> · 평균 수령 대기 <b>{stats.avgWaitMin === null ? "없음" : `${stats.avgWaitMin}분`}</b></div>
                <div className="text-xs text-gray-600">종류: {Object.entries(stats.kinds).map(([k, n]) => `${k} ${n}`).join(" · ")} · 로봇: {stats.robots.map((r) => `${r.name} ${r.count}`).join(" · ")}</div>
                <div className="text-xs text-gray-600">완료 방식: {Object.entries(stats.completeTypes).map(([k, n]) => `${COMPLETE_KO[k] ?? k} ${n}`).join(" · ") || "없음"}</div>
              </div>
              {/* 두 차트는 같은 줄·같은 높이(제목·막대·축 이름 위치 동일) */}
              <div className="grid grid-cols-2 gap-4">
                {[
                  { label: "시간대별", color: "bg-blue-400/80", bars: stats.hourly.map((n, h) => ({ key: String(h), title: `${h}시 ${n}건`, n })), axis: ["0시", "12시", "23시"] },
                  { label: "일별", color: "bg-emerald-400/80", bars: stats.daily.map((d) => ({ key: d.date, title: `${d.date} ${d.count}건`, n: d.count })), axis: [stats.daily[0]?.date.slice(5) ?? "", stats.daily[stats.daily.length - 1]?.date.slice(5) ?? ""] },
                ].map((c) => {
                  const max = Math.max(1, ...c.bars.map((b) => b.n));
                  return (
                    <div key={c.label} className="min-w-0">
                      <div className="text-xs font-medium mb-1">{c.label}</div>
                      <div className="flex items-end gap-px h-24 border-b border-gray-200">
                        {c.bars.map((b) => <div key={b.key} title={b.title} className={`flex-1 ${c.color} rounded-t`} style={{ height: `${(b.n / max) * 100}%`, minHeight: b.n ? 2 : 0 }} />)}
                      </div>
                      <div className="flex justify-between text-[10px] text-gray-500 mt-0.5">{c.axis.map((x, i) => <span key={i}>{x}</span>)}</div>
                    </div>
                  );
                })}
              </div>
              <div className="overflow-auto max-h-64">
                <table className="data [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:bg-white">
                  <thead><tr><th>목적지</th><th className="text-right">건</th><th className="text-right">이동</th><th className="text-right">수령 대기</th><th className="text-right">실패</th><th className="text-right">취소</th></tr></thead>
                  <tbody>
                    {stats.destinations.map((d) => (
                      <tr key={d.destination}><td>{d.destination}</td><td className="text-right">{d.count}</td><td className="text-right">{d.avgTravelMin === null ? "-" : `${d.avgTravelMin}분`}</td><td className="text-right">{d.avgWaitMin === null ? "-" : `${d.avgWaitMin}분`}</td><td className="text-right">{d.failed || "-"}</td><td className="text-right">{d.cancels || "-"}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Card>
      </div>

      {v.sites.length > 0 && (
        <Card title="받는 사람 명부 (이름으로 배송·문자 알림)" className="mt-4">
          <div className="max-h-[32rem] overflow-y-auto pr-1">
            <ContactsPanel sites={v.sites.map((s) => ({ id: s.id, name: s.name }))} contacts={v.contacts} destinationsBySite={destinationsBySite} />
          </div>
        </Card>
      )}

      {v.admin && (
        <Card title="배송 설정" className="mt-4">
          <EmergencyStopToggle hidden={v.hideEmergencyStop} />
        </Card>
      )}

      {v.admin ? (
        <Card title="도착 알림 수신자 (목적지별)" className="mt-4">
          {v.sites.length === 0 ? (
            <Empty>사업장이 없습니다.</Empty>
          ) : (
            <div className="max-h-[32rem] overflow-y-auto pr-1">
              <RecipientsEditor sites={v.sites.map((s) => ({ id: s.id, name: s.name }))} users={v.users} rows={v.recipients.map((r) => ({ id: r.id, siteId: r.siteId, destination: r.destination, userIds: r.userIds, channels: r.channels, enabled: r.enabled }))} destinationsBySite={destinationsBySite} />
            </div>
          )}
          <p className="text-xs text-gray-500 mt-2">「* 기본 수신자」는 목적지 설정이 없는 배송과 로봇 막힘·오류 알림을 받습니다. 앱 푸시는 Wide One 앱에 로그인한 직원만, 카카오톡은 내 계정에서 카카오를 연결한 직원만 받습니다. 메일은 계정 메일 주소로 갑니다.</p>
        </Card>
      ) : null}
      <Card title="최근 지시 (Wide One TEST)" className="mt-4">
        {v.orders.length === 0 ? (
          <Empty>Wide One에서 보낸 지시가 없습니다.</Empty>
        ) : (
          <ul className="divide-y text-xs max-h-[24rem] overflow-y-auto pr-1">
            {v.orders.map((o) => (
              <li key={o.id} className="py-1.5">
                <div className="flex items-center gap-1">
                  <span className="text-gray-500">{formatDateTime(o.requestedAt)}</span>
                  <b>{o.kind === "DELIVERY" ? "배송" : o.kind === "CALL" ? "호출" : "호출 취소"}</b>
                  <span className={o.status === "ACCEPTED" ? "text-emerald-700" : "text-red-700"}>{o.status === "ACCEPTED" ? "접수" : "실패"}</span>
                </div>
                <div>{robotName(o.robotId)} · {o.trays.map((t) => t.destination).join(" → ")}{o.kind === "DELIVERY" && !o.executeTask ? " · 출발은 현장에서" : ""}</div>
                {o.status === "FAILED" && <div className="text-red-700">{o.message}</div>}
              </li>
            ))}
          </ul>
        )}
        <p className="text-[11px] text-gray-500 mt-2">로봇 화면에서 직접 보낸 배송·호출은 여기 나오지 않고 「배송 기록」에 나옵니다.</p>
      </Card>

    </>
  );
}
