import { HttpError, withAuth } from "@/lib/api/http";
import { addIncidentPhoto, INCIDENT_PHOTO_MAX_BYTES } from "@/lib/services/incidents";

/**
 * 앱: 장애 조치 사진 올리기(Bearer). multipart/form-data — file(JPEG 등), caption, internal(1/0, 기본 1=내부).
 * 권한·크기·형식 검사는 웹과 같은 서비스(addIncidentPhoto). 앱이 긴 변 1600px 로 줄여 보낸다.
 */
export const POST = withAuth<{ incidentId: string }>(async ({ req, user, params }) => {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > INCIDENT_PHOTO_MAX_BYTES + 64 * 1024) throw new HttpError(413, "사진이 너무 큽니다.", "TOO_LARGE");
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File)) throw new HttpError(400, "사진 파일이 없습니다.", "VALIDATION");
  const photo = await addIncidentPhoto(user, decodeURIComponent(params.incidentId), { caption: String(form.get("caption") ?? ""), internal: String(form.get("internal") ?? "1") !== "0", data: Buffer.from(await file.arrayBuffer()) });
  return { ok: true, id: photo.id, url: `/api/app/incidents/photos/${encodeURIComponent(photo.id)}` };
});
