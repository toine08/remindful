// Integration test: real local D1 (through Wrangler), fake Apple sign-in and fake APNs.
// Run: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import { createApp } from "../src/app";
import type { Bindings } from "../src/env";

const pushes: { env: string; token: string; payload: any }[] = [];
const NONCE = "test-nonce-0123456789";
const app = createApp({
  verifyApple: async (t, _bundle, nonce) => {
    if (!t.startsWith("apple:") || nonce !== NONCE) throw new Error("bad");
    return t.slice(6);
  },
  sender: () => async (env, token, payload) => {
    pushes.push({ env, token, payload });
    return token.startsWith("dead") ? { ok: false, status: 410, reason: "Unregistered" } : { ok: true };
  },
});

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Bindings>>>;
let env: Bindings;
let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as any;

/** Fake Workers rate limiter: allows `max` hits per key, then refuses. */
const fakeLimiter = (max: number) => {
  const hits = new Map<string, number>();
  return {
    hits,
    async limit({ key }: { key: string }) {
      const n = (hits.get(key) ?? 0) + 1; hits.set(key, n);
      return { success: n <= max };
    },
  };
};
const authLimiter = fakeLimiter(1000);
const writeLimiter = fakeLimiter(1000);

const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }, env, ctx);
  await Promise.all(pending); pending = [];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
};

async function signUp(sub: string, username: string) {
  const r = await call("POST", "/auth/apple", undefined, { identityToken: `apple:${sub}`, nonce: NONCE, firstName: username });
  assert.equal(r.status, 200);
  assert.equal((await call("PATCH", "/me", r.body.token, { username })).status, 200);
  return { token: r.body.token as string, id: r.body.user.id as string };
}

before(async () => {
  proxy = await getPlatformProxy<Bindings>({ persist: { path: ".wrangler/test/v3" } });
  env = {
    ...proxy.env,
    SESSION_SECRET: "test-secret-that-is-at-least-32-chars-long",
    APNS_BUNDLE_ID: "app.test",
    AUTH_LIMITER: authLimiter,
    API_LIMITER: fakeLimiter(1000),
    WRITE_LIMITER: writeLimiter,
  };
  for (const t of ["notifications", "friendships", "device_tokens", "sessions", "users"]) await env.DB.exec(`delete from ${t}`);
});
after(() => proxy.dispose());

test("sign in, befriend, send a thought, cooldown, push routing", async () => {
  assert.equal((await call("POST", "/auth/apple", undefined, { identityToken: "nope-nope-nope-nope-nope", nonce: NONCE })).status, 401);
  assert.equal((await call("GET", "/me")).status, 401);

  const alice = await signUp("a-sub", "alice");
  const bob = await signUp("b-sub", "bob");
  const carol = await signUp("c-sub", "carol");
  assert.equal((await call("PATCH", "/me", carol.token, { username: "alice" })).status, 409);

  const again = await call("POST", "/auth/apple", undefined, { identityToken: "apple:a-sub", nonce: NONCE });
  assert.equal(again.body.user.id, alice.id, "signing in again returns the same user");

  assert.equal((await call("PUT", "/devices", bob.token, { token: "ab".repeat(32), environment: "production" })).status, 204);
  assert.equal((await call("PUT", "/devices", bob.token, { token: "xyz", environment: "production" })).status, 400);

  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 403, "not friends yet");

  const req = await call("POST", "/friends", alice.token, { username: "bob" });
  assert.equal(req.status, 201);
  assert.equal(pushes.at(-1)?.payload.type, "friend_request");
  assert.equal((await call("POST", "/friends", bob.token, { username: "alice" })).status, 409);

  assert.equal((await call("POST", `/friends/${req.body.id}/accept`, alice.token)).status, 404, "only receiver accepts");
  await call("PUT", "/devices", alice.token, { token: "cd".repeat(32), environment: "sandbox" });
  assert.equal((await call("POST", `/friends/${req.body.id}/accept`, bob.token)).status, 204);
  assert.equal(pushes.at(-1)?.payload.type, "friend_accepted");

  assert.equal((await call("PUT", "/devices", bob.token, { token: "dead" + "0".repeat(60), environment: "sandbox" })).status, 204);
  pushes.length = 0;
  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 201);
  assert.deepEqual(pushes.map((p) => p.env).sort(), ["production", "sandbox"]);
  assert.equal(pushes[0].payload.aps.alert.body, "alice pense à toi 💭");
  const left = await env.DB.prepare("select count(*) as n from device_tokens where user_id = ?").bind(bob.id).first("n");
  assert.equal(left, 1, "dead token removed");

  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 429);
  assert.equal((await call("POST", "/thoughts", alice.token, { to: carol.id })).status, 403);
  assert.equal((await call("POST", "/thoughts", bob.token, { to: alice.id, message: "coucou" })).status, 201);

  const inbox = await call("GET", "/notifications", bob.token);
  assert.deepEqual(inbox.body.map((n: any) => n.type), ["thought", "friend_request"]);

  assert.deepEqual((await call("GET", "/friends", carol.token)).body, []);
  assert.equal((await call("DELETE", `/friends/${req.body.id}`, carol.token)).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body.length, 1, "carol can't remove others' friendship");
  assert.equal((await call("DELETE", `/friends/${req.body.id}`, bob.token)).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body.length, 0);

  assert.equal((await call("DELETE", "/me", bob.token)).status, 204);
  const gone = await env.DB.prepare("select count(*) as n from notifications where receiver_id = ?").bind(bob.id).first("n");
  assert.equal(gone, 0, "account deletion removes their data");
});

