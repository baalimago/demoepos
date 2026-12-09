import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const here = new URL('.', import.meta.url).pathname;
const repo = join(here, '..');
// wasmer.toml mounts the repo at /app, /public and /db; a Node deploy (Anybuild) runs it in place.
const mounted = (abs, rel) => existsSync(abs) ? abs : join(repo, rel);
const pkg = (() => { try { return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')); } catch { return {}; } })();

export const config = {
  version: pkg.version || 'dev',
  port: Number(env.PORT || 8080),
  dataDir: env.DATA_DIR || '/data',
  publicDir: env.PUBLIC_DIR || mounted('/public', 'public'),
  // OpenRouter serves both the story model (chat) and the painter (POST /api/v1/images).
  openrouterKey: env.OPENROUTER_API_KEY || '',
  textModel: env.TEXT_MODEL || '',
  imageModel: env.IMAGE_MODEL || '',
  // How long a background job may go without a heartbeat before the next tick treats it as dead.
  leaseSeconds: Number(env.LEASE_SECONDS || 120),
};
