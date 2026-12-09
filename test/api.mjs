// Starts the server on a free port with a temporary data dir and checks the public endpoints.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-'));
process.env.DATA_DIR = dataDir;
const { createServer } = await import('../server/server.mjs');
const { startJob, getJob } = await import('../server/jobs.mjs');

const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = path => fetch(base + path);

try {
  assert.equal(await (await get('/healthz')).text(), 'ok');
  // No story yet: the page still carries share tags, without a picture.
  const bare = await (await get('/')).text();
  assert.match(bare, /<meta property="og:title" content="Demoepos · A comic you steer">/);
  assert.match(bare, /<meta name="twitter:card" content="summary">/);

  let status = await (await get('/api/status')).json();
  assert.equal(status.app, 'demoepos');
  assert.equal(status.lastTick, null);
  assert.equal(status.openrouter.keyConfigured, false);

  assert.equal((await get('/api/tick')).status, 405);
  const first = await fetch(base + '/api/tick', { method: 'POST' });
  assert.equal(first.status, 202);
  assert.deepEqual((await first.json()).dispatched, []);
  await fetch(base + '/api/tick', { method: 'POST' });
  status = await (await get('/api/status')).json();
  assert.equal(status.lastTick.count, 2);

  const id = startJob('test', { n: 1 }, async ({ log }) => { log({ msg: 'working' }); return 42; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(getJob(id).status, 'done');
  assert.equal(getJob(id).result, 42);
  assert.equal((await (await get(`/api/jobs/${id}`)).json()).result, 42);
  assert.equal((await get('/api/jobs/nope')).status, 404);

  const page = await get('/');
  assert.match(await page.text(), /Demoepos/);
  assert.equal((await get('/../package.json')).status, 404);
  console.log('ok: api');
} finally {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
}
