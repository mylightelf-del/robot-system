import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb, resetAndSeed, SAMPLE_PASSWORD, schema } from "./helpers";
import { POST as loginPost } from "@/app/api/app/auth/login/route";
import { GET as incidentGet } from "@/app/api/app/incidents/[incidentId]/route";
import { POST as photoPost } from "@/app/api/app/incidents/[incidentId]/photos/route";
import { GET as photoGet } from "@/app/api/app/incidents/photos/[photoId]/route";
import { GET as exportGet } from "@/app/api/app/reports/[reportId]/export/route";
import { GET as inspGet } from "@/app/api/app/inspections/route";
import { POST as inspDone } from "@/app/api/app/inspections/[inspectionId]/complete/route";
import { generatePmInspections } from "@/lib/services/pm";

/** 앱 API(Bearer): 조치 사진(A2-5)·보고서 내려받기(A2-6)·점검(A4-5). */
type H = (req: Request, ctx?: { params: Promise<Record<string, string>> }) => Promise<Response>;
async function call(h: H, method: string, path: string, o: { token?: string; params?: Record<string, string>; json?: unknown; form?: FormData } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(o.json);
  } else if (o.form) body = o.form;
  const res = await h(new Request(`https://wideone.test${path}`, { method, headers, body }), { params: Promise.resolve(o.params ?? {}) });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(buf.toString());
  } catch {
    /* 바이너리 */
  }
  return { status: res.status, json, buf, headers: res.headers };
}
async function login(email: string) {
  const r = await call(loginPost as H, "POST", "/api/app/auth/login", { json: { email, password: SAMPLE_PASSWORD, deviceName: "시험폰" } });
  return (r.json as { token: string }).token;
}
// 1×1 JPEG
const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==", "base64");

describe("앱 API 추가", () => {
  beforeEach(async () => {
    await resetAndSeed();
  });

  it("조치 사진: 담당자가 올리고 상세에 목록·주소, 고객은 내부 사진을 못 보고 올리지도 못함", async () => {
    const inc = (await getDb().select().from(schema.incidents).where(eq(schema.incidents.siteId, "site-01")))[0];
    const site = await login("site-a@example.invalid");
    const form = new FormData();
    form.set("file", new File([new Uint8Array(JPEG)], "a.jpg", { type: "image/jpeg" }));
    form.set("caption", "현장 사진");
    form.set("internal", "1");
    const up = await call(photoPost as H, "POST", "/x", { token: site, params: { incidentId: inc.id }, form });
    expect(up.status).toBe(200);
    const pid = (up.json as { id: string }).id;
    const detail = await call(incidentGet as H, "GET", "/x", { token: site, params: { incidentId: inc.id } });
    expect((detail.json as { photos: { id: string; url: string }[] }).photos.map((p) => p.url)).toContain(`/api/app/incidents/photos/${pid}`);
    const img = await call(photoGet as H, "GET", "/x", { token: site, params: { photoId: pid } });
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    const cust = await login("customer1@example.invalid");
    expect((await call(photoGet as H, "GET", "/x", { token: cust, params: { photoId: pid } })).status).toBeGreaterThanOrEqual(403);
    const f2 = new FormData();
    f2.set("file", new File([new Uint8Array(JPEG)], "b.jpg", { type: "image/jpeg" }));
    expect((await call(photoPost as H, "POST", "/x", { token: cust, params: { incidentId: inc.id }, form: f2 })).status).toBe(403);
    expect((await call(photoPost as H, "POST", "/x", { params: { incidentId: inc.id }, form: f2 })).status).toBe(401);
  });

  it("보고서 내려받기: 확정본 pptx·xlsx, 고객은 초안 차단", async () => {
    const pub = (await getDb().select().from(schema.reportVersions).where(and(eq(schema.reportVersions.siteId, "site-01"), eq(schema.reportVersions.status, "PUBLISHED"))))[0];
    await getDb().insert(schema.reportVersions).values({ ...pub, id: `${pub.id}-draft`, version: 9, status: "DRAFT", publishedAt: null });
    const cust = await login("customer1@example.invalid");
    const x = await call(exportGet as H, "GET", "/x?format=xlsx", { token: cust, params: { reportId: pub.id } });
    expect(x.status).toBe(200);
    expect(x.buf.subarray(0, 2).toString()).toBe("PK");
    expect((await call(exportGet as H, "GET", "/x?format=pptx", { token: cust, params: { reportId: `${pub.id}-draft` } })).status).toBeGreaterThanOrEqual(403);
    expect((await call(exportGet as H, "GET", "/x?format=pdf", { token: cust, params: { reportId: pub.id } })).status).toBe(400);
  });

  it("점검: 현장 담당자 목록·완료(체크 안 한 항목은 메모 필수), 고객 403", async () => {
    await generatePmInspections();
    const site = await login("site-a@example.invalid");
    const list = await call(inspGet as H, "GET", "/api/app/inspections", { token: site });
    expect(list.status).toBe(200);
    const rows = (list.json as { inspections: { id: string; status: string; checklist: { label: string }[] }[] }).inspections;
    const open = rows.find((r) => r.status !== "DONE" && r.checklist.length)!;
    const labels = open.checklist.map((c) => c.label);
    const bad = await call(inspDone as H, "POST", "/x", { token: site, params: { inspectionId: open.id }, json: { checked: labels.slice(1), note: "" } });
    expect(bad.status).toBe(400);
    const ok = await call(inspDone as H, "POST", "/x", { token: site, params: { inspectionId: open.id }, json: { checked: labels, note: "" } });
    expect(ok.status).toBe(200);
    expect((await getDb().query.inspections.findFirst({ where: eq(schema.inspections.id, open.id) }))!.doneAt).not.toBeNull();
    expect((await call(inspGet as H, "GET", "/x", { token: await login("customer1@example.invalid") })).status).toBe(403);
  });
});
