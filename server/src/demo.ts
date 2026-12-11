/**
 * App Review demo account. Apple's reviewers can't read a mailbox, so one configured address signs in with a
 * fixed code instead of an e-mailed one. Off unless both DEMO_EMAIL and DEMO_CODE (6 digits) are set as Worker
 * secrets. The code still goes through the per-address daily failure limit, so it can't be brute-forced.
 */
import type { Bindings } from "./env";

export type Demo = { email: string; code: string };

export function demoAccount(env: Bindings): Demo | null {
  const email = env.DEMO_EMAIL?.trim().toLowerCase();
  const code = env.DEMO_CODE?.trim();
  if (!email || !code || !/^\d{6}$/.test(code)) return null;
  return { email, code };
}

const FRIEND_SUB = "demo:friend";

/**
 * Makes sure the demo account exists with a username and an accepted friend ("Demo Friend") who has just
 * thought of it, so a reviewer lands on a working home screen. Recreates whatever a previous review deleted.
 */
export async function seedDemo(db: D1Database, email: string): Promise<string> {
  await db.batch([
    db.prepare(`insert or ignore into users (id, apple_sub, username, first_name) values (?, ?, 'demo.friend', 'Demo Friend')`)
      .bind(crypto.randomUUID(), FRIEND_SUB),
    db.prepare(`insert or ignore into users (id, apple_sub, email, username, first_name) values (?1, 'email:' || ?1, ?2, 'app.review', 'Reviewer')`)
      .bind(crypto.randomUUID(), email),
  ]);
  let me = await db.prepare("select id from users where email = ?").bind(email).first<{ id: string }>();
  if (!me) {
    // The username was taken by someone else: create the account without one (the app then asks for it).
    const id = crypto.randomUUID();
    await db.prepare(`insert into users (id, apple_sub, email) values (?1, 'email:' || ?1, ?2)`).bind(id, email).run();
    me = { id };
  }
  const friend = await db.prepare("select id from users where apple_sub = ?").bind(FRIEND_SUB).first<{ id: string }>();
  if (!friend) return me.id;

  const pair = "min(requester, receiver) = min(?1, ?2) and max(requester, receiver) = max(?1, ?2)";
  await db.batch([
    db.prepare("insert or ignore into friendships (id, requester, receiver, state) values (?, ?, ?, 'accepted')")
      .bind(crypto.randomUUID(), friend.id, me.id),
    db.prepare(`update friendships set state = 'accepted' where ${pair}`).bind(friend.id, me.id),
  ]);
  // A recent thought from the friend, unless there is one in the last day (also keeps clear of the 10-min cooldown).
  await db.prepare(
    `insert into notifications (id, sender_id, receiver_id, type)
     select ?1, ?2, ?3, 'thought' where not exists (
       select 1 from notifications where sender_id = ?2 and receiver_id = ?3 and type = 'thought' and sent_at > ?4)`,
  ).bind(crypto.randomUUID(), friend.id, me.id, Date.now() - 86_400_000).run();
  return me.id;
}
