-- The suggestion box: anything a reader wants to tell the makers, no account needed.
create table suggestions (
  id           bigint generated always as identity primary key,
  body         text not null check (char_length(body) between 5 and 1000),
  -- Where on the site it was written (a path such as /chapter/3).
  page         text check (char_length(page) <= 120),
  -- The account, when the writer was signed in. Kept if the account is deleted, without the link.
  user_id      uuid references users(id) on delete set null,
  -- A keyed hash of the network address (never the address): the per-address limit, and seeing
  -- that several came from one place.
  address_mark text,
  status       text not null default 'new' check (status in ('new', 'read', 'done')),
  created_at   timestamptz not null default now()
);
create index suggestions_newest on suggestions (created_at desc);
create index suggestions_by_address on suggestions (address_mark, created_at desc);
