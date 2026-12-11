// Integration test: real local D1 (through Wrangler), fake Apple sign-in and fake APNs.
// Run: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import { createApp } from "../src/app";
import type { Bindings } from "../src/env";

const pushes: { env: string; token: string; payload: any }[] = [];
const mails: { to: string; subject: string; text: string }[] = [];
let mailFails = false;
const NONCE = "test-nonce-0123456789";
const app = createApp({
  verifyApple: async (t, _bundle, nonce) => {
    if (!t.startsWith("apple:") || nonce !== NONCE) throw new Error("bad");
    return t.slice(6);
  },
  mailer: () => async (m) => { if (mailFails) throw new Error("smtp down"); mails.push(m); },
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
    EMAIL_LIMITER: fakeLimiter(1000),
  };
  for (const t of ["notifications", "friendships", "device_tokens", "sessions", "login_codes", "login_code_daily", "users"]) await env.DB.exec(`delete from ${t}`);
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
  assert.equal(pushes[0].payload.aps.alert["loc-key"], "%@ pense à toi 💭", "receiver's iPhone picks the language");
  assert.deepEqual(pushes[0].payload.aps.alert["loc-args"], ["alice"]);
  pushes.length = 0;
  const left = await env.DB.prepare("select count(*) as n from device_tokens where user_id = ?").bind(bob.id).first("n");
  assert.equal(left, 1, "dead token removed");

  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 429);
  assert.equal((await call("POST", "/thoughts", alice.token, { to: carol.id })).status, 403);
  // Nicknames: alice calls bob "Bobby"; only she sees it, in her list, her inbox and her pushes.
  const nick = `/friends/${req.body.id}/nickname`;
  assert.equal((await call("PUT", nick, alice.token, { nickname: "  Bobby " })).status, 204);
  assert.equal((await call("POST", "/thoughts", bob.token, { to: alice.id, message: "coucou" })).status, 201);
  assert.equal(pushes.at(-1)?.payload.aps.alert.title, "Bobby", "push uses alice's nickname for bob");
  assert.equal(pushes.at(-1)?.payload.aps.alert.body, "coucou");
  assert.equal(pushes.at(-1)?.payload.aps.alert["loc-key"], undefined, "a written message is never translated");
  assert.equal((await call("GET", "/friends", alice.token)).body[0].nickname, "Bobby");
  assert.equal((await call("GET", "/friends", bob.token)).body[0].nickname, null, "bob's side is untouched");
  assert.equal((await call("GET", "/notifications", alice.token)).body[0].sender_nickname, "Bobby");
  assert.equal((await call("GET", "/notifications", bob.token)).body[0].sender_nickname, null);
  assert.equal((await call("PUT", nick, carol.token, { nickname: "x" })).status, 404, "not carol's friendship");
  assert.equal((await call("PUT", nick, alice.token, { nickname: "a".repeat(41) })).status, 400);
  assert.equal((await call("PUT", nick, alice.token, { nickname: "a\nb" })).status, 400);
  assert.equal((await call("PUT", nick, alice.token, { nickname: 3 })).status, 400);
  assert.equal((await call("PUT", nick, alice.token, { nickname: "x", extra: 1 })).status, 400);
  assert.equal((await call("PUT", nick, alice.token, { nickname: "" })).status, 204, "empty clears");
  assert.equal((await call("GET", "/friends", alice.token)).body[0].nickname, null);
  assert.equal((await call("PUT", nick, alice.token, { nickname: null })).status, 204);

  const inbox = await call("GET", "/notifications", bob.token);
  assert.deepEqual(inbox.body.map((n: any) => n.type), ["thought", "friend_request"]);

  // Favourites: per side, accepted friends only, owner only, strict body.
  const fav = `/friends/${req.body.id}/favorite`;
  assert.equal((await call("GET", "/friends", alice.token)).body[0].favorite, false);
  assert.equal((await call("PUT", fav, alice.token, { favorite: true })).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body[0].favorite, true);
  assert.equal((await call("GET", "/friends", bob.token)).body[0].favorite, false, "bob's side is untouched");
  assert.equal((await call("PUT", fav, carol.token, { favorite: true })).status, 404, "not carol's friendship");
  assert.equal((await call("PUT", fav, alice.token, { favorite: "yes" })).status, 400);
  assert.equal((await call("PUT", fav, alice.token, { favorite: true, extra: 1 })).status, 400);
  assert.equal((await call("PUT", "/friends/not-a-uuid/favorite", alice.token, { favorite: true })).status, 404);
  const pend = await call("POST", "/friends", carol.token, { username: "alice" });
  assert.equal((await call("PUT", `/friends/${pend.body.id}/favorite`, carol.token, { favorite: true })).status, 404, "pending can't be favourite");
  await call("DELETE", `/friends/${pend.body.id}`, carol.token);
  assert.equal((await call("PUT", fav, alice.token, { favorite: false })).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body[0].favorite, false);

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

