-- One row per network address with its running totals, kept up to date as each hit is logged
-- (Lorentz, 2026-12-19: a paginated, sortable leaderboard of usage per address, with the
-- accounts used from it, that holds up with hundreds of thousands of addresses on a small
-- Postgres). The desk reads a page of this table instead of adding up `hits` each time; `hits`
-- stays the raw log (per-day charts, and the source to rebuild these totals from).
create table visitors (
  address       text primary key check (char_length(address) <= 64),
  requests      integer not null default 0,
  pages         integer not null default 0,
  reads         integer not null default 0,
  chapters_read integer not null default 0,   -- different chapters (rows in visitor_chapters)
  votes         integer not null default 0,
  comments      integer not null default 0,
  suggestions   integer not null default 0,
  signups       integer not null default 0,
  accounts      integer not null default 0,   -- different accounts signed in from here (rows in visitor_accounts)
  last_user_id  uuid references users(id) on delete set null,
  bot           boolean not null default false,
  staff         boolean not null default false,
  agent         text check (char_length(agent) <= 200),
  first_seen    timestamptz not null default now(),
  last_seen     timestamptz not null default now()
);
-- The leaderboard sorts: most of each, newest first on ties. People only is the usual view.
create index visitors_by_requests on visitors (requests desc, address);
create index visitors_by_pages on visitors (pages desc, address);
create index visitors_by_chapters on visitors (chapters_read desc, address);
create index visitors_by_votes on visitors (votes desc, address);
create index visitors_by_last_seen on visitors (last_seen desc, address);
create index visitors_by_user on visitors (last_user_id) where last_user_id is not null;

create table visitor_chapters (
  address text not null references visitors(address) on delete cascade,
  story   text not null,
  chapter integer not null,
  primary key (address, story, chapter)
);

create table visitor_accounts (
  address    text not null references visitors(address) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  first_seen timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  primary key (address, user_id)
);
create index visitor_accounts_by_user on visitor_accounts (user_id);

alter table hits add column user_id uuid;

-- Backfill from what 0.89.0 already logged.
insert into visitors (address, requests, pages, reads, votes, comments, suggestions, signups, bot, staff, agent, first_seen, last_seen)
select address, count(*), count(*) filter (where kind = 'page'), count(*) filter (where kind = 'read'), count(*) filter (where kind = 'vote'),
  count(*) filter (where kind = 'comment'), count(*) filter (where kind = 'suggestion'), count(*) filter (where kind = 'signup'),
  bool_or(bot), bool_or(staff), (array_agg(agent order by at desc))[1], min(at), max(at)
from hits where address is not null group by address;
insert into visitor_chapters (address, story, chapter)
select distinct address, story, chapter from hits where kind = 'read' and address is not null and story is not null and chapter is not null;
update visitors v set chapters_read = c.n from (select address, count(*)::int as n from visitor_chapters group by address) c where c.address = v.address;
