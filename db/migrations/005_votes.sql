-- Votes as a currency. Every account has a balance (users.credits, there since 001): votes it
-- can add to any option of an open poll, on top of its one free vote. Votes are bought in packs
-- or earned by taking part. Every change to a balance is a line here, so a balance can be
-- explained, and (user, reason, ref) being unique makes an award or a purchase count once.
alter table payments drop constraint payments_kind_check;
alter table payments add constraint payments_kind_check check (kind in ('supporter', 'votes', 'backing'));

create table vote_ledger (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references users(id) on delete cascade,
  delta      integer not null check (delta <> 0),
  -- bought: a paid pack. won: the option they voted for won. idea: their own option was approved.
  -- spent: added to a poll option. returned: a spend that could not count. refunded: the pack's money went back.
  reason     text not null check (reason in ('bought', 'won', 'idea', 'spent', 'returned', 'refunded', 'grant')),
  -- What it was for: a payment id, "story:chapter:question", a suggestion id, a spend id.
  ref        text not null check (char_length(ref) between 1 and 120),
  created_at timestamptz not null default now(),
  unique (user_id, reason, ref)
);
create index vote_ledger_by_user on vote_ledger (user_id, created_at desc);
