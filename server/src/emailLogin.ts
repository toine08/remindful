// Sign in with a 6-digit code sent by e-mail.
import type { Bindings } from "./env";
import { sha256Hex } from "./auth";

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_ATTEMPTS = 5;
export const MAX_SENT_PER_DAY = 10;
export const MAX_FAILED_PER_DAY = 20;
export const today = () => new Date().toISOString().slice(0, 10);

export type Mail = { to: string; subject: string; text: string; html: string };
export type Mailer = (mail: Mail) => Promise<void>;

/** 6 digits from the CSPRNG, uniform (rejection sampling avoids modulo bias). */
export function newCode(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, "0");
}

export const emailHash = (email: string) => sha256Hex(`email:${email}`);

/** HMAC-SHA256(secret, "login-code:" + emailHash + ":" + code), hex. Uses LOGIN_CODE_SECRET (falls back to SESSION_SECRET). */
export async function codeHash(secret: string, eHash: string, code: string): Promise<string> {
  if (!secret || secret.length < 32) throw new Error("LOGIN_CODE_SECRET missing or too short");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`login-code:${eHash}:${code}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two equal-length hex strings. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type MailLang = "fr" | "en";

/** "en" when the Accept-Language header (set by the app to its own language) starts with English, French otherwise, like the app. */
export function mailLang(locale: string | undefined): MailLang {
  return locale?.trim().toLowerCase().startsWith("en") ? "en" : "fr";
}

const LOGIN_TEXT = {
  fr: {
    subject: (c: string) => `${c} est ton code Remindful`,
    intro: "Ton code de connexion Remindful :",
    outro: "Il expire dans 10 minutes. Si tu n'as rien demandé, ignore cet e-mail.",
  },
  en: {
    subject: (c: string) => `${c} is your Remindful code`,
    intro: "Your Remindful sign-in code:",
    outro: "It expires in 10 minutes. If you didn't ask for it, you can ignore this email.",
  },
};

export function loginMail(to: string, code: string, lang: MailLang = "fr"): Mail {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
  const t = LOGIN_TEXT[lang];
  return {
    to,
    subject: t.subject(spaced),
    text: `${t.intro} ${spaced}\n\n${t.outro}`,
    html: `<p>${t.intro}</p>
<p style="font-size:32px;font-weight:700;letter-spacing:6px;font-family:-apple-system,Helvetica,sans-serif">${spaced}</p>
<p style="color:#666">${t.outro}</p>`,
  };
}

/**
 * Picks the configured provider: Resend if RESEND_API_KEY is set, otherwise the Cloudflare
 * Email Service binding (EMAIL). Returns null when neither is configured.
 */
export function mailerFor(env: Bindings): Mailer | null {
  const from = env.EMAIL_FROM;
  if (!from) return null;
  if (env.RESEND_API_KEY) {
    return async (m) => {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
      });
      if (!res.ok) throw new Error(`resend ${res.status}`);
    };
  }
  if (env.EMAIL) {
    const binding = env.EMAIL;
    return async (m) => { await binding.send({ from, to: m.to, subject: m.subject, text: m.text, html: m.html }); };
  }
  return null;
}
