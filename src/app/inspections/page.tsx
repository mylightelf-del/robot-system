import Link from "next/link";
import { getCurrentUser } from "@/lib/auth/session";
import { dailyChecklists, listPm, pmPlanTable } from "@/lib/services/pm";
import { AppError } from "@/lib/util/errors";
import { Card, Empty, PageTitle } from "@/components/ui";
import { AccessDenied } from "@/components/AccessDenied";
import { PlanTable, PmRow, PmSettingsForm } from "@/components/PmPanels";

export const dynamic = "force-dynamic";

/** 점검(PM, docs/27): 사업장별 예정·지연·완료와 완료 기록. 본사는 계획 예외·기준도. */
export default async function InspectionsPage({ searchParams }: { searchParams: Promise<{ site?: string }> }) {
  const user = await getCurrentUser();
  const sp = await searchParams;
  let data;
  try {
    data = await listPm(user, { siteId: sp.site });
  } catch (e) {
    return <AccessDenied reason={e instanceof AppError ? e.message : "접근할 수 없습니다."} />;
  }
  const hq = user.role === "HQ_ADMIN";
  const plan = hq ? await pmPlanTable(user) : [];
  const overdue = data.rows.filter((r) => r.status === "OVERDUE");
  const due = data.rows.filter((r) => r.status === "DUE");
  const done = data.rows.filter((r) => r.status === "DONE");
  const sites = [...new Map(data.rows.map((r) => [r.siteId, r.siteName])).entries()];
  const table = (rows: typeof data.rows) => (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <tbody>
          {rows.map((r) => (
            <PmRow key={r.id} row={r} canEdit />
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <>
      <PageTitle title="점검" subtitle={`주간·월간·제조사 정기·소모품 교체 — 지연 기준 주간 +${data.settings.grace.WEEKLY}일 · 월간 +${data.settings.grace.MONTHLY}일 · 정기 +${data.settings.grace.QUARTERLY}일`} />
      {sites.length > 1 || sp.site ? (
        <div className="flex flex-wrap gap-2 mb-3 text-sm">
          <Link href="/inspections" className={!sp.site ? "font-semibold underline" : ""}>전체</Link>
          {sites.map(([id, name]) => (
            <Link key={id} href={`/inspections?site=${encodeURIComponent(id)}`} className={sp.site === id ? "font-semibold underline" : ""}>{name}</Link>
          ))}
        </div>
      ) : null}
      <Card title={`지연 ${overdue.length}건`} className="mb-4">{overdue.length ? table(overdue) : <Empty>지연된 점검 없음</Empty>}</Card>
      <Card title={`예정 ${due.length}건 (${data.settings.horizonDays}일 이내)`} className="mb-4">{due.length ? table(due) : <Empty>예정된 점검 없음</Empty>}</Card>
      <Card title={`최근 완료 ${done.length}건 (30일)`} className="mb-4">{done.length ? table(done) : <Empty>최근 완료 없음</Empty>}</Card>
      <Card title="일상 점검표 (현장용 — Wide One 에 기록하지 않음)" className="mb-4">
        <div className="grid sm:grid-cols-2 gap-3 text-sm">
          {dailyChecklists().map((c) => (
            <div key={c.label}>
              <div className="font-medium">{c.label}</div>
              <ul className="list-disc ml-5 text-xs">{c.items.map((i) => <li key={i}>{i}</li>)}</ul>
            </div>
          ))}
        </div>
      </Card>
      {hq ? (
        <>
          <Card title="로봇별 점검 계획 (체크 해제 = 그 단계 끄기, 숫자 = 주기)" className="mb-4">
            {plan.length ? <PlanTable rows={plan} /> : <Empty>계획 대상 로봇 없음</Empty>}
          </Card>
          <Card title="기준">
            <PmSettingsForm initial={data.settings} />
          </Card>
        </>
      ) : null}
    </>
  );
}
