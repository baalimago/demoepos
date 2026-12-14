// Text calls through OpenRouter's Batch API (server/openrouter.mjs), against the stub: a batched
// call returns the same reply at the batch price and writes one ledger line; a call with a picture
// or outside withBatch() goes the normal way; a job that dies while it waits picks the same batch
// up again without paying twice; a failed batch falls back to the normal call.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';

const stub = await startStub();
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-batch-'));
Object.assign(process.env, { DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, TEXT_BATCH: 'on', BATCH_JSON: 'on', BATCH_POLL_SECONDS: '0.05', BATCH_WAIT_MINUTES: '1' });
const { config } = await import('../server/config.mjs');
const { chatJson, chatText, withBatch, setMeter } = await import('../server/openrouter.mjs');
const ledger = [];
setMeter(line => ledger.push(line));
const keeper = { system: 'You keep the continuity notes of a serial novel. Read the new chapter.', user: 'CHAPTER 1:\nIt rained.' };

try {
  // Outside withBatch: the normal call.
  await chatJson({ step: 'novel-keep', ...keeper });
  assert.equal(stub.calls.filter(c => c.path.endsWith('/batches')).length, 0);
  assert.equal(ledger.at(-1).api, '/chat/completions');

  // Inside: one batch, polled until done, at half the price.
  const made = await withBatch(() => chatJson({ step: 'novel-keep', ...keeper, model: 'google/gemini-4-neon' }));
  assert.equal(made.value.people[0].name, 'Ines Var');
  const batches = stub.calls.filter(c => c.path.endsWith('/batches'));
  assert.equal(batches.length, 1);
  assert.equal(Object.keys(batches[0].body).slice(0, 3).join(','), 'endpoint,model,requests'); // endpoint and model before requests
  assert.equal(batches[0].body.requests[0].body.models, undefined); // one model per batch
  const line = ledger.at(-1);
  assert.equal(line.api, '/batches');
  assert.equal(line.ok, true);
  assert.equal(line.costUsd, 0.001);
  assert.equal(made.cost, 0.001);

  // The same call again (a job dispatched again after Edge dropped it): no new batch, no new ledger line.
  const lines = ledger.length;
  const again = await withBatch(() => chatJson({ step: 'novel-keep', ...keeper, model: 'google/gemini-4-neon' }));
  assert.deepEqual(again.value, made.value);
  assert.equal(stub.calls.filter(c => c.path.endsWith('/batches')).length, 1);
  assert.equal(ledger.length, lines);
  assert.equal(readdirSync(join(dataDir, 'batches')).length, 1);

  // Plain text through a batch too.
  const prose = await withBatch(() => chatText({ step: 'novel-chapter', system: 'You are the novelist writing a long serial novel.', user: 'Write.' }));
  assert.match(prose.text, /^The Scale/);

  // A batched reply the code refuses (here: not JSON) is forgotten, so the same call asks again
  // instead of getting the same refused reply on every later attempt.
  const asked = stub.calls.filter(c => c.path.endsWith('/batches')).length;
  const novelist = { step: 'novel-adapt', system: 'You are the novelist writing a long serial novel.', user: 'Cut it.' };
  await assert.rejects(withBatch(() => chatJson(novelist)), /JSON/);
  await assert.rejects(withBatch(() => chatJson(novelist)), /JSON/);
  assert.equal(stub.calls.filter(c => c.path.endsWith('/batches')).length, asked + 2);

  // A picture never goes in a batch.
  const before = stub.calls.filter(c => c.path.endsWith('/batches')).length;
  await withBatch(() => chatJson({ step: 'look', system: 'You inspect one comic illustration.', user: 'Look.', image: { bytes: Buffer.from('x'), mediaType: 'image/png' } }));
  assert.equal(stub.calls.filter(c => c.path.endsWith('/batches')).length, before);

  // A failed batch: one failed ledger line, then the normal call answers.
  const failing = await startStub({ batchFail: true });
  config.openrouterBase = failing.url;
  const fallback = await withBatch(() => chatJson({ step: 'novel-keep', system: keeper.system, user: 'CHAPTER 2:\nSnow.' }));
  assert.equal(fallback.value.people[0].name, 'Ines Var');
  const [failed, normal] = ledger.slice(-2);
  assert.equal(failed.api, '/batches');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /sent the normal way/);
  assert.equal(normal.api, '/chat/completions');
  assert.equal(failing.calls.filter(c => c.path.endsWith('/batches')).length, 1);
  // Asked again, it does not try the batch a second time.
  await withBatch(() => chatJson({ step: 'novel-keep', system: keeper.system, user: 'CHAPTER 2:\nSnow.' }));
  assert.equal(failing.calls.filter(c => c.path.endsWith('/batches')).length, 1);
  // By default only plain-text calls (the prose) are batched; JSON calls go the normal way.
  config.batchJson = false;
  const plain = failing.calls.length;
  await withBatch(() => chatJson({ step: 'novel-keep', system: keeper.system, user: 'CHAPTER 3:\nSun.' }));
  assert.equal(failing.calls.filter(c => c.path.endsWith('/batches')).length, 1);
  assert.ok(failing.calls.length > plain);
  failing.close();
  console.log('ok: batch');
} finally {
  stub.close();
}
