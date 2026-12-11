// The consistency benchmark: the hand-written story is painted by the live painting pipeline in
// its own folder (the live story is untouched), then judged chapter by chapter.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub({ mustMiss: n => n === 2 });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-bench-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'decision', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off', PIPELINE: 'full',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const { BENCH_CHAPTERS, BENCH_STORY, benchLevel, benchRaw, benchStatements } = await import('../server/bench.mjs');
const { validateScript } = await import('../server/engine.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: base }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));

try {
  // The hand-written chapters pass the narrator's own strict checks, staging included.
  let start = [], plan = null;
  for (const chapter of BENCH_CHAPTERS) {
    if (chapter.plan !== plan) start = [];
    const script = validateScript(benchRaw(chapter), { last: true, strict: true, known: BENCH_STORY.title, cast: BENCH_STORY.cast.map(c => c.name), level: benchLevel(chapter.plan), start, layout: chapter.layout });
    start = script.panels.at(-1).stage.who; plan = chapter.plan;
    for (const panel of chapter.panels) assert.ok(panel.must.length <= 3 && panel.truth.length >= 1);
  }

  cookie = (await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'tester', key: KEY }) })).headers.get('set-cookie').split(';')[0];
  const empty = await call('/api/admin/bench');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.runs.length, 0);
  assert.equal(empty.body.story.chapters.length, 4);

  const started = await call('/api/admin/bench', { chapters: [1, 2], models: { image: 'not a model', vision: 'google/some-vision' } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(started.body.job);
  let view;
  for (let i = 0; i < 600 && !(view = (await call('/api/admin/bench')).body).runs.length; i += 1) await sleep(25);
  assert.equal(view.runs.length, 1, 'a run was recorded');
  const run = view.runs[0];
  assert.deepEqual(run.chapters.map(chapter => chapter.n), [1, 2]);
  assert.deepEqual(run.overrides, { vision: 'google/some-vision' }); // a malformed model id is dropped
  // Six panels painted from the hand-written text with the floor plan; no narrator, planner or designer.
  for (const gone of [/You are the narrator/, /You plan one chapter/, /You are the level designer/, /You are the editor of a community-voted comic/]) assert.equal(system(gone).length, 0, String(gone));
  const paints = stub.calls.filter(item => item.path.endsWith('/images') && /One panel of a comic/.test(item.body.prompt));
  assert.equal(paints.length, 6);
  assert.match(paints[0].body.prompt, /Ines wears her grey jumper/);
  assert.ok(run.chapters.every(chapter => chapter.panels.every(panel => panel.file && existsSync(join(dataDir, 'stories', 'bench', 'img', panel.file)))));
  // The pipeline's own check missed an item once, and the lean edit ran.
  assert.equal(run.score.edited, 1);
  // The judge read each chapter with all its pictures (chapter 2 also gets chapter 1's last panel).
  const judges = system(/strict continuity checker of a comic/);
  assert.equal(judges.length, 2);
  assert.equal(judges[0].body.messages[1].content.filter(part => part.type === 'image_url').length, 3);
  assert.equal(judges[1].body.messages[1].content.filter(part => part.type === 'image_url').length, 4);
  assert.equal(judges[0].body.model, 'google/some-vision');
  const total = benchStatements(BENCH_CHAPTERS[0]).length + benchStatements(BENCH_CHAPTERS[1]).length;
  assert.deepEqual([run.score.statements, run.score.held, run.score.breaks], [total, total - 2, 2]);
  assert.ok(run.costUsd > 0);
  // The live story was never touched, and the run shows in the pipeline list under the benchmark's name.
  assert.equal(existsSync(join(dataDir, 'stories', 'salt-lantern', 'story.json')), false);
  const runs = (await call('/api/admin/runs')).body.runs;
  const listed = runs.find(item => item.id === run.id);
  assert.ok(listed, 'listed in Pipeline');
  assert.match(listed.storyTitle, /^Benchmark: /);
  assert.equal(listed.media, '/media/bench/');
  assert.equal((await fetch(`${base}/media/bench/${run.chapters[0].panels[0].file}`)).status, 200);

  // A second run keeps the cast sheet (fewer things vary between runs).
  const sheets = () => stub.calls.filter(item => item.path.endsWith('/images') && /Character model sheet/.test(item.body.prompt)).length;
  assert.equal(sheets(), 1);
  await call('/api/admin/bench', { chapters: [3] });
  for (let i = 0; i < 600 && (view = (await call('/api/admin/bench')).body).runs.length < 2; i += 1) await sleep(25);
  assert.equal(view.runs.length, 2);
  assert.equal(sheets(), 1);
  assert.equal(view.runs[0].sheet, view.runs[1].sheet);

  // A run whose job died is picked up by the next tick where it stopped: finished pictures are kept.
  const { benchPending } = await import('../server/engine.mjs');
  const { writeFileSync, readFileSync } = await import('node:fs');
  const pendingFile = join(dataDir, 'stories', 'bench', 'pending.json');
  const paintsBefore = stub.calls.filter(item => item.path.endsWith('/images')).length;
  const chapter4 = { run: new Date().toISOString() };
  writeFileSync(pendingFile, JSON.stringify({ at: chapter4.run, pick: [3, 4], ai: {}, jobs: ['20260101-deadbeef'], chapters: [view.runs[0].chapters[0]], tries: 1 }));
  assert.ok(benchPending());
  await fetch(`${base}/api/tick`, { method: 'POST' });
  for (let i = 0; i < 600 && (view = (await call('/api/admin/bench')).body).runs.length < 3; i += 1) await sleep(25);
  assert.equal(view.runs.length, 3, 'the resumed run was recorded');
  assert.deepEqual(view.runs[0].chapters.map(chapter => chapter.n), [3, 4]);
  assert.equal(view.runs[0].jobs.length, 2);
  assert.equal(stub.calls.filter(item => item.path.endsWith('/images')).length - paintsBefore, 3); // only chapter 4 was painted
  assert.equal(benchPending(), null);
  console.log('ok: bench');
} finally {
  server.close();
  await stub.close();
  await database.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
