-- Sign in with an e-mailed 6-digit code, as an alternative to Sign in with Apple.

-- E-mail of accounts created with a code. (SQLite can't add a UNIQUE column, hence the index.)
-- Accounts created by e-mail get apple_sub = 'email:' || id, since that column is NOT NULL UNIQUE.
alter table users add column email text;
create unique index users_email_uniq on users (email) where email is not null;

-- At most one active code per address. Only hashes are stored: the e-mail as SHA-256,
-- the code as HMAC-SHA256 with a server secret. Codes expire after 10 minutes,
-- are deleted once used, and are dropped after 5 wrong guesses.
create table login_codes (
  email_hash  text primary key,
  code_hash   text not null,
  expires_at  integer not null,
  attempts    integer not null default 0
);

-- Daily budget per address (the Workers rate limiters are per minute and per location):
-- at most 10 codes sent and 20 wrong guesses per address per UTC day.
create table login_code_daily (
  email_hash  text not null,
  day         text not null,             -- YYYY-MM-DD (UTC)
  sent        integer not null default 0,
  failed      integer not null default 0,
  primary key (email_hash, day)
);
