/**
 * 후속조치 수집기(robot_ops.py fetch_* 이관, docs/26).
 * - BIB: BIB 클라우드 계정(공식 파트너 API 에 경보·작업 결과 이력이 없어 원 업무와 같은 계정 조회). 조회만.
 * - CZ: CZ 운영포털 계정(원 업무와 같은 한국어 사유 → 이슈 키가 이어진다). 조회만.
 * - PUDU: Wide One DB(공개 API v1 과 같은 값 — 토큰 불필요).
 * 계정 값은 서버 .env 에만(FOLLOWUP_BIB_USER/_PW_ENC, FOLLOWUP_CZ_USER/_PW). 로그·화면에 쓰지 않는다.
 */
import { getDb, schema } from "@/lib/db/client";
import { incidentsPayload, robotsPayload, runsPayload } from "@/lib/api/v1";
import type { Collected, FollowupConfig } from "./engine";
import { getSecret } from "./secrets";
import { kstMs, type BibAlarm, type BibTask, type CzMission } from "./rules";

export type HttpJson = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;
const defaultHttp: HttpJson = async (url, init) => {
  const res = await fetch(url, { method: init.method ?? (init.body ? "POST" : "GET"), headers: { accept: "application/json", ...(init.headers ?? {}) }, body: init.body, signal: AbortSignal.timeout(60_000) });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return raw.trim() ? JSON.parse(raw) : {};
};
let http: HttpJson = defaultHttp;
export function setFollowupHttpForTest(h: HttpJson | null): void {
  http = h ?? defaultHttp;
}

const jsonBody = (b: unknown) => ({ body: JSON.stringify(b), headers: { "content-type": "application/json" } });

export async function fetchBib(start: string, end: string): Promise<{ tasks: BibTask[]; alarms: BibAlarm[] }> {
  const user = await getSecret("bibUser"), pw = await getSecret("bibPassword");
  if (!user || !pw) throw new Error("BIB 계정이 설정되지 않았습니다");
  const base = "https://cloud.bibrobotics.com/cloud";
  const b = "----robotops";
  const form = `--${b}\r\nContent-Disposition: form-data; name="username"\r\n\r\n${user}\r\n--${b}\r\nContent-Disposition: form-data; name="password"\r\n\r\n${pw}\r\n--${b}--\r\n`;
  const r = (await http(`${base}/auth/login`, { method: "POST", body: form, headers: { "content-type": `multipart/form-data; boundary=${b}` } })) as { code?: string; msg?: string; data?: { session: string } };
  if (r.code !== "200" && r.code !== "20025") throw new Error(`BIB 로그인 실패: ${r.code} ${r.msg ?? ""}`);
  const tok = r.data!.session;
  if (r.code === "20025") await http(`${base}/auth/login/confirm`, { method: "POST", ...jsonBody({}), headers: { "content-type": "application/json", authorization: tok } });
  const H = { authorization: tok, lang: "ko-kr", "content-type": "application/json" };
  const t = (await http(`${base}/service/task/report/history/queryWithPage`, { method: "POST", headers: H, body: JSON.stringify({ timepicker: [`${start} 00:00:00`, `${end} 23:59:59`], deviceCode: "J40", startTime: kstMs(start), endTime: kstMs(end, true), page: 1, pageSize: 500 }) })) as { data: { list: BibTask[] } };
  const al = (await http(`${base}/service/device/alarm/queryWithPage2`, { method: "POST", headers: H, body: JSON.stringify({ keyWords: "", page: 1, pageSize: 500, startTime: kstMs(start), endTime: kstMs(end, true), needRead: 1, deviceCode: "J40", isActive: 0 }) })) as { data?: { list?: BibAlarm[] } };
  return { tasks: t.data.list ?? [], alarms: al.data?.list ?? [] };
}

export async function fetchCz(start: string, end: string, deviceIds: string[]): Promise<Record<string, CzMission[]>> {
  const user = await getSecret("czUser"), pw = await getSecret("czPassword");
  if (!user || !pw) throw new Error("CZ 계정이 설정되지 않았습니다");
  const r = (await http("https://operation-server-us.cz-robots.com/opt/v1/user/login", { method: "POST", ...jsonBody({ email: user, password: pw }) })) as { data?: { token?: string } };
  if (!r.data?.token) throw new Error("CZ 로그인 실패");
  const H = { token: r.data.token, lng: "ko_KR", "content-type": "application/json" };
  const out: Record<string, CzMission[]> = {};
  for (const did of deviceIds) {
    const m = (await http("https://operation-server-apac.cz-robots.com/opt/v1/mission/search", { method: "POST", headers: H, body: JSON.stringify({ pageIndex: 1, pageLength: 50, requestData: { startTime: start, endTime: end, deviceIds: [Number(did)] } }) })) as { data: { data: CzMission[] } };
    out[did] = m.data.data ?? [];
  }
  return out;
}

/** PUDU: Wide One DB 의 모든 사업장(원 업무의 읽기 전용 토큰 범위와 같음). */
export async function fetchWideOne(start: string, end: string) {
  const siteIds = (await getDb().select({ id: schema.sites.id }).from(schema.sites)).map((s) => s.id);
  const fromIso = new Date(`${start}T00:00:00+09:00`).toISOString();
  const toIso = new Date(`${end}T23:59:59.999+09:00`).toISOString();
  const [robots, runs, incidents] = await Promise.all([robotsPayload(siteIds), runsPayload(siteIds, fromIso, toIso), incidentsPayload(siteIds, fromIso, toIso, null)]);
  return { robots: robots.map((r) => ({ id: r.id, name: r.name })), runs: runs.map((r) => ({ robotId: r.robotId, startedAt: r.startedAt, result: r.result, completionPct: r.completionPct })), incidents: incidents.map((i) => ({ robotId: i.robotId, occurredAt: i.occurredAt, message: i.message, occurrences: i.occurrences })) };
}

export async function collectAll(cfg: FollowupConfig, start: string, end: string): Promise<Collected> {
  const out: Collected = { errors: {} };
  const need = new Set(cfg.rows.map((r) => r[3]));
  if (need.has("bib")) {
    try {
      out.bib = await fetchBib(start, end);
    } catch (e) {
      out.errors.bib = (e as Error).message;
    }
  }
  if (need.has("cz")) {
    try {
      out.cz = await fetchCz(start, end, cfg.rows.filter((r) => r[3] === "cz").map((r) => String(r[4].deviceId)));
    } catch (e) {
      out.errors.cz = (e as Error).message;
    }
  }
  if (need.has("pudu")) {
    try {
      out.pudu = await fetchWideOne(start, end);
    } catch (e) {
      out.errors.pudu = (e as Error).message;
    }
  }
  return out;
}
