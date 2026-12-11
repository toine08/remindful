-- Remindful schema for a plain PostgreSQL (16+) database.
-- Access rules live in the API; the database enforces the invariants (friendship, cooldown).

create extension if not exists pgcrypto;

create table users (
  id          uuid primary key default gen_random_uuid(),
  apple_sub   text unique not null,           -- stable user id from Sign in with Apple
  username    text unique check (username ~ '^[a-z0-9_.]{3,24}$'),
  first_name  text,
  last_name   text,
  created_at  timestamptz not null default now()
);

create type friend_state as enum ('pending', 'accepted');

create table friendships (
  id         uuid primary key default gen_random_uuid(),
  requester  uuid not null references users (id) on delete cascade,
  receiver   uuid not null references users (id) on delete cascade,
  state      friend_state not null default 'pending',
  created_at timestamptz not null default now(),
  check (requester <> receiver)
);
-- One relationship per pair, whichever direction it was requested in.
create unique index friendships_pair_uniq on friendships
  (least(requester, receiver), greatest(requester, receiver));

create function are_friends(a uuid, b uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from friendships
    where state = 'accepted'
      and least(requester, receiver) = least(a, b)
      and greatest(requester, receiver) = greatest(a, b)
  );
$$;

create type notification_type as enum ('thought', 'friend_request', 'friend_accepted');

create table notifications (
  id          uuid primary key default gen_random_uuid(),
  sender_id   uuid not null references users (id) on delete cascade,
  receiver_id uuid not null references users (id) on delete cascade,
  type        notification_type not null default 'thought',
  body        text check (char_length(body) <= 140),
  sent_at     timestamptz not null default now(),
  read_at     timestamptz
);
create index notifications_receiver_idx on notifications (receiver_id, sent_at desc);
create index notifications_pair_idx on notifications (sender_id, receiver_id, sent_at desc);

-- A "thought" only goes to an accepted friend, at most once every 10 minutes per friend.
create function check_thought() returns trigger language plpgsql as $$
begin
  if new.type = 'thought' then
    if not are_friends(new.sender_id, new.receiver_id) then
      raise exception 'not_friends' using errcode = 'P0001';
    end if;
    perform pg_advisory_xact_lock(hashtext(new.sender_id::text || new.receiver_id::text));
    if exists (
      select 1 from notifications
      where sender_id = new.sender_id and receiver_id = new.receiver_id
        and type = 'thought' and sent_at > now() - interval '10 minutes'
    ) then
      raise exception 'cooldown' using errcode = 'P0002';
    end if;
  end if;
  return new;
end $$;
create trigger notifications_check before insert on notifications
  for each row execute function check_thought();

-- One row per device. environment says which APNs server to use:
-- 'sandbox' for Xcode debug builds, 'production' for TestFlight / App Store builds.
create table device_tokens (
  token       text primary key,
  user_id     uuid not null references users (id) on delete cascade,
  environment text not null check (environment in ('sandbox', 'production')),
  updated_at  timestamptz not null default now()
);
create index device_tokens_user_idx on device_tokens (user_id);
