/**
 * 후속조치 메일 — 업무 담당자 Gmail(앱 비밀번호, IMAP·SMTP). docs/26 결정 ①(2026-12-01): 정해진 양식으로 서버가 보낸다.
 * - 발송: smtp.gmail.com(보낸편지함에 자동 저장 → 스레드 유지). 답장은 In-Reply-To/References 머리로 같은 스레드.
 * - 초안: IMAP 으로 임시보관함에 넣는다(모드 draft — 전환 기간 확인용).
 * - 확인: Gmail 검색식(X-GM-RAW)으로 스레드를 찾아 발송·회신 여부와 회신 원문을 읽는다.
 * 계정 값: 서버 .env FOLLOWUP_GMAIL_USER, FOLLOWUP_GMAIL_APP_PASSWORD(로그·화면에 쓰지 않음).
 */
export interface OutMail {
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string | null;
}
export interface MailMessage {
  messageId: string;
  threadId: string | null;
  from: string;
  to: string[];
  subject: string;
  date: string;
  sentByMe: boolean;
  text?: string;
}
export interface MailPort {
  send(m: OutMail): Promise<{ messageId: string; threadId: string | null }>;
  draft(m: OutMail): Promise<{ messageId: string; url: string }>;
  /** Gmail 검색식(예: `subject:(…) newer_than:14d`)으로 찾은 메시지(오래된 순). withText 면 본문(평문)도. */
  search(gmailQuery: string, withText?: boolean): Promise<MailMessage[]>;
  /** 스레드의 메시지(오래된 순). */
  thread(threadId: string, withText?: boolean): Promise<MailMessage[]>;
  readonly address: string;
}

export function gmailConfigured(): boolean {
  return !!(process.env.FOLLOWUP_GMAIL_USER && process.env.FOLLOWUP_GMAIL_APP_PASSWORD);
}

let override: MailPort | null = null;
export function setMailPortForTest(p: MailPort | null): void {
  override = p;
}
export function mailPort(): MailPort | null {
  if (override) return override;
  if (!gmailConfigured()) return null;
  return gmailPort(process.env.FOLLOWUP_GMAIL_USER!, process.env.FOLLOWUP_GMAIL_APP_PASSWORD!.replace(/\s+/g, ""));
}
/** 설정 탭에서 바꾼 계정(DB 암호화)을 우선. */
export async function getMailPort(): Promise<MailPort | null> {
  if (override) return override;
  const { getSecret } = await import("./secrets");
  const u = await getSecret("gmailUser"), p = await getSecret("gmailPassword");
  return u && p ? gmailPort(u, p.replace(/\s+/g, "")) : null;
}

const draftsUrl = (subject: string) => `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`in:drafts subject:"${subject.replace(/^Re:\s*/i, "")}"`)}`;

function gmailPort(user: string, pass: string): MailPort {
  const auth = { user, pass };
  const withImap = async <T>(fn: (c: import("imapflow").ImapFlow) => Promise<T>): Promise<T> => {
    const { ImapFlow } = await import("imapflow");
    const c = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth, logger: false });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.logout().catch(() => undefined);
    }
  };
  const boxOf = async (c: import("imapflow").ImapFlow, use: string) => (await c.list()).find((b) => b.specialUse === use)?.path ?? (use === "\\All" ? "[Gmail]/All Mail" : use === "\\Drafts" ? "[Gmail]/Drafts" : "INBOX");
  const readAll = async (c: import("imapflow").ImapFlow, criteria: Record<string, unknown>, withText: boolean): Promise<MailMessage[]> => {
    const lock = await c.getMailboxLock(await boxOf(c, "\\All"));
    try {
      const uids = (await c.search(criteria, { uid: true })) || [];
      const out: MailMessage[] = [];
      if (!uids.length) return out;
      const { simpleParser } = await import("mailparser");
      for await (const m of c.fetch(uids.slice(-200), { envelope: true, threadId: true, labels: true, source: withText }, { uid: true })) {
        const env = m.envelope!;
        const from = env.from?.[0]?.address?.toLowerCase() ?? "";
        let text: string | undefined;
        if (withText && m.source) text = ((await simpleParser(m.source)).text ?? "").slice(0, 20_000);
        out.push({ messageId: env.messageId ?? "", threadId: m.threadId ?? null, from, to: (env.to ?? []).map((a) => (a.address ?? "").toLowerCase()), subject: env.subject ?? "", date: new Date(env.date ?? Date.now()).toISOString(), sentByMe: from === user.toLowerCase() || !!m.labels?.has("\\Sent"), text });
      }
      return out.sort((a, b) => a.date.localeCompare(b.date));
    } finally {
      lock.release();
    }
  };
  return {
    address: user,
    async send(m) {
      const nodemailer = (await import("nodemailer")).default;
      const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth });
      const info = await t.sendMail({ from: user, to: m.to, ...(m.cc?.length ? { cc: m.cc } : {}), subject: m.subject, text: m.text, ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}) });
      // 보낸 메일의 스레드 ID(다음 날 재발생 답장·14시 확인에 쓴다). 보낸편지함 반영이 늦으면 null.
      let threadId: string | null = null;
      try {
        const found = await withImap((c) => readAll(c, { header: { "message-id": info.messageId } }, false));
        threadId = found[0]?.threadId ?? null;
      } catch {
        /* 다음 확인 때 제목으로 찾는다 */
      }
      return { messageId: info.messageId, threadId };
    },
    async draft(m) {
      const MailComposer = (await import("nodemailer/lib/mail-composer")).default;
      const raw = await new MailComposer({ from: user, to: m.to, ...(m.cc?.length ? { cc: m.cc } : {}), subject: m.subject, text: m.text, ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}) }).compile().build();
      const messageId = /^Message-ID:\s*(<[^>]+>)/im.exec(raw.toString())?.[1] ?? "";
      await withImap(async (c) => {
        await c.append(await boxOf(c, "\\Drafts"), raw, ["\\Draft"]);
      });
      return { messageId, url: draftsUrl(m.subject) };
    },
    search: (q, withText = false) => withImap((c) => readAll(c, { gmraw: q }, withText)),
    thread: (threadId, withText = false) => withImap((c) => readAll(c, { threadId }, withText)),
  };
}