const codeIn = (to: string) => {
  const m = [...mails].reverse().find((x) => x.to === to);
  return m!.text.match(/(\d{3}) (\d{3})/)!.slice(1).join("");
};
const otherCode = (c: string) => String((Number(c) + 1) % 1_000_000).padStart(6, "0");

test("e-mail code: sign in, single use, attempts, expiry, enumeration, limits", async () => {
  // Start always answers 204, and normalises the address.
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "  Dana@Example.com " })).status, 204);
  assert.equal(mails.at(-1)!.to, "dana@example.com");
  assert.match(mails.at(-1)!.subject, /est ton code Remindful$/, "French by default");
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "dana@example.com" }, { "accept-language": "en" })).status, 204);
  assert.match(mails.at(-1)!.subject, /is your Remindful code$/, "English when the app is in English");
  assert.equal(codeIn("dana@example.com").length, 6);
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "not-an-email" })).status, 400);
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "a@b.co", extra: 1 })).status, 400);
  const stored = await env.DB.prepare("select * from login_codes").all();
  assert.ok(!JSON.stringify(stored.results).includes("dana@example.com"), "address not stored in clear");
  assert.ok(!JSON.stringify(stored.results).includes(codeIn("dana@example.com")), "code not stored in clear");

  // Wrong code, then right code: signed in, new account without username.
  const code = codeIn("dana@example.com");
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "dana@example.com", code: otherCode(code) })).status, 401);
  const ok = await call("POST", "/auth/email/verify", undefined, { email: "DANA@example.com", code });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.username, null);
  assert.equal((await call("GET", "/me", ok.body.token)).status, 200);

  // Single use.
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "dana@example.com", code })).status, 401);

  // Same address again: same account.
  await call("POST", "/auth/email/start", undefined, { email: "dana@example.com" });
  const again = await call("POST", "/auth/email/verify", undefined, { email: "dana@example.com", code: codeIn("dana@example.com") });
  assert.equal(again.body.user.id, ok.body.user.id);

  // A new request replaces the old code.
  await call("POST", "/auth/email/start", undefined, { email: "eve@example.com" });
  const first = codeIn("eve@example.com");
  await call("POST", "/auth/email/start", undefined, { email: "eve@example.com" });
  const second = codeIn("eve@example.com");
  if (first !== second) {
    assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "eve@example.com", code: first })).status, 401);
  }

  // 5 guesses per code: the 6th is refused even with the right code.
  await call("POST", "/auth/email/start", undefined, { email: "finn@example.com" });
  const fc = codeIn("finn@example.com");
  for (let i = 0; i < 5; i++) {
    assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "finn@example.com", code: otherCode(fc) })).status, 401);
  }
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "finn@example.com", code: fc })).status, 401);

  // Expired code.
  await call("POST", "/auth/email/start", undefined, { email: "gus@example.com" });
  await env.DB.prepare("update login_codes set expires_at = ? where 1").bind(Date.now() - 1).run();
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "gus@example.com", code: codeIn("gus@example.com") })).status, 401);

  // Code for one address doesn't work for another.
  await call("POST", "/auth/email/start", undefined, { email: "hal@example.com" });
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "ivy@example.com", code: codeIn("hal@example.com") })).status, 401);

  // Rate limit per address.
  const emailLimiter = env.EMAIL_LIMITER;
  env.EMAIL_LIMITER = fakeLimiter(0);
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "jo@example.com" })).status, 429);
  env.EMAIL_LIMITER = emailLimiter;

  // Daily budget per address: after 10 codes, start still answers 204 but sends nothing.
  const { emailHash, today } = await import("../src/emailLogin");
  const lou = await emailHash("lou@example.com");
  await env.DB.prepare("insert into login_code_daily (email_hash, day, sent) values (?, ?, 10)").bind(lou, today()).run();
  const before = mails.length;
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "lou@example.com" })).status, 204);
  assert.equal(mails.length, before, "no e-mail past the daily budget");

  // After 20 wrong guesses in a day, even the right code is refused.
  await call("POST", "/auth/email/start", undefined, { email: "max@example.com" });
  const mc = codeIn("max@example.com");
  await env.DB.prepare("insert into login_code_daily (email_hash, day, failed) values (?, ?, 20) on conflict do update set failed = 20")
    .bind(await emailHash("max@example.com"), today()).run();
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "max@example.com", code: mc })).status, 401);

  // Expired codes are purged on the next request.
  await env.DB.prepare("insert into login_codes (email_hash, code_hash, expires_at) values ('old', 'x', 1)").run();
  await call("POST", "/auth/email/start", undefined, { email: "ned@example.com" });
  assert.equal(await env.DB.prepare("select count(*) as n from login_codes where email_hash = 'old'").first("n"), 0);

  // Provider failure: no dangling code, clear error.
  mailFails = true;
  assert.equal((await call("POST", "/auth/email/start", undefined, { email: "kim@example.com" })).status, 502);
  mailFails = false;
  const kim = await env.DB.prepare("select count(*) as n from login_codes where email_hash = ?")
    .bind(await (await import("../src/emailLogin")).emailHash("kim@example.com")).first("n");
  assert.equal(kim, 0);
});

