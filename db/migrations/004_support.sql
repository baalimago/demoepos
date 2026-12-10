-- Support: what readers paid to keep the stories running. One row per Stripe Checkout session,
-- written before the buyer is sent to Stripe and settled by the webhook (or when they return).
-- No card data and no email is kept here: Stripe holds those.
create table payments (
  id                    uuid primary key default gen_random_uuid(),
  -- 'supporter' is the pass. 'backing' (money behind a poll option) is reserved: nothing sells it yet.
  kind                  text not null default 'supporter' check (kind in ('supporter', 'backing')),
  amount_cents          integer not null check (amount_cents > 0),
  currency              text not null default 'eur' check (currency ~ '^[a-z]{3}$'),
  status                text not null default 'open' check (status in ('open', 'paid', 'refunded', 'disputed', 'expired')),
  -- The account, when the buyer was signed in. A pass needs no account.
  user_id               uuid references users(id) on delete set null,
  -- The name for the supporters list, only if the buyer asked to be listed.
  public_name           text check (char_length(public_name) between 1 and 40),
  -- Set from the desk when a name should not be shown.
  name_hidden           boolean not null default false,
  -- The story that was running when it was bought, and for a backing what it was put on.
  story                 text,
  target                jsonb,
  -- false for Stripe's test mode: test payments never count toward the bill.
  livemode              boolean not null default false,
  stripe_session        text unique,
  stripe_payment_intent text,
  -- The buyer's country as Stripe reports it (two letters), for the VAT return.
  country               text check (country ~ '^[A-Z]{2}$'),
  created_at            timestamptz not null default now(),
  paid_at               timestamptz
);
create index payments_paid on payments (paid_at desc) where status = 'paid';
create index payments_by_intent on payments (stripe_payment_intent);
create index payments_by_user on payments (user_id);
