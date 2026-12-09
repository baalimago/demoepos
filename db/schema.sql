-- Tidebound schema v3 (Postgres). Single tenant. Times in UTC; budgets by UTC day.

-- World -------------------------------------------------------------------
create table universe (
  id uuid primary key, slug text unique not null, name text not null,
  premise text not null, canon_version int not null default 1, created_at timestamptz not null default now()
);
create table asset (            -- every image and transcript; key per (take, step, attempt)
  id uuid primary key, kind text not null check (kind in ('scene','model_sheet','transcript')),
  storage_key text unique not null, mime text not null, bytes int not null,
  moderation text not null default 'pending' check (moderation in ('pending','ok','blocked')),
  created_at timestamptz not null default now()
);
create table entity (            -- shared across stories; narrative canon only, no stats
  id uuid primary key, universe_id uuid not null references universe,
  kind text not null check (kind in ('character','location','faction','item')),
  slug text not null, name text not null, canon jsonb not null,
  status text not null default 'alive' check (status in ('alive','dead','missing','retired')),
  art_asset_id uuid references asset, created_from_story_id uuid,
  unique (universe_id, slug), unique (id, universe_id)
);
create table canon_fact (
  id uuid primary key, universe_id uuid not null references universe, text text not null,
  subject_entity_ids uuid[] not null, source_story_id uuid, canon_version int not null,
  status text not null default 'canon' check (status in ('canon','retconned'))
);

-- Rules -------------------------------------------------------------------
create table ruleset (id uuid primary key, slug text unique not null, name text not null);
create table ruleset_version (   -- immutable once published (trigger rejects spec updates)
  id uuid primary key, ruleset_id uuid not null references ruleset, version int not null,
  resolver text not null check (resolver in ('d20-initiative','diceless')),
  spec jsonb not null,          -- attributes, checks, turn, sheet_schema, narrator, ballot, prompts, defaults
  status text not null default 'draft' check (status in ('draft','published','retired')),
  created_at timestamptz not null default now(), unique (ruleset_id, version)
);
create table entity_sheet (      -- a character's stats per ruleset; Pi drafts, admin approves
  entity_id uuid references entity, ruleset_version_id uuid references ruleset_version,
  sheet jsonb not null, approved_at timestamptz, primary key (entity_id, ruleset_version_id)
);

-- Stories -----------------------------------------------------------------
create table story (
  id uuid primary key, universe_id uuid not null references universe,
  ruleset_version_id uuid not null references ruleset_version,   -- trigger: must be published; never changes while running
  slug text not null, title text not null, look jsonb not null, dials jsonb not null default '{}',
  canon_mode text not null check (canon_mode in ('canon','side')),
  status text not null default 'setup' check (status in ('setup','running','paused','ended')),
  pause_reason text, cadence text not null, reveal_time time not null, tz text not null,
  next_tick_at timestamptz, canon_version_seen int not null default 0, canon_flag text,
  needs_approval bool not null default true, approval_fallback text not null default 'auto_pick'
    check (approval_fallback in ('auto_pick','delay')),
  daily_budget_cents int not null, unique (universe_id, slug), unique (id, universe_id)
);
create table story_cast (
  story_id uuid not null, entity_id uuid not null, universe_id uuid not null,
  role text not null check (role in ('lead','support','cameo')),
  sheet jsonb not null,          -- story-local state, validated by the ruleset's sheet_schema
  art_asset_id uuid references asset, joined_turn int not null, left_turn int,
  primary key (story_id, entity_id),
  foreign key (story_id, universe_id) references story (id, universe_id),
  foreign key (entity_id, universe_id) references entity (id, universe_id)   -- same universe, by FK
);
create table cast_lock (         -- one canon story per lead/support character
  entity_id uuid primary key references entity, story_id uuid not null references story,
  state text not null check (state in ('held','pending_promotion')),
  acquired_at timestamptz not null default now()
  -- trigger: story is canon and running; taken in the same transaction as story.status -> running.
  -- Never released automatically: an admin promotes, discards, or releases.
);
create table story_fact (
  id uuid primary key, story_id uuid not null references story, turn_number int not null,
  text text not null, subject_entity_ids uuid[] not null,
  promote text not null default 'none' check (promote in ('none','proposed','promoted','rejected'))
);

