# Demoepos

A comic you steer. Each poll cycle the community votes on what the characters do, and an AI
writes the next chapter and paints it as comic panels. Built on the learnings of
[auto-story](https://github.com/baalimago/auto-story) and deployed on Wasmer Edge.

Architecture and schema: see the architecture proposal (Proposal and Schema tabs) shared in the project.

## What runs today

A proof of concept: one story, "The Salt Lantern" (`server/seed.mjs`), open-ended unless the director sets a length, with voting.

1. The cron tick (or a reader loading the page) starts the story. Setup paints a character model
   sheet once; every scene is then painted with that sheet as a reference so the cast stays the same.
2. Each chapter is written by the narrator model as JSON (3 panels, each with a picture brief for the
   painter, and 3 options) and checked by code. Each panel is then painted as its own picture: panel 1
   wide (16:9), panels 2 and 3 closer (4:5) with the sheet and panel 1 as references. Lettering is HTML.
   Pictures arrive as JPEG; the server crops each to its panel's shape and stores copies 480 to 1600
   pixels wide (`server/images.mjs`, pure JavaScript), and the page picks one with `srcset`.
3. Readers vote (anonymous cookie id, one vote per poll, changeable until it closes).
4. When the poll closes the tick tallies, breaks ties and rolls a d20 from the story's seed, and the
   next chapter is written from the winning action and the roll.

Guards: a poll with no votes is extended instead of generating; a failed picture falls back to a
simpler prompt, then to the previous art marked "late"; a chapter that cannot be written after 3
attempts pauses the story. Every step is saved, and a lease with a heartbeat lets a later tick pick
up a job whose instance died.

Before a chapter is written, a level designer call draws the place it happens in as a floor plan
(`server/level.mjs`): rooms and outdoor ground as rectangles on a 12 by 8 grid with north up, the
doors, windows and paths between them, and the fixed things in them. Code refuses a plan with
overlapping rooms, a door between rooms that do not touch, or a room nobody can reach. The
narrator gets the plan and gives every panel a staging (where the camera stands and looks, where
everyone is, which way they face and where they are heading); code refuses a chapter in which
someone moves further than one doorway between panels or a hero is where the camera cannot see
them. The painter is then told, worked out on the grid, who is in front, who is behind, who faces
the camera and which door is on the far wall. The painter also gets the plan itself as its last reference picture (`server/plan-image.mjs`,
drawn pixel by pixel: walls, door swings, windows, a metre ruler, short tags only), with an index
in words saying what each tag is; the camera is marked on it only when the director switches that
on (Levels tab). When a panel has a plan the painter gets a lean brief: style, characters, what happens, the must-show list and the plan with the camera marked on it, and nothing else in words (positions are read from the plan picture). Each panel also has a short "must show" list from the writer (where people are, what is hidden inside something, a chased look, tracks leading back the way they came); the painter is told it and the picture check looks for every item, and a miss means a repaint. Close-ups and details get the words only. Every area also has a camera side, like the open side of a stage set: the camera
always looks the same way there (half a turn either side is allowed, close-ups excepted), so a
room never comes out mirrored from one panel to the next. Where a chapter ends and what it changed in the
place (a spill, a broken door) is kept for the next one. Plans are kept per story and reused when
the heroes stay or return; the desk's Levels tab shows each plan and each panel's positions and
lets the director redraw a plan. Readers never get any of it.

A new story can begin with a founding vote (`server/genesis.mjs`): readers answer nine questions
(the age, the place, how hard the physics are, magic, tone, the company, the lead, the objective,
the opposition), and one model call turns the winners into the story's bible: world, rules, cast
and an objective that is shown to readers under the title and given to the narrator for every
chapter. The director starts it from the desk ("Start a new story") and can close it early. The
story it replaces moves to the archive and stays readable at `/archive/<id>`.

After each picture is painted, a vision model looks at it once, for two things. It reports
where the faces and subjects are, and the page (`public/layout.js`) puts the caption in a corner
and the speech bubbles inside the picture, in reading order (top-left to bottom-right), off every
face, each with a tail toward its speaker. Where a panel is too small for its words, the caption
becomes a strip above the picture and the lines go below it. It also checks anatomy (limb counts,
hands, merged bodies); a picture that fails is painted again, at most twice, and the cleanest
attempt is kept. Every repaint and every look is a line in the cost ledger.

Every OpenRouter call is appended to a cost ledger (`costs.ndjson` on the volume) with the cost,
tokens, model and generation id OpenRouter returned; failed calls are recorded too, and a call
without a reported cost is flagged, never counted as zero. There is a monthly budget (default $35,
set on the director's desk): when the calendar month's spend reaches it, the story pauses before
the next call. The ledger sits beside the stories, so restarting a story does not reset the month.

`/admin` is the director's desk: live votes, ballot edits, closing a poll with your own storyline,
standing direction and one-off notes for the narrator, holding chapters for review (edit, repaint,
rewrite, publish), costs and budget, pause, resume, restart.

## Users, roles and sessions

Everyone is one kind of user, in Postgres (`db/migrations/001_iam.sql`, `server/iam/`). Readers and
the people at the desk sign in the same way and differ only in their roles. The story itself
(chapters, votes, pictures, the cost ledger) is still files on the volume.

- **Database.** Wasmer Edge attaches a managed Postgres to the app (`capabilities.database` in
  `app.yaml`) and injects `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, `DB_PASSWORD`.
  `DATABASE_URL` wins when set. Migrations in `db/migrations` run by themselves when an instance
  starts, each once, under a lock. `/api/status` shows `db` and `iam` (there are no logs on the edge).
- **Roles and permissions.** A role is a set of permissions and the server only ever checks
  permissions (`DESK` in `server/server.mjs` maps each desk action to one), so a new role is rows
  in the database, not code. Shipped: `reader` (comment, favourites), `moderator` (opens the desk,
  removes comments, handles suggestions, sees and bans users below them), `admin` (everything on the desk), `owner` (admin, and
  decides who has which role). Rights are read on every request, so a change holds at once.
- **Signing in.** An email or a username with a password, or Google or GitHub once their keys are
  set (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`;
  callbacks `/auth/google/callback` and `/auth/github/callback`). The provider round trip uses
  state, PKCE and, for Google, a nonce. An address a provider vouches for joins the account that
  holds it; if that account never proved the address, its password and sessions are dropped.
- **Passwords.** Argon2id (19 MiB, 2 passes) where the runtime has it, else scrypt (N = 2^17), as
  PHC strings. Older bcrypt hashes still verify and are upgraded at the next sign-in. At least 8
  characters, no composition rules, the most common passwords refused.
- **Sessions.** A random 256-bit token in the `__Host-session` cookie (Secure, HttpOnly,
  SameSite=Lax); the database stores only its SHA-256. A session lasts 30 days at most and ends
  after 14 unused days. Signing out, a new password, a disabled account or a session revoked from
  the list end it on the server. Every write must come from one of our own pages (Origin check).
- **Throttles and audit.** Sign-in and registration are limited per network address in Postgres,
  so the limit holds across instances; addresses are stored only as a keyed hash. Sign-ins,
  failures, role changes and desk actions are rows in `audit_log` (`GET /api/admin/audit`).
- **auth.json** names the people who can always reach the desk:
  `{ "users": [{ "name", "hash", "role", "emailSha256" }] }`, read from the `AUTH_JSON` secret,
  `AUTH_FILE`, `/data/auth.json`, or the file in this repo, in that order. It is applied when an
  instance starts: a new entry becomes a user with that role (`admin` unless it says otherwise), a
  changed hash replaces the password, a removed entry loses its role, password and sessions.
  `emailSha256` (SHA-256 of a lower-case address) attaches the entry to the account holding that
  address when the entry is first applied.

Add a user, or give one a new password, with `make user <username>`: it asks for the password
(Enter invents one), updates `auth.json` in place and prints the credential plus a ready
`AUTH_JSON` line for the app secret. Plain `make user` asks for the username too, and
`make user <username> <password>` or `make user <username> undefined` ask nothing.
`node tools/make-user.mjs <username> --role owner` sets the role.

| Account and access API | |
|---|---|
| `GET /api/me` | The signed-in user: roles, permissions, favourites, votes |
| `POST /api/account/register`, `/login`, `/logout` | Email (or username) and password |
| `POST /api/account/password` | `{ current, password }`; ends every other session |
| `GET /api/account/sessions`, `POST /api/account/sessions/revoke` | Your sessions; `{ id }` or `{ others: true }` |
| `GET /api/admin/users?search=&role=&before=` | Users, newest first (needs `iam.view`) |
| `GET /api/admin/roles`, `GET /api/admin/audit` | Roles with their permissions; the audit trail |
| `POST /api/admin/users/role` | `{ user, role, on }`; `user` is an id, email or username (needs `iam.manage`) |
| `GET /api/admin/user?id=` | One user: account, sessions, record, comments, suggestions, votes (needs `iam.view`) |
| `GET /api/admin/comments` | The newest comments with their authors (needs `comment.moderate`) |
| `POST /api/admin/users/ban`, `/users/unban` | `{ user, reason, removeContent }`; ends their sessions and refuses sign-in (needs `user.ban`) |
| `POST /api/admin/users/signout`, `/users/content/remove` | End a user's sessions; remove their comments and suggestions (needs `user.ban`) |
| `POST /api/suggestion` | The suggestion box: `{ text, page }`, no account needed, five an hour per network address |
| `GET /api/admin/box`, `POST /api/admin/box/status`, `/box/remove` | Read the box; mark `new`, `read` or `done`; remove one or all from one address |
| `POST /api/admin/users/delete` | The account and what it wrote, for good (needs `user.delete`, owner only) |

Tests need a Postgres: `npm test` starts a throwaway one from the local binaries, or uses
`TEST_DATABASE_URL` (see `test/pg.mjs`).

Not yet (see the architecture doc): the story in Postgres, email verification and password reset (no mail service yet), Pi as the harness, the continuity check, speech
bubbles inside the art, crews and proposals, verified voters.

| Route | What it does |
|---|---|
| `GET /` | The reader: chapters, the ballot, engine room, "Powered by Wasmer" |
| `GET /api/story` | Everything the reader shows, plus your own vote |
| `POST /api/vote` | `{ "chapter": 3, "option": 1 }` |
| `GET /media/<story>/<file>` | Chapter art from the volume |
| `GET /healthz` | `ok` |
| `GET /admin`, `/api/admin/*` | The director's desk and its API (session cookie) |
| `GET /api/status` | Version, last cron tick, engine state, spend so far |
| `POST /api/tick` | The scheduler, called by the Edge cron job in `app.yaml` every 5 minutes. Closes due polls, starts due work as background jobs and answers `202` at once with their ids |
| `GET /api/jobs`, `GET /api/jobs/<id>` | Recent background jobs and their heartbeat |

## Layout

```
app.yaml        Wasmer Edge app: volume at /data, cron job -> POST /api/tick
Anybuild        How Wasmer's Git deploys build and serve the Node server
wasmer.toml     Package for `wasmer deploy` / `wasmer run`
server/         Edge.js (Node) server: tick, engine (turn loop), OpenRouter calls, JSON store, async jobs
public/         Reader front end
db/schema.sql   Postgres schema v3: universes, rulesets, stories, turns, takes, jobs, admin
test/           npm test (runs the whole loop against a stand-in for OpenRouter)
```

### One look for every page (0.88.0)

`public/theme.css` is the app's one look: the EB Garamond type, the colour tokens (ink, paper, gold, lamp, wax red, rules, ok/bad, the desk's kinds of work), the page itself, the masthead, and the shared components `.btn` (`.primary`, `.danger`), `.card`, `.chip`, `.control`, `.eyebrow` and `.toast`. Every page loads it before any other sheet: the reader and /support (then `style.css` + `book.css`), /welcome and /drafts (inline layout), and the desk (`style.css` + `book.css` + `admin.css`). Every desk button is a `.btn` and every desk field a `.control` without extra markup. Change a colour or the type in `theme.css` and every page follows; page sheets hold layout and use the tokens. `test/theme.mjs` fails if a page skips theme.css, redefines a token or a font, or if `admin.css` uses a colour that is not a token.

