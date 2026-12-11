import { withAuth } from "@/lib/api/http";
import { getIncidentView, incidentPhotosFor } from "@/lib/services/incidents";

/** 장애 상세(타임라인·조치·알림 기록·조치 사진 목록). 푸시 딥링크가 여기로 온다. 사진은 /api/app/incidents/photos/{id} 로 받는다(고객은 비내부 사진만). */
export const GET = withAuth<{ incidentId: string }>(async ({ user, params }) => {
  const id = decodeURIComponent(params.incidentId);
  const view = await getIncidentView(user, id);
  const photos = (await incidentPhotosFor(user, [id])).get(id) ?? [];
  return { ...view, photos: photos.map((p) => ({ ...p, url: `/api/app/incidents/photos/${encodeURIComponent(p.id)}` })) };
});
