/** dropmail.me — อีเมลชั่วคราวผ่าน GraphQL (ใช้ token af_… จาก https://dropmail.me/api/ — ไม่ตั้งก็ได้ ระบบจะลองขอ token อายุ 1 วันให้เอง) */
const BASE = (process.env.DROPMAIL_API_BASE || "https://dropmail.me/api").replace(/\/+$/, "");
const TOKEN_TTL_MS = 23 * 3600e3;

export class DropMailError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export type DropMail = {
  id?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  date?: string;
};

export type DropMailInbox = { token: string; sessionId: string; address: string; restoreKey: string };

type GqlError = { message?: string; extensions?: { code?: string } };
type GqlBody<T> = { data?: T; errors?: GqlError[] };
type RawMail = {
  id?: string;
  fromAddr?: string | null;
  headerFrom?: string | null;
  toAddr?: string | null;
  headerSubject?: string | null;
  text?: string | null;
  html?: string | null;
  receivedAt?: string | null;
};

const KNOWN_ERRORS: Record<string, string> = {
  already_in_use: "กล่องอีเมลนี้ยังเปิดใช้อยู่ (เซสชันเดิมยังไม่หมดอายุ) — รอประมาณ 10 นาทีแล้วลองใหม่",
  bad_signature: "กุญแจกู้กล่องอีเมล (restoreKey) ไม่ถูกต้อง",
};

function gqlError(res: Response, errors?: GqlError[]): DropMailError {
  const first = errors?.[0];
  const code = first?.extensions?.code;
  const msg = String(first?.message || "");
  if (res.status === 401 || res.status === 403 || /unauthori|forbidden|invalid.?token/i.test(`${msg} ${code || ""}`)) {
    return new DropMailError("dropmail ปฏิเสธ API token — สร้าง token ใหม่จาก https://dropmail.me/api/ แล้วตั้ง DROPMAIL_TOKEN", "AUTH");
  }
  if (res.status === 429 || /rate.?limit|too many/i.test(`${msg} ${code || ""}`)) {
    return new DropMailError("dropmail จำกัดจำนวนคำขอ รอสักครู่แล้วลองใหม่", "RATE_LIMIT");
  }
  return new DropMailError(KNOWN_ERRORS[msg] || `dropmail: ${msg || `HTTP ${res.status}`}`, code);
}

async function gql<T>(token: string, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${BASE}/graphql/${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => null)) as GqlBody<T> | null;
  if (!res.ok || body?.errors?.length) throw gqlError(res, body?.errors);
  if (!body?.data) throw new DropMailError("dropmail ส่งข้อมูลกลับมาไม่ครบ");
  return body.data;
}

let cached: { token: string; until: number } | null = null;

async function generateToken(): Promise<string> {
  const res = await fetch(`${BASE}/token/generate`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ type: "af", lifetime: "1d" }),
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => null)) as { token?: string; error?: string } | null;
  if (!res.ok || !data?.token) {
    if (data?.error === "captcha_required") {
      throw new DropMailError(
        "dropmail ต้องใช้ token จาก https://dropmail.me/api/ (ออก token ฟรีแล้วใส่ DROPMAIL_TOKEN)",
        "AUTH",
      );
    }
    throw new DropMailError(data?.error || `dropmail ออก token ไม่สำเร็จ (HTTP ${res.status})`);
  }
  return data.token;
}

async function apiToken(force = false): Promise<string> {
  const env = process.env.DROPMAIL_TOKEN?.trim();
  if (env) return env;
  if (!force && cached && cached.until > Date.now()) return cached.token;
  const token = await generateToken();
  cached = { token, until: Date.now() + TOKEN_TTL_MS };
  return token;
}

/** เรียกด้วย token ปัจจุบัน; ถ้าเป็น token ที่สร้างเองแล้วถูกปฏิเสธ ให้ขอใหม่แล้วลองซ้ำหนึ่งครั้ง */
async function withToken<T>(call: (token: string) => Promise<T>): Promise<{ token: string; data: T }> {
  let token = await apiToken();
  try {
    return { token, data: await call(token) };
  } catch (err) {
    if (!(err instanceof DropMailError && err.code === "AUTH") || process.env.DROPMAIL_TOKEN?.trim()) throw err;
    token = await apiToken(true);
    return { token, data: await call(token) };
  }
}

