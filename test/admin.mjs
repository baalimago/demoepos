// The director's desk against a stub OpenRouter: sign-in from bcrypt hashes, session checks,
// manual generation with the director's own storyline, the review gate, ballot edit rules.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';

const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-admin-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4) }, { name: 'broken', hash: 'not-a-hash' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body, headers = {}) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie, ...headers } }
    : { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null), setCookie: response.headers.get('set-cookie') };
}
const story = async () => (await call('/api/story')).body;
async function until(check, label) {
  for (let i = 0; i < 200; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const currentOf = state => state.chapters.find(chapter => chapter.n === state.story.current);

try {
  // No session, no entry: every admin route but login refuses.
  assert.equal((await call('/api/admin/state')).status, 401);
  assert.equal((await call('/api/admin/generate', {})).status, 401);
  assert.equal((await call('/api/admin/restart', {})).status, 401);
  assert.equal((await call('/api/admin/login', { key: 'wrong-key-123' })).status, 401);
  assert.equal((await call('/api/admin/login', { key: '' })).status, 401);
  cookie = `admin=${'0'.repeat(64)}`;
  assert.equal((await call('/api/admin/state')).status, 401); // a made-up session token
  cookie = '';

  const login = await call('/api/admin/login', { key: KEY });
  assert.equal(login.status, 200);
  assert.equal(login.body.name, 'tester');
  assert.match(login.setCookie, /HttpOnly; SameSite=Strict; Secure/);
  cookie = login.setCookie.split(';')[0];
  assert.equal((await call('/api/admin/dials', { review: true }, { origin: 'https://evil.example' })).status, 403); // cross-site write
  assert.equal((await fetch(`${base}/api/admin/pause`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(`${base}/admin`)).status, 200);

  // Start the story and wait for chapter 1's poll.
  await fetch(`${base}/api/tick`, { method: 'POST' });
  let state = await until(s => s.story && currentOf(s)?.state === 'open', 'chapter 1 poll');
  assert.equal(state.admin, 'tester');

  // Cost telemetry: every OpenRouter call is in the ledger with the cost it reported.
  // The stub charges 0.04 per image, 0.01 per chat call and 0.002 per vision call.
  assert.equal(state.costs.totalUsd, 0.176); // sheet, write, 3 pictures, 3 looks
  assert.equal(state.costs.monthUsd, 0.176);
  assert.equal(state.costs.budgetUsd, 35);
  assert.equal(state.costs.calls, 8);
  assert.equal(state.costs.unreportedCalls, 0);
  assert.deepEqual(state.costs.byChapter['1'], { usd: 0.136, calls: 7, text: 0.01, art: 0.12, vision: 0.006, other: 0 });
  assert.equal(state.costs.byChapter.setup.art, 0.04);
  // Each picture is checked right after it is painted; panels 2 and 3 run side by side.
  assert.deepEqual(state.costs.recent.map(entry => entry.step).sort(), ['look', 'look', 'look', 'paint', 'paint', 'paint', 'sheet', 'write']);
  assert.deepEqual(state.costs.recent.slice(-3).map(entry => entry.step), ['paint', 'write', 'sheet']);
  assert.equal(state.costs.recent[6].promptTokens, 1200);
  assert.equal(state.costs.recent[6].generationId, 'gen-stub');
  assert.equal(currentOf(state).images.length, 3);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).engine.spendUsd, 0.176);

  // Ballot edits: an option with votes is locked, one without can change, a fourth can be added.
  const voter = await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: 1, option: 0 }) });
  assert.equal(voter.status, 200);
  assert.equal((await call('/api/admin/option', { index: 0, label: 'Changed after the fact' })).status, 409);
  assert.equal((await call('/api/admin/option', { index: 1, label: 'Sing to the lantern', detail: 'It might sing back.' })).status, 200);
  assert.equal((await call('/api/admin/option', { index: 3, label: 'A fourth way' })).status, 200);
  assert.equal((await call('/api/admin/option', { index: 4, label: 'A fifth way' })).status, 409);
  state = (await call('/api/admin/state')).body;
  assert.deepEqual(currentOf(state).counts, [1, 0, 0, 0]);
  assert.equal((await story()).ballot.options[1].label, 'Sing to the lantern');

  // Direction and the review gate.
  assert.equal((await call('/api/admin/dials', { review: true, direction: 'Build toward a drowned fleet.', nextNote: 'A storm hits.', pollMinutes: 45 })).status, 200);
  assert.equal((await call('/api/admin/dials', { pollMinutes: 0 })).status, 400);

  // Manual generation with the director's own storyline.
  assert.equal((await call('/api/admin/generate', { custom: { label: '' } })).status, 400);
  const callsBefore = stub.calls.length;
  const generated = await call('/api/admin/generate', { custom: { label: 'Sink the skiff on purpose', detail: 'No boat, no evidence.' }, note: 'Keep it wet.' });
  assert.equal(generated.status, 200);
  assert.ok(generated.body.job);
  assert.equal((await call('/api/admin/generate', {})).status, 409); // a job is running, or no open poll
  state = await until(s => currentOf(s)?.state === 'review', 'the draft');
  const draft = currentOf(state);
  assert.equal(draft.n, 2);
  assert.equal(draft.chosen.by, 'director');
  assert.equal(draft.chosen.label, 'Sink the skiff on purpose');
  const prompt = stub.calls.slice(callsBefore).find(c => c.path.endsWith('/chat/completions')).body.messages[1].content;
  assert.match(prompt, /Build toward a drowned fleet/);
  assert.match(prompt, /A storm hits\./);
  assert.match(prompt, /Keep it wet\./);
  assert.match(prompt, /THE READERS VOTED: "Sink the skiff on purpose"/);

  // Readers do not see a draft, cannot vote on it, and the tick does not publish it.
  let view = await story();
  assert.equal(view.chapters.length, 1);
  assert.equal(view.ballot, null);
  assert.equal(view.generating, true);
  assert.ok(!JSON.stringify(view).includes('Stub chapter 2'));
  assert.equal((await fetch(`${base}/api/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: 2, option: 0 }) })).status, 409);
  assert.deepEqual((await (await fetch(`${base}/api/tick`, { method: 'POST' })).json()).dispatched, []);

  // Edit, reject a broken edit, publish.
  const edited = { ...draft.script, title: 'The Director Cut', panels: draft.script.panels.map(panel => ({ ...panel })) };
  assert.equal((await call('/api/admin/draft/save', { script: { ...edited, options: [] } })).status, 400);
  assert.equal((await call('/api/admin/draft/save', { script: edited })).status, 200);
  assert.equal((await call('/api/admin/draft/publish', {})).status, 200);
  view = await story();
  assert.equal(view.chapters[1].title, 'The Director Cut');
  assert.equal(view.chapters[1].chosen.by, 'director');
  assert.equal(view.ballot.chapter, 2);
  state = (await call('/api/admin/state')).body;
  assert.equal(state.story.nextNote, ''); // the one-off note is spent
  assert.equal(state.story.pollMinutes, 45);
  assert.ok(Date.parse(view.ballot.closesAt) - Date.now() > 40 * 60_000);
  assert.equal((await call('/api/admin/draft/publish', {})).status, 409);

  // Rewrite sends a draft back; pause stops ticks; sign-out ends the session.
  assert.equal((await call('/api/admin/generate', { option: 2 })).status, 200);
  await until(s => currentOf(s)?.n === 3 && currentOf(s).state === 'review', 'draft 3');
  assert.equal((await call('/api/admin/draft/rewrite', { note: 'More dread.' })).status, 200);
  state = await until(s => currentOf(s)?.state === 'review' && !s.jobRunning, 'rewritten draft 3');
  assert.equal(currentOf(state).directorNote, 'More dread.');
  assert.equal(currentOf(state).chosen.by, 'director');
  assert.equal((await call('/api/admin/pause', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'paused');
  assert.equal((await call('/api/admin/resume', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'running');
  // Turning approval off releases the waiting draft.
  assert.equal((await call('/api/admin/dials', { review: false })).status, 200);
  assert.equal((await story()).ballot.chapter, 3);
  assert.equal((await call('/api/admin/generate', { option: null })).status, 400);
  // The budget: once the ledger reaches it, the next tick pauses the story instead of spending.
  assert.equal((await call('/api/admin/dials', { budgetUsd: 0.01 })).status, 200);
  await fetch(`${base}/api/tick`, { method: 'POST' });
  state = (await call('/api/admin/state')).body;
  assert.equal(state.story.status, 'paused');
  assert.match(state.story.error, /budget/i);
  assert.equal((await call('/api/admin/dials', { budgetUsd: 50 })).status, 200);
  assert.equal((await call('/api/admin/resume', {})).status, 200);
  assert.equal((await call('/api/admin/state')).body.story.status, 'running');
  // A stranger's wrong keys lock out the stranger, not the director.
  for (let i = 0; i < 12; i += 1) await call('/api/admin/login', { key: 'x' }, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal((await call('/api/admin/login', { key: KEY }, { 'x-forwarded-for': '203.0.113.9' })).status, 429);
  assert.equal((await call('/api/admin/login', { key: KEY }, { 'x-forwarded-for': '198.51.100.7' })).status, 200);
  assert.equal((await call('/api/admin/dials', {}, { origin: 'null' })).status, 403);
  assert.equal((await call('/api/admin/logout', {})).status, 200);
  assert.equal((await call('/api/admin/state')).status, 401);
  console.log('ok: admin');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
}
