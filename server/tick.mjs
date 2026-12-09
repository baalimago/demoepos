// The scheduler tick. The Edge cron job (app.yaml) calls POST /api/tick every 5 minutes.
// It must answer fast: the engine closes any poll that is due, starts the next step as a
// background job and returns the job ids. The tick only advances work that is due, so calling
// it more often (or by a stranger) changes nothing.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { advance } from './engine.mjs';

const lastTickFile = () => join(config.dataDir, 'last-tick.json');

export async function tick({ source = 'cron' } = {}) {
  mkdirSync(config.dataDir, { recursive: true });
  const at = new Date().toISOString();
  let dispatched = [];
  try { dispatched = advance(); } catch (error) { console.error('advance failed', error); }
  const previous = lastTick();
  const record = { at, source, dispatched, count: (previous?.count || 0) + 1 };
  writeFileSync(lastTickFile(), JSON.stringify(record));
  return record;
}

export function lastTick() {
  try { return JSON.parse(readFileSync(lastTickFile(), 'utf8')); } catch { return null; }
}

// Readers keep the story moving between cron ticks: the story endpoint nudges the engine,
// at most once every 15 seconds, so a poll closes within seconds of its deadline.
let nudgedAt = 0;
export function nudge(force = false) {
  if (!force && Date.now() - nudgedAt < 15_000) return;
  nudgedAt = Date.now();
  try { advance(); } catch (error) { console.error('advance failed', error); }
}
