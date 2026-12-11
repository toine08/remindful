// Sends pushes straight to Apple with the .p8 key (token-based auth), using the Workers fetch API.
import { importPKCS8, SignJWT } from "jose";
import type { Bindings } from "./env";

export type ApnsEnvironment = "sandbox" | "production";
export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string };
export type Sender = (env: ApnsEnvironment, token: string, payload: Record<string, unknown>) => Promise<ApnsResult>;

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

// Apple wants a fresh provider token every 20-60 minutes; reuse it within one isolate.
let cached: { token: string; at: number; kid: string } | null = null;

async function providerToken(env: Bindings): Promise<string> {
  const now = Date.now();
  if (cached && cached.kid === env.APNS_KEY_ID && now - cached.at < 50 * 60_000) return cached.token;
  const key = await importPKCS8(env.APNS_PRIVATE_KEY!.replace(/\\n/g, "\n"), "ES256");
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID! })
    .setIssuer(env.APNS_TEAM_ID!)
    .setIssuedAt()
    .sign(key);
  cached = { token, at: now, kid: env.APNS_KEY_ID! };
  return token;
}

export function apnsSender(env: Bindings): Sender | null {
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_PRIVATE_KEY) return null;
  return async (environment, deviceToken, payload) => {
    const res = await fetch(`${HOSTS[environment]}/3/device/${deviceToken}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${await providerToken(env)}`,
        "apns-topic": env.APNS_BUNDLE_ID,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) return { ok: true };
    const reason = ((await res.json().catch(() => ({}))) as { reason?: string }).reason ?? res.statusText;
    return { ok: false, status: res.status, reason };
  };
}
