# Remindful backend (Supabase)

The original Supabase project was paused for more than 400 days and can no longer be restored,
so the schema here is rebuilt from the app's code.

## What's here

- `migrations/20261211000000_initial_schema.sql`: `profiles`, `friends`, `notifications`, `device_tokens`, the `avatar` bucket and RLS.
  - A "thought" can only be sent to an accepted friend (RLS), at most once every 10 minutes per friend (trigger).
  - Sending a friend request also creates a `friend_request` notification.
- `migrations/20261211000100_push_webhook.sql`: on each new notification, calls `send-apns` through `pg_net`.
- `functions/send-apns`: sends the push **directly to Apple (APNs)** with the .p8 key. No Expo, no Firebase.

## Why pushes never worked in release builds

Debug builds get **sandbox** APNs tokens; TestFlight / App Store builds get **production** tokens.
A token sent to the wrong server fails with `BadDeviceToken`. The app now saves its environment
with each token in `device_tokens.environment`, and `send-apns` picks the matching server.

## Setup

```sh
supabase link --project-ref <new-project-ref>
supabase db push

supabase secrets set \
  APNS_KEY_ID=<key id> APNS_TEAM_ID=<team id> APNS_BUNDLE_ID=<bundle id> \
  WEBHOOK_SECRET=<random string> \
  APNS_PRIVATE_KEY="$(cat /path/to/AuthKey_XXXX.p8)"
supabase functions deploy send-apns
```

Then in the SQL editor, store the same values for the trigger:

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
select vault.create_secret('<same WEBHOOK_SECRET>', 'webhook_secret');
```

Never commit the .p8 key.
