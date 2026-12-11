-- Favourite friends, shown in the home-screen widget. Each side of a friendship picks its own,
-- so the flag lives on the friendship row (one per side) and goes away with it.
alter table friendships add column requester_favorite integer not null default 0 check (requester_favorite in (0, 1));
alter table friendships add column receiver_favorite integer not null default 0 check (receiver_favorite in (0, 1));
