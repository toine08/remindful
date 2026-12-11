-- Personal nicknames for friends ("Maman" instead of "marie.d"). Each side names the other
-- privately, so like favourites the value lives on the friendship row, one per side.
alter table friendships add column requester_nickname text check (requester_nickname is null or length(requester_nickname) between 1 and 40);
alter table friendships add column receiver_nickname text check (receiver_nickname is null or length(receiver_nickname) between 1 and 40);
