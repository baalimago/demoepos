// Identity and access on Postgres: the one-time import of the JSON files, the auth.json seed,
// roles and permissions, sessions, password changes, PKCE on the provider round trip.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from '../server/vendor/bcryptjs.mjs';
import { startStub } from './stub-openrouter.mjs';
import { startDatabase } from './pg.mjs';

const database = await startDatabase();
const stub = await startStub();
const sha = value => createHash('sha256').update(String(value)).digest('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'demoepos-iam-'));
const put = (file, value) => { mkdirSync(join(dataDir, file, '..'), { recursive: true }); writeFileSync(join(dataDir, file), JSON.stringify(value)); };

// What the volume held before Postgres: two reader accounts (one of them the director's own),
// a reader session, a desk session, a favourite.
const lore = { id: 'a'.repeat(24), name: 'Lore', email: 'lore@example.test', emailVerified: false, hash: bcrypt.hashSync('reader password', 4), providers: {}, reader: '1'.repeat(32), role: 'reader', credits: 0, favorites: [{ story: 'salt-lantern', storyTitle: 'The Salt Lantern', n: 1, title: 'One', at: '2026-12-01T10:00:00.000Z' }], createdAt: '2026-11-30T10:00:00.000Z' };
const gita = { id: 'b'.repeat(24), name: 'Gita', email: 'gita@example.test', emailVerified: true, hash: null, providers: { github: '77' }, reader: '2'.repeat(32), role: 'reader', credits: 0, favorites: [], createdAt: '2026-12-02T10:00:00.000Z' };
put(`accounts/users/${lore.id}.json`, lore);
put(`accounts/users/${gita.id}.json`, gita);
put('accounts/users/garbage.json', { nope: true });
const readerToken = randomBytes(32).toString('hex'), deskToken = randomBytes(32).toString('hex'), staleToken = randomBytes(32).toString('hex');
put(`accounts/sessions/${sha(readerToken)}.json`, { user: lore.id, expires: Date.now() + 86_400_000 });
put(`accounts/sessions/${sha(staleToken)}.json`, { user: lore.id, expires: Date.now() - 1000 });
put(`sessions/${sha(deskToken)}.json`, { name: 'helper', expires: Date.now() + 86_400_000 });

// A stand-in identity provider that insists on PKCE.
const challenges = new Map();
const provider = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const chunks = []; for await (const part of req) chunks.push(part);
  const form = new URLSearchParams(Buffer.concat(chunks).toString());
  const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/google/token') {
    const want = challenges.get(form.get('code'));
    const ok = want && createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') === want.challenge;
    const idToken = `x.${Buffer.from(JSON.stringify({ iss: 'stub', aud: 'gid', nonce: form.get('code') === 'bad-nonce' ? 'other' : want?.nonce })).toString('base64url')}.y`;
    return ok ? json({ access_token: 'token', id_token: idToken }) : json({ error: 'invalid_grant' });
  }
  if (url.pathname === '/google/user') return json({ sub: 'g-1', name: 'Gina', email: 'gina@example.test', email_verified: true });
  res.writeHead(404); res.end();
}).listen(0);
await new Promise(resolve => provider.once('listening', resolve));

const seedFile = users => { process.env.AUTH_JSON = JSON.stringify({ users }); };
const OWNER = 'the owner password', HELPER = 'the helper password';
const seeds = [
  { name: 'boss', hash: bcrypt.hashSync(OWNER, 4), role: 'owner', emailSha256: sha('lore@example.test') },
  { name: 'helper', hash: bcrypt.hashSync(HELPER, 4) },
];
Object.assign(process.env, {
  DATA_DIR: dataDir, OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: stub.url, POLL_MINUTES: '60', VOTE_REQUESTS_PER_MINUTE: '500',
  OAUTH_STUB: `http://127.0.0.1:${provider.address().port}`, GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'shh',
});
seedFile(seeds);
const { createServer } = await import('../server/server.mjs');
const db = await import('../server/db.mjs');
const { bootstrap } = await import('../server/iam/seed.mjs');
const server = createServer().listen(0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = (cookies = {}) => {
  const jar = new Map(Object.entries(cookies));
  const call = async (path, body, headers = {}) => {
    const response = await fetch(base + path, { redirect: 'manual', ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), headers: { 'content-type': 'application/json', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers } });
    for (const line of response.headers.getSetCookie()) { const [pair] = line.split(';'); const [name, value] = pair.split('='); if (value) jar.set(name, value); else jar.delete(name); }
    return { status: response.status, location: response.headers.get('location'), body: await response.json().catch(() => null) };
  };
  return { call, jar };
};

