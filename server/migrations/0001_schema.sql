-- Remindful schema for Cloudflare D1 (SQLite).
-- Ids are UUID strings, times are Unix milliseconds.

create table users (
  id          text primary key,
  apple_sub   text not null unique,            -- stable user id from Sign in with Apple
  username    text unique,
  first_name  text,
  last_name   text,
  created_at  integer not null default (unixepoch('subsec') * 1000)
);

create table friendships (
  id         text primary key,
  requester  text not null references users (id) on delete cascade,
  receiver   text not null references users (id) on delete cascade,
  state      text not null default 'pending' check (state in ('pending', 'accepted')),
  created_at integer not null default (unixepoch('subsec') * 1000),
  check (requester <> receiver)
);
-- One relationship per pair, whichever direction it was requested in.
create unique index friendships_pair_uniq on friendships (min(requester, receiver), max(requester, receiver));
create index friendships_receiver_idx on friendships (receiver);

create table notifications (
  id          text primary key,
  sender_id   text not null references users (id) on delete cascade,
  receiver_id text not null references users (id) on delete cascade,
  type        text not null default 'thought' check (type in ('thought', 'friend_request', 'friend_accepted')),
  body        text check (body is null or length(body) <= 140),
  sent_at     integer not null default (unixepoch('subsec') * 1000),
  read_at     integer
);
create index notifications_receiver_idx on notifications (receiver_id, sent_at desc);
create index notifications_pair_idx on notifications (sender_id, receiver_id, sent_at desc);

-- A "thought" only goes to an accepted friend, at most once every 10 minutes per friend.
create trigger notifications_thought_rules before insert on notifications
when new.type = 'thought'
begin
  select raise(abort, 'not_friends') where not exists (
    select 1 from friendships
    where state = 'accepted'
      and min(requester, receiver) = min(new.sender_id, new.receiver_id)
      and max(requester, receiver) = max(new.sender_id, new.receiver_id)
  );
  select raise(abort, 'cooldown') where exists (
    select 1 from notifications
    where sender_id = new.sender_id and receiver_id = new.receiver_id and type = 'thought'
      and sent_at > new.sent_at - 10 * 60 * 1000
  );
end;

-- One row per device. environment says which APNs server to use:
-- 'sandbox' for Xcode debug builds, 'production' for TestFlight / App Store builds.
create table device_tokens (
  token       text primary key,
  user_id     text not null references users (id) on delete cascade,
  environment text not null check (environment in ('sandbox', 'production')),
  updated_at  integer not null default (unixepoch('subsec') * 1000)
);
create index device_tokens_user_idx on device_tokens (user_id);