test("App Review demo account: fixed code, no e-mail, seeded friend, recreated after deletion", async () => {
  const demo = { email: "review@example.com", code: "246810" };
  // Off by default: the address behaves like any other.
  const before = mails.length;
  await call("POST", "/auth/email/start", undefined, { email: demo.email });
  assert.equal(mails.length, before + 1);
  assert.equal((await call("POST", "/auth/email/verify", undefined, { email: demo.email, code: demo.code })).status, 401);
  await env.DB.exec("delete from login_code_daily");

  Object.assign(env, { DEMO_EMAIL: " Review@Example.com ", DEMO_CODE: demo.code });
  try {
    const n = mails.length;
    assert.equal((await call("POST", "/auth/email/start", undefined, { email: demo.email })).status, 204);
    assert.equal(mails.length, n, "no e-mail for the demo address");
    assert.equal((await call("POST", "/auth/email/verify", undefined, { email: demo.email, code: otherCode(demo.code) })).status, 401);
    // Another address can't use the demo code.
    assert.equal((await call("POST", "/auth/email/verify", undefined, { email: "x@example.com", code: demo.code })).status, 401);

    const ok = await call("POST", "/auth/email/verify", undefined, { email: "REVIEW@example.com", code: demo.code });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.username, "app.review");
    const friends = await call("GET", "/friends", ok.body.token);
    assert.deepEqual(friends.body.map((f: any) => [f.username, f.state]), [["demo.friend", "accepted"]]);
    const inbox = await call("GET", "/notifications", ok.body.token);
    assert.equal(inbox.body.filter((i: any) => i.type === "thought").length, 1);
    // The reviewer can send a thought right away.
    assert.equal((await call("POST", "/thoughts", ok.body.token, { to: friends.body[0].id })).status, 201);

    // Logging in again doesn't duplicate anything.
    const again = await call("POST", "/auth/email/verify", undefined, { email: demo.email, code: demo.code });
    assert.equal(again.body.user.id, ok.body.user.id);
    assert.equal((await call("GET", "/notifications", again.body.token)).body.filter((i: any) => i.type === "thought").length, 1);

    // After the reviewer deletes the account, the next login recreates it with its friend.
    assert.equal((await call("DELETE", "/me", again.body.token)).status, 204);
    const fresh = await call("POST", "/auth/email/verify", undefined, { email: demo.email, code: demo.code });
    assert.notEqual(fresh.body.user.id, ok.body.user.id);
    assert.equal((await call("GET", "/friends", fresh.body.token)).body.length, 1);

    // Wrong guesses still count toward the daily lockout.
    const { emailHash, today } = await import("../src/emailLogin");
    await env.DB.prepare("update login_code_daily set failed = 20 where email_hash = ? and day = ?").bind(await emailHash(demo.email), today()).run();
    assert.equal((await call("POST", "/auth/email/verify", undefined, { email: demo.email, code: demo.code })).status, 401);
  } finally {
    Object.assign(env, { DEMO_EMAIL: undefined, DEMO_CODE: undefined });
  }
});