try {
  // The desk's actions need a story to act on.
  for (let i = 0; ; i += 1) { if ((await (await fetch(`${base}/api/story`)).json()).ballot) break; if (i > 300) throw new Error('no chapter'); await fetch(`${base}/api/tick`, { method: 'POST' }); await new Promise(resolve => setTimeout(resolve, 25)); }
  // ---- the import ----
  // A cookie from before the move still signs its reader in, with the same id, vote identity and favourite.
  const old = browser({ account: readerToken });
  let me = (await old.call('/api/me')).body;
  assert.deepEqual([me.user.id, me.user.name, me.user.email, me.user.emailVerified, me.user.favorites.length], [lore.id, 'Lore', 'lore@example.test', false, 1]);
  assert.deepEqual(me.user.favorites[0], { story: 'salt-lantern', storyTitle: 'The Salt Lantern', n: 1, title: 'One', at: '2026-12-01T10:00:00.000Z' });
  assert.equal((await browser({ account: staleToken }).call('/api/me')).body.user, null); // an expired session stays expired
  // The auth.json entry "boss" names Lore's address, so Lore IS boss: one user, the owner.
  assert.deepEqual([me.user.username, me.user.role, me.user.roles], ['boss', 'admin', ['owner', 'reader']]);
  assert.ok(me.user.permissions.includes('iam.manage'));
  assert.equal((await old.call('/api/admin/state')).body.admin, 'boss');
  // Both ways in still work: the desk name with the desk password, the email with the reader password.
  const boss = browser();
  assert.equal((await boss.call('/api/admin/login', { name: 'boss', key: OWNER })).status, 200);
  assert.equal((await browser().call('/api/account/login', { email: 'lore@example.test', password: 'reader password' })).status, 200);
  assert.equal((await browser().call('/api/account/login', { email: 'lore@example.test', password: OWNER })).status, 200);
  // A desk session from before the move still opens the desk.
  const helper = browser({ admin: deskToken });
  assert.deepEqual([(await helper.call('/api/admin/state')).body.admin, (await helper.call('/api/admin/state')).body.roles], ['helper', ['admin', 'reader']]);
  // Signing in upgraded the old bcrypt hashes to today's algorithm.
  const hashes = (await db.many(`select p.hash from user_passwords p join users u on u.id = p.user_id where u.username = 'boss'`)).map(row => row.hash);
  assert.equal(hashes.length, 2);
  assert.ok(hashes.every(hash => /^\$(argon2id|scrypt)\$/.test(hash)), hashes.join(' '));
  // Only a digest of the session token is stored.
  assert.equal((await db.one('select count(*)::int as n from sessions where token_hash = decode($1, \'hex\')', [sha(boss.jar.get('__Host-session'))])).n, 1);
  // Gita came across with her GitHub identity and no password.
  assert.deepEqual(await db.one(`select u.legacy_id, i.provider, i.subject, (select count(*)::int from user_passwords p where p.user_id = u.id) as passwords from users u join user_identities i on i.user_id = u.id where u.display_name = 'Gita'`), { legacy_id: gita.id, provider: 'github', subject: '77', passwords: 0 });
  // The import runs once: starting again changes nothing.
  await bootstrap({ tx: db.tx });
  assert.equal((await db.one('select count(*)::int as n from users')).n, 3);

  // ---- permissions ----
  const users = (await boss.call('/api/admin/users')).body.users;
  assert.deepEqual(users.map(user => user.name).sort(), ['Gita', 'Lore', 'helper']);
  assert.equal((await boss.call('/api/admin/users?search=git')).body.users.length, 1);
  assert.equal((await boss.call('/api/admin/roles')).body.roles.find(role => role.id === 'moderator').permissions.includes('comment.moderate'), true);
  // helper is an admin: runs the desk, sees users, cannot change who has which role.
  assert.equal((await helper.call('/api/admin/dials', {})).status, 200);
  assert.equal((await helper.call('/api/admin/users')).status, 200);
  assert.equal((await helper.call('/api/admin/users/role', { user: 'gita@example.test', role: 'admin' })).status, 403);
  // Gita becomes a moderator: the desk opens, moderation works, steering and handing out roles do not.
  assert.equal((await boss.call('/api/admin/users/role', { user: 'gita@example.test', role: 'moderator' })).status, 200);
  assert.equal((await boss.call('/api/admin/users/role', { user: 'gita@example.test', role: 'emperor' })).status, 400);
  const gitaId = users.find(user => user.name === 'Gita').id;
  const { startSessionForTest } = { startSessionForTest: async uid => { const token = randomBytes(32).toString('hex'); await db.query(`insert into sessions (token_hash, user_id, method, idle_expires_at, expires_at) values (decode($1, 'hex'), $2, 'github', now() + interval '1 day', now() + interval '1 day')`, [sha(token), uid]); return token; } };
  const mod = browser({ '__Host-session': await startSessionForTest(gitaId) });
  assert.equal((await mod.call('/api/admin/state')).status, 200);
  assert.equal((await mod.call('/api/admin/comment/remove', { chapter: 1, id: 'nope' })).status, 404); // allowed, nothing there
  assert.equal((await mod.call('/api/admin/dials', {})).status, 403);
  assert.equal((await mod.call('/api/admin/generate', {})).status, 403);
  assert.equal((await mod.call('/api/admin/users')).status, 200); // a moderator sees who is who
  assert.equal((await mod.call('/api/admin/users/role', { user: 'gita@example.test', role: 'owner' })).status, 403);
  assert.equal((await mod.call('/api/admin/nonsense', {})).status, 404);
  // Taking the role back holds from the next request, with the same session.
  assert.equal((await boss.call('/api/admin/users/role', { user: gitaId, role: 'moderator', on: false })).status, 200);
  assert.equal((await mod.call('/api/admin/state')).status, 403);
  // There is always someone who can manage access.
  assert.equal((await boss.call('/api/admin/users/role', { user: 'boss', role: 'owner', on: false })).status, 409);
  assert.equal((await boss.call('/api/admin/users/status', { user: 'boss', status: 'disabled' })).status, 409);
  // Disabling a user ends their sessions and their sign-in; enabling brings the account back.
  assert.equal((await boss.call('/api/admin/users/status', { user: 'helper', status: 'disabled' })).status, 200);
  assert.equal((await helper.call('/api/admin/state')).status, 401);
  assert.equal((await browser().call('/api/admin/login', { name: 'helper', key: HELPER })).status, 403);
  assert.equal((await boss.call('/api/admin/users/status', { user: 'helper', status: 'active' })).status, 200);
  assert.equal((await helper.call('/api/admin/login', { name: 'helper', key: HELPER })).status, 200);
  // A reader who signs in at the desk form is told they have no access, and gets no session.
  const eve = browser();
  assert.equal((await eve.call('/api/account/register', { name: 'Eve', email: 'eve@example.test', password: 'password' })).status, 400); // everyone's first guess
  assert.equal((await eve.call('/api/account/register', { name: 'Eve', email: 'eve@example.test', password: 'a fine long password' })).status, 200);
  const stranger = browser();
  assert.equal((await stranger.call('/api/admin/login', { name: 'eve@example.test', key: 'a fine long password' })).status, 403);
  assert.equal(stranger.jar.size, 0);

  // ---- sessions and passwords ----
  const phone = browser();
  await phone.call('/api/account/login', { email: 'eve@example.test', password: 'a fine long password' });
  let sessions = (await eve.call('/api/account/sessions')).body.sessions;
  assert.deepEqual([sessions.length, sessions.filter(session => session.current).length], [2, 1]);
  assert.equal((await eve.call('/api/account/sessions/revoke', { id: sessions.find(session => !session.current).id })).body.sessions.length, 1);
  assert.equal((await phone.call('/api/me')).body.user, null);
  await phone.call('/api/account/login', { email: 'eve@example.test', password: 'a fine long password' });
  // A new password needs the current one, ends every other session and gives this browser a new one.
  assert.equal((await eve.call('/api/account/password', { current: 'wrong', password: 'an even longer password' })).status, 401);
  assert.equal((await eve.call('/api/account/password', { current: 'a fine long password', password: 'short' })).status, 400);
  const before = eve.jar.get('__Host-session');
  assert.equal((await eve.call('/api/account/password', { current: 'a fine long password', password: 'an even longer password' })).status, 200);
  assert.notEqual(eve.jar.get('__Host-session'), before);
  assert.equal((await eve.call('/api/me')).body.user.name, 'Eve');
  assert.equal((await phone.call('/api/me')).body.user, null);
  assert.equal((await browser({ '__Host-session': before }).call('/api/me')).body.user, null);
  assert.equal((await browser().call('/api/account/login', { email: 'eve@example.test', password: 'a fine long password' })).status, 401);
  // Signing out ends the session on the server, not only in the browser.
  const token = eve.jar.get('__Host-session');
  await eve.call('/api/account/logout', {});
  assert.equal((await browser({ '__Host-session': token }).call('/api/me')).body.user, null);
  // A write from another site is refused.
  assert.equal((await browser().call('/api/account/login', { email: 'eve@example.test', password: 'an even longer password' }, { origin: 'https://evil.example' })).status, 403);
  // An idle session ends by itself.
  await db.query(`update sessions set idle_expires_at = now() - interval '1 second' where token_hash = decode($1, 'hex')`, [sha(boss.jar.get('__Host-session'))]);
  assert.equal((await boss.call('/api/admin/state')).status, 401);
  assert.equal((await boss.call('/api/admin/login', { name: 'boss', key: OWNER })).status, 200);

  // ---- Google with PKCE and a nonce ----
  const g = browser();
  const sent = new URL((await g.call('/auth/google')).location);
  assert.deepEqual([sent.searchParams.get('code_challenge_method'), sent.searchParams.get('code_challenge').length, sent.searchParams.get('nonce').length > 10], ['S256', 43, true]);
  challenges.set('good', { challenge: sent.searchParams.get('code_challenge'), nonce: sent.searchParams.get('nonce') });
  assert.deepEqual((await g.call(`/auth/google/callback?code=good&state=${sent.searchParams.get('state')}`)).location, '/');
  assert.deepEqual([(await g.call('/api/me')).body.user.name, (await g.call('/api/me')).body.user.emailVerified], ['Gina', true]);
  const again = new URL((await browser().call('/auth/google')).location);
  challenges.set('bad-nonce', { challenge: again.searchParams.get('code_challenge'), nonce: again.searchParams.get('nonce') });
  assert.match((await browser().call(`/auth/google/callback?code=bad-nonce&state=${again.searchParams.get('state')}`)).location, /signin=/); // an ID token minted for another round trip

  // ---- the audit trail ----
  const actions = (await boss.call('/api/admin/audit?limit=300')).body.entries.map(entry => entry.action);
  for (const action of ['login.ok', 'login.fail', 'role.grant', 'role.revoke', 'user.disable', 'password.change', 'user.register', 'seed.apply']) assert.ok(actions.includes(action), action);
  assert.ok(!JSON.stringify((await boss.call('/api/admin/audit')).body).includes('127.0.0.1')); // addresses are never stored

  // ---- the suggestion box ----
  {
    const from = address => ({ 'x-forwarded-for': address });
    const anyone = browser();
    assert.equal((await anyone.call('/api/suggestion', { text: 'hi' }, from('203.0.113.50'))).status, 400); // too short
    assert.equal((await anyone.call('/api/suggestion', { text: 'x'.repeat(1001) }, from('203.0.113.50'))).status, 400);
    assert.equal((await anyone.call('/api/suggestion', { text: 'Sent from another site entirely' }, { ...from('203.0.113.50'), origin: 'https://evil.example' })).status, 403);
    assert.equal((await anyone.call('/api/suggestion', { text: '  Let us zoom into\r\n\r\n\r\n\r\n a panel   by tapping it. ', page: '/chapter/1' }, from('203.0.113.50'))).status, 200); // no account, no cookie
    assert.equal(anyone.jar.size, 0);
    assert.equal((await anyone.call('/api/suggestion', { text: 'Let us zoom into\n\n a panel by tapping it.' }, from('203.0.113.50'))).status, 200); // the same again is taken once
    assert.equal((await anyone.call('/api/suggestion', { text: 'Buy followers cheap', website: 'http://spam.example' }, from('203.0.113.50'))).status, 200); // a bot filled the hidden field: nothing kept
    assert.equal((await g.call('/api/suggestion', { text: 'A dark mode for the lettering, please.', page: '/<script>' }, from('203.0.113.51'))).status, 200); // signed in
    let inbox = (await boss.call('/api/admin/box')).body;
    assert.deepEqual([inbox.counts, inbox.suggestions.map(item => [item.body, item.page, item.name, item.status, item.fromSameAddress])], [{ total: 2, new: 2 }, [['A dark mode for the lettering, please.', null, 'Gina', 'new', 1], ['Let us zoom into\n\n a panel by tapping it.', '/chapter/1', null, 'new', 1]]]);
    assert.deepEqual(inbox.suggestions.map(item => item.address), ['203.0.113.51', '203.0.113.50']); // the sender's address is kept for the desk (0.89.0)
    assert.equal((await boss.call('/api/admin/state')).body.boxNew, 2);
    // One network address gets five an hour (the repeat counted too); another address is not held back by it.
    for (let i = 0; i < 3; i += 1) assert.equal((await anyone.call('/api/suggestion', { text: `Flood number ${i}, more of the same` }, from('203.0.113.50'))).status, 200);
    const sixth = await anyone.call('/api/suggestion', { text: 'Flood number five, one too many' }, from('203.0.113.50'));
    assert.deepEqual([sixth.status, sixth.body.error], [429, 'That is a lot of suggestions. Try again in an hour.']);
    assert.equal((await anyone.call('/api/suggestion', { text: 'From somewhere else, this is fine' }, from('203.0.113.52'))).status, 200);
    // The desk marks, filters and removes; a flood from one address goes in one click.
    const first = inbox.suggestions[1].id;
    assert.equal((await boss.call('/api/admin/box/status', { id: first, status: 'done' })).body.counts.new, 5);
    assert.equal((await boss.call('/api/admin/box/status', { id: first, status: 'nonsense' })).status, 400);
    assert.deepEqual((await boss.call('/api/admin/box?status=done')).body.suggestions.map(item => item.id), [first]);
    const swept = await boss.call('/api/admin/box/remove', { id: first, sameAddress: true });
    assert.deepEqual([swept.body.removed, swept.body.counts], [4, { total: 2, new: 2 }]);
    assert.equal((await boss.call('/api/admin/box/remove', { id: first })).status, 404);
    assert.equal((await anyone.call('/api/admin/box')).status, 401); // readers cannot read the box
  }

  // ---- moderation ----
  {
    const eve2 = browser();
    assert.equal((await eve2.call('/api/account/login', { email: 'eve@example.test', password: 'an even longer password' })).status, 200);
    assert.equal((await eve2.call('/api/comment', { chapter: 1, question: 0, option: 1, text: 'Buy my pills at example dot com' })).status, 200);
    await eve2.call('/api/vote', { chapter: 1, question: 0, option: 1 });
    // The desk sees the comment with its author, and the author's page with what they wrote and voted.
    const feed = (await boss.call('/api/admin/comments')).body.comments;
    assert.deepEqual([feed.length, feed[0].name, feed[0].banned, 'by' in feed[0]], [1, 'Eve', false, false]);
    const page = (await boss.call(`/api/admin/user?id=${feed[0].user}`)).body.user;
    assert.deepEqual([page.name, page.email, page.status, page.comments.length, page.votes.length, page.sessionList.length, page.hasPassword, page.seeded], ['Eve', 'eve@example.test', 'active', 1, 1, 1, true, false]);
    assert.ok(!('reader' in page) && !('app' in page)); // the voting id stays on the server
    assert.ok(page.history.some(entry => entry.action === 'password.change'));
    assert.deepEqual((await boss.call('/api/admin/users?status=disabled')).body.users, []);
    // A moderator may ban a reader, not someone of their own standing or above, and may not delete.
    await boss.call('/api/admin/users/role', { user: 'gita@example.test', role: 'moderator' });
    assert.equal((await mod.call('/api/admin/users/ban', { user: 'helper', reason: 'coup' })).status, 403);
    assert.equal((await mod.call('/api/admin/users/delete', { user: page.id })).status, 403);
    assert.equal((await mod.call('/api/admin/users/ban', { user: 'nobody@example.test' })).status, 404);
    const ban = await mod.call('/api/admin/users/ban', { user: page.id, reason: 'Spam in the comments' });
    assert.deepEqual([ban.status, ban.body.changed.status, ban.body.changed.removed], [200, 'disabled', undefined]);
    assert.equal((await boss.call('/api/admin/comments')).body.comments[0].banned, true); // what they wrote stays unless asked
    assert.deepEqual((await mod.call('/api/admin/users/content/remove', { user: page.id })).body.changed.removed, { comments: 1, suggestions: 0 });
    // Banned: signed out at once, every sign-in refused, the address cannot be registered again, the comment is gone.
    assert.equal((await eve2.call('/api/me')).body.user, null);
    const refused = await browser().call('/api/account/login', { email: 'eve@example.test', password: 'an even longer password' });
    assert.deepEqual([refused.status, refused.body.error], [403, 'This account has been banned.']);
    assert.equal((await browser().call('/api/account/login', { email: 'eve@example.test', password: 'a wrong password' })).status, 401); // a stranger learns nothing
    assert.equal((await browser().call('/api/account/register', { name: 'Eve', email: 'eve@example.test', password: 'yet another password' })).status, 409);
    assert.deepEqual((await boss.call('/api/admin/comments')).body.comments, []);
    const banned = (await boss.call(`/api/admin/user?id=${page.id}`)).body.user;
    assert.deepEqual([banned.status, banned.statusReason, banned.statusChangedBy, banned.sessionList.length], ['disabled', 'Spam in the comments', 'Gita', 0]);
    assert.deepEqual((await boss.call('/api/admin/users?status=disabled')).body.users.map(user => user.name), ['Eve']);
    assert.equal((await boss.call('/api/admin/users')).body.counts.banned, 1);
    // The ban is lifted: she can sign in again.
    assert.equal((await mod.call('/api/admin/users/unban', { user: page.id })).status, 200);
    assert.equal((await eve2.call('/api/account/login', { email: 'eve@example.test', password: 'an even longer password' })).status, 200);
    // Deleting: not yourself, not a user auth.json would make again; otherwise the account and what it wrote are gone.
    assert.equal((await boss.call('/api/admin/users/delete', { user: 'boss' })).status, 409);
    assert.equal((await boss.call('/api/admin/users/delete', { user: 'helper' })).status, 409);
    const gone = await boss.call('/api/admin/users/delete', { user: page.id });
    assert.deepEqual([gone.status, gone.body.changed.deleted, gone.body.changed.removed.comments], [200, true, 0]);
    assert.equal((await eve2.call('/api/me')).body.user, null);
    assert.equal((await boss.call(`/api/admin/user?id=${page.id}`)).status, 404);
    assert.equal((await db.one(`select count(*)::int as n from user_emails where email = 'eve@example.test'`)).n, 0);
    assert.deepEqual((await boss.call('/api/admin/comments')).body.comments, []);
    assert.equal((await browser().call('/api/account/register', { name: 'Eve', email: 'eve@example.test', password: 'yet another password' })).status, 200); // the address is free again
    const record = (await boss.call('/api/admin/audit?limit=300')).body.entries.map(entry => entry.action);
    for (const action of ['user.ban', 'user.unban', 'user.delete', 'user.content_remove']) assert.ok(record.includes(action), action);
    await boss.call('/api/admin/users/role', { user: 'gita@example.test', role: 'moderator', on: false });
  }

  // ---- auth.json changes ----
  // helper gets a new password in the file; the old one and the old sessions stop working.
  seeds[1] = { name: 'helper', hash: bcrypt.hashSync('a brand new password', 4), role: 'moderator' };
  seedFile(seeds);
  await bootstrap({ tx: db.tx });
  assert.equal((await helper.call('/api/admin/state')).status, 401);
  assert.equal((await helper.call('/api/admin/login', { name: 'helper', key: HELPER })).status, 401);
  assert.equal((await helper.call('/api/admin/login', { name: 'helper', key: 'a brand new password' })).status, 200);
  assert.deepEqual((await helper.call('/api/admin/state')).body.roles, ['moderator', 'reader']);
  // helper leaves the file: no role, no password, no session, and the user is disabled.
  seedFile([seeds[0]]);
  await bootstrap({ tx: db.tx });
  assert.equal((await helper.call('/api/admin/state')).status, 401);
  assert.equal((await helper.call('/api/admin/login', { name: 'helper', key: 'a brand new password' })).status, 401);
  assert.equal((await db.one(`select status from users where username = 'helper'`)).status, 'disabled');
  // An unreadable file takes nobody's access away.
  process.env.AUTH_JSON = '{ broken';
  process.env.AUTH_FILE = join(dataDir, 'missing.json');
  const { seedUsers } = await import('../server/iam/seed.mjs');
  if (!seedUsers().length) { await bootstrap({ tx: db.tx }); assert.equal((await boss.call('/api/admin/state')).status, 200); }
  console.log('ok: iam');
} finally {
  server.close(); stub.close(); provider.close();
  rmSync(dataDir, { recursive: true, force: true });
  await database.stop();
}
