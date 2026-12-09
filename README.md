# Tidebound

A comic you steer. Each poll cycle the community votes on what the characters do, and an AI
writes the next chapter and paints it as comic panels. Built on the learnings of
[auto-story](https://github.com/baalimago/auto-story) and deployed on Wasmer Edge.

Architecture and schema: see the architecture proposal (Proposal and Schema tabs) shared in the project.

## What runs today

The skeleton only proves the deploy path:

| Route | What it does |
|---|---|
| `GET /` | Cover page with the engine-room status |
| `GET /healthz` | `ok` |
| `GET /api/status` | Version, last cron tick, whether the OpenRouter key is set |
| `POST /api/tick` | The scheduler. Called by the Edge cron job in `app.yaml` every 5 minutes. Finds due work, starts it as background jobs and answers `202` at once with their ids (async, like auto-story's builds) |
| `GET /api/jobs`, `GET /api/jobs/<id>` | Recent background jobs and their heartbeat |

## Layout

```
app.yaml        Wasmer Edge app: volume at /data, cron job -> POST /api/tick
Anybuild        How Wasmer's Git deploys build and serve the Node server
wasmer.toml     Package for `wasmer deploy` / `wasmer run`
server/         Edge.js (Node) server, tick, async jobs
public/         Reader front end (placeholder cover for now)
db/schema.sql   Postgres schema v3: universes, rulesets, stories, turns, takes, jobs, admin
test/           node test/api.mjs
```

## Configuration

| Env | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | One key for the story model and the painter (`POST /api/v1/images` with character sheets as `input_references`) |
| `TEXT_MODEL`, `IMAGE_MODEL` | Default OpenRouter model ids; stories will override them |
| `DATA_DIR` | Volume mount, default `/data` |

Set the key as an app secret (`wasmer app secrets create OPENROUTER_API_KEY ...`), never in `app.yaml`.

## Run and test

```
npm test
DATA_DIR=./data PORT=8080 npm start
```
