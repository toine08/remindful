# Remindful API (Cloudflare Workers + D1)

Backend for the Remindful iOS app: Sign in with Apple, friends, "thinking of you"
notifications sent straight to Apple Push Notification service (APNs). Free at this
app's size on Cloudflare's free plan, with no server to maintain.

- `src/app.ts`: HTTP routes (Hono)
- `src/apns.ts`: APNs with the .p8 key, through the Workers `fetch`
- `migrations/`: D1 (SQLite) schema. The database enforces "friends only" and the 10-minute cooldown.

## Routes

All routes except `/health` and `/auth/apple` need `Authorization: Bearer <token>`.

| Method | Path | What it does |
|---|---|---|
| POST | `/auth/apple` | `{ identityToken, firstName?, lastName? }` from Sign in with Apple → `{ token, user }` |
| GET / PATCH / DELETE | `/me` | Read, update (`username`, `firstName`, `lastName`) or delete the account |
| PUT | `/devices` | `{ token, environment: "sandbox" \| "production" }` register this device for pushes |
| DELETE | `/devices/:token` | Unregister on sign-out |
| GET | `/friends` | Friends and pending requests (`outgoing` tells which side you are) |
| POST | `/friends` | `{ username }` send a request |
| POST | `/friends/:id/accept` | Accept a request you received |
| DELETE | `/friends/:id` | Decline, cancel or unfriend |
| POST | `/thoughts` | `{ to, message? }` "je pense à toi". 403 if not friends, 429 within 10 min |
| GET | `/notifications` | Last 100 received |
| POST | `/notifications/read` | Mark all as read |

## Why pushes never worked in release builds before

Xcode debug builds get **sandbox** APNs tokens; TestFlight and App Store builds get
**production** tokens. Sending to the wrong Apple server fails with `BadDeviceToken`.
The app sends its environment with each token, and the API uses the matching server.

## Deploy

```sh
npm install
npx wrangler login
npx wrangler d1 create remindful          # copy the database_id into wrangler.jsonc
# set APNS_BUNDLE_ID in wrangler.jsonc to the app's bundle id
npx wrangler secret put SESSION_SECRET    # e.g. output of: openssl rand -hex 32
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_PRIVATE_KEY < AuthKey_XXXX.p8
npm run deploy                            # applies migrations, then deploys
```

## Develop and test

```sh
cp .dev.vars.example .dev.vars && npm run dev   # local Worker + local D1
npm test                                        # integration test on a local D1, fake Apple + fake APNs
```
