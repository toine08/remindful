-- Remindful schema, rebuilt from the app's code (the original project can no longer be restored).
-- Tables: profiles, friends, notifications, device_tokens + avatar bucket.

-- ---------- profiles ----------
create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  username    text unique not null check (username ~ '^[a-z0-9_.]{3,24}$'),
  first_name  text,
  last_name   text,
  created_at  timestamptz not null default now()
);

alter table public.profiles enable row level security;

-- Any signed-in user can look people up (needed to add friends by username).
create policy "profiles readable by signed-in users" on public.profiles
  for select to authenticated using (true);
create policy "users update own profile" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
create policy "users insert own profile" on public.profiles
  for insert to authenticated with check (id = auth.uid());

-- ---------- friends ----------
create type public.friend_state as enum ('pending', 'accepted', 'declined');

create table public.friends (
  friend_request_id uuid primary key default gen_random_uuid(),
  requester  uuid not null references public.profiles (id) on delete cascade,
  receiver   uuid not null references public.profiles (id) on delete cascade,
  state      public.friend_state not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (requester <> receiver)
);
-- One relationship per pair, whichever direction it was requested in.
create unique index friends_pair_uniq on public.friends
  (least(requester, receiver), greatest(requester, receiver));

alter table public.friends enable row level security;

create policy "see own friendships" on public.friends
  for select to authenticated using (auth.uid() in (requester, receiver));
create policy "send friend requests" on public.friends
  for insert to authenticated with check (requester = auth.uid() and state = 'pending');
create policy "receiver answers request" on public.friends
  for update to authenticated using (receiver = auth.uid()) with check (receiver = auth.uid());
create policy "either side removes friendship" on public.friends
  for delete to authenticated using (auth.uid() in (requester, receiver));

create function public.are_friends(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from friends
    where state = 'accepted'
      and least(requester, receiver) = least(a, b)
      and greatest(requester, receiver) = greatest(a, b)
  );
$$;

-- ---------- notifications ----------
create type public.notification_type as enum ('thought', 'friend_request');

create table public.notifications (
  id          uuid primary key default gen_random_uuid(),
  sender_id   uuid not null references public.profiles (id) on delete cascade,
  receiver_id uuid not null references public.profiles (id) on delete cascade,
  body        text check (char_length(body) <= 140),
  type        public.notification_type not null default 'thought',
  sent_at     timestamptz not null default now(),
  read_at     timestamptz
);
create index notifications_receiver_idx on public.notifications (receiver_id, sent_at desc);
create index notifications_pair_idx on public.notifications (sender_id, receiver_id, sent_at desc);

alter table public.notifications enable row level security;

create policy "see notifications I sent or received" on public.notifications
  for select to authenticated using (auth.uid() in (sender_id, receiver_id));
-- A "thought" can only go to an accepted friend. The cooldown is enforced by the trigger below.
create policy "send thoughts to friends" on public.notifications
  for insert to authenticated
  with check (sender_id = auth.uid() and type = 'thought' and public.are_friends(sender_id, receiver_id));
create policy "receiver marks as read" on public.notifications
  for update to authenticated using (receiver_id = auth.uid()) with check (receiver_id = auth.uid());

-- Cooldown: one "thought" per friend every 10 minutes.
create function public.enforce_thought_cooldown() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.type = 'thought' and exists (
    select 1 from notifications
    where sender_id = new.sender_id and receiver_id = new.receiver_id
      and type = 'thought' and sent_at > now() - interval '10 minutes'
  ) then
    raise exception 'cooldown' using errcode = 'P0001', hint = 'Wait before sending again';
  end if;
  return new;
end $$;
create trigger notifications_cooldown before insert on public.notifications
  for each row execute function public.enforce_thought_cooldown();

-- A friend request also creates a "friend_request" notification so the receiver gets a push.
create function public.notify_friend_request() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into notifications (sender_id, receiver_id, type) values (new.requester, new.receiver, 'friend_request');
  return new;
end $$;
create trigger friends_notify after insert on public.friends
  for each row execute function public.notify_friend_request();

-- ---------- device_tokens ----------
-- One row per device. environment tells the edge function which APNs server to use:
-- 'sandbox' for Xcode debug builds, 'production' for TestFlight / App Store builds.
create table public.device_tokens (
  token       text primary key,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  environment text not null check (environment in ('sandbox', 'production')),
  updated_at  timestamptz not null default now()
);
create index device_tokens_user_idx on public.device_tokens (user_id);

alter table public.device_tokens enable row level security;
create policy "manage own device tokens" on public.device_tokens
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------- avatar storage ----------
insert into storage.buckets (id, name, public) values ('avatar', 'avatar', true)
  on conflict (id) do nothing;
create policy "upload own avatar" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatar' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "replace own avatar" on storage.objects
  for update to authenticated
  using (bucket_id = 'avatar' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "delete own avatar" on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatar' and (storage.foldername(name))[1] = auth.uid()::text);
