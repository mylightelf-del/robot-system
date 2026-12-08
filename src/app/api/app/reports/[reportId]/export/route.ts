import { HttpError, query, withAuth } from "@/lib/api/http";
import { isCustomer } from "@/lib/auth/authz";
import { buildPptx, buildXlsx } from "@/lib/reports/export";
import { audit } from "@/lib/services/audit";
import { defaultContent, effectiveAggregates, getReport, loadPhotosWithData } from "@/lib/services/reports";

export const runtime = "nodejs";
const TYPES = { pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } as const;

/**
 * 앱: 보고서 내려받기(Bearer) ?format=pptx|xlsx — 웹 내보내기와 같은 파일. 권한은 getReport(고객은 확정·공개본만, 초안 차단).
 * PDF 는 서버에서 만들지 않는다(웹 「PDF 출력」은 브라우저 인쇄) — 앱은 받은 파일을 공유·다른 앱으로 열기.
 */
export const GET = withAuth<{ reportId: string }>(async ({ req, user, params }) => {
  const format = query(req).get("format");
  if (format !== "pptx" && format !== "xlsx") throw new HttpError(400, "format=pptx|xlsx", "VALIDATION");
  const r = await getReport(user, decodeURIComponent(params.reportId));
  const buf = await (format === "pptx" ? buildPptx : buildXlsx)({ report: r, agg: effectiveAggregates(r), content: { ...defaultContent(r), ...r.content }, photos: await loadPhotosWithData(r.id), includeAdjustLog: !isCustomer(user) });
  await audit(user, { siteId: r.siteId, robotId: null, action: "REPORT:EXPORT", params: { reportId: r.id, format, via: "app" }, result: "OK", detail: null, vendorTraceId: null });
  const period = r.periodStart === r.periodEnd ? r.periodStart : `${r.periodStart}_${r.periodEnd}`;
  const name = `${r.siteName}_${r.title}_${period}_v${r.version}.${format}`.replace(/[\\/:*?"<>|]/g, "_");
  return new Response(new Uint8Array(buf), { status: 200, headers: { "Content-Type": TYPES[format], "Content-Length": String(buf.length), "Content-Disposition": `attachment; filename="report.${format}"; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "private, no-store" } });
});