## Configuration

| Env | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | One key for the story model and the painter (`POST /api/v1/images` with character sheets as `input_references`) |
| `TEXT_MODEL`, `TEXT_FALLBACKS`, `IMAGE_MODEL` | OpenRouter model ids. Defaults: `google/gemini-4-neon`, then `anthropic/claude-fable-5.2`, `openai/gpt-6.2-astra`; `openai/gpt-image-2` |
| `PUBLIC_URL` | The site's address for link previews, e.g. `https://demoepos.wasmer.app`. Default: taken from the request |
| `VISION_MODEL` | Looks at the art: faces for lettering, and anatomy. Default: the text model |
| `IMAGE_QUALITY`, `IMAGE_FORMAT` | Default `medium`, `webp` |
| `POLL_MINUTES` | How long a poll stays open. Default 30 for the proof of concept; applies to a story when it is created |
| `DATA_DIR` | Volume mount, default `/data` |

Set the key as an app secret (`wasmer app secrets create OPENROUTER_API_KEY ...`), never in `app.yaml`.

## Run and test

```
npm test
DATA_DIR=./data PORT=8080 npm start
```

## Pitch, readers' ideas and cinematography (0.8.0)

- The founding vote also asks for the art style and lets readers add an option of their own to any question. A reader's idea shows for everyone once the director approves it on the desk.
- The story built from the founding vote is a pitch. Readers vote "run with it" or "roll again" for 15 minutes. Rolling again needs more than 50% of the votes the first time, then 60, 70 and 80%; the fifth pitch is final, and no votes means run with it.
- The narrator plans a shot for every panel (size, angle, light, mood) and the painter follows it, with a standing instruction to stage quiet beats quietly. Close-ups and detail shots are painted from the cast sheet alone so they do not copy panel 1.
- Every chapter ends on a `dilemma`, a plain question shown as the poll's heading. The narrator's reply is rejected if the question is missing, if the three panels share a shot size, or if an option relies on a name the chapter never showed.
- Desk: art style dial (repaints the cast sheet), and "Rewrite this chapter" for a published chapter nobody has voted on yet.

