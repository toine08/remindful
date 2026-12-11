// Integration test: real local D1 (through Wrangler), fake Apple sign-in and fake APNs.
// Run: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { getPlatformProxy } from "wrangler";
import { createApp } from "../src/app";
import type { Bindings } from "../src/env";

const pushes: { env: string; token: string; payload: any }[] = [];
const app = createApp({
  verifyApple: async (t) => { if (!t.startsWith("apple:")) throw new Error("bad"); return t.slice(6); },
  sender: () => async (env, token, payload) => {
    pushes.push({ env, token, payload });
    return token.startsWith("dead") ? { ok: false, status: 410, reason: "Unregistered" } : { ok: true };
  },
});

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Bindings>>>;
let env: Bindings;
let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as any;

const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx);
  await Promise.all(pending); pending = [];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function signUp(sub: string, username: string) {
  const r = await call("POST", "/auth/apple", undefined, { identityToken: `apple:${sub}`, firstName: username });
  assert.equal(r.status, 200);
  assert.equal((await call("PATCH", "/me", r.body.token, { username })).status, 200);
  return { token: r.body.token as string, id: r.body.user.id as string };
}

before(async () => {
  proxy = await getPlatformProxy<Bindings>({ persist: { path: ".wrangler/test/v3" } });
  env = { ...proxy.env, SESSION_SECRET: "test-secret", APNS_BUNDLE_ID: "app.test" };
  for (const t of ["notifications", "friendships", "device_tokens", "users"]) await env.DB.exec(`delete from ${t}`);
});
after(() => proxy.dispose());

test("sign in, befriend, send a thought, cooldown, push routing", async () => {
  assert.equal((await call("POST", "/auth/apple", undefined, { identityToken: "nope" })).status, 401);
  assert.equal((await call("GET", "/me")).status, 401);

  const alice = await signUp("a-sub", "alice");
  const bob = await signUp("b-sub", "bob");
  const carol = await signUp("c-sub", "carol");
  assert.equal((await call("PATCH", "/me", carol.token, { username: "alice" })).status, 409);

  const again = await call("POST", "/auth/apple", undefined, { identityToken: "apple:a-sub" });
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
