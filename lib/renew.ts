import { jwtExpiry, q, TOKEN_COLS, type TokenRow } from "./db";
import { DropMailError, dropmailMails, dropmailRestore } from "./dropmail";
import { extractOtp, readMailbox, readMessage } from "./grabmail";
import { HttpError } from "./http";
import { isGrabmailAddress } from "./mail-domains";
import { sendEmailCode, verifyEmailCode } from "./overchat";

const WAIT_MS = 30_000;
const POLL_MS = 3000;

type Mail = { id?: string; from?: string; to?: string; subject?: string; text?: string; html?: string; date?: string };

export const canRenew = (t: TokenRow) => t.dropmail || isGrabmailAddress(t.account_email);

/** ล็อกอินบัญชีเดิมซ้ำ (ขอ OTP ใหม่ทางอีเมล) เพื่อออก token ที่อายุยาวขึ้น */
export async function renewToken(row: TokenRow) {
  const email = row.account_email || "";
  if (!canRenew(row)) {
    throw new HttpError(400, "รี token อัตโนมัติได้เฉพาะอีเมลที่ระบบสร้างให้ (dropmail / Grabmail)");
  }

  let readNew: () => Promise<Mail[]>;
  let newRestoreKey: string | null = null;

  if (row.dropmail) {
    const [secret] = await q<{ mail_restore_key: string | null }>(
      `select mail_restore_key from tokens where id = $1`,
      [row.id],
    );
    let inbox: Awaited<ReturnType<typeof dropmailRestore>>;
    try {
      inbox = await dropmailRestore(email, secret?.mail_restore_key || "");
    } catch (err) {
      if (err instanceof DropMailError) throw new HttpError(502, err.message);
      throw err;
    }
    newRestoreKey = inbox.restoreKey;
    readNew = () => dropmailMails(inbox.token, inbox.sessionId);
  } else {
    const before = new Set(
      (await readMailbox(email)).map((m) => m.id).filter((v): v is string => typeof v === "string"),
    );
    readNew = async () => {
      const out: Mail[] = [];
      for (const m of await readMailbox(email)) {
        if (!m.id || before.has(m.id)) continue;
        out.push(await readMessage(m.id, email));
      }
      return out;
    };
  }

  const requestedAt = Date.now();
  await sendEmailCode(email, row.device_uuid);

  let code: string | null = null;
  const deadline = Date.now() + WAIT_MS;
  while (!code && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    for (const mail of await readNew()) {
      code = extractOtp(mail, email, requestedAt);
      if (code) break;
    }
  }
  if (!code) throw new HttpError(504, "รอ OTP 30 วินาทีแล้วยังไม่ได้รับเมล — กดรี token อีกครั้ง");

  const accessToken = await verifyEmailCode(email, code, row.device_uuid);
  const exp = jwtExpiry(accessToken);
  const rows = await q<TokenRow>(
    `update tokens set token = $2, expires_at = $3, status = 'unknown', credits = null, checked_at = null,
       mail_restore_key = coalesce($4, mail_restore_key)
     where id = $1 returning ${TOKEN_COLS}`,
    [row.id, accessToken, exp ? exp.toISOString() : null, newRestoreKey],
  );
  return rows[0];
}
