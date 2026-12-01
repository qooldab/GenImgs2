/** mtempmail.com — ผู้ให้บริการอีเมลชั่วคราวตัวใหม่ (API: /api/emails, /api/messages) */
const BASE = process.env.MTEMPMAIL_API_BASE || "https://mtempmail.com/api";
const KEY = process.env.MTEMPMAIL_API_KEY || "pub_nRn1hUwpdmZvxQNVWDfoXgKyF7dIm9nRIIIt1qDw";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

export type MtempMessage = {
  id?: string | number;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  text?: string;
  html?: string;
  created_at?: string;
  date?: string;
};

const authError = (status: number) =>
  status === 401
    ? "mtempmail ปฏิเสธ API key (401) — ต้องใช้ private key จากบัญชี mtempmail"
    : status === 429
      ? "mtempmail จำกัดจำนวนคำขอ รอสักครู่แล้วลองใหม่"
      : `mtempmail ตอบกลับ HTTP ${status}`;

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      accept: "application/json",
      "user-agent": UA,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers as Record<string, string>),
    },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(authError(res.status));
  return data as T;
}

export async function mtempDomains(): Promise<string[]> {
  const data = await call<{ data?: { domains?: { domain?: string }[] } }>(`/domains/${KEY}/all`);
  return (data.data?.domains || []).map((d) => d.domain).filter((d): d is string => !!d);
}

export async function mtempCreate(domain?: string): Promise<string> {
  const body = domain ? JSON.stringify({ domain }) : undefined;
  const data = await call<{ data?: { email?: string } }>(`/emails/${KEY}`, { method: "POST", body });
  const email = data.data?.email;
  if (!email) throw new Error("mtempmail ไม่ได้ส่งอีเมลกลับมา");
  return email;
}

export async function mtempMessages(email: string): Promise<MtempMessage[]> {
  const data = await call<{ data?: { messages?: MtempMessage[] } | MtempMessage[] }>(
    `/messages/${KEY}/${encodeURIComponent(email)}`,
  );
  if (Array.isArray(data.data)) return data.data;
  return data.data?.messages || [];
}

/** แปลงเป็นรูปแบบที่ตัวดึง OTP เข้าใจ (ใช้ร่วมกับ Grabmail) */
export function mtempAsMail(m: MtempMessage) {
  return {
    id: m.id === undefined ? undefined : String(m.id),
    from: m.from,
    to: m.to,
    subject: m.subject,
    text: m.text || m.body,
    html: m.html,
    date: m.created_at || m.date,
  };
}