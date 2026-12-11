import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { Bindings } from "./env";
import { readSession, SESSION_DAYS, signSession, verifyAppleIdentityToken } from "./auth";
import { apnsSender, type Sender } from "./apns";
import { CODE_TTL_MS, mailLang, MAX_ATTEMPTS, MAX_FAILED_PER_DAY, MAX_SENT_PER_DAY, today, codeHash, emailHash, loginMail, mailerFor, newCode, sameHash, type Mailer } from "./emailLogin";
import { pushToUser, type Alert } from "./push";
import { demoAccount, seedDemo } from "./demo";

type AppEnv = { Bindings: Bindings; Variables: { userId: string; sessionId: string } };
type C = Context<AppEnv>;
export type Deps = {
  verifyApple?: (identityToken: string, bundleId: string, rawNonce: string) => Promise<string>;
  sender?: (env: Bindings) => Sender | null;
  mailer?: (env: Bindings) => Mailer | null;
};

type Named = { username: string | null; first_name: string | null };
const displayName = (u: Named | null) => u?.first_name || u?.username || "Quelqu'un";

const parse = async <T>(c: C, schema: z.ZodType<T>): Promise<T> => {
  if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new HTTPException(415, { message: "Expected application/json" });
  }
  // strict(): unknown fields are refused rather than silently ignored.
  const r = schema.safeParse(await c.req.json().catch(() => null));
  if (!r.success) throw new HTTPException(400, { message: "Invalid body" });
  return r.data;
};

// Shared input rules. Everything a client sends is bounded.
const Id = z.uuid();
const Username = z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,24}$/);
const Name = z.string().trim().min(1).max(50);
const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const DeviceToken = z.string().regex(/^[0-9a-f]{64,200}$/i);
const param = (c: C, name: string) => {
  const r = Id.safeParse(c.req.param(name));
  if (!r.success) throw new HTTPException(404, { message: "Not found" });
  return r.data;
};

/** Counts one hit for `key` on a Workers rate limiter; 429 once the limit is reached. No-op if the binding is absent. */
const limit = async (rl: RateLimit | undefined, key: string) => {
  if (rl && !(await rl.limit({ key })).success) throw new HTTPException(429, { message: "rate_limited" });
};

