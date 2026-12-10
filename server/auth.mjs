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

const SESSION_HOURS = 30 * 24; // a cookie keeps the director signed in on that browser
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
      if (users.length) return users.map(user => ({ name: user.name.slice(0, 40), hash: user.hash, emailSha256: /^[0-9a-f]{64}$/.test(user.emailSha256 || '') ? user.emailSha256 : null }));
    } catch { /* a broken source grants nothing; try the next */ }
  }
  return [];
}

// A desk user may be linked to a reader account: auth.json holds the SHA-256 of that account's
// email (lower case), never the address itself, and a reader signed in with that email is that
// desk user. Returns the desk user's name, or null.
export function adminForEmail(email) {
  if (!email) return null;
  const digest = createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
  return loadUsers().find(user => user.emailSha256 === digest)?.name || null;
}

// Guessing is slowed three ways: bcrypt itself, at most 10 wrong keys per 10 minutes per client
// address, and a short queue so a burst cannot tie up the server. The limit is per client, so a
// stranger hammering the form cannot lock the director out.
const failures = new Map(); // client -> [timestamps]
let queue = Promise.resolve();
let waiting = 0;

// `name` is the username typed on the form. Older callers send only the key; then any user's key signs in.
export async function signIn(key, client = 'unknown', name = undefined) {
  const recent = (failures.get(client) || []).filter(at => Date.now() - at < 600_000);
  if (recent.length >= 10) throw Object.assign(new Error('Too many wrong keys. Wait ten minutes.'), { status: 429 });
  if (waiting >= 8) throw Object.assign(new Error('Sign-in is busy. Try again in a moment.'), { status: 429 });
  // Counted as a failure before the slow comparison, and taken back on success, so parallel
  // attempts cannot all slip under the limit.
  recent.push(Date.now());
  failures.set(client, recent);
  if (failures.size > 5000) failures.clear();
  if (typeof key !== 'string' || key.length < 8 || key.length > 200) return null;
  const wanted = typeof name === 'string' && name.trim() ? name.trim().toLowerCase() : null;
  const all = loadUsers();
  // An unknown username still costs one comparison, so the answer takes as long either way.
  const users = wanted ? (all.some(user => user.name.toLowerCase() === wanted) ? all.filter(user => user.name.toLowerCase() === wanted) : all.slice(0, 1).map(user => ({ ...user, name: null }))) : all;
  if (!all.length) throw Object.assign(new Error('No admin keys are configured (auth.json is missing or empty).'), { status: 503 });
  const { default: bcrypt } = await import('./vendor/bcryptjs.mjs');
  waiting += 1;
  const run = queue.then(async () => {
    let match = null;
    for (const user of users) if (await bcrypt.compare(key, user.hash) && !match && user.name) match = user;
    return match;
  }).finally(() => { waiting -= 1; });
  queue = run.catch(() => {});
  const user = await run;
  if (!user) return null;
  failures.delete(client);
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
