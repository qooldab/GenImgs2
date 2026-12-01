import { randomBytes, randomUUID } from "node:crypto";
import { jwtClaims, q, TOKEN_COLS, type TokenRow } from "./db";
import { extractOtp, pickMailDomains, readMailbox, readMessage } from "./grabmail";
import { HttpError } from "./http";
import { mtempAsMail, mtempCreate, mtempMessages } from "./mtempmail";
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

async function insertToken(email: string, accessToken: string, deviceUuid: string): Promise<TokenRow> {
  const claims = jwtClaims(accessToken);
  const exp = typeof claims.exp === "number" ? new Date(claims.exp * 1000) : null;
  const rows = await q<TokenRow>(
    `insert into tokens (token, expires_at, account_id, account_email, device_uuid, status)
     values ($1, $2, $3, $4, $5, 'unknown') returning ${TOKEN_COLS}`,
    [accessToken, exp ? exp.toISOString() : null, claims.sub ?? null, email, deviceUuid],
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

/** 1) mtempmail — ผู้ให้บริการหลักตอนนี้ */
async function signupViaMtemp(): Promise<TokenRow> {
  const email = await mtempCreate();
  const deviceUuid = randomUUID();
  const requestedAt = Date.now();
  await sendEmailCode(email, deviceUuid);
  const code = await waitForCode(email, requestedAt, async () => (await mtempMessages(email)).map(mtempAsMail));
  return insertToken(email, await verifyEmailCode(email, code, deviceUuid), deviceUuid);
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

/** สมัครบัญชีใหม่: ลอง mtempmail ก่อน แล้วค่อยไล่โดเมน Grabmail */
export async function createAccount(): Promise<TokenRow> {
  const errors: string[] = [];

  try {
    return await signupViaMtemp();
  } catch (err) {
    errors.push(errText(err));
    if (err instanceof UpstreamError && err.status === 429) throw err; // ปลายทาง rate limit ทั้ง IP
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