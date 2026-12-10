-- Identity and access. One `users` table for everyone (readers and the people at the director's
-- desk); what a user may do comes from roles, and a role is a set of permissions. The server
-- checks permissions, never role names, so a new role is rows here and no code.

create table users (
  id            uuid primary key default gen_random_uuid(),
  -- The id used before Postgres (24 hex), kept because comments in the story files carry it.
  legacy_id     text unique,
  -- Optional sign-in name (the desk users: "lorentz"). Lower case.
  username      text unique check (username = lower(username) and username ~ '^[a-z0-9][a-z0-9._-]{1,39}$'),
  display_name  text not null check (char_length(display_name) between 1 and 40),
  status        text not null default 'active' check (status in ('active', 'disabled')),
  -- The voting identity: the same id an anonymous reader's cookie holds, so one account is one
  -- vote per poll on every device.
  reader_id     char(32) not null unique check (reader_id ~ '^[0-9a-f]{32}$'),
  credits       integer not null default 0 check (credits >= 0),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_login_at timestamptz
);

-- An address belongs to one user. `verified_at` is set only when a provider (Google, GitHub) or
-- a mailed link has proven it; an unproven address never grants anything by itself.
create table user_emails (
  email       text primary key check (email = lower(email) and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$'),
  user_id     uuid not null references users(id) on delete cascade,
  is_primary  boolean not null default true,
  verified_at timestamptz,
  created_at  timestamptz not null default now()
);
create index user_emails_user on user_emails (user_id);
create unique index user_emails_one_primary on user_emails (user_id) where is_primary;

-- Password hashes in PHC string form ($scrypt$..., or $2b$... from before the move). The
-- algorithm and its cost are inside the string, so they can be raised and old hashes upgraded
-- at the next sign-in. A user normally has one; an account that was merged from a desk user and
-- a reader account keeps both until its password is next set.
create table user_passwords (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  hash       text not null,
  created_at timestamptz not null default now()
);
create index user_passwords_user on user_passwords (user_id);

-- Sign-in through an identity provider: (provider, subject) is that provider's stable id.
create table user_identities (
  provider   text not null check (provider in ('google', 'github')),
  subject    text not null,
  user_id    uuid not null references users(id) on delete cascade,
  email      text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  primary key (provider, subject)
);
create index user_identities_user on user_identities (user_id);

create table roles (
  id          text primary key check (id ~ '^[a-z][a-z0-9_]{1,30}$'),
  description text not null,
  -- Shown on the page as the user's standing: the highest rank among their roles wins.
  rank        integer not null default 0
);
create table permissions (
  id          text primary key check (id ~ '^[a-z][a-z0-9_.]{1,60}$'),
  description text not null
);
create table role_permissions (
  role_id       text not null references roles(id) on delete cascade,
  permission_id text not null references permissions(id) on delete cascade,
  primary key (role_id, permission_id)
);
create table user_roles (
  user_id    uuid not null references users(id) on delete cascade,
  role_id    text not null references roles(id) on delete cascade,
  granted_by uuid references users(id) on delete set null,
  -- 'seed' marks a grant that came from auth.json: taking the user out of that file takes it back.
  source     text not null default 'desk' check (source in ('desk', 'seed', 'system')),
  granted_at timestamptz not null default now(),
  primary key (user_id, role_id)
);
create index user_roles_role on user_roles (role_id);

-- Server-side sessions. The cookie holds a random 256-bit token; only its SHA-256 is stored, so
-- a copy of this table signs nobody in. A session ends at `expires_at` (absolute), or earlier if
-- it is not used for the idle period, or when it is revoked.
create table sessions (
  id           uuid primary key default gen_random_uuid(),
  token_hash   bytea not null unique,
  user_id      uuid not null references users(id) on delete cascade,
  method       text not null check (method in ('password', 'google', 'github', 'legacy')),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  idle_expires_at timestamptz not null,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  user_agent   text,
  -- A salted hash of the network address, for spotting a session that moved; never the address.
  address_mark text
);
create index sessions_user on sessions (user_id) where revoked_at is null;
create index sessions_expiry on sessions (expires_at);

-- The round trip to an identity provider: state (CSRF), the PKCE verifier and the OpenID nonce.
create table oauth_states (
  state_hash    bytea primary key,
  provider      text not null,
  redirect_uri  text not null,
  code_verifier text not null,
  nonce         text not null,
  expires_at    timestamptz not null
);

-- Fixed-window counters shared by every instance (sign-in and registration throttles).
create table rate_limits (
  key          text not null,
  window_start timestamptz not null,
  count        integer not null default 1,
  primary key (key, window_start)
);

-- Who did what: sign-ins, failures, role changes, session revocations. Append only.
create table audit_log (
  id       bigint generated always as identity primary key,
  at       timestamptz not null default now(),
  actor_id uuid references users(id) on delete set null,
  action   text not null,
  target_id uuid references users(id) on delete set null,
  address_mark text,
  detail   jsonb not null default '{}'
);
create index audit_log_at on audit_log (at desc);
create index audit_log_actor on audit_log (actor_id, at desc);

create table user_favorites (
  user_id     uuid not null references users(id) on delete cascade,
  story       text not null,
  chapter     integer not null,
  story_title text,
  title       text,
  at          timestamptz not null default now(),
  primary key (user_id, story, chapter)
);

-- What auth.json last put in place, so a changed hash or a removed user in that file is acted
-- on exactly once.
create table auth_seed (
  username text primary key,
  hash     text not null,
  user_id  uuid not null references users(id) on delete cascade,
  -- The password row this entry put in place (its hash is upgraded at sign-in, so the row is tracked, not the text).
  password_id uuid references user_passwords(id) on delete set null,
  applied_at timestamptz not null default now()
);

-- One-off jobs (the import of the JSON files) that must run exactly once.
create table iam_tasks (
  name    text primary key,
  done_at timestamptz not null default now(),
  detail  jsonb not null default '{}'
);

insert into roles (id, description, rank) values
  ('reader',    'Everyone with an account: vote history, favourites, comments', 0),
  ('moderator', 'Keeps the discussion clean: removes comments, approves or rejects suggestions', 10),
  ('admin',     'The director: everything on the desk', 20),
  ('owner',     'The director, and decides who else has which role', 30);

insert into permissions (id, description) values
  ('comment.write',       'Comment on an open poll'),
  ('favorite.write',      'Keep favourite chapters'),
  ('desk.view',           'Open the director''s desk and see its state'),
  ('comment.moderate',    'Remove any comment'),
  ('suggestion.moderate', 'Approve or reject reader suggestions'),
  ('story.direct',        'Steer the story: dials, ballot edits, drafts, pause, resume'),
  ('story.generate',      'Start paid generation: chapters, repaints, rewrites, soundtrack'),
  ('story.restart',       'Start a new story and archive the current one'),
  ('story.letter',        'Arrange captions and bubbles on the reader page'),
  ('iam.view',            'See users, their roles and sessions'),
  ('iam.manage',          'Grant and revoke roles, disable users, end their sessions');

insert into role_permissions (role_id, permission_id) values
  ('reader', 'comment.write'), ('reader', 'favorite.write'),
  ('moderator', 'desk.view'), ('moderator', 'comment.moderate'), ('moderator', 'suggestion.moderate'),
  ('admin', 'desk.view'), ('admin', 'comment.moderate'), ('admin', 'suggestion.moderate'),
  ('admin', 'story.direct'), ('admin', 'story.generate'), ('admin', 'story.restart'), ('admin', 'story.letter'), ('admin', 'iam.view'),
  ('owner', 'desk.view'), ('owner', 'comment.moderate'), ('owner', 'suggestion.moderate'),
  ('owner', 'story.direct'), ('owner', 'story.generate'), ('owner', 'story.restart'), ('owner', 'story.letter'), ('owner', 'iam.view'), ('owner', 'iam.manage');
