/**
 * 후속조치 계정·비밀값(설정 탭 H, docs/28). 화면에서 바꾼 값은 DB(followup_store "secrets")에 AES-256-GCM 으로 암호화해 둔다.
 * 키: 서버 .env FOLLOWUP_SECRET_KEY(32바이트 base64, 봉인 전달). DB 값이 있으면 .env 값보다 우선.
 * 값은 화면·로그에 내보내지 않는다(「설정됨」·바꾼 때만).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { nowIso } from "@/lib/util/time";

export const SECRET_NAMES = {
  gmailUser: { label: "Gmail 주소", env: "FOLLOWUP_GMAIL_USER", secret: false },
  gmailPassword: { label: "Gmail 앱 비밀번호", env: "FOLLOWUP_GMAIL_APP_PASSWORD", secret: true },
  teamsWebhook: { label: "Teams 게시 웹훅(기본 채널)", env: "FOLLOWUP_TEAMS_WEBHOOK", secret: true },
  teamsWebhookMorning: { label: "Teams 웹훅 — 07시만 다른 채널(선택)", env: "", secret: true },
  teamsWebhookMidday: { label: "Teams 웹훅 — 14시만 다른 채널(선택)", env: "", secret: true },
  teamsWebhookEvening: { label: "Teams 웹훅 — 16시만 다른 채널(선택)", env: "", secret: true },
  teamsWebhookSummary: { label: "Teams 웹훅 — 주간·월간 정리만 다른 채널(선택)", env: "", secret: true },
  bibUser: { label: "BIB 클라우드 아이디", env: "FOLLOWUP_BIB_USER", secret: false },
  bibPassword: { label: "BIB 클라우드 비밀번호(암호화 값)", env: "FOLLOWUP_BIB_PW_ENC", secret: true },
  czUser: { label: "CZ 운영포털 아이디", env: "FOLLOWUP_CZ_USER", secret: false },
  czPassword: { label: "CZ 운영포털 비밀번호", env: "FOLLOWUP_CZ_PW", secret: true },
} as const;
export type SecretName = keyof typeof SECRET_NAMES;

type Stored = Partial<Record<SecretName, { v: string; at: string }>>;

function key(): Buffer | null {
  const k = process.env.FOLLOWUP_SECRET_KEY;
  if (!k) return null;
  const b = Buffer.from(k, "base64");
  return b.length === 32 ? b : null;
}
export const secretKeyReady = () => !!key();

export function encrypt(plain: string, k: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}
export function decrypt(blob: string, k: Buffer): string {
  const [ver, iv, tag, data] = blob.split(":");
  if (ver !== "v1") throw new Error("알 수 없는 암호화 형식");
  const d = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

async function readStored(): Promise<Stored> {
  const row = await getDb().query.followupStore.findFirst({ where: eq(schema.followupStore.id, "secrets") });
  return (row?.data as Stored) ?? {};
}

/** 값 읽기: DB(복호화) → .env → null. */
export async function getSecret(name: SecretName): Promise<string | null> {
  const k = key();
  const s = (await readStored())[name];
  if (s && k) {
    try {
      return decrypt(s.v, k);
    } catch {
      /* 키가 바뀌었으면 .env 로 */
    }
  }
  const env = SECRET_NAMES[name].env;
  return (env && process.env[env]) || null;
}

/** 값 바꾸기(빈 값이면 DB 값 지움 → .env 로 돌아감). */
export async function setSecret(name: SecretName, value: string): Promise<void> {
  const k = key();
  if (!k) throw new Error("서버에 암호화 키(FOLLOWUP_SECRET_KEY)가 없어 저장할 수 없습니다.");
  const cur = await readStored();
  const v = value.trim();
  if (v) cur[name] = { v: encrypt(v, k), at: nowIso() };
  else delete cur[name];
  await getDb().insert(schema.followupStore).values({ id: "secrets", data: cur, updatedAt: nowIso() }).onConflictDoUpdate({ target: schema.followupStore.id, set: { data: cur, updatedAt: nowIso() } });
}

/** 화면용 상태: 설정 여부·출처·바꾼 때. 비밀이 아닌 값(아이디·주소)은 가려서 일부만. */
export async function secretStatus(): Promise<{ name: SecretName; label: string; set: boolean; source: "화면" | "서버" | null; at: string | null; hint: string | null }[]> {
  const stored = await readStored();
  const out = [];
  for (const [name, meta] of Object.entries(SECRET_NAMES) as [SecretName, (typeof SECRET_NAMES)[SecretName]][]) {
    const v = await getSecret(name);
    const source = stored[name] ? "화면" : v ? "서버" : null;
    out.push({ name, label: meta.label, set: !!v, source: source as "화면" | "서버" | null, at: stored[name]?.at ?? null, hint: v && !meta.secret ? mask(v) : null });
  }
  return out;
}
const mask = (v: string) => (v.includes("@") ? `${v.slice(0, 2)}***@${v.split("@")[1]}` : `${v.slice(0, 2)}***`);