export function createApp(deps: Deps = {}) {
  const verifyApple = deps.verifyApple ?? verifyAppleIdentityToken;
  const makeSender = deps.sender ?? apnsSender;
  const makeMailer = deps.mailer ?? mailerFor;

  /** Sends the push after the response, so the app never waits on Apple. */
  const notify = (c: C, userId: string, alert: Alert, data: Record<string, unknown>) =>
    c.executionCtx.waitUntil(
      pushToUser(c.env.DB, makeSender(c.env), userId, alert, data).catch((e) => console.error("push error", e)),
    );
  const nameOf = (c: C, id: string) =>
    c.env.DB.prepare("select username, first_name from users where id = ?").bind(id).first<Named>();

  const codeSecret = (c: C) => c.env.LOGIN_CODE_SECRET ?? c.env.SESSION_SECRET;

  /** Creates a revocable session row and returns its signed token. */
  const startSession = async (c: C, userId: string) => {
    const sessionId = crypto.randomUUID();
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare("delete from sessions where user_id = ? and expires_at < ?").bind(userId, now),
      c.env.DB.prepare("insert into sessions (id, user_id, expires_at) values (?, ?, ?)")
        .bind(sessionId, userId, now + SESSION_DAYS * 86_400_000),
    ]);
    return signSession(userId, sessionId, c.env.SESSION_SECRET);
  };

  const app = new Hono<AppEnv>();

  // Native-app API: no CORS on purpose, so browsers on other sites can't read responses.
  // Tokens travel in the Authorization header (never cookies), so CSRF doesn't apply.
  app.use("*", secureHeaders({
    contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    strictTransportSecurity: "max-age=63072000; includeSubDomains",
    crossOriginResourcePolicy: "same-origin",
  }));
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store"); // responses are per user and may hold tokens
  });
  app.use("*", bodyLimit({
    maxSize: 8 * 1024,
    onError: (c) => c.json({ error: "Body too large" }, 413),
  }));

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    const msg = String((err as Error).message ?? "");
    if (msg.includes("not_friends")) return c.json({ error: "not_friends" }, 403);
    if (msg.includes("cooldown")) return c.json({ error: "cooldown" }, 429);
    if (msg.includes("UNIQUE constraint failed")) return c.json({ error: "already_exists" }, 409);
    // Log the error type and message only: never request bodies, headers or tokens.
    console.error("unhandled", (err as Error).name, msg.slice(0, 200));
    return c.json({ error: "server_error" }, 500);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // ---- Sign in with Apple ----
  app.post("/auth/apple", async (c) => {
    await limit(c.env.AUTH_LIMITER, `auth:${c.req.header("cf-connecting-ip") ?? "unknown"}`);
    const { identityToken, nonce, firstName, lastName } = await parse(c, z.strictObject({
      identityToken: z.string().min(1).max(4096),
      nonce: z.string().min(16).max(128),
      firstName: Name.optional(),
      lastName: Name.optional(),
    }));
    let sub: string;
    try { sub = await verifyApple(identityToken, c.env.APNS_BUNDLE_ID, nonce); }
    catch { throw new HTTPException(401, { message: "Invalid Apple token" }); }
    // Apple only sends the name on the very first sign-in, so keep the one we already have.
    const user = await c.env.DB.prepare(
      `insert into users (id, apple_sub, first_name, last_name) values (?, ?, ?, ?)
       on conflict (apple_sub) do update set
         first_name = coalesce(users.first_name, excluded.first_name),
         last_name  = coalesce(users.last_name, excluded.last_name)
       returning id, username, first_name, last_name`,
    ).bind(crypto.randomUUID(), sub, firstName ?? null, lastName ?? null).first<{ id: string }>();
    return c.json({ token: await startSession(c, user!.id), user });
  });

  // ---- Sign in with an e-mailed code ----
  // Always 204 whether or not an account exists, so the endpoint can't be used to find out who uses the app.
  app.post("/auth/email/start", async (c) => {
    const ip = c.req.header("cf-connecting-ip") ?? "unknown";
    await limit(c.env.AUTH_LIMITER, `auth:${ip}`);
    const { email } = await parse(c, z.strictObject({ email: Email }));
    const eHash = await emailHash(email);
    await limit(c.env.EMAIL_LIMITER, `email:${eHash}`);
    if (demoAccount(c.env)?.email === email) return c.body(null, 204); // fixed code, nothing to send
    const mailer = makeMailer(c.env);
    if (!mailer) throw new HTTPException(503, { message: "email_unavailable" });

    const now = Date.now();
    const day = today();
    // Daily budget per address, counted in D1 so it holds across IPs and Cloudflare locations.
    const [, , budget] = await c.env.DB.batch<{ sent: number }>([
      c.env.DB.prepare("delete from login_codes where expires_at < ?").bind(now),
      c.env.DB.prepare("delete from login_code_daily where day < ?").bind(day),
      c.env.DB.prepare(
        `insert into login_code_daily (email_hash, day, sent) values (?, ?, 1)
         on conflict (email_hash, day) do update set sent = sent + 1 returning sent`,
      ).bind(eHash, day),
    ]);
    if ((budget.results[0]?.sent ?? 0) > MAX_SENT_PER_DAY) return c.body(null, 204); // silently send nothing

    const code = newCode();
    // A new request replaces any previous code for this address.
    await c.env.DB.prepare(
      `insert into login_codes (email_hash, code_hash, expires_at, attempts) values (?, ?, ?, 0)
       on conflict (email_hash) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
    ).bind(eHash, await codeHash(codeSecret(c), eHash, code), now + CODE_TTL_MS).run();
    try { await mailer(loginMail(email, code, mailLang(c.req.header("accept-language")))); }
    catch (e) {
      console.error("mail send failed", (e as Error).message.slice(0, 100));
      await c.env.DB.prepare("delete from login_codes where email_hash = ?").bind(eHash).run();
      throw new HTTPException(502, { message: "email_failed" });
    }
    return c.body(null, 204);
  });

  app.post("/auth/email/verify", async (c) => {
    await limit(c.env.AUTH_LIMITER, `auth:${c.req.header("cf-connecting-ip") ?? "unknown"}`);
    const { email, code } = await parse(c, z.strictObject({ email: Email, code: z.string().regex(/^\d{6}$/) }));
    const eHash = await emailHash(email);
    await limit(c.env.EMAIL_LIMITER, `verify:${eHash}`);
    const invalid = () => new HTTPException(401, { message: "invalid_code" });
    const day = today();
    const lockedOut = await c.env.DB.prepare("select 1 from login_code_daily where email_hash = ? and day = ? and failed >= ?")
      .bind(eHash, day, MAX_FAILED_PER_DAY).first();
    if (lockedOut) throw invalid();
    const fail = async () => {
      await c.env.DB.prepare(
        `insert into login_code_daily (email_hash, day, failed) values (?, ?, 1)
         on conflict (email_hash, day) do update set failed = failed + 1`,
      ).bind(eHash, day).run();
      return invalid();
    };

    const demo = demoAccount(c.env);
    if (demo?.email === email) {
      if (!sameHash(code, demo.code)) throw await fail();
      const userId = await seedDemo(c.env.DB, email);
      const user = await c.env.DB.prepare("select id, username, first_name, last_name from users where id = ?").bind(userId).first();
      return c.json({ token: await startSession(c, userId), user });
    }

    // Count the attempt first (atomically), then check: a burst of parallel guesses can't exceed the limit.
    const row = await c.env.DB.prepare(
      `update login_codes set attempts = attempts + 1
       where email_hash = ? and expires_at > ? and attempts < ?
       returning code_hash, attempts`,
    ).bind(eHash, Date.now(), MAX_ATTEMPTS).first<{ code_hash: string; attempts: number }>();
    if (!row) {
      await c.env.DB.prepare("delete from login_codes where email_hash = ?").bind(eHash).run();
      throw await fail();
    }
    if (!sameHash(row.code_hash, await codeHash(codeSecret(c), eHash, code))) throw await fail();

    // Single use: only the request that actually deletes the row gets a session.
    const consumed = await c.env.DB.prepare("delete from login_codes where email_hash = ? and code_hash = ? returning 1 as ok")
      .bind(eHash, row.code_hash).first();
    if (!consumed) throw invalid();

    const id = crypto.randomUUID();
    const user = await c.env.DB.prepare(
      `insert into users (id, apple_sub, email) values (?1, 'email:' || ?1, ?2)
       on conflict (email) where email is not null do update set email = excluded.email
       returning id, username, first_name, last_name`,
    ).bind(id, email).first<{ id: string }>();
    return c.json({ token: await startSession(c, user!.id), user });
  });

  // ---- Everything below needs a session ----
  app.use("/*", async (c, next) => {
    const h = c.req.header("authorization");
    if (!h?.startsWith("Bearer ") || h.length > 2048) throw new HTTPException(401, { message: "Missing token" });
    let s: { userId: string; sessionId: string };
    try { s = await readSession(h.slice(7), c.env.SESSION_SECRET); }
    catch { throw new HTTPException(401, { message: "Invalid token" }); }
    // The session must still exist (not signed out, account not deleted) and belong to this user.
    const live = await c.env.DB.prepare("select 1 from sessions where id = ? and user_id = ? and expires_at > ?")
      .bind(s.sessionId, s.userId, Date.now()).first();
    if (!live) throw new HTTPException(401, { message: "Invalid token" });
    c.set("userId", s.userId);
    c.set("sessionId", s.sessionId);
    await limit(c.env.API_LIMITER, `api:${s.userId}`);
    // Actions that notify someone else get a tighter budget, against spam.
    if (c.req.method === "POST" && (c.req.path === "/friends" || c.req.path === "/thoughts")) {
      await limit(c.env.WRITE_LIMITER, `write:${s.userId}`);
    }
    await next();
  });

  // Signs this device out: revokes its session and, if given, stops pushes to its token.
  app.post("/auth/logout", async (c) => {
    const { deviceToken } = await parse(c, z.strictObject({ deviceToken: DeviceToken.optional() }));
    const stmts = [c.env.DB.prepare("delete from sessions where id = ?").bind(c.get("sessionId"))];
    if (deviceToken) {
      stmts.push(c.env.DB.prepare("delete from device_tokens where token = ? and user_id = ?").bind(deviceToken, c.get("userId")));
    }
    await c.env.DB.batch(stmts);
    return c.body(null, 204);
  });

  app.get("/me", async (c) => {
    const me = await c.env.DB.prepare("select id, username, first_name, last_name from users where id = ?")
      .bind(c.get("userId")).first();
    if (!me) throw new HTTPException(401, { message: "Unknown user" });
    return c.json(me);
  });

  app.patch("/me", async (c) => {
    const body = await parse(c, z.strictObject({
      username: Username.optional(),
      firstName: Name.nullable().optional(),
      lastName: Name.nullable().optional(),
    }));
    // Column names come from this fixed list only; values are always bound parameters.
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
    const { token, environment } = await parse(c, z.strictObject({
      token: DeviceToken.transform((t) => t.toLowerCase()),
      environment: z.enum(["sandbox", "production"]),
    }));
    await c.env.DB.prepare(
      `insert into device_tokens (token, user_id, environment) values (?, ?, ?)
       on conflict (token) do update set user_id = excluded.user_id, environment = excluded.environment,
         updated_at = unixepoch('subsec') * 1000`,
    ).bind(token, c.get("userId"), environment).run();
    return c.body(null, 204);
  });

  // The token goes in the body, not the URL, so it never lands in request logs.
  app.delete("/devices", async (c) => {
    const { token } = await parse(c, z.strictObject({ token: DeviceToken.transform((t) => t.toLowerCase()) }));
    await c.env.DB.prepare("delete from device_tokens where token = ? and user_id = ?").bind(token, c.get("userId")).run();
    return c.body(null, 204);
  });

  // ---- Friends ----
  app.get("/friends", async (c) => {
    const me = c.get("userId");
    const { results } = await c.env.DB.prepare(
      `select f.id as friendship_id, f.state, (f.requester = ?1) as outgoing,
              case when f.requester = ?1 then f.requester_favorite else f.receiver_favorite end as favorite,
              case when f.requester = ?1 then f.requester_nickname else f.receiver_nickname end as nickname,
              u.id, u.username, u.first_name, u.last_name
       from friendships f
       join users u on u.id = case when f.requester = ?1 then f.receiver else f.requester end
       where ?1 in (f.requester, f.receiver)
       order by f.state, u.username`,
    ).bind(me).all();
    return c.json(results.map((r) => ({ ...r, outgoing: Boolean(r.outgoing), favorite: Boolean(r.favorite) })));
  });

  app.post("/friends", async (c) => {
    const me = c.get("userId");
    const { username } = await parse(c, z.strictObject({ username: Username }));
    const other = await c.env.DB.prepare("select id from users where username = ? and id <> ?")
      .bind(username, me).first<{ id: string }>();
    if (!other) throw new HTTPException(404, { message: "User not found" });
    const id = crypto.randomUUID();
    await c.env.DB.batch([
      c.env.DB.prepare("insert into friendships (id, requester, receiver) values (?, ?, ?)").bind(id, me, other.id),
      c.env.DB.prepare("insert into notifications (id, sender_id, receiver_id, type) values (?, ?, ?, 'friend_request')")
        .bind(crypto.randomUUID(), me, other.id),
    ]);
    const requester = displayName(await nameOf(c, me));
    notify(c, other.id, {
      title: "Nouvelle demande d'ami", body: `${requester} veut t'ajouter`,
      "title-loc-key": "Nouvelle demande d'ami", "loc-key": "%@ veut t'ajouter", "loc-args": [requester],
    },
      { type: "friend_request", sender_id: me });
    return c.json({ id, state: "pending" }, 201);
  });

  app.post("/friends/:id/accept", async (c) => {
    const me = c.get("userId");
    const f = await c.env.DB.prepare(
      "update friendships set state = 'accepted' where id = ? and receiver = ? and state = 'pending' returning requester",
    ).bind(param(c, "id"), me).first<{ requester: string }>();
    if (!f) throw new HTTPException(404, { message: "No pending request" });
    await c.env.DB.prepare("insert into notifications (id, sender_id, receiver_id, type) values (?, ?, ?, 'friend_accepted')")
      .bind(crypto.randomUUID(), me, f.requester).run();
    const accepter = displayName(await nameOf(c, me));
    notify(c, f.requester, {
      title: "C'est fait !", body: `${accepter} a accepté ta demande`,
      "title-loc-key": "C'est fait !", "loc-key": "%@ a accepté ta demande", "loc-args": [accepter],
    },
      { type: "friend_accepted", sender_id: me });
    return c.body(null, 204);
  });

  // Marks an accepted friend as a favourite (or not), for my side only.
  app.put("/friends/:id/favorite", async (c) => {
    const me = c.get("userId");
    const { favorite } = await parse(c, z.strictObject({ favorite: z.boolean() }));
    const v = favorite ? 1 : 0;
    const f = await c.env.DB.prepare(
      `update friendships set
         requester_favorite = case when requester = ?2 then ?3 else requester_favorite end,
         receiver_favorite  = case when receiver  = ?2 then ?3 else receiver_favorite end
       where id = ?1 and state = 'accepted' and ?2 in (requester, receiver) returning id`,
    ).bind(param(c, "id"), me, v).first();
    if (!f) throw new HTTPException(404, { message: "Not found" });
    return c.body(null, 204);
  });

  // Gives a friend a personal nickname, seen only by me (null or "" clears it).
  app.put("/friends/:id/nickname", async (c) => {
    const me = c.get("userId");
    const { nickname } = await parse(c, z.strictObject({
      // No control characters: it shows up on my lock screen in pushes.
      nickname: z.string().trim().max(40).regex(/^[^\p{Cc}]*$/u).nullable(),
    }));
    const v = nickname || null;
    const f = await c.env.DB.prepare(
      `update friendships set
         requester_nickname = case when requester = ?2 then ?3 else requester_nickname end,
         receiver_nickname  = case when receiver  = ?2 then ?3 else receiver_nickname end
       where id = ?1 and state = 'accepted' and ?2 in (requester, receiver) returning id`,
    ).bind(param(c, "id"), me, v).first();
    if (!f) throw new HTTPException(404, { message: "Not found" });
    return c.body(null, 204);
  });

  // Declines a request, cancels one I sent, or removes a friend.
  app.delete("/friends/:id", async (c) => {
    const me = c.get("userId");
    await c.env.DB.prepare("delete from friendships where id = ?1 and ?2 in (requester, receiver)")
      .bind(param(c, "id"), me).run();
    return c.body(null, 204);
  });

  // ---- "Thinking of you" ----
  app.post("/thoughts", async (c) => {
    const me = c.get("userId");
    const { to, message } = await parse(c, z.strictObject({
      to: Id,
      // No control characters: the text ends up on someone else's lock screen.
      message: z.string().trim().max(140).regex(/^[^\p{Cc}]*$/u).optional(),
    }));
    const n = await c.env.DB.prepare(
      "insert into notifications (id, sender_id, receiver_id, type, body) values (?, ?, ?, 'thought', ?) returning id, sent_at",
    ).bind(crypto.randomUUID(), me, to, message || null).first<{ id: string }>();
    // The receiver sees me under the nickname they gave me, if any.
    const nick = await c.env.DB.prepare(
      `select case when requester = ?2 then requester_nickname else receiver_nickname end as nickname
       from friendships where state = 'accepted' and ((requester = ?1 and receiver = ?2) or (requester = ?2 and receiver = ?1))`,
    ).bind(me, to).first<{ nickname: string | null }>();
    const name = nick?.nickname || displayName(await nameOf(c, me));
    // A written message is shown as is; the default text follows the receiver's language.
    notify(c, to, message ? { title: name, body: message }
      : { title: name, body: `${name} pense à toi 💭`, "loc-key": "%@ pense à toi 💭", "loc-args": [name] },
      { type: "thought", sender_id: me, notification_id: n!.id });
    return c.json(n, 201);
  });

  app.get("/notifications", async (c) => {
    const { results } = await c.env.DB.prepare(
      `select n.id, n.type, n.body, n.sent_at, n.read_at,
              u.id as sender_id, u.username as sender_username, u.first_name as sender_first_name,
              case when f.requester = n.receiver_id then f.requester_nickname else f.receiver_nickname end as sender_nickname
       from notifications n join users u on u.id = n.sender_id
       left join friendships f on (f.requester = n.receiver_id and f.receiver = n.sender_id)
                               or (f.requester = n.sender_id and f.receiver = n.receiver_id)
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
