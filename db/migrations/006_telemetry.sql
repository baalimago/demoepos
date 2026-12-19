-- Telemetry (Lorentz, 2026-12-19): who reads, votes, comments and writes to the suggestion box,
-- by network address, so the desk can show popularity over time and spot a troll. Unlike the
-- vote limit (a hash only), these rows keep the address itself, as he asked.
alter table suggestions add column address text check (char_length(address) <= 64);

create table hits (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  -- page: a page of the site was opened. read: a chapter was read. The rest: one of each.
  kind    text not null check (kind in ('page', 'read', 'vote', 'comment', 'suggestion', 'signup')),
  address text check (char_length(address) <= 64),
  reader  text check (char_length(reader) <= 64),     -- the reader cookie or account's voting id
  story   text check (char_length(story) <= 40),      -- the story's stable key
  chapter integer,
  path    text check (char_length(path) <= 120),
  agent   text check (char_length(agent) <= 200),     -- the browser's user agent, cut short
  bot     boolean not null default false,             -- the agent looks like a crawler or a script
  staff   boolean not null default false              -- signed in with desk access
);
create index hits_at on hits (at desc);
create index hits_by_address on hits (address, at desc);