## Consequences and tempo (0.9.0)

- Every chapter returns `consequences`: lasting changes (injuries, losses, broken things, lost trust). They are kept on the story (`marks`), shown under the chapter, and handed to the narrator of every later chapter as limits that still apply. Heroes can be hurt for good or die.
- The narrator may not hand out lucky breaks: help exists only if an earlier chapter put it there or the heroes pay for it, and the price named in a voted option is real.
- Tempo is governed by code (`tempoFor`): a quiet chapter follows every peak and at least one chapter in three is quiet, with a small personal decision. The first chapter builds rather than explodes.

## The sceptical reader (0.9.1)

Before a chapter is published, a second model call (`critique`, ledger step `check`) tries to break its decision: an obvious free way out, a price that is not real or wears off, an option nobody would take, a choice that changes nothing, a scarcity invented to force a choice. If it finds a flaw a normal reader would notice, the narrator rewrites with those complaints (at most two checks per chapter; a failed check call never blocks a chapter). The narrator may now offer 2 or 3 options.

## Soundtrack (0.10.0)

One short instrumental loop per story, composed by `MUSIC_MODEL` (default `google/lyria-3-clip-preview`, about $0.04 a clip) through OpenRouter's streamed audio output. The director makes it on the desk under "Soundtrack"; it is never made automatically. Readers hear it only after pressing "Sound" in the header (remembered in the browser); the page crossfades the clip into itself so the loop has no gap.

