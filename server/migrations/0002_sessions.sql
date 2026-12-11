-- Server-side sessions, so a token can be revoked (sign-out, account deletion).
create table sessions (
  id          text primary key,
  user_id     text not null references users (id) on delete cascade,
  created_at  integer not null default (unixepoch('subsec') * 1000),
  expires_at  integer not null
);
create index sessions_user_idx on sessions (user_id);
