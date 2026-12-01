/** โดเมนอีเมลที่ระบบอ่านกล่องได้ผ่าน Grabmail
 *  - linqmail.com / mixozia.com: โดเมนสาธารณะ (Overchat บล็อกเป็นช่วง ๆ)
 *  - grabmail.io: โดเมนเดิม (ถูกบล็อกถาวรแล้ว)
 *  - NEXT_PUBLIC_MAIL_CUSTOM_DOMAINS: โดเมนของคุณเองที่ชี้ MX มาที่ smtp.grabmail.io
 */
export const MAIL_FALLBACK_DOMAINS = ["linqmail.com", "mixozia.com", "grabmail.io"];

export const MAIL_CUSTOM_DOMAINS = (process.env.NEXT_PUBLIC_MAIL_CUSTOM_DOMAINS || "")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

const SET = new Set([...MAIL_FALLBACK_DOMAINS, ...MAIL_CUSTOM_DOMAINS]);

export const isGrabmailAddress = (email?: string | null) => {
  const domain = String(email || "").toLowerCase().split("@")[1] || "";
  return SET.has(domain);
};
