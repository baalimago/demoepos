// The pipeline view: every run is recorded step by step (what each model was sent, what came
// back, what the code decided), read by the desk while it runs and afterwards; a run from before
// the recording is rebuilt from the cost ledger; one panel can be painted again with a note.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub({ catalogue: true, anatomy: n => n === 1 }); // the first picture has a third arm, so it is painted again
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-pipeline-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const currentOf = state => state.chapters.find(chapter => chapter.n === state.story.current);
// Trace lines folded the way the desk folds them.
function steps(events) {
  const bySeq = new Map(), list = [];
  for (const event of events) {
    if (event.t === 'call') { const step = { ...event, marks: [] }; bySeq.set(event.seq, step); list.push(step); }
    else if (event.t === 'done') bySeq.get(event.seq).done = event;
    else if (event.t === 'mark') bySeq.get(event.seq).marks.push(event);
    else if (event.t === 'note') list.push(event);
  }
  return list;
}
const verdicts = step => step.marks.map(mark => mark.verdict).filter(Boolean);

try {
  assert.equal((await call('/api/admin/runs')).status, 401); // the desk only
  assert.equal((await call('/api/admin/run?id=20261210-00000000')).status, 401);
  cookie = (await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'tester', key: KEY }) })).headers.get('set-cookie').split(';')[0];
  assert.deepEqual((await call('/api/admin/runs')).body.runs, []);

  await fetch(`${base}/api/tick`, { method: 'POST' });
  let state = await until(s => s.story && currentOf(s)?.state === 'open' && !s.jobRunning, 'chapter 1 poll');

  // One run, with its figures; they agree with the cost ledger.
  let list = (await call('/api/admin/runs')).body;
  assert.equal(list.runs.length, 1);
  const first = list.runs[0];
  assert.deepEqual([first.status, first.recorded, first.label, first.storyTitle, first.chapter, first.by, first.open], ['done', true, 'Cast and chapter 1', 'The Salt Lantern', 1, 'clock', 0]);
  assert.equal(first.calls, state.costs.calls);
  assert.ok(Math.abs(first.costUsd - state.costs.totalUsd) < 1e-9);
  assert.ok(list.stages.some(stage => stage.id === 'judge' && stage.label === 'Judge of realism'));

  const run = (await call(`/api/admin/run?id=${first.id}`)).body;
  assert.deepEqual([run.run.newest, run.run.chapterState, run.run.hasVotes], [true, 'open', false]);
  assert.equal(run.events[0].t, 'run');
  assert.equal(run.events.at(-1).t, 'end');
  assert.equal(run.next, run.events.length);
  const all = steps(run.events);
  const of = (step, panel) => all.filter(item => item.t === 'call' && item.step === step && (panel == null || item.panel === panel));

  // Every call carries what was sent and what came back, in words; pictures are named, never embedded.
  const raw = JSON.stringify(run.events);
  assert.doesNotMatch(raw, /base64|test-key/);
  assert.ok(raw.length < 400_000, `a chapter's trace stays small (${raw.length})`);
  const [planner] = of('plan'), [judge] = of('judge');
  assert.match(planner.request.system, /You plan one chapter/);
  assert.match(planner.request.user, /STORY: The Salt Lantern/);
  assert.equal(planner.request.settings.model, 'google/gemini-4-neon');
  assert.match(planner.done.response.text, /"courses"/);
  assert.equal(planner.done.costUsd, 0.003);
  assert.match(judge.request.user, /THE POSSIBLE COURSES/);
  assert.deepEqual(verdicts(judge), ['accepted']);
  assert.match(judge.marks[0].why, /Course 2 was chosen/);

  // The narrator was sent back once by the sceptical reader, and the trace says so.
  const writes = of('write');
  assert.equal(writes.length, 2);
  assert.match(writes[0].request.user, /THE COURSE OF THIS CHAPTER/);
  assert.deepEqual(verdicts(writes[0]), ['rejected']);
  assert.match(writes[0].marks[0].why, /^Sent back: a sceptical reader/);
  assert.deepEqual(verdicts(of('check')[0]), ['redo']);
  assert.match(writes[1].request.user, /Your previous reply was rejected/);
  assert.deepEqual(verdicts(writes[1]), ['accepted']);

  // Panel 1: painted, found flawed, painted again; the first picture is thrown away, the second kept.
  const paints = [...of('paint', 1), ...of('repaint', 1)];
  assert.equal(paints.length, 2);
  assert.deepEqual(verdicts(paints[0]), ['discarded']);
  assert.deepEqual(verdicts(paints[1]), ['kept']);
  assert.match(paints[0].marks.find(mark => mark.flaws).flaws.join(' '), /3 arms/);
  assert.equal(paints[0].request.pictures.length, 2);
  assert.equal(paints[0].request.pictures[0].what, 'the cast sheet');
  assert.equal(paints[0].request.pictures[1].what, 'the floor plan of this panel');
  assert.equal((await fetch(base + run.run.media + paints[0].request.pictures[1].file)).status, 200); // the plan the painter got can be looked at
  assert.match(paints[0].request.pictures[0].file, /^sheet-[0-9a-f]{6}\.png$/); // never the same address as another story's sheet: pictures are cached for a year
  assert.match(paints[1].request.prompt, /thrown away for: /);
  for (const paint of paints) assert.equal((await fetch(base + run.run.media + paint.marks.find(mark => mark.file).file)).status, 200); // both pictures can still be looked at
  const looks = of('look', 1);
  assert.deepEqual(looks.map(look => verdicts(look)[0]), ['flawed', 'clean']);
  assert.match(looks[0].request.pictures[0].what, /panel 1 as painted/);
  assert.equal(of('paint', 2)[0].request.pictures.length, 2); // the cast sheet and the plan

  // What the code decided without a model is on the record too.
  const notes = all.filter(item => item.t === 'note').map(note => note.title);
  assert.deepEqual(notes, ['A first chapter', 'Set by code before writing', 'Staging checked against the floor plan', 'Logic check: illogical actions were rewritten', 'Shot check: lines the camera could not show were rewritten', 'Published, the poll is open']);
  assert.ok(all.find(item => item.title === 'Set by code before writing').data.tempo);
  assert.deepEqual(run.events.filter(event => event.t === 'phase').map(event => event.id), ['cast', 'write', 'paint', 'publish']);

  // Following a run: only the lines after what the desk already has.
  const rest = (await call(`/api/admin/run?id=${first.id}&after=${run.next - 3}`)).body;
  assert.equal(rest.events.length, 3);
  assert.equal(rest.next, run.next);
  assert.equal((await call('/api/admin/run?id=nope')).status, 404);
  assert.equal((await call('/api/admin/run?id=20200101-0badc0de')).status, 404);

  // Chapter 2 starts from a vote: the decision and the dice are the run's first step.
  // Nobody voted: the desk may not let the narrator write a chapter for no one (Lorentz, 2026-12-12).
  const empty = await call('/api/admin/generate', {});
  assert.equal(empty.status, 409);
  assert.match(empty.body.error, /Nobody has voted/);
  assert.equal((await call('/api/admin/generate', { picks: [null, null, null] })).status, 409);
  assert.equal((await call('/api/admin/generate', { picks: [0, null, null] })).status, 200);
  state = await until(s => s.story.current === 2 && currentOf(s)?.state === 'open' && !s.jobRunning, 'chapter 2 poll');
  list = (await call('/api/admin/runs')).body;
  assert.deepEqual(list.runs.map(item => [item.label, item.by]), [['Chapter 2', 'director'], ['Cast and chapter 1', 'clock']]);
  const second = (await call(`/api/admin/run?id=${list.runs[0].id}`)).body;
  const decided = steps(second.events)[0];
  assert.equal(decided.title, 'What the readers decided, and the dice');
  assert.ok(decided.data.d20 >= 1 && decided.data.d20 <= 20);
  assert.equal((await call(`/api/admin/run?id=${first.id}`)).body.run.newest, false); // chapter 1 is no longer the newest

  // Correcting one picture: panel 2 of chapter 1 again, with the director's words to the painter.
  const before = stub.calls.length;
  const old = (await call('/api/story')).body.chapters[0].panels.map(panel => panel.image.src);
  assert.equal((await call('/api/admin/repaint', { chapter: 1, panel: 9 })).status, 400);
  assert.equal((await call('/api/admin/repaint', { chapter: 1, panel: 2, note: 'Odo is twice as tall as Mara.' })).status, 200);
  await until(s => !s.jobRunning, 'the repaint');
  const painted = stub.calls.slice(before).filter(c => c.path.endsWith('/images'));
  assert.equal(painted.length, 1);
  assert.match(painted[0].body.prompt, /The director asks for this change, which comes first: [^\n]*Odo is twice as tall as Mara\./);
  assert.equal(painted[0].body.input_references.length, 2); // still painted from the cast sheet and the plan
  const now = (await call('/api/story')).body.chapters[0].panels.map(panel => panel.image.src);
  assert.equal(now[0], old[0]); assert.notEqual(now[1], old[1]); assert.equal(now[2], old[2]);
  list = (await call('/api/admin/runs')).body;
  assert.deepEqual([list.runs[0].label, list.runs[0].by, list.runs[0].input.note, list.runs[0].calls], ['Repaint of panel 2, chapter 1', 'director', 'Odo is twice as tall as Mara.', 2]);
  const third = steps((await call(`/api/admin/run?id=${list.runs[0].id}`)).body.events);
  assert.equal(third[0].title, 'The director asked for panel 2 again');
  assert.deepEqual(verdicts(third[1]), ['kept']);

  // A run from before the recording: rebuilt from the ledger, marked as such, with what the chapter kept.
  rmSync(join(dataDir, 'traces', `${first.id}.ndjson`)); rmSync(join(dataDir, 'traces', `${first.id}.json`));
  list = (await call('/api/admin/runs')).body;
  const rebuilt = list.runs.find(item => item.id === first.id);
  assert.deepEqual([rebuilt.recorded, rebuilt.calls, rebuilt.label, rebuilt.storyTitle, rebuilt.status], [false, first.calls, 'Cast and chapter 1', 'The Salt Lantern', 'done']);
  const ledger = (await call(`/api/admin/run?id=${first.id}`)).body;
  const calls = steps(ledger.events).filter(item => item.t === 'call');
  assert.equal(calls.length, first.calls);
  assert.ok(calls.every(item => item.request === null && item.done.response === null));
  const thrown = calls.find(item => item.step === 'paint' && item.panel === 1);
  assert.deepEqual(verdicts(thrown), ['discarded']);
  assert.equal((await fetch(base + thrown.marks[0].src)).status, 200);
  assert.equal(steps(ledger.events).find(item => item.t === 'note').data.script.title, 'Stub chapter 1');
  // Ledger lines from before jobs were written down are grouped by story and chapter, and a call
  // that belongs to no kept story is still listed.
  appendFileSync(join(dataDir, 'costs.ndjson'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', story: 'salt-lantern', storyStarted: '2026-01-01T00:00:00.000Z', chapter: 3, step: 'write', api: '/chat/completions', ok: true, model: 'a/b', costUsd: 0.5, ms: 1000 }) + '\n');
  list = (await call('/api/admin/runs')).body;
  const stray = list.runs.at(-1);
  assert.deepEqual([stray.recorded, stray.label, stray.storyTitle, stray.costUsd], [false, 'Chapter 3', 'A story that was not kept', 0.5]);
  assert.match(stray.id, /^old-\d+$/);
  assert.equal((await call(`/api/admin/run?id=${stray.id}`)).body.events.filter(event => event.t === 'call').length, 1);

  // A new story archives the old one; its runs stay on the list, pictures and all.
  assert.equal((await call('/api/admin/restart', { mode: 'seed' })).status, 200);
  await until(s => s.story && currentOf(s)?.state === 'open' && !s.jobRunning, 'the new story');
  list = (await call('/api/admin/runs')).body;
  assert.equal(list.runs.filter(item => item.recorded).length, 3);
  const archived = list.runs.find(item => item.label === 'Chapter 2');
  assert.match(archived.media, /^\/media\/archive-\d{14}\/$/);
  const kept = steps((await call(`/api/admin/run?id=${archived.id}`)).body.events).find(item => item.step === 'paint' && item.panel === 1);
  assert.equal((await fetch(base + archived.media + kept.marks.find(mark => mark.file).file)).status, 200);
  assert.equal((await call(`/api/admin/run?id=${archived.id}`)).body.run.chapterState, null); // nothing to change in an archived story
  assert.ok(readdirSync(join(dataDir, 'traces')).length >= 6);

  console.log('ok: pipeline');
} finally {
  server.close();
  stub.close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
