// Two jobs that run when an instance first reaches the database:
//
// 1. The import (once ever): the accounts, sessions and favourites that lived as JSON files on
//    the volume before Postgres are copied in. Nobody is signed out and nothing is deleted from
//    the volume; the files are simply no longer read.
//
// 2. The seed (every start, cheap): auth.json names the people who can always get to the desk.
//    Each entry is a user with a role, put in place here:
//      { "users": [ { "name": "lorentz", "hash": "<password hash>", "role": "owner", "emailSha256": "..." } ] }
//    `role` defaults to "admin". `emailSha256` (SHA-256 of a lower-case address) links the entry
//    to the account that holds that address when the entry is first applied, so one person is
//    one user. A changed hash replaces the password; an entry taken out of the file loses the
//    role it brought, its password and its sessions. It is read from, in order: the AUTH_JSON
//    secret, the file named by AUTH_FILE, <data volume>/auth.json, auth.json in the repository.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.mjs';
import { readJson } from '../store.mjs';
import { isHash } from './passwords.mjs';
import { createUser, emailOf } from './iam.mjs';

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,39}$/;
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');

export function seedUsers() {
  const sources = [
    () => process.env.AUTH_JSON,
    ...[process.env.AUTH_FILE, join(config.dataDir, 'auth.json'), join(config.repoDir, 'auth.json')]
      .filter(Boolean).map(file => () => (existsSync(file) ? readFileSync(file, 'utf8') : '')),
  ];
  for (const read of sources) {
    try {
      const raw = read();
      if (!raw) continue;
      const users = (JSON.parse(raw).users || [])
        .map(user => ({ username: String(user?.name || '').trim().toLowerCase(), name: String(user?.name || '').trim().slice(0, 40), hash: user?.hash, role: /^[a-z][a-z0-9_]{1,30}$/.test(user?.role || '') ? user.role : 'admin', emailSha256: /^[0-9a-f]{64}$/.test(user?.emailSha256 || '') ? user.emailSha256 : null }))
        .filter(user => USERNAME.test(user.username) && isHash(user.hash));
      if (users.length) return users;
    } catch { /* a broken source grants nothing; try the next */ }
  }
  return [];
}

const report = { import: null, seed: null };
export const seedStatus = () => report;

// ---- 1. the import -----------------------------------------------------------------------------
async function importFiles(t) {
  if (await t.one(`select 1 from iam_tasks where name = 'import_json_v1'`)) return;
  const dir = (...parts) => join(config.dataDir, 'accounts', ...parts);
  const list = folder => { try { return readdirSync(folder).filter(name => name.endsWith('.json')); } catch { return []; } };
  const counts = { users: 0, sessions: 0, favorites: 0, skipped: 0 };
  const uidOf = new Map(); // legacy id -> uuid
  for (const file of list(dir('users'))) {
    const old = readJson(dir('users', file));
    if (!old?.id || !/^[0-9a-f]{24}$/.test(old.id)) { counts.skipped += 1; continue; }
    // One account that will not go in must not stop the others: it is undone alone and counted.
    await t.query('savepoint one_user');
    try {
    const email = emailOf(old.email);
    // An address or provider id already taken (a damaged index) must not stop the rest.
    const emailFree = email && !await t.one('select 1 from user_emails where email = $1', [email]);
    const uid = await createUser(t, {
      name: old.name, legacyId: old.id, email: emailFree ? email : null, emailVerified: Boolean(old.emailVerified), hash: isHash(old.hash) ? old.hash : null,
      reader: old.reader, credits: Number.isInteger(old.credits) && old.credits > 0 ? old.credits : 0, createdAt: old.createdAt || null,
      roles: old.role === 'admin' ? ['reader', 'admin'] : ['reader'], roleSource: old.role === 'admin' ? 'desk' : 'system',
    });
    uidOf.set(old.id, uid);
    for (const [provider, subject] of Object.entries(old.providers || {})) {
      if (provider !== 'google' && provider !== 'github') continue;
      await t.query('insert into user_identities (provider, subject, user_id, email) values ($1, $2, $3, $4) on conflict do nothing', [provider, String(subject), uid, email]);
    }
    for (const item of old.favorites || []) {
      if (typeof item?.story !== 'string' || !Number.isInteger(item?.n)) continue;
      await t.query('insert into user_favorites (user_id, story, chapter, story_title, title, at) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) on conflict do nothing', [uid, item.story, item.n, item.storyTitle || null, item.title || null, item.at || null]);
      counts.favorites += 1;
    }
    counts.users += 1;
    await t.query('release savepoint one_user');
    } catch (error) {
      await t.query('rollback to savepoint one_user');
      uidOf.delete(old.id);
      counts.skipped += 1;
      (counts.errors ||= []).push(`${old.id.slice(0, 6)}: ${String(error?.message).slice(0, 120)}`);
    }
  }
  // Sessions keep working: the file name is already the SHA-256 of the cookie's token.
  for (const file of list(dir('sessions'))) {
    const old = readJson(dir('sessions', file)), uid = uidOf.get(old?.user), hash = file.slice(0, -5);
    if (!uid || !/^[0-9a-f]{64}$/.test(hash) || !(old.expires > Date.now())) continue;
    await t.query(`insert into sessions (token_hash, user_id, method, idle_expires_at, expires_at) values (decode($1, 'hex'), $2, 'legacy', to_timestamp($3 / 1000.0), to_timestamp($3 / 1000.0)) on conflict do nothing`, [hash, uid, old.expires]);
    counts.sessions += 1;
  }
  await t.query(`insert into iam_tasks (name, detail) values ('import_json_v1', $1)`, [JSON.stringify(counts)]);
  report.import = counts;
}

