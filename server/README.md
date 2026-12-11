# Remindful API (Cloudflare Workers + D1)

Backend for the Remindful iOS app: Sign in with Apple, friends, "thinking of you"
notifications sent straight to Apple Push Notification service (APNs). Free at this
app's size on Cloudflare's free plan, with no server to maintain.

- `src/app.ts`: HTTP routes (Hono)
- `src/apns.ts`: APNs with the .p8 key, through the Workers `fetch`
- `migrations/`: D1 (SQLite) schema. The database enforces "friends only" and the 10-minute cooldown.

## Routes

All routes except `/health`, `/auth/apple` and `/auth/email/*` need `Authorization: Bearer <token>`.

| Method | Path | What it does |
|---|---|---|
| POST | `/auth/apple` | `{ identityToken, nonce, firstName?, lastName? }` from Sign in with Apple → `{ token, user }` |
| POST | `/auth/email/start` | `{ email }` e-mails a 6-digit code (always 204, so it doesn't reveal who has an account) |
| POST | `/auth/email/verify` | `{ email, code }` → `{ token, user }`. Code valid 10 min, single use, 5 guesses |
| POST | `/auth/logout` | `{ deviceToken? }` revoke this session (and stop pushes to that device) |
| GET / PATCH / DELETE | `/me` | Read, update (`username`, `firstName`, `lastName`) or delete the account |
| PUT | `/devices` | `{ token, environment: "sandbox" \| "production" }` register this device for pushes |
| DELETE | `/devices` | `{ token }` unregister a device |
| GET | `/friends` | Friends and pending requests (`outgoing` tells which side you are) |
| POST | `/friends` | `{ username }` send a request |
| POST | `/friends/:id/accept` | Accept a request you received |
| DELETE | `/friends/:id` | Decline, cancel or unfriend |
| POST | `/thoughts` | `{ to, message? }` "je pense à toi". 403 if not friends, 429 within 10 min |
| GET | `/notifications` | Last 100 received |
| POST | `/notifications/read` | Mark all as read |

## Security

- **Sign in with Apple**: the identity token is checked against Apple's public keys (JWKS, RS256 only),
  with `iss = https://appleid.apple.com`, `aud = APNS_BUNDLE_ID`, `exp`, an `iat` under 10 minutes old,
  and the **nonce**: the app puts `sha256(nonce)` in the Apple request and sends the raw `nonce` to the API.
- **Sessions**: HS256 token (90 days) with `iss`, `aud` and a session id. Each session is a row in
  `sessions`, checked on every request, so sign-out and account deletion revoke it immediately.
  `SESSION_SECRET` must be at least 32 characters, or every request is refused.
- **Authorization**: every query is scoped to the signed-in user; the database itself enforces
  "thoughts only to accepted friends" and the 10-minute cooldown.
- **Input**: strict schemas (unknown fields refused), bounded lengths, ids checked as UUIDs, JSON only, 8 KB max body.
  All SQL uses bound parameters.
- **Rate limits** (Workers Rate Limiting, per Cloudflare location): sign-in 10/min per IP,
  120 requests/min per user, 20 friend requests + thoughts/min per user. Over the limit: `429 rate_limited`.
- **Headers**: HSTS, `nosniff`, `Cache-Control: no-store`, restrictive CSP. No CORS: only the app calls this API.
- **Logs**: no tokens, bodies or headers; device tokens never go in URLs.
- **Secrets**: only as Worker secrets (`wrangler secret put`), never in the repo. `preview_urls` is off.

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

## Sign in by e-mail code

Set `EMAIL_FROM` in `wrangler.jsonc` (for example `Remindful <login@yourdomain>`) and one provider:

- **Resend** (free up to 3,000 e-mails a month): verify the domain in Resend, then `npx wrangler secret put RESEND_API_KEY`.
- **Cloudflare Email Service**: onboard the domain, add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`.
  Sending to any address needs the Workers Paid plan; the free plan only reaches your verified addresses.

Without either, `/auth/email/start` answers 503 and Sign in with Apple keeps working.
Codes are stored only as HMAC hashes (key: `LOGIN_CODE_SECRET`, set it with `wrangler secret put`), addresses only as SHA-256.
Each address gets at most 10 codes and 20 wrong guesses per day.

## App Review demo account

Apple's reviewers can't read a mailbox, so one address can sign in with a fixed code instead (no e-mail is sent):

```bash
npx wrangler secret put DEMO_EMAIL   # e.g. review@yourdomain
npx wrangler secret put DEMO_CODE    # 6 random digits, e.g. output of: printf '%06d\n' $((RANDOM*RANDOM % 1000000))
```

Signing in with it creates (or recreates) the account `@app.review`, already friends with `@demo.friend`
("Demo Friend"), who has just thought of it. Wrong codes count toward the same 20-a-day lockout as any address.
Give the address and code to Apple in App Store Connect (Sign-in information), and delete both secrets to turn it off.
