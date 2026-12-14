import { randomBytes, randomUUID } from "node:crypto";
import { jwtClaims, q, TOKEN_COLS, type TokenRow } from "./db";
import { dropmailCreate, dropmailMails } from "./dropmail";
import { extractOtp, pickMailDomains, readMailbox, readMessage } from "./grabmail";
import { HttpError } from "./http";
import { sendEmailCode, UpstreamError, verifyEmailCode } from "./overchat";

const WAIT_MS = 30_000;
const POLL_MS = 3000;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function freshGrabmail(domain: string): Promise<string> {
  for (let i = 0; i < 3; i++) {
    const address = `oc${randomBytes(12).toString("hex")}@${domain}`;
    if (!(await readMailbox(address)).length) return address;
  }
  throw new HttpError(502, `สุ่มอีเมลว่างบน ${domain} ไม่สำเร็จ ลองใหม่อีกครั้ง`);
}

async function insertToken(
  email: string,
  accessToken: string,
  deviceUuid: string,
  mailRestoreKey?: string,
): Promise<TokenRow> {
  const claims = jwtClaims(accessToken);
  const exp = typeof claims.exp === "number" ? new Date(claims.exp * 1000) : null;
  const rows = await q<TokenRow>(
    `insert into tokens (token, expires_at, account_id, account_email, device_uuid, status, mail_restore_key)
     values ($1, $2, $3, $4, $5, 'unknown', $6) returning ${TOKEN_COLS}`,
    [accessToken, exp ? exp.toISOString() : null, claims.sub ?? null, email, deviceUuid, mailRestoreKey ?? null],
  );
  return rows[0];
}

async function waitForCode(
  email: string,
  requestedAt: number,
  fetchMails: () => Promise<{ id?: string; from?: string; to?: string; subject?: string; text?: string; html?: string; date?: string }[]>,
): Promise<string> {
  let code: string | null = null;
  const deadline = Date.now() + WAIT_MS;
  while (!code && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    for (const mail of await fetchMails()) {
      code = extractOtp(mail, email, requestedAt);
      if (code) break;
    }
  }
  if (!code) throw new HttpError(504, `รอ OTP 30 วินาทีแล้วยังไม่ได้รับเมลที่ ${email} — ลองสร้างบัญชีใหม่`);
  return code;
}

/** โดเมน dropmail ที่ลองตามลำดับ (ตั้ง DROPMAIL_DOMAIN เพื่อกำหนดเอง) — คัดโดเมนที่ยังไม่อยู่ใน blocklist สาธารณะก่อน */
const DROPMAIL_DOMAINS = [
  "maximail.fyi",
  "maximail.vip",
  "mimimail.me",
  "mailtowin.com",
  "mailpwr.com",
  "10mail.info",
  "dropmail.me",
  "10mail.org",
  "10mail.xyz",
  "emlhub.com",
  "emlpro.com",
  "emltmp.com",
  "freeml.net",
  "mail2me.co",
  "spymail.one",
  "yomail.info",
];

const dropmailDomains = () => {
  const env = (process.env.DROPMAIL_DOMAIN || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return env.length ? env : DROPMAIL_DOMAINS;
};

/** 1) dropmail.me — ผู้ให้บริการหลักตอนนี้ */
async function signupViaDropmail(domain: string): Promise<TokenRow> {
  const inbox = await dropmailCreate(domain);
  const deviceUuid = randomUUID();
  const requestedAt = Date.now();
  await sendEmailCode(inbox.address, deviceUuid);
  const code = await waitForCode(inbox.address, requestedAt, () => dropmailMails(inbox.token, inbox.sessionId));
  return insertToken(inbox.address, await verifyEmailCode(inbox.address, code, deviceUuid), deviceUuid, inbox.restoreKey);
}

/** 2) สำรอง: โดเมนสาธารณะของ Grabmail (Overchat อาจบล็อกเป็นช่วง ๆ) */
async function signupViaGrabmail(domain: string): Promise<TokenRow> {
  const email = await freshGrabmail(domain);
  const deviceUuid = randomUUID();
  const requestedAt = Date.now();
  await sendEmailCode(email, deviceUuid);
  const code = await waitForCode(email, requestedAt, async () => {
    const out = [];
    for (const mail of await readMailbox(email)) {
      if (!mail.id) continue;
      const full = await readMessage(mail.id, email);
      out.push({ ...full, date: full.date });
    }
    return out;
  });
  return insertToken(email, await verifyEmailCode(email, code, deviceUuid), deviceUuid);
}

/** สมัครบัญชีใหม่: ลอง dropmail ก่อน (ไล่โดเมนที่ Overchat ยังรับ) แล้วค่อยไล่โดเมน Grabmail */
export async function createAccount(): Promise<TokenRow> {
  const errors: string[] = [];

  for (const domain of dropmailDomains()) {
    try {
      return await signupViaDropmail(domain);
    } catch (err) {
      errors.push(errText(err));
      if (err instanceof UpstreamError && err.status === 429) throw err; // ปลายทาง rate limit ทั้ง IP
      if (err instanceof UpstreamError && err.status === 422) continue; // Overchat ไม่รับโดเมนนี้ → ลองโดเมนถัดไป
      break; // dropmail error หรือ OTP ไม่มา → ลอง Grabmail ต่อ
    }
  }

  const domains = await pickMailDomains().catch(() => [] as string[]);
  for (const domain of domains) {
    try {
      return await signupViaGrabmail(domain);
    } catch (err) {
      errors.push(errText(err));
      if (err instanceof UpstreamError && err.status === 429) throw err;
      if (err instanceof UpstreamError && err.status === 422) continue; // โดเมนถูกบล็อก
      if (err instanceof HttpError && err.status === 504) continue; // OTP ไม่มา
      break;
    }
  }

  const unique = [...new Set(errors)].slice(0, 3);
  throw new HttpError(502, `สร้างบัญชีไม่สำเร็จ — ${unique.join(" · ")}`);
}