Admin writes are accepted when the page's origin matches `Host`, `X-Forwarded-Host` or `PUBLIC_URL`, so sign-in works on a custom domain.

## Three questions about what happens next (0.11.0)

The default poll style (`POLL_STYLE`, or the desk dial "What readers vote on") is now `questions`: the narrator ends each chapter with three small questions, each with three one-sentence alternatives stating what happens. Readers answer any of them; every question's winner happens in the next chapter, and the d20 decides how kindly. Alternatives must be independent, so any of the 27 combinations can happen together. `decision` keeps the older single dilemma. The sceptical reader now reads each chapter's vote once, not twice.

## Page layouts (0.12.0)

A chapter's three panels no longer always sit as one strip over two portraits. `LAYOUTS` in the engine holds five arrangements (strip on top, portrait on the left of two strips, strip at the bottom, portrait on the right, three strips) and the code steps through them, so consecutive chapters differ. The narrator is told each panel's format and the painter gets the matching aspect ratio. On a phone every layout is one column.

## The judge of realism (0.13.0)

Before a chapter is written, the narrator sketches three different courses it could take (ledger step `plan`) and a judge picks the one that would most plausibly happen and lists corrections (step `judge`, model `JUDGE_MODEL`, default the text model; a cheap model is enough). The narrator then writes that course. What readers voted for and the dice are fixed; the judge rules on everything around them. The desk shows the three courses, the pick and the reason on each draft. If either call fails, the chapter is written without a plan.

## State of the world (0.14.0)

Each story keeps a state sheet (`story.state`): the hour and day, weather and temperature, the place, supplies, what unseen forces are doing, and each hero's condition. The planner, the judge and the narrator all read it, and consequences are worked out from it; every chapter returns the updated sheet. The rules now say that often nothing much happens, that some effects are diffuse, and that some things happen with no one causing them. Readers see the hour and the weather under each chapter; the desk shows the whole sheet.

