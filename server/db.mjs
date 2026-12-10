// Postgres. Wasmer Edge attaches one managed database to the app (app.yaml, capabilities.database)
// and injects DB_HOST, DB_PORT, DB_NAME, DB_USERNAME and DB_PASSWORD. DATABASE_URL wins when set
// (local development, tests). The managed server's certificate comes from a private authority,
// so TLS stays on and the chain is not verified unless DB_CA holds the authority's certificate.
//
// The schema lives in db/migrations/NNN_name.sql. Each file runs once, in order, inside a
// transaction, under an advisory lock so two instances starting together cannot both apply it.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';

const env = process.env;
const LOCAL = /^(localhost|127\.|\[?::1\]?$|\/)/;

export function settings() {
  let base = null;
  if (env.DATABASE_URL) {
    const url = new URL(env.DATABASE_URL);
    base = { host: decodeURIComponent(url.hostname), port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  } else if (env.DB_HOST) {
    base = { host: env.DB_HOST, port: Number(env.DB_PORT || 5432), database: env.DB_NAME, user: env.DB_USERNAME, password: env.DB_PASSWORD };
  }
  if (!base) return null;
  const wantTls = env.DB_SSL ? env.DB_SSL !== 'off' : !LOCAL.test(base.host);
  return {
    ...base,
    ssl: wantTls ? (env.DB_CA ? { ca: env.DB_CA, rejectUnauthorized: true } : { rejectUnauthorized: false }) : false,
    max: Math.max(1, Number(env.DB_POOL || 5)),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    statement_timeout: 15_000,
    application_name: 'demoepos',
  };
}

export const configured = () => Boolean(settings());

let pool = null;
const state = { configured: false, ready: false, migrations: [], error: null, at: null, server: null };
export const dbStatus = () => ({ ...state, configured: configured() });

async function getPool() {
  if (pool) return pool;
  const options = settings();
  if (!options) throw Object.assign(new Error('No database is configured (DB_HOST or DATABASE_URL).'), { status: 503 });
  const { Pool } = await import('./vendor/pg.mjs');
  pool = new Pool(options);
  // An idle connection the server dropped must not take the process down.
  pool.on('error', error => { state.error = `idle connection: ${String(error.message).slice(0, 200)}`; });
  return pool;
}

const BROKEN = /ECONNRESET|EPIPE|ETIMEDOUT|Connection terminated|connection timeout|terminating connection/i;

// One statement. A connection that died while the instance slept is retried once: the
// statement never reached the server, or did not finish, and every caller's statement is
// safe to send again (single statements; multi-step work goes through tx()).
export async function query(text, params = []) {
  await ready();
  return send(text, params);
}
async function send(text, params) {
  const db = await getPool();
  try { return await db.query(text, params); }
  catch (error) {
    if (!BROKEN.test(String(error?.message))) throw error;
    return db.query(text, params);
  }
}
export const one = async (text, params) => (await query(text, params)).rows[0] || null;
export const many = async (text, params) => (await query(text, params)).rows;

// Several statements that succeed or fail together. `work` gets { query, one, many }.
export async function tx(work) {
  await ready();
  return within(work);
}
async function within(work) {
  const client = await (await getPool()).connect();
  const run = (text, params = []) => client.query(text, params);
  try {
    await client.query('begin');
    const result = await work({ query: run, one: async (t, p) => (await run(t, p)).rows[0] || null, many: async (t, p) => (await run(t, p)).rows });
    await client.query('commit');
    return result;
  } catch (error) {
    try { await client.query('rollback'); } catch {}
    throw error;
  } finally { client.release(); }
}

// ---- migrations ------------------------------------------------------------------------------
const migrationsDir = () => join(config.dbDir, 'migrations');
export function migrationFiles() {
  return readdirSync(migrationsDir()).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
}

async function migrate() {
  const applied = [];
  await within(async db => {
    await db.query('select pg_advisory_xact_lock(7204133501)');
    await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await db.many('select name from schema_migrations')).map(row => row.name));
    for (const name of migrationFiles()) {
      if (done.has(name)) continue;
      await db.query(readFileSync(join(migrationsDir(), name), 'utf8'));
      await db.query('insert into schema_migrations (name) values ($1)', [name]);
      applied.push(name);
    }
    state.migrations = (await db.many('select name from schema_migrations order by name')).map(row => row.name);
  });
  return applied;
}

// Connects and brings the schema up to date, once per instance. A failure is remembered for
// /api/status (there is no log access on the edge) and tried again on the next call, at most
// every few seconds.
let starting = null, lastFailure = 0;
const afterReady = [];
export const onReady = hook => { afterReady.push(hook); };
export function ready() {
  if (state.ready) return Promise.resolve();
  if (starting) return starting;
  if (Date.now() - lastFailure < 5_000) return Promise.reject(Object.assign(new Error('The database is not reachable right now.'), { status: 503 }));
  starting = (async () => {
    try {
      const began = Date.now();
      const applied = await migrate();
      const row = (await send('select version() as version', [])).rows[0];
      for (const hook of afterReady) await hook({ applied, tx: within });
      Object.assign(state, { ready: true, error: null, at: new Date().toISOString(), server: String(row.version).split(' ').slice(0, 2).join(' '), startMs: Date.now() - began });
    } catch (error) {
      lastFailure = Date.now();
      Object.assign(state, { ready: false, error: String(error?.message || error).slice(0, 300), at: new Date().toISOString() });
      if (pool) { const old = pool; pool = null; old.end().catch(() => {}); }
      throw Object.assign(new Error('The database is not reachable right now.'), { status: 503, cause: error });
    } finally { starting = null; }
  })();
  return starting;
}

export async function close() {
  if (pool) { const old = pool; pool = null; state.ready = false; await old.end().catch(() => {}); }
}
