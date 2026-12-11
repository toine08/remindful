import { sql } from "./db.js";
import { apnsEnabled, sendPush, type ApnsEnvironment, type ApnsResult } from "./apns.js";

export type Sender = (env: ApnsEnvironment, token: string, payload: Record<string, unknown>) => Promise<ApnsResult>;

/** Pushes to every device of a user, and forgets tokens Apple says are dead. */
export async function pushToUser(
  userId: string,
  alert: { title: string; body: string },
  data: Record<string, unknown>,
  send: Sender = sendPush,
) {
  if (send === sendPush && !apnsEnabled()) return { sent: 0, failed: 0 };
  const devices = await sql<{ token: string; environment: ApnsEnvironment }[]>`
    select token, environment from device_tokens where user_id = ${userId}`;
  const payload = { aps: { alert, sound: "default", "thread-id": String(data.sender_id ?? "") }, ...data };
  const results = await Promise.all(devices.map(async (d) => ({ d, r: await send(d.environment, d.token, payload) })));

  const dead = results
    .filter(({ r }) => !r.ok && (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered"))
    .map(({ d }) => d.token);
  if (dead.length) await sql`delete from device_tokens where token in ${sql(dead)}`;

  const failed = results.filter(({ r }) => !r.ok);
  if (failed.length) console.warn("push failures", failed.map(({ d, r }) => ({ env: d.environment, ...r })));
  return { sent: results.length - failed.length, failed: failed.length };
}
