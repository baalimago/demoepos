// The scheduler tick. The Edge cron job (app.yaml) calls POST /api/tick every 5 minutes.
// It must answer fast: it only finds due work, starts each piece as a background job and
// returns their ids. For now there are no stories yet, so a tick only records itself, which
// proves the cron trigger and the volume work end to end.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';

const lastTickFile = () => join(config.dataDir, 'last-tick.json');

// Work that is due right now. Filled in by the story engine (turns closing, steps to run).
async function dueWork() {
  return [];
}

export async function tick({ source = 'cron' } = {}) {
  mkdirSync(config.dataDir, { recursive: true });
  const at = new Date().toISOString();
  const due = await dueWork();
  const dispatched = due.map(item => item.start());
  const previous = lastTick();
  const record = { at, source, dispatched, count: (previous?.count || 0) + 1 };
  writeFileSync(lastTickFile(), JSON.stringify(record));
  return record;
}

export function lastTick() {
  try { return JSON.parse(readFileSync(lastTickFile(), 'utf8')); } catch { return null; }
}
