// A Postgres for the tests. Each test file gets its own empty database.
//   TEST_DATABASE_URL=postgres://user:pass@host:port/postgres   use that server, or
//   (nothing)   start a throwaway server from the local Postgres binaries (initdb, pg_ctl).
// e.g.  docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=pw postgres:17
//       TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:5433/postgres npm test
import { execFileSync } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

function binDir() {
  for (const dir of (process.env.PATH || '').split(':')) if (existsSync(join(dir, 'initdb'))) return dir;
  for (const root of ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt']) {
    let versions = [];
    try { versions = readdirSync(root).sort((a, b) => parseFloat(b.replace(/^postgresql@/, '')) - parseFloat(a.replace(/^postgresql@/, ''))); } catch {}
    for (const version of versions) if (existsSync(join(root, version, 'bin', 'initdb'))) return join(root, version, 'bin');
  }
  return null;
}
const freePort = () => new Promise(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });

// -> { url, stop }. Sets DATABASE_URL for the server under test.
export async function startDatabase() {
  const name = `demoepos_test_${randomBytes(5).toString('hex')}`;
  const { Client } = await import('../server/vendor/pg.mjs');
  let admin = process.env.TEST_DATABASE_URL, stopServer = () => {};
  if (!admin) {
    const bin = binDir();
    if (!bin) throw new Error('The tests need Postgres: install it (initdb on the PATH) or set TEST_DATABASE_URL. See test/pg.mjs.');
    const dir = mkdtempSync(join(tmpdir(), 'demoepos-pg-'));
    const port = await freePort();
    // Postgres refuses to run as root; in a container, run it as the postgres user.
    const root = process.getuid?.() === 0;
    if (root) { const ids = execFileSync('id', ['-u', 'postgres']).toString().trim(); chownSync(dir, Number(ids), Number(ids)); }
    const run = (tool, args) => (root ? execFileSync('runuser', ['-u', 'postgres', '--', join(bin, tool), ...args], { stdio: 'pipe' }) : execFileSync(join(bin, tool), args, { stdio: 'pipe' }));
    run('initdb', ['-D', dir, '-A', 'trust', '-U', 'test', '--no-sync']);
    run('pg_ctl', ['-D', dir, '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off`, '-l', join(dir, 'log'), '-w', 'start']);
    admin = `postgres://test@127.0.0.1:${port}/postgres`;
    stopServer = () => { try { run('pg_ctl', ['-D', dir, '-m', 'immediate', 'stop']); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  }
  const client = new Client({ connectionString: admin });
  await client.connect();
  await client.query(`create database ${name}`);
  await client.end();
  const url = new URL(admin); url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
  process.env.PASSWORD_COST = 'test';
  return {
    url: url.toString(),
    async stop() {
      const { close } = await import('../server/db.mjs');
      await close();
      if (process.env.TEST_DATABASE_URL) {
        const again = new Client({ connectionString: admin });
        try { await again.connect(); await again.query(`drop database if exists ${name} with (force)`); await again.end(); } catch {}
      }
      stopServer();
    },
  };
}
