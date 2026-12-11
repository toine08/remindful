import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Bindings } from "./env";
import { createSession, readSession, verifyAppleIdentityToken } from "./auth";
import { apnsSender, type Sender } from "./apns";
import { pushToUser } from "./push";

type AppEnv = { Bindings: Bindings; Variables: { userId: string } };
type C = Context<AppEnv>;
export type Deps = {
  verifyApple?: (identityToken: string, bundleId: string) => Promise<string>;
  sender?: (env: Bindings) => Sender | null;
};

type Named = { username: string | null; first_name: string | null };
const displayName = (u: Named | null) => u?.first_name || u?.username || "Quelqu'un";

const parse = async <T>(c: C, schema: z.ZodType<T>): Promise<T> => {
  const r = schema.safeParse(await c.req.json().catch(() => null));
  if (!r.success) throw new HTTPException(400, { message: "Invalid body" });
  return r.data;
};

export function createApp(deps: Deps = {}) {
  const verifyApple = deps.verifyApple ?? verifyAppleIdentityToken;
  const makeSender = deps.sender ?? apnsSender;

  /** Sends the push after the response, so the app never waits on Apple. */
  const notify = (c: C, userId: string, alert: { title: string; body: string }, data: Record<string, unknown>) =>
    c.executionCtx.waitUntil(
      pushToUser(c.env.DB, makeSender(c.env), userId, alert, data).catch((e) => console.error("push error", e)),
    );
  const nameOf = (c: C, id: string) =>
    c.env.DB.prepare("select username, first_name from users where id = ?").bind(id).first<Named>();

  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    const msg = String((err as Error).message ?? "");
    if (msg.includes("not_friends")) return c.json({ error: "not_friends" }, 403);
    if (msg.includes("cooldown")) return c.json({ error: "cooldown" }, 429);
    if (msg.includes("UNIQUE constraint failed")) return c.json({ error: "already_exists" }, 409);
    console.error(err);
    return c.json({ error: "server_error" }, 500);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // ---- Sign in with Apple ----
  app.post("/auth/apple", async (c) => {
    const { identityToken, firstName, lastName } = await parse(c, z.object({
      identityToken: z.string(),
      firstName: z.string().max(50).optional(),
      lastName: z.string().max(50).optional(),
    }));
    let sub: string;
    try { sub = await verifyApple(identityToken, c.env.APNS_BUNDLE_ID); }
    catch { throw new HTTPException(401, { message: "Invalid Apple token" }); }
    // Apple only sends the name on the very first sign-in, so keep the one we already have.
    const user = await c.env.DB.prepare(
      `insert into users (id, apple_sub, first_name, last_name) values (?, ?, ?, ?)
       on conflict (apple_sub) do update set
         first_name = coalesce(users.first_name, excluded.first_name),
         last_name  = coalesce(users.last_name, excluded.last_name)
       returning id, username, first_name, last_name`,
    ).bind(crypto.randomUUID(), sub, firstName ?? null, lastName ?? null).first<{ id: string }>();
    return c.json({ token: await createSession(user!.id, c.env.SESSION_SECRET), user });
  });

  // ---- Everything below needs a session ----
  app.use("/*", async (c, next) => {
    const h = c.req.header("authorization");
    if (!h?.startsWith("Bearer ")) throw new HTTPException(401, { message: "Missing token" });
    try { c.set("userId", await readSession(h.slice(7), c.env.SESSION_SECRET)); }
    catch { throw new HTTPException(401, { message: "Invalid token" }); }
    await next();
  });

  app.get("/me", async (c) => {
    const me = await c.env.DB.prepare("select id, username, first_name, last_name from users where id = ?")
      .bind(c.get("userId")).first();
    if (!me) throw new HTTPException(401, { message: "Unknown user" });
    return c.json(me);
  });

  app.patch("/me", async (c) => {
    const body = await parse(c, z.object({
      username: z.string().regex(/^[a-z0-9_.]{3,24}$/).optional(),
      firstName: z.string().max(50).nullable().optional(),
      lastName: z.string().max(50).nullable().optional(),
    }));
    const cols: [string, string | null | undefined][] = [
      ["username", body.username], ["first_name", body.firstName], ["last_name", body.lastName],
    ];
    const set = cols.filter(([, v]) => v !== undefined);
    if (!set.length) throw new HTTPException(400, { message: "Nothing to update" });
    const me = await c.env.DB.prepare(
      `update users set ${set.map(([k]) => `${k} = ?`).join(", ")} where id = ?
       returning id, username, first_name, last_name`,
    ).bind(...set.map(([, v]) => v ?? null), c.get("userId")).first();
    return c.json(me);
  });

  app.delete("/me", async (c) => {
    // Required by App Store rules. D1 enforces foreign keys, so related rows go too.
    await c.env.DB.prepare("delete from users where id = ?").bind(c.get("userId")).run();
    return c.body(null, 204);
  });

  // ---- Devices (APNs tokens) ----
  app.put("/devices", async (c) => {
    const { token, environment } = await parse(c, z.object({
      token: z.string().regex(/^[0-9a-f]{64,200}$/i),
      environment: z.enum(["sandbox", "production"]),
    }));
    await c.env.DB.prepare(
      `insert into device_tokens (token, user_id, environment) values (?, ?, ?)
       on conflict (token) do update set user_id = excluded.user_id, environment = excluded.environment,
         updated_at = unixepoch('subsec') * 1000`,
    ).bind(token, c.get("userId"), environment).run();
    return c.body(null, 204);
  });

  app.delete("/devices/:token", async (c) => {
    await c.env.DB.prepare("delete from device_tokens where token = ? and user_id = ?")
      .bind(c.req.param("token"), c.get("userId")).run();
    return c.body(null, 204);
  });

  // ---- Friends ----
  app.get("/friends", async (c) => {
    const me = c.get("userId");
    const { results } = await c.env.DB.prepare(
      `select f.id as friendship_id, f.state, (f.requester = ?1) as outgoing,
              u.id, u.username, u.first_name, u.last_name
       from friendships f
       join users u on u.id = case when f.requester = ?1 then f.receiver else f.requester end
       where ?1 in (f.requester, f.receiver)
       order by f.state, u.username`,
    ).bind(me).all();
    return c.json(results.map((r) => ({ ...r, outgoing: Boolean(r.outgoing) })));
  });

  app.post("/friends", async (c) => {
    const me = c.get("userId");
    const { username } = await parse(c, z.object({ username: z.string() }));
    const other = await c.env.DB.prepare("select id from users where username = ? and id <> ?")
      .bind(username.toLowerCase(), me).first<{ id: string }>();
    if (!other) throw new HTTPException(404, { message: "User not found" });
    const id = crypto.randomUUID();
    await c.env.DB.batch([
      c.env.DB.prepare("insert into friendships (id, requester, receiver) values (?, ?, ?)").bind(id, me, other.id),
      c.env.DB.prepare("insert into notifications (id, sender_id, receiver_id, type) values (?, ?, ?, 'friend_request')")
        .bind(crypto.randomUUID(), me, other.id),
    ]);
    notify(c, other.id, { title: "Nouvelle demande d'ami", body: `${displayName(await nameOf(c, me))} veut t'ajouter` },
      { type: "friend_request", sender_id: me });
    return c.json({ id, state: "pending" }, 201);
  });

  app.post("/friends/:id/accept", async (c) => {
    const me = c.get("userId");
    const f = await c.env.DB.prepare(
      "update friendships set state = 'accepted' where id = ? and receiver = ? and state = 'pending' returning requester",
    ).bind(c.req.param("id"), me).first<{ requester: string }>();
    if (!f) throw new HTTPException(404, { message: "No pending request" });
    await c.env.DB.prepare("insert into notifications (id, sender_id, receiver_id, type) values (?, ?, ?, 'friend_accepted')")
      .bind(crypto.randomUUID(), me, f.requester).run();
    notify(c, f.requester, { title: "C'est fait !", body: `${displayName(await nameOf(c, me))} a accepté ta demande` },
      { type: "friend_accepted", sender_id: me });
    return c.body(null, 204);
  });

  // Declines a request, cancels one I sent, or removes a friend.
  app.delete("/friends/:id", async (c) => {
    const me = c.get("userId");
    await c.env.DB.prepare("delete from friendships where id = ?1 and ?2 in (requester, receiver)")
      .bind(c.req.param("id"), me).run();
    return c.body(null, 204);
  });

  // ---- "Thinking of you" ----
  app.post("/thoughts", async (c) => {
    const me = c.get("userId");
    const { to, message } = await parse(c, z.object({ to: z.uuid(), message: z.string().trim().max(140).optional() }));
    const n = await c.env.DB.prepare(
      "insert into notifications (id, sender_id, receiver_id, type, body) values (?, ?, ?, 'thought', ?) returning id, sent_at",
    ).bind(crypto.randomUUID(), me, to, message || null).first<{ id: string }>();
    const name = displayName(await nameOf(c, me));
    notify(c, to, { title: name, body: message || `${name} pense à toi 💭` },
      { type: "thought", sender_id: me, notification_id: n!.id });
    return c.json(n, 201);
  });

  app.get("/notifications", async (c) => {
    const { results } = await c.env.DB.prepare(
      `select n.id, n.type, n.body, n.sent_at, n.read_at,
              u.id as sender_id, u.username as sender_username, u.first_name as sender_first_name
       from notifications n join users u on u.id = n.sender_id
       where n.receiver_id = ? order by n.sent_at desc limit 100`,
    ).bind(c.get("userId")).all();
    return c.json(results);
  });

  app.post("/notifications/read", async (c) => {
    await c.env.DB.prepare(
      "update notifications set read_at = unixepoch('subsec') * 1000 where receiver_id = ? and read_at is null",
    ).bind(c.get("userId")).run();
    return c.body(null, 204);
  });

  return app;
}
