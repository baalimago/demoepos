// Async jobs, as in auto-story: a request starts the work in the background and answers at once
// with the job id. Each job writes a heartbeat to the shared volume, so any instance can tell a
// dead job (instance recycled) from a quiet one, and the next tick can dispatch it again.
// Later the lease moves into Postgres (job.lease_until / lease_epoch, see db/schema.sql).
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from './config.mjs';

const running = new Map();
const jobsDir = () => join(config.dataDir, 'jobs');
const newId = () => `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`;

function write(file, value) { writeFileSync(file, JSON.stringify(value, null, 2)); }
function readJson(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }

export function startJob(kind, input, work) {
  const id = newId();
  const dir = join(jobsDir(), id);
  mkdirSync(dir, { recursive: true });
  const job = { id, kind, input, status: 'running', startedAt: new Date().toISOString() };
  write(join(dir, 'job.json'), job);
  const beat = () => { try { writeFileSync(join(dir, 'alive'), String(Date.now())); } catch {} };
  const log = event => { try { appendFileSync(join(dir, 'events.ndjson'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); } catch {} };
  beat();
  const timer = setInterval(beat, 10_000);
  running.set(id, job);
  Promise.resolve()
    .then(() => work({ id, log, beat }))
    .then(result => Object.assign(job, { status: 'done', result }))
    .catch(error => Object.assign(job, { status: 'error', error: String(error?.message || error) }))
    .finally(() => {
      clearInterval(timer);
      running.delete(id);
      write(join(dir, 'job.json'), { ...job, endedAt: new Date().toISOString() });
    });
  return id;
}

export function getJob(id) {
  if (!/^[0-9]{8}-[0-9a-f]{8}$/.test(String(id))) return null;
  const dir = join(jobsDir(), id);
  const job = running.get(id) || readJson(join(dir, 'job.json'));
  if (!job) return null;
  let alive = 0;
  try { alive = Number(readFileSync(join(dir, 'alive'), 'utf8')); } catch {}
  const stale = job.status === 'running' && Date.now() - alive > config.leaseSeconds * 1000;
  return { ...job, status: stale ? 'lost' : job.status, heartbeatAt: alive ? new Date(alive).toISOString() : null };
}

export function recentJobs(limit = 20) {
  let ids = [];
  try { ids = readdirSync(jobsDir()).filter(n => /^[0-9]{8}-[0-9a-f]{8}$/.test(n)); } catch {}
  return ids.sort().reverse().slice(0, limit).map(getJob).filter(Boolean);
}

export const activeJobs = () => running.size;
