import { query, withAuth } from "@/lib/api/http";
import { listPm } from "@/lib/services/pm";

/** 앱: 점검 목록(현장·본사) — 지연·예정(미리 만들 기간 안)·최근 30일 완료. ?site=사업장ID 로 좁힘. 고객 계정은 403. */
export const GET = withAuth(async ({ req, user }) => {
  const site = query(req).get("site") || undefined;
  const r = await listPm(user, { siteId: site });
  return { inspections: r.rows, grace: r.settings.grace };
});
