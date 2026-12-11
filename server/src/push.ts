import type { ApnsEnvironment, Sender } from "./apns";

/**
 * APNs alert. `title`/`body` are the French text; the `*-loc-key` fields let the receiving iPhone
 * show it in its own language from the app's Localizable strings (the keys are the French text,
 * so an app build without the key still shows French).
 */
export type Alert = {
  title: string;
  body: string;
  "title-loc-key"?: string;
  "title-loc-args"?: string[];
  "loc-key"?: string;
  "loc-args"?: string[];
};

/** Pushes to every device of a user, and forgets tokens Apple says are dead. */
export async function pushToUser(
  db: D1Database,
  send: Sender | null,
  userId: string,
  alert: Alert,
  data: Record<string, unknown>,
) {
  if (!send) return;
  const { results: devices } = await db
    .prepare("select token, environment from device_tokens where user_id = ?")
    .bind(userId)
    .all<{ token: string; environment: ApnsEnvironment }>();
  const payload = { aps: { alert, sound: "default", "thread-id": String(data.sender_id ?? "") }, ...data };
  const results = await Promise.all(devices.map(async (d) => ({ d, r: await send(d.environment, d.token, payload) })));

  const dead = results.filter(({ r }) => !r.ok && (r.status === 410 || r.reason === "BadDeviceToken"));
  if (dead.length) {
    await db.batch(dead.map(({ d }) => db.prepare("delete from device_tokens where token = ?").bind(d.token)));
  }
  const failed = results.filter(({ r }) => !r.ok);
  if (failed.length) console.warn("push failures", JSON.stringify(failed.map(({ d, r }) => ({ env: d.environment, ...r }))));
}