-- Turns and voting --------------------------------------------------------
create table turn (
  id uuid primary key, story_id uuid not null references story, number int not null,
  state text not null check (state in ('open','closed','resolved','generating','awaiting_review',
                                        'ready','published','failed')),
  opens_at timestamptz not null, closes_at timestamptz not null, reveal_at timestamptz not null,
  seed bigint not null, settings_snapshot jsonb not null, delayed bool not null default false,
  lease_epoch int not null default 0, lease_until timestamptz,   -- fences turn-state changes only
  error text, unique (story_id, number), unique (id, story_id)
);
create unique index one_live_turn on turn (story_id) where state not in ('published','failed');
create table ballot (
  id uuid primary key, turn_id uuid not null references turn,
  scope text not null check (scope in ('world','entity')), entity_id uuid references entity,
  kind text not null check (kind in ('intent','standing_order')),
  state text not null default 'open' check (state in ('open','closed')),
  options jsonb not null, winner_idx int, decided_by text check (decided_by in ('crowd','ai')),
  check ((scope = 'entity') = (entity_id is not null))
);
create table reader (
  id uuid primary key, display_name text not null, auth_subject text unique,
  verified_at timestamptz,       -- votes count only if verified >= 24 h before the ballot closes
  created_at timestamptz not null default now(), deleted_at timestamptz
);
create table proposal (          -- becomes a ballot option only with moderation 'ok'
  id uuid primary key, ballot_id uuid not null references ballot, reader_id uuid not null references reader,
  text text not null, created_at timestamptz not null default now()
);
create table vote (              -- upsert until close; insert takes FOR SHARE on ballot, close takes FOR UPDATE
  ballot_id uuid references ballot, reader_id uuid references reader, option_idx int not null,
  ip_prefix inet, created_at timestamptz not null default now(), updated_at timestamptz,
  primary key (ballot_id, reader_id)
);
create table roll (
  id uuid primary key, turn_id uuid not null references turn, entity_id uuid references entity,
  intent text not null, die text not null, value int not null, modifier int not null default 0,
  total int not null, dc int, outcome text not null
);
create table crew (              -- off by default (dial); names moderated
  id uuid primary key, story_id uuid not null references story, entity_id uuid not null references entity,
  name text not null, unique (id, story_id)
);
create table crew_member (
  crew_id uuid not null, story_id uuid not null, reader_id uuid not null references reader,
  primary key (story_id, reader_id), foreign key (crew_id, story_id) references crew (id, story_id)
);

-- Generation --------------------------------------------------------------
create table take (
  id uuid primary key, turn_id uuid not null, story_id uuid not null, n int not null,
  state text not null check (state in ('generating','ready','rejected','chosen')),
  script jsonb, panels jsonb, image_asset_ids uuid[], fallback bool not null default false,
  cost_cents int not null default 0, unique (turn_id, n), unique (id, turn_id),
  foreign key (turn_id, story_id) references turn (id, story_id)
);
create table job (               -- one step of one take; its own lease. Pi sessions run here.
  id uuid primary key, take_id uuid not null references take,
  step text not null check (step in ('narrate','continuity','paint','panel','validate','moderate')),
  round int not null default 1,  -- validator loop round (max 2)
  attempt int not null default 1, max_attempts int not null default 3,
  state text not null check (state in ('queued','running','ok','error','killed')),
  run_after timestamptz not null default now(),
  lease_epoch int not null default 0, lease_until timestamptz,   -- heartbeat every 30 s; lost lease kills the Pi child
  model text, prompt_version text, transcript_asset_id uuid references asset,
  tokens_in int, tokens_out int, reserved_cents int, cost_cents int,
  started_at timestamptz, ended_at timestamptz, error text,
  unique (take_id, step, round, attempt)
);
create table beat (
  turn_id uuid primary key, take_id uuid not null, published_at timestamptz not null,
  hidden_at timestamptz, hidden_by uuid, hidden_reason text,
  foreign key (take_id, turn_id) references take (id, turn_id)   -- the take belongs to this turn
);

-- Admin, moderation, money ------------------------------------------------
create table admin_user (
  id uuid primary key, auth_subject text unique not null,
  role text not null default 'owner' check (role in ('owner','moderator'))   -- v1: owner only
);
create table secret (            -- one key per provider; write-only from the browser
  provider text primary key check (provider in ('anthropic','openai','openrouter')),
  ciphertext bytea not null, key_hint text not null, updated_by uuid references admin_user,
  updated_at timestamptz not null default now()
);
create table moderation_item (   -- the one moderation state per target; history in audit_log
  target_kind text not null check (target_kind in ('proposal','take','asset','reader_name','crew_name')),
  target_id uuid not null, auto_verdict text, auto_reason text,
  admin_verdict text, admin_id uuid references admin_user, decided_at timestamptz,
  primary key (target_kind, target_id)
);
create table reader_sanction (
  id uuid primary key, reader_id uuid not null references reader,
  kind text not null check (kind in ('mute','ban')), until timestamptz, reason text,
  admin_id uuid not null references admin_user
);
create table budget (            -- lock order: global row first, then story row
  id bigserial primary key,
  scope text not null check (scope in ('global','story')), story_id uuid references story, day date not null,
  limit_cents int not null, reserved_cents int not null default 0, spent_cents int not null default 0,
  unique nulls not distinct (scope, story_id, day), check ((scope = 'global') = (story_id is null))
);
create table global_control (    -- single row, read live by every step
  id bool primary key default true check (id), kill_switch bool not null default false,
  global_daily_budget_cents int not null, safety_floor jsonb not null
);
create table audit_log (
  id bigserial primary key, admin_id uuid references admin_user, action text not null,
  target_kind text not null, target_id text not null, before jsonb, after jsonb,   -- secrets: key_hint only
  at timestamptz not null default now()
);