## Reader accounts (0.15.0)

Readers can register with an email and password, and sign in with Google or GitHub once those apps exist. An account keeps one voting identity across devices, shows the reader's own votes over time ("Your page"), lets them star favourite chapters, and lets them argue for an alternative under an open poll. Voting still works without an account.

- Code: `server/accounts.mjs` (users, sessions, OAuth code flow), routes under `/api/me`, `/api/account/*`, `/api/favorite`, `/api/comment`, `/auth/<provider>`.
- Google and GitHub buttons appear by themselves when `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` or `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET` are set. Register the callback URLs `https://<host>/auth/google/callback` and `https://<host>/auth/github/callback` with the providers.
- Not there yet: email verification, password reset. Comments appear at once; the director removes them from the desk.
- Users carry an unused `role` and `credits` field as the hook for later reader content, overrule and paid features.

## Readable chapters and character sheets (0.15.1, 0.16.0)

- Clarity rules for the narrator (one scene, nobody acts from off the page, a bluff is said outright), a written look for every non-hero (`script.extras`, kept as `story.extras`), and a who-is-who check on every picture.
- Every hero has a character sheet (`cast[].sheet`: kind, age, six abilities from 3 to 18, skills, weaknesses, gear), written by the world-builder before the look, which must follow from it. Planner, judge and narrator read the sheets; readers see them under "The crew". The desk can write sheets for a story that predates them (Story tab, Cast).

## Fresh founding options and hero picks (0.17.0)

Both apply to stories created from this version on (`genesis.fresh`, `story.heroPicks`).

