// Sends pushes straight to Apple over HTTP/2 with the .p8 key (token-based auth).
import { connect, type ClientHttp2Session } from "node:http2";
import { importPKCS8, SignJWT } from "jose";
import { config } from "./config.js";

export type ApnsEnvironment = "sandbox" | "production";
export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string };

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export const apnsEnabled = () => Boolean(config.apns.keyId && config.apns.teamId && config.apns.privateKey);

// Apple wants a fresh provider token every 20-60 minutes.
let jwt: { token: string; at: number } | null = null;
async function providerToken(): Promise<string> {
  const now = Date.now();
  if (jwt && now - jwt.at < 50 * 60_000) return jwt.token;
  const key = await importPKCS8(config.apns.privateKey.replace(/\\n/g, "\n"), "ES256");
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: config.apns.keyId })
    .setIssuer(config.apns.teamId)
    .setIssuedAt()
    .sign(key);
  jwt = { token, at: now };
  return token;
}

const sessions = new Map<ApnsEnvironment, ClientHttp2Session>();
function session(env: ApnsEnvironment): ClientHttp2Session {
  const existing = sessions.get(env);
  if (existing && !existing.closed && !existing.destroyed) return existing;
  const s = connect(HOSTS[env]);
  s.on("error", () => sessions.delete(env));
  s.on("close", () => sessions.delete(env));
  sessions.set(env, s);
  return s;
}

export async function sendPush(
  env: ApnsEnvironment,
  deviceToken: string,
  payload: Record<string, unknown>,
): Promise<ApnsResult> {
  const authorization = `bearer ${await providerToken()}`;
  return new Promise((resolve) => {
    const req = session(env).request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization,
      "apns-topic": config.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let status = 0;
    let body = "";
    req.setTimeout(10_000, () => req.close());
    req.on("response", (h) => (status = Number(h[":status"])));
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (status === 200) return resolve({ ok: true });
      let reason = "Unknown";
      try { reason = JSON.parse(body).reason ?? reason; } catch {}
      resolve({ ok: false, status, reason });
    });
    req.on("error", (e) => resolve({ ok: false, status: 0, reason: e.message }));
    req.end(JSON.stringify(payload));
  });
}
