// The archive shelf: a hidden archived story leaves the public list and its page, and comes
// back when shown again; the desk list keeps it with its flag.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-archive-'));
Object.assign(process.env, { DATA_DIR: dataDir });
for (const [id, title] of [['archive-20261210182148', 'Four Kilometres of Iron'], ['archive-20261209173459', 'The Salt Lantern']]) {
  mkdirSync(join(dataDir, 'stories', id, 'chapters'), { recursive: true });
  writeFileSync(join(dataDir, 'stories', id, 'story.json'), JSON.stringify({ id: 'old', title, tagline: '', current: 1, createdAt: '2026-12-09T00:00:00Z' }));
}
const { createServer } = await import('../server/server.mjs');
const engine = await import('../server/engine.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const shelf = async () => (await (await fetch(`${base}/api/archive`)).json()).stories.map(story => story.title);

try {
  assert.deepEqual(await shelf(), ['Four Kilometres of Iron', 'The Salt Lantern']);
  const before = readFileSync(join(dataDir, 'stories', 'archive-20261209173459', 'story.json'), 'utf8');
  engine.setArchiveShown('archive-20261209173459', false);
  assert.deepEqual(await shelf(), ['Four Kilometres of Iron']);
  assert.equal((await fetch(`${base}/api/archive/archive-20261209173459`)).status, 404);
  assert.equal((await fetch(`${base}/api/archive/archive-20261210182148`)).status, 200);
  assert.equal(engine.listArchive().find(story => story.title === 'The Salt Lantern').hidden, true);
  assert.equal(readFileSync(join(dataDir, 'stories', 'archive-20261209173459', 'story.json'), 'utf8'), before, 'story.json is never rewritten');
  assert.ok(engine.archiveView('archive-20261209173459', { staff: true }));
  engine.setArchiveShown('archive-20261209173459', true);
  assert.deepEqual(await shelf(), ['Four Kilometres of Iron', 'The Salt Lantern']);
  assert.throws(() => engine.setArchiveShown('archive-20991231000000', false));
  console.log('archive ok');
} finally { server.close(); }
process.exit(0);