- Founding vote: one text call writes new options for eight of the twelve questions when the vote opens (`runFounding`); the art, company, character and opening questions stay fixed because code reads them. Voting waits until the options are in. `FOUNDING_OPTIONS=fixed` turns it off.
- Pitch: a plain-words `concept`, and for each hero three candidates (the world-builder's own and two alternatives with their own sheet and look), painted as a line-up per part. Readers pick one per part while voting on the pitch; winners become the cast when it is kept, and one call rewrites the story's own words for the new names. `HERO_PICKS=off` turns it off.

## Models, per job

Every job in the pipeline has its own model: narrator (also world-builder and casting), planner, judge of realism, sceptical reader, picture check, painter, composer (`server/models.mjs`). The environment variables give the defaults; the planner, judge, sceptical reader and picture check follow the narrator unless named. The director chooses per story on the desk's Models tab (`story.ai`, `POST /api/admin/models`), from OpenRouter's catalogue (`GET /models`, `GET /images/models`, cached an hour). A choice is checked against the catalogue, applies from the very next call and is carried into the next story.

The painter is only sent what its model takes, read from the catalogue's `supported_parameters`: `quality`, `output_format` and `output_compression` for models that have them, `resolution` (`IMAGE_RESOLUTION`, default `1K`) for those that have that, and no more reference pictures than it accepts. A painter that takes none is not told about attached pictures. Pictures that come back as PNG are cropped and resized like JPEG ones (`server/images.mjs`). Default painter: `google/gemini-nano-banana-3`.

## Costs in detail, and views

Each ledger line also carries the job it ran in, its role, and for pictures the panel, the attempt, the number of references and a picture id (`art`). `cost-notes.ndjson` beside the ledger says what the picture check found and which pictures were thrown away; a discarded picture keeps its smallest copy. `GET /api/admin/costs` joins all of it: every call of the running story with what became of it (used, not used and why, failed). The desk's Costs tab shows it by stage, by model and chapter by chapter.

The reader page posts `POST /api/view` once a chapter has been on screen for two seconds. A view is one reader opening one chapter; again within half an hour is the same view; desk users are not counted. Counts live in `views.json` in the story folder (salted hashes of readers only) and appear on the Costs tab as views, readers and cost per view.

The cost report covers every story: the running one and each archived one (matched by the story's start time on the ledger line), chosen with a picker on the Costs tab; "all stories" is the default. Long tables on that tab are paged (10 chapters, 25 calls).

## The pipeline view (0.39.0)

Every background job writes a trace: one file of JSON lines per job under `/data/traces` (`server/trace.mjs`), appended as the job goes. A line is the job itself (`run`), a making-of phase, a model call starting (`call`, with the prompts as sent and pictures by file name, never as bytes), that call ending (`done`, with the reply as received, cost, tokens and time), what the code made of the reply (`mark`: accepted or sent back and why, the file a picture was saved as, kept or thrown away), a decision the code took without a model (`note`: votes and dice, tempo and layout, fallbacks, publishing) and the end of the job. The newest 400 runs are kept.

`GET /api/admin/runs` lists every run of every story, newest first; `GET /api/admin/run?id=…&after=N` returns one run's lines from N on, which is how the desk follows a run that is under way. Runs from before the trace existed are rebuilt from the cost ledger (steps, costs and pictures, no words) and marked as such.

The desk's Pipeline tab (`public/pipeline.js`) draws a run as a map of its steps in columns (start, plan, write, paint and check with a lane per panel, publish), follows a live run every two seconds, and shows one step at a time: what was sent, what came back, and what the code decided. Arrow keys step through. From a step the director can correct it: write the newest chapter again with a note (the judge's other courses are one click away), or paint one panel again with words for the painter (`POST /api/admin/repaint` takes `panel` and `note`).

## Votes as a currency

Reading and the free vote (one per question) are free and stay free. On top of that every account
has a balance of votes (`users.credits`) that it can add to any option of the open poll, any
number, as often as it likes (`server/support.mjs`, `db/migrations/004_support.sql` and
`005_votes.sql`). Added votes count like any others; each option shows how many of its votes were
added, never by whom. `/support` ("How votes work", one link in the footer) states the rules and
shows the month's AI bill beside what readers paid in.

On the reader page this is deliberately plain (Lorentz: "the story is the whole thing"): a
counter beside each option for a signed-in reader who has votes, the balance beside the account
button, and a small pop there when it has grown. Nothing on the poll sells or asks; buying is on
`/support` only.

- **Earned:** 2 votes when an option you voted for wins (per question, given by the tick after
  the poll closes), 5 when an option you wrote is approved by a moderator. Accounts only.
- **Bought:** 10 votes for $1 (`SUPER_VOTES_PER_UNIT`, `SUPPORT_CURRENCY`), any whole amount up to
  `SUPER_VOTE_MAX` (5000), through Stripe Checkout. This is the only thing sold.
- **Ledger:** every change to a balance is a row in `vote_ledger`; `(user, reason, ref)` is
  unique, so a payment or an award counts once however often it is delivered.
- A refund or dispute takes the pack's votes back out of the balance as far as they are still
  there; votes already added to a poll stay.

Nothing is sold until the Stripe key is set; earning and adding votes work without it. To switch
buying on, set these Wasmer secrets:

- `STRIPE_SECRET_KEY`: a restricted or secret key. With a test key (`sk_test_`) the page says
  "test mode" and test payments are counted only while the test key is in use.
- `STRIPE_WEBHOOK_SECRET`: the signing secret of a webhook endpoint at
  `https://<host>/api/stripe/webhook` with the events `checkout.session.completed`,
  `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `charge.refunded` and
  `charge.dispute.created`. Without it a payment is still confirmed when the buyer returns to the
  site, but a closed tab, a refund or a dispute goes unnoticed.
- Optional: `STRIPE_AUTOMATIC_TAX=on` to let Stripe Tax work out VAT per country (otherwise the
  price is charged as it stands, VAT included).

The Stripe account may serve other sites: events about sessions this app did not create change
nothing. The desk's People tab has a "Votes" card: payments, months, the ledger by reason, votes held.
`/api/status` shows `support` (what is configured, the last Stripe error), never the keys.

## The writers' room: prose first (0.63.0)

A chapter used to be three panels and about sixty words of caption, so the narrator could only
announce the plot. `server/novel.mjs` writes a story the way a novelist does, text only: a series
bible (leads with voice, want, need, wound, lie and secret; how they know each other; a home
ground of returning people; the hidden truth; threads and parts; an outline that starts in the
ordinary world), then chapters of 2,000 to 3,200 words under the craft rules in `CRAFT` (one point
of view per scene, no announcing: facts reach characters through a source in the world, care
before danger, one new person at a time, scenes not summaries, subtext). An editor reads each
chapter as a stranger and the writer revises once; a keeper updates what the reader knows.
Adult readers by default (`audience: young` for ten to fourteen).

`POST /api/admin/novel/draft { from: 'live' | 'random', genre, audience, chapters, model, note }`
starts a draft (the live story's founding choices by default); drafts never touch the live story
and are read at `/drafts`. The comic is not adapted from the prose yet.
