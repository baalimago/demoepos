// A prose-first chapter that fails stops the story at once instead of trying again (Lorentz
// 2026-12-14: every failure is wasted money), and resuming it reuses the steps already paid for.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
let cutFails = true;
const stub = await startStub({ fail: call => cutFails && /You turn a chapter of a serial novel/.test(call.body?.messages?.[0]?.content || '') });
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-novel-stop-'));
const KEY = 'correct-horse-battery';
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', POLL_STYLE: 'questions', FOUNDING_OPTIONS: 'fixed', HERO_PICKS: 'off',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync(KEY, 4), role: 'owner' }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let cookie = '';
async function call(path, body) {
  const response = await fetch(base + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null), setCookie: response.headers.get('set-cookie') };
}
async function until(check, label) {
  for (let i = 0; i < 400; i += 1) { await fetch(`${base}/api/tick`, { method: 'POST' }); const view = (await call('/api/story')).body; if (check(view)) return view; await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}

try {
  const login = await call('/api/admin/login', { name: 'tester', key: KEY });
  cookie = login.setCookie.split(';')[0];
  assert.equal((await call('/api/admin/novel/start', { choices: ['The genre: Mystery.', 'The age: medieval.'] })).status, 200);
  const novelist = () => stub.calls.filter(c => /You are the novelist writing/.test(c.body?.messages?.[0]?.content || '')).length;
  const cuts = () => stub.calls.filter(c => /You turn a chapter of a serial novel/.test(c.body?.messages?.[0]?.content || '')).length;
  // The page cut fails (both of its tries): the story pauses after ONE attempt.
  for (let i = 0; i < 400; i += 1) { await fetch(`${base}/api/tick`, { method: 'POST' }); const s = (await call('/api/status')).body; if (s.engine?.status === 'paused') break; await sleep(25); }
  const status = (await call('/api/status')).body;
  assert.equal(status.engine.status, 'paused');
  assert.match(status.engine.lastError || '', /stub: forced failure/);
  assert.equal(status.engine.attempts, 1);
  assert.equal(novelist(), 1);
  assert.equal(cuts(), 2);
  for (let i = 0; i < 20; i += 1) { await fetch(`${base}/api/tick`, { method: 'POST' }); await sleep(25); }
  assert.equal(cuts(), 2, 'a paused story does not try again by itself');
  // Fixed and resumed: the prose is not written (or paid for) again.
  cutFails = false;
  assert.equal((await call('/api/admin/resume', {})).status, 200);
  const view = await until(v => v.chapters?.length === 1 && v.ballot, 'chapter 1');
  assert.equal(view.chapters[0].title, 'The Scale');
  assert.equal(novelist(), 1);
  assert.equal(cuts(), 3);
  console.log('novel-stop: ok');
} finally {
  server.close();
  stub.close();
  await database.stop();
  process.exit(process.exitCode || 0);
}
