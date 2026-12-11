import { withAuth } from "@/lib/api/http";
import { getIncidentPhotoData } from "@/lib/services/incidents";

/** 앱: 조치 사진 보기(Bearer). 장애의 사업장 권한을 따르고, 고객은 비내부 사진만. */
export const GET = withAuth<{ photoId: string }>(async ({ user, params }) => {
  const p = await getIncidentPhotoData(user, decodeURIComponent(params.photoId));
  return new Response(new Uint8Array(p.data), { status: 200, headers: { "Content-Type": p.contentType, "Content-Length": String(p.data.length), "Cache-Control": "private, max-age=86400" } });
});
