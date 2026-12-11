import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { sql } from "./db.js";
import { createSession, readSession, verifyAppleIdentityToken } from "./auth.js";
import { pushToUser, type Sender } from "./push.js";

type Env = { Variables: { userId: string } };
type Deps = { verifyApple?: (t: string) => Promise<string>; send?: Sender };

const parse = async <T>(c: Context, schema: z.ZodType<T>): Promise<T> => {
  const r = schema.safeParse(await c.req.json().catch(() => null));
  if (!r.success) throw new HTTPException(400, { message: "Invalid body" });
  return r.data;
};

type Named = { username: string | null; first_name: string | null };
const displayName = (u: Named | undefined) => u?.first_name || u?.username || "Quelqu'un";

export function createApp(deps: Deps = {}) {
  const verifyApple = deps.verifyApple ?? verifyAppleIdentityToken;
  const notify = (userId: string, alert: { title: string; body: string }, data: Record<string, unknown>) =>
    pushToUser(userId, alert, data, deps.send).catch((e) => console.error("push error", e));

  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    const code = (err as { code?: string }).code;
    if (code === "P0001") return c.json({ error: "not_friends" }, 403);
    if (code === "P0002") return c.json({ error: "cooldown" }, 429);
    if (code === "23505") return c.json({ error: "already_exists" }, 409);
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
    try { sub = await verifyApple(identityToken); } catch { throw new HTTPException(401, { message: "Invalid Apple token" }); }
    // Apple only sends the name on the very first sign-in, so keep it if we already have one.
    const [user] = await sql`
      insert into users (apple_sub, first_name, last_name) values (${sub}, ${firstName ?? null}, ${lastName ?? null})
      on conflict (apple_sub) do update set
        first_name = coalesce(users.first_name, excluded.first_name),
        last_name  = coalesce(users.last_name, excluded.last_name)
      returning id, username, first_name, last_name`;
    return c.json({ token: await createSession(user.id), user });
  });

  // ---- Everything below needs a session ----
  app.use("/*", async (c, next) => {
    const h = c.req.header("authorization");
    if (!h?.startsWith("Bearer ")) throw new HTTPException(401, { message: "Missing token" });
    try { c.set("userId", await readSession(h.slice(7))); } catch { throw new HTTPException(401, { message: "Invalid token" }); }
    await next();
  });

  app.get("/me", async (c) => {
    const [me] = await sql`select id, username, first_name, last_name from users where id = ${c.get("userId")}`;
    if (!me) throw new HTTPException(401, { message: "Unknown user" });
    return c.json(me);
  });

  app.patch("/me", async (c) => {
    const body = await parse(c, z.object({
      username: z.string().regex(/^[a-z0-9_.]{3,24}$/).optional(),
      firstName: z.string().max(50).nullable().optional(),
      lastName: z.string().max(50).nullable().optional(),
    }));
    const patch: Record<string, string | null> = {};
    if (body.username !== undefined) patch.username = body.username;
    if (body.firstName !== undefined) patch.first_name = body.firstName;
    if (body.lastName !== undefined) patch.last_name = body.lastName;
    if (!Object.keys(patch).length) throw new HTTPException(400, { message: "Nothing to update" });
    const [me] = await sql`update users set ${sql(patch)} where id = ${c.get("userId")}
      returning id, username, first_name, last_name`;
    return c.json(me);
  });

  app.delete("/me", async (c) => {
    await sql`delete from users where id = ${c.get("userId")}`; // required by App Store rules
    return c.body(null, 204);
  });

  // ---- Devices (APNs tokens) ----
  app.put("/devices", async (c) => {
    const { token, environment } = await parse(c, z.object({
      token: z.string().regex(/^[0-9a-f]{64,200}$/i),
      environment: z.enum(["sandbox", "production"]),
    }));
    await sql`insert into device_tokens (token, user_id, environment) values (${token}, ${c.get("userId")}, ${environment})
      on conflict (token) do update set user_id = excluded.user_id, environment = excluded.environment, updated_at = now()`;
    return c.body(null, 204);
  });

  app.delete("/devices/:token", async (c) => {
    await sql`delete from device_tokens where token = ${c.req.param("token")} and user_id = ${c.get("userId")}`;
    return c.body(null, 204);
  });

  // ---- Friends ----
  app.get("/friends", async (c) => {
    const me = c.get("userId");
    const rows = await sql`
      select f.id as friendship_id, f.state, (f.requester = ${me}) as outgoing,
             u.id, u.username, u.first_name, u.last_name
      from friendships f
      join users u on u.id = case when f.requester = ${me} then f.receiver else f.requester end
      where ${me} in (f.requester, f.receiver)
      order by f.state, u.username`;
    return c.json(rows);
  });

  app.post("/friends", async (c) => {
    const me = c.get("userId");
    const { username } = await parse(c, z.object({ username: z.string() }));
    const [other] = await sql`select id from users where username = ${username.toLowerCase()} and id <> ${me}`;
    if (!other) throw new HTTPException(404, { message: "User not found" });
    const [f] = await sql`insert into friendships (requester, receiver) values (${me}, ${other.id}) returning id, state`;
    const [sender] = await sql<Named[]>`select username, first_name from users where id = ${me}`;
    await sql`insert into notifications (sender_id, receiver_id, type) values (${me}, ${other.id}, 'friend_request')`;
    notify(other.id, { title: "Nouvelle demande d'ami", body: `${displayName(sender)} veut t'ajouter` },
      { type: "friend_request", sender_id: me });
    return c.json(f, 201);
  });

  app.post("/friends/:id/accept", async (c) => {
    const me = c.get("userId");
    const [f] = await sql`update friendships set state = 'accepted'
      where id = ${c.req.param("id")} and receiver = ${me} and state = 'pending' returning requester`;
    if (!f) throw new HTTPException(404, { message: "No pending request" });
    const [u] = await sql<Named[]>`select username, first_name from users where id = ${me}`;
    await sql`insert into notifications (sender_id, receiver_id, type) values (${me}, ${f.requester}, 'friend_accepted')`;
    notify(f.requester, { title: "C'est fait !", body: `${displayName(u)} a accepté ta demande` },
      { type: "friend_accepted", sender_id: me });
    return c.body(null, 204);
  });

  // Declines a request, cancels one I sent, or removes a friend.
  app.delete("/friends/:id", async (c) => {
    const me = c.get("userId");
    await sql`delete from friendships where id = ${c.req.param("id")} and ${me} in (requester, receiver)`;
    return c.body(null, 204);
  });

  // ---- "Thinking of you" ----
  app.post("/thoughts", async (c) => {
    const me = c.get("userId");
    const { to, message } = await parse(c, z.object({ to: z.uuid(), message: z.string().trim().max(140).optional() }));
    const [n] = await sql`insert into notifications (sender_id, receiver_id, type, body)
      values (${me}, ${to}, 'thought', ${message || null}) returning id, sent_at`;
    const [u] = await sql<Named[]>`select username, first_name from users where id = ${me}`;
    const name = displayName(u);
    notify(to, { title: name, body: message || `${name} pense à toi 💭` },
      { type: "thought", sender_id: me, notification_id: n.id });
    return c.json(n, 201);
  });

  app.get("/notifications", async (c) => {
    const rows = await sql`
      select n.id, n.type, n.body, n.sent_at, n.read_at,
             u.id as sender_id, u.username as sender_username, u.first_name as sender_first_name
      from notifications n join users u on u.id = n.sender_id
      where n.receiver_id = ${c.get("userId")}
      order by n.sent_at desc limit 100`;
    return c.json(rows);
  });

  app.post("/notifications/read", async (c) => {
    await sql`update notifications set read_at = now() where receiver_id = ${c.get("userId")} and read_at is null`;
    return c.body(null, 204);
  });

  return app;
}
