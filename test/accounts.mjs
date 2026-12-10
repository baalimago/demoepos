// Reader accounts: register and sign in with email, the Google and GitHub round trip against a
// stand-in provider, one voting identity per account, vote history, favourites and comments.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();

const stub = await startStub();
// A stand-in for both providers: any code is accepted, and the profile depends on the code.
const provider = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const chunks = []; for await (const part of req) chunks.push(part);
  const form = new URLSearchParams(Buffer.concat(chunks).toString());
  const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const who = (req.headers.authorization || '').replace('Bearer token-', '');
  if (url.pathname.endsWith('/token')) return form.get('client_secret') === 'shh' && form.get('redirect_uri').endsWith('/callback') ? json({ access_token: `token-${form.get('code')}` }) : json({ error: 'bad' });
  if (url.pathname === '/google/user') return json({ sub: `g-${who}`, name: 'Gina Google', email: 'gina@example.com', email_verified: true });
  if (url.pathname === '/github/user') return json({ id: 4242, login: 'ghuser', name: null });
  if (url.pathname === '/github/emails') return json([{ email: 'old@example.com', primary: false, verified: true }, { email: 'Ada@Example.com', primary: true, verified: true }]);
  res.writeHead(404); res.end();
}).listen(0);
await new Promise(resolve => provider.once('listening', resolve));

const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-acc-'));
const bcrypt = (await import('../server/vendor/bcryptjs.mjs')).default;
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', VOTE_REQUESTS_PER_MINUTE: '200',
  OAUTH_STUB: `http://127.0.0.1:${provider.address().port}`, GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'shh', GITHUB_CLIENT_ID: 'hid', GITHUB_CLIENT_SECRET: 'shh',
  AUTH_JSON: JSON.stringify({ users: [{ name: 'tester', hash: bcrypt.hashSync('accounts-test-key', 4) }] }),
});
const { createServer } = await import('../server/server.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// A tiny browser: keeps cookies per jar.
const browser = () => {
  const jar = new Map();
  const call = async (path, body, headers = {}) => {
    const response = await fetch(base + path, { redirect: 'manual', ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), headers: { 'content-type': 'application/json', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers } });
    for (const line of response.headers.getSetCookie()) { const [pair] = line.split(';'); const [name, value] = pair.split('='); if (value) jar.set(name, value); else jar.delete(name); }
    return { status: response.status, location: response.headers.get('location'), body: await response.json().catch(() => null) };
  };
  return { call, jar };
};
async function until(check, label) {
  for (let i = 0; i < 300; i += 1) { const view = await (await fetch(`${base}/api/story`)).json(); if (check(view)) return view; await fetch(`${base}/api/tick`, { method: 'POST' }); await sleep(25); }
  throw new Error(`timed out waiting for ${label}`);
}