async function findDomainId(token: string, names: string[]): Promise<string | undefined> {
  if (!names.length) return undefined;
  const data = await gql<{ domains: { id: string; name: string; health?: string }[] }>(
    token,
    `query { domains { id name health } }`,
  );
  const usable = (data.domains || []).filter((d) => !d.health || d.health === "OK");
  for (const name of names) {
    const hit = usable.find((d) => d.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
  }
  return undefined;
}

/** เปิดเซสชันใหม่พร้อมที่อยู่สุ่ม (ระบุโดเมนที่ต้องการได้) */
export async function dropmailCreate(domain?: string): Promise<DropMailInbox> {
  const { token, data } = await withToken(async (t) => {
    const domainId = domain ? await findDomainId(t, [domain]) : undefined;
    if (domain && !domainId) throw new DropMailError(`dropmail ไม่มีโดเมน ${domain} ให้ใช้ตอนนี้`);
    const res = await gql<{
      introduceSession: { id: string; addresses: { address: string; restoreKey: string }[] | null } | null;
    }>(
      t,
      `mutation($input: IntroduceSessionInput) { introduceSession(input: $input) { id addresses { address restoreKey } } }`,
      { input: domainId ? { domainId } : {} },
    );
    return res.introduceSession;
  });
  const addr = data?.addresses?.[0];
  if (!data?.id || !addr?.address || !addr.restoreKey) throw new DropMailError("dropmail ไม่ได้ส่งที่อยู่อีเมลกลับมา");
  return { token, sessionId: data.id, address: addr.address, restoreKey: addr.restoreKey };
}

const bareAddress = (raw?: string | null) => {
  const s = String(raw || "").trim();
  const m = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  return (m ? m[1] : s).toLowerCase();
};

/** แปลงเป็นรูปแบบที่ตัวดึง OTP เข้าใจ (ใช้ร่วมกับ Grabmail) */
export function dropmailAsMail(m: RawMail): DropMail {
  return {
    id: m.id || undefined,
    from: bareAddress(m.headerFrom || m.fromAddr),
    to: bareAddress(m.toAddr),
    subject: m.headerSubject || undefined,
    text: m.text || undefined,
    html: m.html || undefined,
    date: m.receivedAt || undefined,
  };
}

/** อ่านเมลทั้งหมดในเซสชัน (ทุกครั้งที่อ่านอายุเซสชันจะต่อออกไปอีก ~10 นาที) */
export async function dropmailMails(token: string, sessionId: string): Promise<DropMail[]> {
  const data = await gql<{ session: { mails: RawMail[] | null } | null }>(
    token,
    `query($id: ID!) { session(id: $id) { mails { id fromAddr headerFrom toAddr headerSubject text html receivedAt } } }`,
    { id: sessionId },
  );
  if (!data.session) throw new DropMailError("เซสชัน dropmail หมดอายุหรือไม่พบ", "SESSION_NOT_FOUND");
  return (data.session.mails || []).map(dropmailAsMail);
}

/** กู้ที่อยู่เดิมกลับมาในเซสชันใหม่ด้วย restoreKey (คืน restoreKey ตัวใหม่ที่ต้องบันทึกทับ) */
export async function dropmailRestore(
  email: string,
  restoreKey: string,
): Promise<{ token: string; sessionId: string; restoreKey: string }> {
  const { token, data } = await withToken(async (t) => {
    const created = await gql<{ introduceSession: { id: string } | null }>(
      t,
      `mutation { introduceSession(input: { withAddress: false }) { id } }`,
    );
    const sessionId = created.introduceSession?.id;
    if (!sessionId) throw new DropMailError("dropmail เปิดเซสชันใหม่ไม่สำเร็จ");
    const restored = await gql<{ restoreAddress: { address?: string; restoreKey?: string } | null }>(
      t,
      `mutation($input: RestoreAddressInput!) { restoreAddress(input: $input) { address restoreKey } }`,
      { input: { sessionId, mailAddress: email, restoreKey } },
    );
    if (!restored.restoreAddress?.restoreKey) throw new DropMailError("dropmail กู้กล่องจดหมายไม่สำเร็จ");
    return { sessionId, restoreKey: restored.restoreAddress.restoreKey };
  });
  return { token, sessionId: data.sessionId, restoreKey: data.restoreKey };
}
