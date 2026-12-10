// A new story with both founding features on: the vote's options are written fresh, and the
// pitch offers three people for every part, of whom the readers pick one.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();

const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-casting-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  VOTE_REQUESTS_PER_MINUTE: '80', DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4) }] }),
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
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { const state = (await call('/api/admin/state')).body; if (check(state)) return state; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}
const system = pattern => stub.calls.filter(item => pattern.test(item.body.messages?.[0]?.content || ''));

try {
  cookie = (await call('/api/admin/login', { name: 'tester', key: KEY })).setCookie.split(';')[0];
  await call('/api/story'); // wakes the engine, which starts the built-in story
  await until(state => state.story && !state.jobRunning && state.story.current >= 1, 'the seed story');

  // A new founding vote: its options are written first, and nobody can vote before they are.
  assert.equal((await call('/api/admin/restart', { mode: 'genesis' })).status, 200);
  let state = await until(s => s.story.status === 'genesis' && s.genesis && !s.genesis.writing && !s.jobRunning, 'the fresh options');
  const page = (await call('/api/story')).body;
  const byId = Object.fromEntries(page.genesis.questions.map(question => [question.id, question]));
  assert.deepEqual(byId.era.options.map(option => option.label), ['Age 1', 'Age 2', 'Age 3', 'Age 4']);
  assert.equal(byId.against.options[0].label, 'A ruthless institution'); // an unusable reply keeps the built-in options
  assert.equal(byId.style.options[0].label, 'Bold ink, flat colour');    // fixed questions stay fixed
  assert.equal(page.genesis.questions.length, 12);
  assert.equal(system(/You write the options readers vote on/).length, 1);
  assert.equal((await call('/api/vote', { genesis: 'era', option: 3, label: 'Age 4' })).status, 200);
  assert.equal((await call('/api/vote', { genesis: 'era', option: 3, label: 'An age of myth' })).status, 409);

  // The pitch: three people for the first part, painted side by side; a clashing name is dropped.
  assert.equal((await call('/api/admin/genesis/close', {})).status, 200);
  state = await until(s => s.story.status === 'pitch' && !s.jobRunning, 'the pitch');
  assert.match(system(/You are the world-builder/).at(-1).body.messages[1].content, /Age 4\. What Age 4 means/);
  let pitch = (await call('/api/story')).body.pitch;
  assert.equal(pitch.sheet, null);
  assert.equal(pitch.concept.startsWith('A city where a guild sells the hours'), true);
  assert.deepEqual(pitch.casting.map(slot => slot.candidates.map(candidate => candidate.name)), [['Ines Varga', 'Tobias Okoro', 'Hedda Lund'], ['Pilot', 'Cog']]);
  assert.match(pitch.casting[0].image, /^\/media\/salt-lantern\/lineup-1-0-[0-9a-f]{6}\.(png|jpg)$/);
  assert.equal((await fetch(base + pitch.casting[0].image)).status, 200);
  assert.equal(pitch.casting[0].candidates[1].sheet.abilities.strength, 14);

  // Readers pick; a stale name or an unknown candidate is refused.
  assert.equal((await call('/api/vote', { hero: 0, option: 1, label: 'Tobias Okoro' })).body.pitch.casting[0].myVote, 1);
  assert.equal((await call('/api/vote', { hero: 0, option: 1, label: 'Somebody Else' })).status, 409);
  assert.equal((await call('/api/vote', { hero: 1, option: 5 })).status, 400);
  assert.equal((await call('/api/vote', { hero: 7, option: 0 })).status, 400);

  // Kept: the winners are the cast, the story's words follow, and the cast picture shows them.
  assert.equal((await call('/api/admin/pitch/proceed', {})).status, 200);
  state = await until(s => s.story.status === 'running' && s.story.current === 1 && !s.jobRunning, 'chapter one');
  assert.deepEqual(state.story.cast.map(member => member.name), ['Tobias Okoro', 'Pilot']);
  assert.equal(state.story.cast[0].role, 'lead');
  assert.equal(state.story.cast[0].sheet.kind, 'man');
  assert.match(state.story.backstory, /Tobias stole one back/);
  assert.doesNotMatch(state.story.backstory, /Ines/);
  assert.equal(system(/after a change of cast/).length, 1);
  assert.match(stub.calls.findLast(item => /Character model sheet/.test(item.body.prompt || JSON.stringify(item.body))).body.prompt || '', /green canvas apron/);
  assert.match(system(/You are the narrator/).at(-1).body.messages[1].content, /Tobias Okoro \(lead\)/);
  console.log('ok: casting');
} finally {
  server.close();
  stub.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
