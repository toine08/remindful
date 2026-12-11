// Sends a "thinking of you" push straight to Apple (APNs), with no Expo or Firebase in between.
//
// Triggered by a Database Webhook on INSERT into public.notifications.
// Each device token row stores its APNs environment ("sandbox" for Xcode debug builds,
// "production" for TestFlight / App Store builds), so the right Apple server is always used.
//
// Required secrets (supabase secrets set ...):
//   APNS_KEY_ID        Key ID of the .p8 key (Apple Developer > Keys)
//   APNS_TEAM_ID       Apple Developer Team ID
//   APNS_PRIVATE_KEY   Full contents of the .p8 file
//   APNS_BUNDLE_ID     Bundle identifier of the iOS app (APNs topic)
//   WEBHOOK_SECRET     Shared secret sent by the Database Webhook in the x-webhook-secret header

import { createClient } from "jsr:@supabase/supabase-js@2";

type NotificationRow = {
  id: string;
  sender_id: string;
  receiver_id: string;
  body: string | null;
  type: "thought" | "friend_request";
};

type WebhookPayload = {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  schema: string;
  record: NotificationRow;
};

type DeviceToken = { token: string; environment: "sandbox" | "production" };

const env = (name: string) => {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing secret ${name}`);
  return v;
};

const supabase = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

// ---- APNs provider token (ES256 JWT), cached ~50 min (Apple allows 20-60 min) ----
let cachedJwt: { token: string; issuedAt: number } | null = null;

const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function apnsJwt(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedJwt && now - cachedJwt.issuedAt < 50 * 60) return cachedJwt.token;

  const pem = env("APNS_PRIVATE_KEY")
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = b64url(JSON.stringify({ alg: "ES256", kid: env("APNS_KEY_ID") }));
  const claims = b64url(JSON.stringify({ iss: env("APNS_TEAM_ID"), iat: now }));
  const signingInput = `${header}.${claims}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  );
  const token = `${signingInput}.${b64url(sig)}`;
  cachedJwt = { token, issuedAt: now };
  return token;
}

const APNS_HOST = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

async function sendToDevice(device: DeviceToken, payload: unknown, collapseId?: string) {
  const res = await fetch(`${APNS_HOST[device.environment]}/3/device/${device.token}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${await apnsJwt()}`,
      "apns-topic": env("APNS_BUNDLE_ID"),
      "apns-push-type": "alert",
      "apns-priority": "10",
      ...(collapseId ? { "apns-collapse-id": collapseId } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (res.ok) return { ok: true as const };
  const reason = (await res.json().catch(() => ({})))?.reason ?? res.statusText;
  return { ok: false as const, status: res.status, reason };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (req.headers.get("x-webhook-secret") !== env("WEBHOOK_SECRET")) {
    return new Response("Unauthorized", { status: 401 });
  }

  const payload = (await req.json()) as WebhookPayload;
  if (payload.table !== "notifications" || payload.type !== "INSERT") {
    return new Response("Ignored", { status: 200 });
  }
  const n = payload.record;

  const [{ data: sender }, { data: devices, error: devErr }] = await Promise.all([
    supabase.from("profiles").select("username").eq("id", n.sender_id).single(),
    supabase.from("device_tokens").select("token, environment").eq("user_id", n.receiver_id),
  ]);
  if (devErr) return new Response(devErr.message, { status: 500 });
  if (!devices?.length) return new Response("No device for receiver", { status: 200 });

  const name = sender?.username ?? "Quelqu'un";
  const alert =
    n.type === "friend_request"
      ? { title: "Nouvelle demande d'ami", body: `${name} veut t'ajouter sur Remindful` }
      : { title: name, body: n.body?.trim() || `${name} pense à toi 💭` };

  const apsPayload = {
    aps: { alert, sound: "default", "thread-id": `from-${n.sender_id}` },
    sender_id: n.sender_id,
    notification_id: n.id,
    type: n.type,
  };

  const results = await Promise.all(
    (devices as DeviceToken[]).map(async (d) => ({ d, r: await sendToDevice(d, apsPayload) })),
  );

  // Clean up tokens Apple says are dead (app deleted, wrong environment, etc.).
  const dead = results
    .filter(({ r }) => !r.ok && (r.status === 410 || r.reason === "BadDeviceToken"))
    .map(({ d }) => d.token);
  if (dead.length) await supabase.from("device_tokens").delete().in("token", dead);

  const failed = results.filter(({ r }) => !r.ok).map(({ d, r }) => ({ env: d.environment, ...r }));
  console.log(JSON.stringify({ notification: n.id, sent: results.length - failed.length, failed }));
  return Response.json({ sent: results.length - failed.length, failed });
});
