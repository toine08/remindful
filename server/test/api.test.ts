// Integration tests: real Postgres, fake Apple sign-in and fake APNs.
// Run with DATABASE_URL pointing at an empty database: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";
process.env.APNS_BUNDLE_ID ??= "app.remindful.test";

const { sql } = await import("../src/db.js");
const { createApp } = await import("../src/app.js");

const pushes: { env: string; token: string; payload: any }[] = [];
const app = createApp({
  verifyApple: async (t) => { if (!t.startsWith("apple:")) throw new Error("bad"); return t.slice(6); },
  send: async (env, token, payload) => {
    pushes.push({ env, token, payload });
    return token.startsWith("dead") ? { ok: false, status: 410, reason: "Unregistered" } : { ok: true };
  },
});

const call = async (method: string, path: string, token?: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const flush = () => new Promise((r) => setTimeout(r, 50));

async function signUp(sub: string, username: string) {
  const r = await call("POST", "/auth/apple", undefined, { identityToken: `apple:${sub}`, firstName: username });
  assert.equal(r.status, 200);
  await call("PATCH", "/me", r.body.token, { username });
  return { token: r.body.token as string, id: r.body.user.id as string };
}

before(async () => {
  await sql`drop schema public cascade`;
  await sql`create schema public`;
  await (await import("../src/migrate.js")).migrate();
});
after(() => sql.end());

test("full flow: sign in, befriend, send thought, cooldown, push routing", async () => {
  assert.equal((await call("POST", "/auth/apple", undefined, { identityToken: "nope" })).status, 401);
  assert.equal((await call("GET", "/me")).status, 401);

  const alice = await signUp("a-sub", "alice");
  const bob = await signUp("b-sub", "bob");
  const carol = await signUp("c-sub", "carol");

  // Signing in again returns the same user.
  const again = await call("POST", "/auth/apple", undefined, { identityToken: "apple:a-sub" });
  assert.equal(again.body.user.id, alice.id);

  assert.equal((await call("PUT", "/devices", bob.token, { token: "ab".repeat(32), environment: "production" })).status, 204);
  assert.equal((await call("PUT", "/devices", bob.token, { token: "xyz", environment: "production" })).status, 400);

  // Not friends yet.
  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 403);

  const req = await call("POST", "/friends", alice.token, { username: "bob" });
  assert.equal(req.status, 201);
  assert.equal((await call("POST", "/friends", bob.token, { username: "alice" })).status, 409);
  await flush();
  assert.equal(pushes.at(-1)?.payload.type, "friend_request");

  // Only the receiver can accept.
  assert.equal((await call("POST", `/friends/${req.body.id}/accept`, alice.token)).status, 404);
  assert.equal((await call("POST", `/friends/${req.body.id}/accept`, bob.token)).status, 204);

  assert.equal((await call("PUT", "/devices", bob.token, { token: "dead" + "0".repeat(60), environment: "sandbox" })).status, 204);
  pushes.length = 0;
  const t = await call("POST", "/thoughts", alice.token, { to: bob.id });
  assert.equal(t.status, 201);
  await flush();
  assert.deepEqual(pushes.map((p) => p.env).sort(), ["production", "sandbox"]);
  assert.equal(pushes[0].payload.aps.alert.body, "alice pense à toi 💭");

  // Dead token was removed after Apple rejected it.
  const [{ count }] = await sql`select count(*)::int from device_tokens where user_id = ${bob.id}`;
  assert.equal(count, 1);

  assert.equal((await call("POST", "/thoughts", alice.token, { to: bob.id })).status, 429);
  assert.equal((await call("POST", "/thoughts", alice.token, { to: carol.id })).status, 403);
  assert.equal((await call("POST", "/thoughts", bob.token, { to: alice.id, message: "coucou" })).status, 201);

  const inbox = await call("GET", "/notifications", bob.token);
  assert.deepEqual(inbox.body.map((n: any) => n.type), ["thought", "friend_request"]);

  const friends = await call("GET", "/friends", carol.token);
  assert.deepEqual(friends.body, []);

  assert.equal((await call("DELETE", `/friends/${req.body.id}`, carol.token)).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body.length, 1, "carol cannot delete others' friendship");
  assert.equal((await call("DELETE", `/friends/${req.body.id}`, bob.token)).status, 204);
  assert.equal((await call("GET", "/friends", alice.token)).body.length, 0);
});
