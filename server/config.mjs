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
  repoDir: repo,
  port: Number(env.PORT || 8080),
  dataDir: env.DATA_DIR || '/data',
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''), // e.g. https://demoepos.wasmer.app; else taken from the request
  publicDir: env.PUBLIC_DIR || mounted('/public', 'public'),
  // OpenRouter serves both the story model (chat) and the painter (POST /api/v1/images).
  openrouterKey: env.OPENROUTER_API_KEY || '',
  openrouterBase: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  textModel: env.TEXT_MODEL || 'google/gemini-4-neon',
  textFallbacks: (env.TEXT_FALLBACKS ?? 'anthropic/claude-fable-5.2,openai/gpt-6.2-astra').split(',').map(s => s.trim()).filter(Boolean),
  // Looks at the finished picture and reports where faces and subjects are (must accept images).
  visionModel: env.VISION_MODEL || env.TEXT_MODEL || 'google/gemini-4-neon',
  imageModel: env.IMAGE_MODEL || 'openai/gpt-image-2',
  imageQuality: env.IMAGE_QUALITY ?? 'medium',
  // JPEG so the server can crop and resize it (images.mjs); 90 keeps the master clean for that.
  imageFormat: env.IMAGE_FORMAT ?? 'jpeg',
  imageCompression: Number(env.IMAGE_COMPRESSION ?? 90),
  // How long each poll stays open. The proof of concept runs fast; a real story sets 1440 (daily).
  pollMinutes: Number(env.POLL_MINUTES || 30),
  // How long a background job may go without a heartbeat before the next tick treats it as dead.
  leaseSeconds: Number(env.LEASE_SECONDS || 120),
};
