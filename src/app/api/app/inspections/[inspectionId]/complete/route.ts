import { readJson, str, withAuth } from "@/lib/api/http";
import { completePm } from "@/lib/services/pm";

/** 앱: 점검 완료 { checked: 체크한 항목 이름[], note } — 체크 안 한 항목이 있으면 메모 필수(서비스 검사). */
export const POST = withAuth<{ inspectionId: string }>(async ({ req, user, params }) => {
  const b = await readJson(req);
  const checked = Array.isArray(b.checked) ? b.checked.map(String).slice(0, 50) : [];
  await completePm(user, decodeURIComponent(params.inspectionId), { checked, note: str(b.note ?? "", "note", { max: 500 }) });
  return { ok: true };
});