try {
  await until(v => v.ballot, 'chapter 1');
  const a = browser();
  // Anonymous: nobody is signed in, both providers are offered, an anonymous vote is cast.
  let me = (await a.call('/api/me')).body;
  assert.deepEqual([me.user, me.providers], [null, { google: true, github: true }]);
  assert.equal((await a.call('/api/vote', { chapter: 1, question: 0, option: 2 })).status, 200);
  const anonymous = a.jar.get('reader');
  assert.equal((await a.call('/api/favorite', { chapter: 1 })).status, 401);
  assert.equal((await a.call('/api/comment', { chapter: 1, question: 0, option: 2, text: 'Because.' })).status, 401);

  // Register with email: bad input is refused, a good one signs in and keeps the earlier vote.
  assert.equal((await a.call('/api/account/register', { email: 'nope', password: 'longenough', name: 'Ada' })).status, 400);
  assert.equal((await a.call('/api/account/register', { email: 'ada@example.com', password: 'short', name: 'Ada' })).status, 400);
  assert.equal((await a.call('/api/account/register', { email: 'ada@example.com', password: 'longenough', name: 'A' })).status, 400);
  const made = await a.call('/api/account/register', { email: ' Ada@Example.com ', password: 'longenough', name: 'Ada L.' });
  assert.equal(made.status, 200);
  assert.deepEqual([made.body.user.name, made.body.user.email, made.body.user.via], ['Ada L.', 'ada@example.com', ['email']]);
  assert.equal(a.jar.get('reader'), anonymous);
  assert.deepEqual(made.body.votes, [{ chapter: 1, title: 'Stub chapter 1', about: 'The lantern', label: 'The lantern goes out by itself.', open: true, won: null }]);
  assert.equal((await a.call('/api/account/register', { email: 'ada@example.com', password: 'longenough', name: 'Ada again' })).status, 409);
  assert.equal((await a.call('/api/account/login', { email: 'x@example.com', password: 'longenough' }, { origin: 'https://evil.example' })).status, 403);

  // The same account on another device votes as the same reader: the vote changes, it is not doubled.
  const b = browser();
  assert.equal((await b.call('/api/account/login', { email: 'ada@example.com', password: 'wrong-password' })).status, 401);
  assert.equal((await b.call('/api/account/login', { email: 'nobody@example.com', password: 'longenough' })).status, 401);
  assert.equal((await b.call('/api/account/login', { email: 'ADA@example.com', password: 'longenough' })).body.user.name, 'Ada L.');
  assert.equal(b.jar.get('reader'), anonymous);
  const changed = await b.call('/api/vote', { chapter: 1, question: 0, option: 0 });
  assert.deepEqual(changed.body.ballot.questions[0].options.map(option => option.votes), [1, 0, 0]);

  // Favourites and comments.
  assert.equal((await b.call('/api/favorite', { chapter: 9 })).status, 404);
  const fav = (await b.call('/api/favorite', { chapter: 1 })).body.user.favorites;
  assert.deepEqual(fav.map(item => [item.n, item.title, item.storyTitle]), [[1, 'Stub chapter 1', 'The Salt Lantern']]);
  assert.equal((await b.call('/api/favorite', { chapter: 1, on: false })).body.user.favorites.length, 0);
  assert.equal((await b.call('/api/comment', { chapter: 1, question: 0, option: 0, text: 'x' })).status, 400);
  const said = await b.call('/api/comment', { chapter: 1, question: 0, option: 0, text: '  Setting it down is what   anyone would do.  ' });
  assert.equal(said.status, 200);
  const [comment] = said.body.chapters[0].comments;
  assert.deepEqual([comment.name, comment.label, comment.text, comment.by], ['Ada L.', 'Mara sets the lantern down.', 'Setting it down is what anyone would do.', made.body.user.id]);
  assert.equal(JSON.stringify(said.body).includes('ada@example.com'), false); // the email never reaches other readers
  assert.equal((await b.call('/api/comment', { chapter: 1, question: 0, option: 1, text: 'And another thing.' })).status, 429); // too soon

  // GitHub: the round trip signs in. Its verified email matches Ada's unproven account, so the
  // two are joined and the password someone typed for that email stops working.
  const c = browser();
  const go = await c.call('/auth/github');
  assert.equal(go.status, 302);
  const sent = new URL(go.location);
  assert.deepEqual([sent.pathname, sent.searchParams.get('client_id'), sent.searchParams.get('redirect_uri')], ['/github/authorize', 'hid', `${base}/auth/github/callback`]);
  assert.match((await c.call('/auth/github/callback?code=abc&state=nope')).location, /^\/\?signin=/);
  const back = await c.call(`/auth/github/callback?code=abc&state=${sent.searchParams.get('state')}`);
  assert.deepEqual([back.status, back.location], [302, '/']);
  me = (await c.call('/api/me')).body;
  assert.deepEqual([me.user.id, me.user.via], [made.body.user.id, ['github']]);
  assert.equal(c.jar.get('reader'), anonymous);
  assert.match((await c.call(`/auth/github/callback?code=abc&state=${sent.searchParams.get('state')}`)).location, /signin=/); // a state works once
  assert.equal((await browser().call('/api/account/login', { email: 'ada@example.com', password: 'longenough' })).status, 401);

  // Google: a new person gets a new account and their own voting identity.
  const d = browser();
  const g = new URL((await d.call('/auth/google')).location);
  assert.equal(g.searchParams.get('scope'), 'openid email profile');
  await d.call(`/auth/google/callback?code=zed&state=${g.searchParams.get('state')}`);
  me = (await d.call('/api/me')).body;
  assert.deepEqual([me.user.name, me.user.email, me.user.via, me.votes], ['Gina Google', 'gina@example.com', ['google'], []]);
  assert.notEqual(d.jar.get('reader'), anonymous);
  assert.equal((await d.call('/api/comment/remove', { chapter: 1, id: comment.id })).status, 404); // not hers to remove
  await d.call('/api/vote', { chapter: 1, question: 0, option: 0 });
  assert.equal((await d.call('/api/me')).body.votes.length, 1);

  // Signing out forgets both cookies; the author removes her comment; the director can too.
  assert.equal((await d.call('/api/account/logout', {})).body.user, null);
  assert.equal(d.jar.size, 0);
  assert.equal((await c.call('/api/comment/remove', { chapter: 1, id: comment.id })).body.chapters[0].comments.length, 0);
  await sleep(10);
  const admin = browser();
  await admin.call('/api/admin/login', { name: 'tester', key: 'accounts-test-key' });
  assert.equal((await admin.call('/api/admin/comment/remove', { chapter: 1, id: 'nope' })).status, 404);
  console.log('ok: accounts');
} finally {
  server.close(); stub.close(); provider.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
