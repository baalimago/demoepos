// Runs the test files one after another against one throwaway Postgres (see test/pg.mjs).
import { spawnSync } from 'node:child_process';
import { startDatabase } from './pg.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : ['api', 'story', 'admin', 'questions', 'accounts', 'casting', 'iam', 'models', 'pipeline', 'support', 'levels', 'must', 'lean', 'studio', 'genres', 'novel', 'novel-live', 'novel-stop', 'bench', 'batch', 'archive', 'theme', 'stats'];
const database = await startDatabase();
const admin = new URL(database.url); admin.pathname = '/postgres';
let failed = 0;
try {
  for (const name of files) {
    const run = spawnSync(process.execPath, [`test/${name}.mjs`], { stdio: 'inherit', env: { TEXT_MODEL: 'google/gemini-4-neon', TEXT_BATCH: name === 'batch' ? 'on' : 'off', PIPELINE: name === 'lean' ? 'lean' : name === 'studio' ? 'v3' : 'full', ...process.env, TEST_DATABASE_URL: admin.toString(), DATABASE_URL: '' } });
    if (run.status !== 0) { failed += 1; console.error(`FAILED: ${name}`); }
  }
} finally { await database.stop(); }
process.exit(failed ? 1 : 0);
