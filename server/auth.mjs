// Admin sign-in. Who may sign in comes from an injected auth.json holding bcrypt hashes, never
// plain keys:
//   { "users": [ { "name": "lorentz", "hash": "$2b$10$..." } ] }
// It is read from, in order: the AUTH_JSON secret (the JSON itself), the file named by
// AUTH_FILE, <data volume>/auth.json, then auth.json in the repository.
// A good key gets a session cookie; only the SHA-256 of the session token is stored, on the
// volume, so any instance can check it.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { readJson, writeJson } from './store.mjs';

const SESSION_HOURS = 12;
const HASH = /^\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}$/;

export function loadUsers() {
  const sources = [
    () => process.env.AUTH_JSON,
    ...[process.env.AUTH_FILE, join(config.dataDir, 'auth.json'), join(config.repoDir, 'auth.json')]
      .filter(Boolean).map(file => () => (existsSync(file) ? readFileSync(file, 'utf8') : '')),
  ];
  for (const read of sources) {
    try {
      const raw = read();
      if (!raw) continue;
      const users = (JSON.parse(raw).users || []).filter(user => typeof user?.name === 'string' && HASH.test(user?.hash || ''));
      if (users.length) return users.map(user => ({ name: user.name.slice(0, 40), hash: user.hash }));
    } catch { /* a broken source grants nothing; try the next */ }
  }
  return [];
}

// Guessing is slowed twice: bcrypt itself, and at most 10 wrong keys per 10 minutes per instance.
const failures = [];
let queue = Promise.resolve();

export async function signIn(key) {
  const recent = failures.filter(at => Date.now() - at < 600_000);
  failures.length = 0; failures.push(...recent);
  if (recent.length >= 10) throw Object.assign(new Error('Too many wrong keys. Wait ten minutes.'), { status: 429 });
  if (typeof key !== 'string' || key.length < 8 || key.length > 200) { failures.push(Date.now()); return null; }
  const users = loadUsers();
  if (!users.length) throw Object.assign(new Error('No admin keys are configured (auth.json is missing or empty).'), { status: 503 });
  const { default: bcrypt } = await import('bcryptjs');
  // One comparison at a time, so a burst of sign-in attempts cannot tie up the server.
  const run = queue.then(async () => {
    let match = null;
    for (const user of users) if (await bcrypt.compare(key, user.hash) && !match) match = user;
    return match;
  });
  queue = run.catch(() => {});
  const user = await run;
  if (!user) { failures.push(Date.now()); return null; }
  const token = randomBytes(32).toString('hex');
  writeJson(sessionFile(token), { name: user.name, expires: Date.now() + SESSION_HOURS * 3600_000 });
  return { token, name: user.name, maxAge: SESSION_HOURS * 3600 };
}

const sessionFile = token => join(config.dataDir, 'sessions', `${createHash('sha256').update(token).digest('hex')}.json`);
const tokenOf = req => /(?:^|;\s*)admin=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || null;

// Returns the admin's name, or null.
export function sessionOf(req) {
  const token = tokenOf(req);
  if (!token) return null;
  const session = readJson(sessionFile(token));
  if (!session || session.expires < Date.now()) return null;
  // A user removed from auth.json loses access at once, not when the session runs out.
  return loadUsers().some(user => user.name === session.name) ? session.name : null;
}

export function signOut(req) {
  const token = tokenOf(req);
  if (token) { try { unlinkSync(sessionFile(token)); } catch {} }
}