test("sessions: sign-out and account deletion revoke the token", async () => {
  const dan = await signUp("d-sub", "dan");
  const second = await call("POST", "/auth/apple", undefined, { identityToken: "apple:d-sub", nonce: NONCE });
  await call("PUT", "/devices", dan.token, { token: "ef".repeat(32), environment: "sandbox" });

  assert.equal((await call("POST", "/auth/logout", dan.token, { deviceToken: "ef".repeat(32) })).status, 204);
  assert.equal((await call("GET", "/me", dan.token)).status, 401, "signed-out token is dead");
  assert.equal((await call("GET", "/me", second.body.token)).status, 200, "other device stays signed in");
  const devices = await env.DB.prepare("select count(*) as n from device_tokens where user_id = ?").bind(dan.id).first("n");
  assert.equal(devices, 0, "sign-out stops pushes to that device");

  assert.equal((await call("DELETE", "/me", second.body.token)).status, 204);
  assert.equal((await call("GET", "/me", second.body.token)).status, 401, "deleted account's token is dead");
  assert.equal((await call("PUT", "/devices", second.body.token, { token: "ab".repeat(32), environment: "sandbox" })).status, 401);
});

test("tokens: forged, wrong secret, wrong audience, missing sid", async () => {
  const { SignJWT } = await import("jose");
  const eve = await signUp("e-sub", "eve");
  const payload = JSON.parse(Buffer.from(eve.token.split(".")[1], "base64url").toString());
  const sign = (claims: object, secret = env.SESSION_SECRET, aud = "remindful-ios") =>
    new SignJWT(claims as any).setProtectedHeader({ alg: "HS256" }).setIssuer("remindful-api").setAudience(aud)
      .setSubject(payload.sub).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(secret));

  assert.equal((await call("GET", "/me", await sign({ sid: payload.sid }))).status, 200, "control: valid token");
  assert.equal((await call("GET", "/me", await sign({ sid: payload.sid }, "x".repeat(40)))).status, 401);
  assert.equal((await call("GET", "/me", await sign({ sid: payload.sid }, undefined, "other"))).status, 401);
  assert.equal((await call("GET", "/me", await sign({}))).status, 401);
  assert.equal((await call("GET", "/me", await sign({ sid: crypto.randomUUID() }))).status, 401, "unknown session");
  const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${eve.token.split(".")[1]}.`;
  assert.equal((await call("GET", "/me", none)).status, 401, "alg none refused");

  const weak = { ...env, SESSION_SECRET: "short" };
  const res = await app.request("/me", { headers: { authorization: `Bearer ${eve.token}` } }, weak, ctx);
  assert.equal(res.status, 401, "weak secret fails closed");
});

test("input validation, headers, rate limits", async () => {
  const fay = await signUp("f-sub", "fay");
  const r = await call("GET", "/me", fay.token);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.ok(r.headers.get("strict-transport-security"));
  assert.equal(r.headers.get("access-control-allow-origin"), null, "no CORS");

  assert.equal((await call("POST", "/auth/apple", undefined, { identityToken: "apple:f-sub" })).status, 400, "nonce required");
  assert.equal((await call("POST", "/auth/apple", undefined, { identityToken: "apple:f-sub", nonce: "wrong-nonce-wrong-nonce" })).status, 401);
  assert.equal((await call("PATCH", "/me", fay.token, { username: "fay", admin: true })).status, 400, "unknown fields refused");
  assert.equal((await call("PATCH", "/me", fay.token, { username: "FaY " })).status, 200, "username normalised");
  assert.equal((await call("POST", "/friends", fay.token, { username: "a'; drop table users;--" })).status, 400);
  assert.equal((await call("POST", "/friends/not-a-uuid/accept", fay.token)).status, 404);
  assert.equal((await call("POST", "/thoughts", fay.token, { to: crypto.randomUUID(), message: "a\u0000b" })).status, 400);
  assert.equal((await call("PATCH", "/me", fay.token, { firstName: "x".repeat(9000) })).status, 413);
  assert.equal((await call("PATCH", "/me", fay.token, "username=fay", { "content-type": "text/plain" })).status, 415);
  assert.equal((await call("GET", "/nope", fay.token)).status, 404);
  assert.equal((await call("DELETE", "/devices", fay.token, { token: "ab".repeat(32) })).status, 204);

  // Rate limits
  const strict = fakeLimiter(2);
  env.AUTH_LIMITER = strict;
  const ip = { "cf-connecting-ip": "203.0.113.7" };
  for (let i = 0; i < 2; i++) await call("POST", "/auth/apple", undefined, { identityToken: "apple:f-sub", nonce: NONCE }, ip);
  const blocked = await call("POST", "/auth/apple", undefined, { identityToken: "apple:f-sub", nonce: NONCE }, ip);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error, "rate_limited");
  env.AUTH_LIMITER = authLimiter;

  env.WRITE_LIMITER = fakeLimiter(0);
  assert.equal((await call("POST", "/friends", fay.token, { username: "alice" })).status, 429);
  assert.equal((await call("GET", "/friends", fay.token)).status, 200, "reads are not write-limited");
  env.WRITE_LIMITER = writeLimiter;
});