// Desk sessions from before Postgres ({ name, expires } under <data>/sessions) are carried over
// once their users exist, so the director is not signed out by the move.
async function importDeskSessions(t) {
  if (await t.one(`select 1 from iam_tasks where name = 'import_desk_sessions_v1'`)) return;
  let files = [], count = 0;
  try { files = readdirSync(join(config.dataDir, 'sessions')).filter(name => /^[0-9a-f]{64}\.json$/.test(name)); } catch {}
  for (const file of files) {
    const old = readJson(join(config.dataDir, 'sessions', file));
    if (!old?.name || !(old.expires > Date.now())) continue;
    const user = await t.one('select user_id from auth_seed where username = $1', [String(old.name).toLowerCase()]);
    if (!user) continue;
    await t.query(`insert into sessions (token_hash, user_id, method, idle_expires_at, expires_at) values (decode($1, 'hex'), $2, 'legacy', to_timestamp($3 / 1000.0), to_timestamp($3 / 1000.0)) on conflict do nothing`, [file.slice(0, -5), user.user_id, old.expires]);
    count += 1;
  }
  await t.query(`insert into iam_tasks (name, detail) values ('import_desk_sessions_v1', $1)`, [JSON.stringify({ sessions: count })]);
}

// ---- 2. the seed -------------------------------------------------------------------------------
async function applySeed(t) {
  const wanted = seedUsers();
  // An unreadable or empty auth.json changes nothing: it must not take everyone's access away.
  if (!wanted.length) { report.seed = { users: 0, note: 'auth.json is missing or empty; nothing changed' }; return; }
  const applied = new Map((await t.many('select username, hash, user_id, password_id from auth_seed')).map(row => [row.username, row]));
  const changes = [];
  for (const entry of wanted) {
    if (!await t.one('select 1 from roles where id = $1', [entry.role])) entry.role = 'admin';
    const had = applied.get(entry.username);
    applied.delete(entry.username);
    if (!had) {
      // First sight of this entry: the account that holds the linked address, else the user
      // with this name, else a new user.
      let uid = null;
      if (entry.emailSha256) uid = (await t.one(`select user_id from user_emails where encode(sha256(convert_to(email, 'UTF8')), 'hex') = $1`, [entry.emailSha256]))?.user_id || null;
      uid ||= (await t.one('select id from users where username = $1', [entry.username]))?.id || null;
      if (uid) await t.query('update users set username = coalesce(username, $2), updated_at = now() where id = $1 and not exists (select 1 from users where username = $2 and id <> $1)', [uid, entry.username]);
      else uid = await createUser(t, { name: entry.name, username: entry.username, roles: ['reader'] });
      const password = await t.one('insert into user_passwords (user_id, hash) values ($1, $2) returning id', [uid, entry.hash]);
      await t.query(`insert into user_roles (user_id, role_id, source) values ($1, $2, 'seed') on conflict (user_id, role_id) do update set source = 'seed'`, [uid, entry.role]);
      await t.query('insert into auth_seed (username, hash, user_id, password_id) values ($1, $2, $3, $4)', [entry.username, entry.hash, uid, password.id]);
      changes.push(`added ${entry.username} as ${entry.role}`);
      continue;
    }
    if (had.hash !== entry.hash) {
      // A new password in the file: it replaces the one the file set before, and the user's
      // sessions end.
      await t.query('delete from user_passwords where id = $1', [had.password_id]);
      const password = await t.one('insert into user_passwords (user_id, hash) values ($1, $2) returning id', [had.user_id, entry.hash]);
      await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [had.user_id]);
      await t.query('update auth_seed set hash = $2, password_id = $3, applied_at = now() where username = $1', [entry.username, entry.hash, password.id]);
      changes.push(`new password for ${entry.username}`);
    }
    const held = await t.one(`select role_id from user_roles where user_id = $1 and source = 'seed'`, [had.user_id]);
    if (held?.role_id !== entry.role) {
      await t.query(`delete from user_roles where user_id = $1 and source = 'seed'`, [had.user_id]);
      await t.query(`insert into user_roles (user_id, role_id, source) values ($1, $2, 'seed') on conflict (user_id, role_id) do update set source = 'seed'`, [had.user_id, entry.role]);
      changes.push(`${entry.username} is now ${entry.role}`);
    }
  }
  // Entries that left the file.
  for (const gone of applied.values()) {
    await t.query(`delete from user_roles where user_id = $1 and source = 'seed'`, [gone.user_id]);
    await t.query('delete from user_passwords where id = $1', [gone.password_id]);
    await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [gone.user_id]);
    await t.query('delete from auth_seed where username = $1', [gone.username]);
    // A user that existed only through the file has no way in any more.
    await t.query(`update users set status = 'disabled', updated_at = now() where id = $1 and not exists (select 1 from user_emails where user_id = $1) and not exists (select 1 from user_identities where user_id = $1) and not exists (select 1 from user_passwords where user_id = $1)`, [gone.user_id]);
    changes.push(`removed ${gone.username}`);
  }
  for (const change of changes) await t.query(`insert into audit_log (action, detail) values ('seed.apply', $1)`, [JSON.stringify({ change })]);
  report.seed = { users: wanted.length, changes };
}

// Registered with the database module: runs once per instance, after the migrations.
export async function bootstrap({ tx }) {
  await tx(async t => {
    await t.query('select pg_advisory_xact_lock(7204133502)');
    await importFiles(t);
    await applySeed(t);
    await importDeskSessions(t);
    report.import ||= (await t.one(`select detail from iam_tasks where name = 'import_json_v1'`))?.detail || null;
  });
}
