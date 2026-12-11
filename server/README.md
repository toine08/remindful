# Remindful API

Small backend for the Remindful iOS app: Sign in with Apple, friends, "thinking of you"
notifications sent straight to Apple Push Notification service (APNs). Runs on any VPS with Docker.

- `src/app.ts`: HTTP routes (Hono)
- `src/apns.ts`: APNs over HTTP/2 with the .p8 key
- `db/*.sql`: schema, applied on startup by `src/migrate.ts`
- `docker-compose.yml`: Postgres + API + Caddy (HTTPS) + daily backups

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

## Deploy on the VPS

Point the domain's DNS A record at the VPS and open ports 80 and 443 first.

```sh
git clone https://github.com/toine08/remindful && cd remindful/server
cp .env.example .env   # fill it in
docker compose up -d --build
curl https://$API_DOMAIN/health
```

## Develop and test locally

```sh
npm install
DATABASE_URL=postgres://... npm test   # needs an empty Postgres database (it is wiped)
```
