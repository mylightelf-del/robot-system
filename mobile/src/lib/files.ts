import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import * as Sharing from "expo-sharing";
import { ApiError, getAuthToken, serverUrl } from "./api";

/**
 * 사진 올리기·파일 내려받기(A4-3·A4-4). 토큰은 Bearer 헤더로만(주소에 넣지 않음).
 * 사진은 긴 변 1600px JPEG(웹과 같은 기준)로 줄여 보낸다.
 */
export async function pickPhoto(source: "camera" | "library"): Promise<string | null> {
  const perm = source === "camera" ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) throw new ApiError(0, "PERMISSION", source === "camera" ? "카메라 권한이 필요합니다(설정에서 허용)." : "사진 접근 권한이 필요합니다(설정에서 허용).");
  const r = source === "camera" ? await ImagePicker.launchCameraAsync({ quality: 0.9 }) : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.9 });
  if (r.canceled || !r.assets?.[0]) return null;
  const a = r.assets[0];
  const long = Math.max(a.width ?? 0, a.height ?? 0);
  const resize = long > 1600 ? [{ resize: (a.width ?? 0) >= (a.height ?? 0) ? { width: 1600 } : { height: 1600 } }] : [];
  const out = await manipulateAsync(a.uri, resize, { compress: 0.8, format: SaveFormat.JPEG });
  return out.uri;
}

/** multipart 업로드(fetch + FormData, React Native 파일 객체). */
export async function uploadIncidentPhoto(incidentId: string, uri: string, caption: string, internal: boolean): Promise<void> {
  const form = new FormData();
  form.append("file", { uri, name: "photo.jpg", type: "image/jpeg" } as unknown as Blob);
  form.append("caption", caption);
  form.append("internal", internal ? "1" : "0");
  const res = await fetch(serverUrl(`/api/app/incidents/${encodeURIComponent(incidentId)}/photos`), { method: "POST", headers: { Authorization: `Bearer ${getAuthToken() ?? ""}`, Accept: "application/json" }, body: form });
  if (!res.ok) {
    let msg = `사진 올리기 실패(HTTP ${res.status})`;
    try {
      msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? msg;
    } catch {
      /* 본문 없음 */
    }
    throw new ApiError(res.status, "UPLOAD", msg);
  }
}

/** 보고서 파일 받아서 공유 시트(다른 앱으로 열기·보내기). */
export async function downloadAndShare(path: string, fileName: string, mimeType: string): Promise<void> {
  const dir = new Directory(Paths.cache, "reports");
  if (!dir.exists) dir.create({ intermediates: true });
  const dest = new File(dir, fileName.replace(/[\\/:*?"<>|]/g, "_"));
  if (dest.exists) dest.delete();
  let file: File;
  try {
    file = await File.downloadFileAsync(serverUrl(path), dest, { headers: { Authorization: `Bearer ${getAuthToken() ?? ""}` } });
  } catch (e) {
    throw new ApiError(0, "DOWNLOAD", `내려받기 실패(${(e as Error).message})`);
  }
  if (!(await Sharing.isAvailableAsync())) throw new ApiError(0, "SHARE", "이 기기에서는 공유를 쓸 수 없습니다.");
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: fileName });
}
