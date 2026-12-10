// The pipeline trace: what every step of a generation run was given, what came back and what
// the code decided about it. One file of JSON lines per background job, on the shared volume,
// appended as the job goes, so the desk can follow a run while it is being made and step
// through it afterwards. The cost ledger says what was paid; this says what was said.
//
// Lines:  run   the job: kind, input, which story
//         phase the making-of step the job moved to
//         call  a model call starts: step, role, model, the request as sent (pictures by name, never as bytes)
//         done  that call ended: the reply as received, cost, tokens, time, error
//         mark  what the code made of a call afterwards: accepted or sent back and why, the file a picture was saved as, kept or discarded
//         note  a decision the code took without a model: votes and dice, tempo, layout, fallbacks, publishing
//         end   the job ended
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';

const dir = () => join(config.dataDir, 'traces');
const ID = /^[0-9]{8}-[0-9a-f]{8}$/;
const KEEP = 400;        // runs kept; the oldest go first
const MAX_TEXT = 80_000; // one prompt or reply, in characters

const iso = () => new Date().toISOString();
const fileOf = id => join(dir(), `${id}.ndjson`);
const summaryOf = id => join(dir(), `${id}.json`);

// Long strings are cut, so one runaway reply cannot fill the volume.
function trim(value, depth = 0) {
  if (typeof value === 'string') return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}\n[cut: ${value.length - MAX_TEXT} more characters]` : value;
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (!value || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => trim(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trim(item, depth + 1)]));
}

let counter = 0;
export function emit(id, event) {
  if (!id || !ID.test(id)) return null;
  const seq = event.t === 'call' ? (counter += 1) : event.seq;
  try { appendFileSync(fileOf(id), JSON.stringify(trim({ at: iso(), ...event, ...(seq ? { seq } : {}) })) + '\n'); } catch (error) { console.error('trace failed', error); }
  return seq || null;
}

export function begin(id, run) {
  if (!ID.test(String(id))) return;
  try {
    mkdirSync(dir(), { recursive: true });
    const old = readdirSync(dir()).filter(name => name.endsWith('.ndjson')).sort();
    for (const name of old.slice(0, Math.max(0, old.length - KEEP))) for (const file of [name, name.replace(/\.ndjson$/, '.json')]) rmSync(join(dir(), file), { force: true });
  } catch (error) { console.error('trace failed', error); }
  emit(id, { t: 'run', id, ...run });
}

export function end(id, outcome) {
  emit(id, { t: 'end', ...outcome });
  const summary = summarise(id);
  if (summary) { try { writeFileSync(summaryOf(id), JSON.stringify(summary)); } catch {} }
}

function lines(id) {
  let raw = '';
  try { raw = readFileSync(fileOf(id), 'utf8'); } catch { return null; }
  const events = [];
  for (const line of raw.split('\n')) { if (line) { try { events.push(JSON.parse(line)); } catch {} } }
  return events;
}

// The run in a few figures, for the list. `status` is 'running' until an end line is written.
function summarise(id) {
  const events = lines(id);
  if (!events?.length) return null;
  const run = events.find(event => event.t === 'run') || {};
  const ended = events.findLast(event => event.t === 'end');
  const calls = events.filter(event => event.t === 'call');
  const done = events.filter(event => event.t === 'done');
  const chapters = [...new Set(calls.map(call => call.chapter).filter(n => n != null))];
  return {
    id, kind: run.kind || 'job', input: run.input || {}, storyStarted: run.storyStarted || null, storyTitle: run.storyTitle || null,
    chapter: chapters.length ? chapters.at(-1) : run.input?.chapter ?? null,
    startedAt: run.at || events[0].at, endedAt: ended?.at || null, lastAt: events.at(-1).at,
    status: ended ? ended.status : 'running', error: ended?.error || null,
    calls: calls.length, failed: done.filter(event => !event.ok).length, open: calls.length - done.length,
    costUsd: Math.round(done.reduce((total, event) => total + (event.costUsd || 0), 0) * 1e6) / 1e6,
    steps: [...new Set(calls.map(call => call.step))], recorded: true,
  };
}

// Newest first. `statusOf(id)` says what became of a job that never wrote its end line (its
// instance was recycled): such a run is closed here, once, as lost.
export function listRuns(statusOf = () => null) {
  let names = [];
  try { names = readdirSync(dir()).filter(name => name.endsWith('.ndjson')); } catch {}
  const runs = [];
  for (const name of names.sort().reverse()) {
    const id = name.replace(/\.ndjson$/, '');
    let summary = null;
    try { summary = JSON.parse(readFileSync(summaryOf(id), 'utf8')); } catch {}
    if (!summary) {
      summary = summarise(id);
      if (summary?.status === 'running') {
        const status = statusOf(id);
        if (status && status !== 'running') {
          summary = { ...summary, status: status === 'done' ? 'done' : 'lost', endedAt: summary.lastAt, error: status === 'done' ? null : 'The job stopped without finishing (its server instance was replaced, usually by a deploy).' };
          try { writeFileSync(summaryOf(id), JSON.stringify(summary)); } catch {}
        }
      }
    }
    if (summary) runs.push(summary);
  }
  return runs;
}

// One run: its figures and its lines from `after` on (the desk asks for what it has not seen).
export function readRun(id, after = 0) {
  if (!ID.test(String(id))) return null;
  const events = lines(id);
  if (!events) return null;
  let summary = null;
  try { summary = JSON.parse(readFileSync(summaryOf(id), 'utf8')); } catch {}
  const from = Number.isInteger(after) && after > 0 ? after : 0;
  return { run: summary || summarise(id), events: events.slice(from), next: events.length };
}
