import { isCustomer } from "@/lib/auth/authz";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth/session";
import { getSiteView, SiteHasNoFloorsError } from "@/lib/services/robots";
import { getSite } from "@/lib/db/repo";
import { getDb, schema } from "@/lib/db/client";
import { eq } from "drizzle-orm";
import { listIncidents } from "@/lib/services/incidents";
import { AppError } from "@/lib/util/errors";
import { Card, Empty, Notice, PageTitle } from "@/components/ui";
import { AccessDenied } from "@/components/AccessDenied";
import { FloorMap } from "@/components/FloorMap";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Battery, IncidentStatusBadge, SeverityBadge, StatusBadge } from "@/components/StatusBadge";
import { formatDateTime, nowIso, relativeFromNow } from "@/lib/util/time";
import { MODEL_LABEL, VENDOR_LABEL } from "@/lib/domain/commands";

export default async function SitePage({ params, searchParams }: { params: Promise<{ siteId: string }>; searchParams: Promise<{ floor?: string }> }) {
  const { siteId } = await params;
  const { floor } = await searchParams;
  const user = await getCurrentUser();
  let view;
  try {
    view = await getSiteView(user, siteId, floor);
  } catch (e) {
    // 층이 없는 사업장(배송로봇만 있는 곳): 차단 대신 안내 + 이 사업장의 배송로봇. 접근 권한 검사는 getSiteView 가 먼저 통과했다.
    if (e instanceof SiteHasNoFloorsError) {
      const site = await getSite(siteId);
      const delivery = isCustomer(user) ? [] : await getDb().select().from(schema.deliveryRobots).where(eq(schema.deliveryRobots.siteId, siteId));
      return (
        <>
          <PageTitle title={site?.name ?? siteId} subtitle={site?.address ?? ""} />
          <Card title="층 지도">
            <Empty>이 사업장에는 청소로봇 층(지도)이 없습니다.{delivery.length ? " 배송로봇만 있는 사업장입니다." : ""}</Empty>
            {user.role === "HQ_ADMIN" && <p className="text-xs text-gray-500 mt-2">청소로봇을 둘 경우 관리 설정 → 사업장에서 층을 추가하세요.</p>}
          </Card>
          {delivery.length > 0 && (
            <Card title="배송로봇" className="mt-4">
              <ul className="divide-y text-sm">
                {delivery.map((r) => (
                  <li key={r.id} className="py-2 flex items-center gap-2">
                    <b>{r.name}</b>
                    <span className="text-xs text-gray-500">마지막 수신 {r.lastSeenAt ? relativeFromNow(r.lastSeenAt, nowIso()) : "없음"}</span>
                  </li>
                ))}
              </ul>
              <Link href={`/delivery?site=${siteId}`} className="inline-block mt-2 text-sm text-blue-700 underline">배송 화면에서 보기 →</Link>
            </Card>
          )}
        </>
      );
    }
    return <AccessDenied reason={e instanceof AppError ? e.message : "접근할 수 없습니다."} />;
  }
  const incidents = (await listIncidents(user, { siteId })).slice(0, 5);
  const tz = view.site.timezone;

  return (
    <>
      <AutoRefresh seconds={5} />
      <PageTitle
        title={view.site.name}
        subtitle={`${view.site.address} · 시간대 ${tz} · 기준 ${formatDateTime(view.now, tz)}`}
        right={
          <div className="flex gap-1">
            {view.floors.map((f) => (
              <Link
                key={f.id}
                href={`/sites/${siteId}?floor=${f.id}`}
                className={`px-3 py-1 rounded text-sm border ${f.id === view.selectedFloor.id ? "bg-navy text-white border-navy" : "bg-white border-gray-300 text-gray-700"}`}
              >
                {f.name}
              </Link>
            ))}
          </div>
        }
      />

      {!view.map.corners && (
        <div className="mb-3">
          <Notice tone="warn">이 층의 현재 지도(v{view.map.version})는 모서리 좌표가 없는 구형 지도입니다. 영역 지정 명령은 좌표 변환 검증 없이 전송되지 않도록 차단됩니다.</Notice>
        </div>
      )}

      {(() => {
        // 로봇이 쓰는 PUDU 지도가 이 층 지도와 다르거나 층에 제조사 지도가 없으면 위치를 그리지 못한다 → 담당자에게 맞추기 안내
        const names = Array.from(new Set(view.robots.map((r) => r.status.mapVersionId).filter((m): m is string => !!m && m.startsWith("pudu:")).map((m) => m.slice(5))));
        if (!names.length) return null;
        return (
          <div className="mb-3">
            <Notice tone="warn">
              {isCustomer(user)
                ? "이 층의 로봇 지도를 준비 중입니다. 준비되면 로봇 위치가 지도에 표시됩니다."
                : `이 층 로봇이 쓰는 지도(${names.join(", ")})가 층 지도와 달라 위치를 그리지 못합니다. 관리 설정 → PUDU → 『로봇이 쓰는 지도로 층 지도 맞추기』를 누르세요.`}
            </Notice>
          </div>
        );
      })()}

      <div className="grid lg:grid-cols-3 gap-4">
        <Card title={`${view.selectedFloor.name} 지도 (v${view.map.version})`} className="lg:col-span-2" right={<span className="text-xs text-gray-500">{view.zones.length}개 구역 · {view.robots.length}대</span>}>
          <FloorMap
            map={view.map}
            zones={view.zones}
            robots={view.robots.map((r) => ({
              id: r.robot.id,
              name: r.robot.name,
              common: r.status.common,
              pose: r.status.pose,
              poseIsLastKnown: r.status.poseIsLastKnown,
              batteryPct: r.status.batteryPct,
              progressPct: r.status.progressPct,
            }))}
          />
          {view.robots.some((r) => !r.status.pose) && (
            <p className="text-xs text-purple-700 mt-2">위치 데이터가 없는 로봇은 지도에 표시되지 않습니다(상태 불명 · 데이터 미수신).</p>
          )}
        </Card>

        <div className="space-y-4">
          <Card title="이 층의 로봇">
            {view.robots.length === 0 ? (
              <Empty>이 층에 배치된 로봇이 없습니다.</Empty>
            ) : (
              <ul className="divide-y text-sm">
                {view.robots.map((r) => (
                  <li key={r.robot.id} className="py-2">
                    <div className="flex items-center justify-between gap-2">
                      <Link href={`/robots/${r.robot.id}`} className="font-medium text-navy hover:underline">
                        {r.robot.name}
                      </Link>
                      <StatusBadge status={r.status.common} />
                    </div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      {VENDOR_LABEL[r.robot.vendor]} {MODEL_LABEL[r.robot.model]} · {r.robot.id}
                    </div>
                    <div className="flex items-center gap-3 mt-1 text-xs">
                      <Battery pct={r.status.batteryPct} />
                      {r.status.progressPct !== null && <span>진행 {Math.round(r.status.progressPct)}%</span>}
                      <span className={r.status.lastReceivedAt ? "text-gray-500" : "text-purple-700"}>마지막 수신 {relativeFromNow(r.status.lastReceivedAt, view.now)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="이 사업장의 미조치 장애" right={<Link href={`/incidents?site=${siteId}`} className="text-xs text-navy hover:underline">전체</Link>}>
            {incidents.length === 0 ? (
              <Empty>미조치 장애가 없습니다.</Empty>
            ) : (
              <ul className="divide-y text-sm">
                {incidents.map((i) => (
                  <li key={i.id} className="py-2">
                    <div className="flex gap-1 flex-wrap items-center">
                      <SeverityBadge severity={i.severity} />
                      <IncidentStatusBadge status={i.status} />
                      <span className="text-xs text-gray-500">{relativeFromNow(i.occurredAt, view.now)}</span>
                    </div>
                    <div className="mt-0.5">
                      <span className="font-medium">{i.robotName}</span> — {i.message}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
