// Identity and access. Everyone is a row in `users` (readers and the people at the director's
// desk alike); what they may do comes from roles, and a role is a set of permissions
// (db/migrations/001_iam.sql). Callers ask `can(principal, 'story.direct')`, never "is admin".
//
// Choices, and where they come from:
//  - Passwords: Argon2id or scrypt in PHC form, upgraded at sign-in (OWASP Password Storage).
//  - Sessions: an opaque random 256-bit token in a __Host- cookie (Secure, HttpOnly, SameSite=Lax);
//    the database holds only its SHA-256. Idle and absolute timeouts are enforced by the server,
//    a new session is issued at every sign-in, a password change ends the user's other
//    sessions, and rights are read afresh on every request (OWASP Session Management).
//  - Google and GitHub: authorization code flow with state, PKCE (S256) and, for Google, an
//    OpenID nonce (RFC 9700, OAuth 2.0 Security Best Current Practice).
//  - Throttles are rows in Postgres, so they hold across instances; every sign-in, failure and
//    role change is a row in audit_log.
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.mjs';
import * as db from '../db.mjs';
import * as passwords from './passwords.mjs';

const SESSION_DAYS = 30; // absolute: a session never lives longer
const IDLE_DAYS = 14;    // and ends earlier when unused this long
const TOUCH_MS = 10 * 60_000; // how often a session in use is marked as seen
export const COOKIE = '__Host-session';
const LEGACY_COOKIES = ['account', 'admin']; // sessions from before Postgres were carried over under their old names

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const sha = value => createHash('sha256').update(String(value)).digest();
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const emailOf = value => { const email = clean(value, 200).toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null; };
const usernameOf = value => { const name = clean(value, 40).toLowerCase(); return /^[a-z0-9][a-z0-9._-]{1,39}$/.test(name) ? name : null; };
const READER = /^[0-9a-f]{32}$/;

export const enabled = () => db.configured();

// ---- network address marks -------------------------------------------------------------------
// Addresses are never stored, only a keyed hash, enough to throttle and to notice a session
// that moved. The key is IAM_PEPPER when set, else a random value made once and kept in the
// database.
let pepper = process.env.IAM_PEPPER || null;
export async function mark(address) {
  if (!pepper) {
    const made = randomBytes(24).toString('hex');
    await db.query(`insert into iam_tasks (name, detail) values ('address_pepper', $1) on conflict (name) do nothing`, [JSON.stringify({ value: made })]);
    pepper = (await db.one(`select detail->>'value' as value from iam_tasks where name = 'address_pepper'`)).value;
  }
  return createHash('sha256').update(`${pepper}:${address || 'unknown'}`).digest('hex').slice(0, 32);
}

// ---- throttles and the audit trail -------------------------------------------------------------
// A fixed window per key. Returns the count including this hit; throws 429 past the limit.
export async function throttle(key, limit, seconds = 600, message = 'Too many attempts. Wait ten minutes.') {
  const row = await db.one(
    `insert into rate_limits (key, window_start) values ($1, to_timestamp(floor(extract(epoch from now()) / $2::int) * $2::int))
     on conflict (key, window_start) do update set count = rate_limits.count + 1 returning count`, [key, seconds]);
  if (row.count > limit) throw fail(message, 429);
  return row.count;
}
const forgive = key => db.query('delete from rate_limits where key = $1', [key]).catch(() => {});

export async function audit(action, { actor = null, target = null, address = null, detail = {} } = {}) {
  try { await db.query('insert into audit_log (actor_id, action, target_id, address_mark, detail) values ($1, $2, $3, $4, $5)', [actor, action, target, address, JSON.stringify(detail)]); }
  catch (error) { console.error('audit failed', action, error?.message); }
}

// ---- principals --------------------------------------------------------------------------------
// What the rest of the server knows about a signed-in user. `id` is the id the story files
// already carry for accounts made before Postgres, else the user's uuid.
const PRINCIPAL = `
  u.id as uid, coalesce(u.legacy_id, u.id::text) as id, u.username, u.display_name as name, u.reader_id as reader, u.credits, u.status,
  (select e.email from user_emails e where e.user_id = u.id and e.is_primary) as email,
  (select e.verified_at is not null from user_emails e where e.user_id = u.id and e.is_primary) as email_verified,
  exists (select 1 from user_passwords p where p.user_id = u.id) as has_password,
  array(select i.provider from user_identities i where i.user_id = u.id order by 1) as providers,
  array(select r.id from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id order by r.rank desc, r.id) as roles,
  array(select distinct rp.permission_id from user_roles ur join role_permissions rp on rp.role_id = ur.role_id where ur.user_id = u.id order by 1) as permissions`;

function principalOf(row) {
  if (!row) return null;
  return {
    uid: row.uid, id: row.id, username: row.username, name: row.name, reader: row.reader.trim(), credits: row.credits, status: row.status,
    email: row.email || null, emailVerified: Boolean(row.email_verified), hasPassword: row.has_password, providers: row.providers,
    roles: row.roles, permissions: new Set(row.permissions), session: row.sid || null, method: row.method || null,
  };
}
export const can = (principal, permission) => Boolean(principal?.permissions?.has(permission));
export const loadPrincipal = async uid => principalOf(await db.one(`select ${PRINCIPAL} from users u where u.id = $1`, [uid]));

// What the page may know about the signed-in user. The email goes only to its owner. `role` is
// 'admin' for anyone who may open the desk (the pages test for that word); `roles` and
// `permissions` are the real thing.
export async function publicUser(principal) {
  if (!principal) return null;
  const favorites = await db.many('select story, story_title as "storyTitle", chapter as n, title, at from user_favorites where user_id = $1 order by at', [principal.uid]);
  return {
    id: principal.id, name: principal.name, username: principal.username, email: principal.email, emailVerified: principal.emailVerified,
    role: can(principal, 'desk.view') ? 'admin' : 'reader', roles: principal.roles, permissions: [...principal.permissions],
    via: [principal.hasPassword ? 'email' : null, ...principal.providers].filter(Boolean), favorites,
  };
}

// ---- sessions ----------------------------------------------------------------------------------
const tokenOf = req => {
  const cookies = req.headers.cookie || '';
  for (const name of [COOKIE, ...LEGACY_COOKIES]) {
    const found = new RegExp(`(?:^|;\\s*)${name}=([0-9a-f]{64})(?:;|$)`).exec(cookies);
    if (found) return found[1];
  }
  return null;
};
export const sessionCookie = session => `${COOKIE}=${session.token}; Path=/; Max-Age=${session.maxAge}; HttpOnly; SameSite=Lax; Secure`;
export const clearCookies = () => [COOKIE, ...LEGACY_COOKIES].map(name => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`);

async function startSession(uid, method, context = {}) {
  const token = randomBytes(32).toString('hex');
  await db.query(
    `insert into sessions (token_hash, user_id, method, idle_expires_at, expires_at, user_agent, address_mark)
     values ($1, $2, $3, now() + make_interval(days => $4), now() + make_interval(days => $5), $6, $7)`,
    [sha(token), uid, method, IDLE_DAYS, SESSION_DAYS, clean(context.userAgent, 200) || null, context.address ? await mark(context.address) : null]);
  await db.query('update users set last_login_at = now() where id = $1', [uid]);
  return { token, maxAge: SESSION_DAYS * 86_400, user: await loadPrincipal(uid) };
}

// The signed-in user of a request, or null. One query; the answer is kept on the request, so a
// handler may ask as often as it likes. A database that cannot be reached means "not signed in"
// for the public pages; `strict` makes it an error instead (the desk, account changes).
const seen = new WeakMap();
export async function sessionOf(req, { strict = false } = {}) {
  if (seen.has(req)) return seen.get(req);
  const token = tokenOf(req);
  if (!token || !enabled()) return null;
  let row;
  try {
    row = await db.one(
      `select s.id as sid, s.method, s.last_seen_at, ${PRINCIPAL}
       from sessions s join users u on u.id = s.user_id
       where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now() and s.idle_expires_at > now() and u.status = 'active'`, [sha(token)]);
  } catch (error) {
    if (strict) throw error;
    return null;
  }
  const principal = principalOf(row);
  seen.set(req, principal);
  if (row && Date.now() - new Date(row.last_seen_at).getTime() > TOUCH_MS) {
    db.query(`update sessions set last_seen_at = now(), idle_expires_at = least(expires_at, now() + make_interval(days => $2)) where id = $1`, [row.sid, IDLE_DAYS]).catch(() => {});
  }
  return principal;
}

export async function signOut(req) {
  const token = tokenOf(req);
  if (!token || !enabled()) return;
  const row = await db.one('update sessions set revoked_at = now() where token_hash = $1 and revoked_at is null returning user_id', [sha(token)]);
  if (row) await audit('session.signout', { actor: row.user_id, target: row.user_id });
  seen.delete(req);
}

// Ends a user's sessions, all of them or all but one.
async function endSessions(uid, { except = null } = {}) {
  await db.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2)', [uid, except]);
}

export async function listSessions(principal) {
  const rows = await db.many(
    `select id, method, created_at, last_seen_at, expires_at, user_agent from sessions
     where user_id = $1 and revoked_at is null and expires_at > now() and idle_expires_at > now() order by last_seen_at desc`, [principal.uid]);
  return rows.map(row => ({ id: row.id, method: row.method, createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.expires_at, device: row.user_agent, current: row.id === principal.session }));
}
export async function revokeSessions(principal, { id = null, others = false } = {}) {
  if (others) await endSessions(principal.uid, { except: principal.session });
  else if (/^[0-9a-f-]{36}$/.test(String(id))) await db.query('update sessions set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null', [id, principal.uid]);
  else throw fail('Name a session, or ask for all the others.');
  await audit('session.revoke', { actor: principal.uid, target: principal.uid, detail: { others, id } });
  return listSessions(principal);
}

// ---- creating users ----------------------------------------------------------------------------
// Runs inside a transaction (`t`). The browser's anonymous voting id becomes the account's, so
// earlier votes come along, unless another account already owns it.
export async function createUser(t, { name, username = null, email = null, emailVerified = false, hash = null, reader = null, legacyId = null, credits = 0, createdAt = null, roles = ['reader'], roleSource = 'system' }) {
  let readerId = reader && READER.test(reader) ? reader : null;
  if (readerId && await t.one('select 1 from users where reader_id = $1', [readerId])) readerId = null;
  const user = await t.one(
    `insert into users (legacy_id, username, display_name, reader_id, credits, created_at) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) returning id`,
    [legacyId, username, clean(name, 40) || 'Reader', readerId || randomBytes(16).toString('hex'), credits, createdAt]);
  if (email) await t.query('insert into user_emails (email, user_id, verified_at) values ($1, $2, case when $3 then now() end)', [email, user.id, emailVerified]);
  if (hash) await t.query('insert into user_passwords (user_id, hash) values ($1, $2)', [user.id, hash]);
  for (const role of roles) await t.query('insert into user_roles (user_id, role_id, source) values ($1, $2, $3) on conflict do nothing', [user.id, role, roleSource]);
  return user.id;
}

// ---- email or username, and password -----------------------------------------------------------
export async function register({ email, password, name, reader }, context = {}) {
  await throttle(`register:${await mark(context.address)}`, 6);
  const address = emailOf(email);
  if (!address) throw fail('Enter a valid email address.');
  const shown = clean(name, 30);
  if (shown.length < 2) throw fail('Choose a name of at least 2 characters. Other readers see it on your comments.');
  passwords.checkNewPassword(password, { email: address, name: shown });
  if (await db.one('select 1 from user_emails where email = $1', [address])) throw fail('There is already an account with that email. Sign in instead.', 409);
  const hash = await passwords.hash(password);
  let uid;
  try { uid = await db.tx(t => createUser(t, { name: shown, email: address, hash, reader })); }
  catch (error) {
    if (error?.code === '23505') throw fail('There is already an account with that email. Sign in instead.', 409); // two registrations raced
    throw error;
  }
  await audit('user.register', { actor: uid, target: uid, address: await mark(context.address), detail: { method: 'password' } });
  return startSession(uid, 'password', context);
}

// `identifier` is an email address or a username. `require` names a permission the user must
// hold for the sign-in to count (the desk asks for 'desk.view').
export async function login({ identifier, password, require = null }, context = {}) {
  const where = await mark(context.address);
  // Per network address, not per account: a stranger hammering the form must not be able to
  // lock the real owner out. The slow hash is what protects a single account.
  await throttle(`login:${where}`, 12);
  const typed = clean(identifier, 200);
  const email = emailOf(typed), username = email ? null : usernameOf(typed);
  const user = email ? await db.one('select u.id, u.status from users u join user_emails e on e.user_id = u.id where e.email = $1', [email])
    : username ? await db.one('select id, status from users where username = $1', [username]) : null;
  const secret = typeof password === 'string' ? password.slice(0, 200) : '';
  let matched = null;
  if (user) {
    for (const row of await db.many('select id, hash from user_passwords where user_id = $1 order by created_at limit 3', [user.id])) {
      const result = await passwords.verify(secret, row.hash);
      if (result.ok && !matched) matched = { ...row, ...result };
    }
  } else await passwords.burn(secret);
  const refuse = async (reason) => {
    await audit('login.fail', { target: user?.id || null, address: where, detail: { reason, identifier: sha(typed.toLowerCase()).toString('hex').slice(0, 16) } });
    throw fail(email ? 'That email and password do not match.' : 'That username and password do not match.', 401);
  };
  if (!user || !matched) await refuse(!user ? 'unknown' : 'password');
  if (user.status !== 'active') {
    // Said only to someone who knows the password, so it gives nothing away about other people's accounts.
    await audit('login.fail', { target: user.id, address: where, detail: { reason: 'banned' } });
    throw fail('This account has been banned.', 403);
  }
  if (require && !can(await loadPrincipal(user.id), require)) {
    await audit('login.fail', { target: user.id, address: where, detail: { reason: `lacks ${require}` } });
    throw fail('That account has no access here.', 403);
  }
  if (matched.rehash) {
    // Best effort: a failed upgrade must not fail the sign-in; the next one tries again.
    try { await db.query('update user_passwords set hash = $1, created_at = now() where id = $2', [await passwords.hash(secret), matched.id]); }
    catch (error) { console.error('password upgrade failed', error?.message); }
  }
  await forgive(`login:${where}`);
  await audit('login.ok', { actor: user.id, target: user.id, address: where, detail: { method: 'password' } });
  return startSession(user.id, 'password', context);
}

// The user knows their current password (or has none yet) and sets a new one. Every other
// session ends, and this browser gets a fresh one.
export async function changePassword(principal, { current, password }, context = {}) {
  await throttle(`password:${principal.uid}`, 8);
  const rows = await db.many('select id, hash from user_passwords where user_id = $1', [principal.uid]);
  if (rows.length) {
    let ok = false;
    for (const row of rows) ok = (await passwords.verify(typeof current === 'string' ? current.slice(0, 200) : '', row.hash)).ok || ok;
    if (!ok) throw fail('The current password is not right.', 401);
  }
  passwords.checkNewPassword(password, { email: principal.email || '', name: principal.name });
  const hash = await passwords.hash(password);
  await db.tx(async t => {
    await t.query('delete from user_passwords where user_id = $1', [principal.uid]);
    await t.query('insert into user_passwords (user_id, hash) values ($1, $2)', [principal.uid, hash]);
    await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [principal.uid]);
    await t.query('update users set updated_at = now() where id = $1', [principal.uid]);
  });
  await audit('password.change', { actor: principal.uid, target: principal.uid, address: await mark(context.address) });
  return startSession(principal.uid, principal.method === 'legacy' ? 'password' : principal.method || 'password', context);
}

// ---- favourites --------------------------------------------------------------------------------
// target: { story, storyTitle, n, title } from the engine, which checked the chapter exists.
export async function setFavorite(principal, target, on) {
  if (!on) await db.query('delete from user_favorites where user_id = $1 and story = $2 and chapter = $3', [principal.uid, target.story, target.n]);
  else {
    await db.query(`insert into user_favorites (user_id, story, chapter, story_title, title) values ($1, $2, $3, $4, $5) on conflict do nothing`, [principal.uid, target.story, target.n, target.storyTitle, target.title]);
    await db.query(`delete from user_favorites where user_id = $1 and (story, chapter) in (select story, chapter from user_favorites where user_id = $1 order by at desc offset 200)`, [principal.uid]);
  }
}

// ---- Google and GitHub -------------------------------------------------------------------------
// OAUTH_STUB points both providers at a stand-in server (tests).
const stub = process.env.OAUTH_STUB || '';
const PROVIDERS = {
  google: {
    label: 'Google', scope: 'openid email profile', issuer: ['https://accounts.google.com', 'accounts.google.com'],
    authorize: stub ? `${stub}/google/authorize` : 'https://accounts.google.com/o/oauth2/v2/auth',
    token: stub ? `${stub}/google/token` : 'https://oauth2.googleapis.com/token',
    profile: stub ? `${stub}/google/user` : 'https://openidconnect.googleapis.com/v1/userinfo',
    read: async get => { const me = await get(PROVIDERS.google.profile); return { sub: me.sub, name: me.name || me.given_name, email: me.email_verified ? emailOf(me.email) : null }; },
  },
  github: {
    label: 'GitHub', scope: 'read:user user:email',
    authorize: stub ? `${stub}/github/authorize` : 'https://github.com/login/oauth/authorize',
    token: stub ? `${stub}/github/token` : 'https://github.com/login/oauth/access_token',
    profile: stub ? `${stub}/github/user` : 'https://api.github.com/user',
    emails: stub ? `${stub}/github/emails` : 'https://api.github.com/user/emails',
    read: async get => {
      const me = await get(PROVIDERS.github.profile);
      let email = null;
      try { email = emailOf((await get(PROVIDERS.github.emails)).find(item => item.primary && item.verified)?.email); } catch {}
      return { sub: me.id, name: me.name || me.login, email };
    },
  },
};
const keysOf = provider => config.oauth?.[provider];
export const providers = () => Object.fromEntries(Object.keys(PROVIDERS).map(name => [name, Boolean(enabled() && keysOf(name)?.id && keysOf(name)?.secret)]));
const b64url = bytes => Buffer.from(bytes).toString('base64url');

export async function startOAuth(provider, redirectUri) {
  const spec = PROVIDERS[provider], keys = keysOf(provider);
  if (!spec) throw fail('Unknown sign-in provider.', 404);
  if (!keys?.id || !keys?.secret) throw fail(`${spec.label} sign-in is not set up yet.`, 503);
  const state = randomBytes(24).toString('hex'), verifier = b64url(randomBytes(32)), nonce = b64url(randomBytes(16));
  await db.query(`insert into oauth_states (state_hash, provider, redirect_uri, code_verifier, nonce, expires_at) values ($1, $2, $3, $4, $5, now() + interval '10 minutes')`, [sha(state), provider, redirectUri, verifier, nonce]);
  const url = new URL(spec.authorize);
  url.search = new URLSearchParams({
    client_id: keys.id, redirect_uri: redirectUri, response_type: 'code', scope: spec.scope, state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    ...(spec.issuer ? { nonce } : {}),
  }).toString();
  return url.toString();
}

export async function finishOAuth(provider, { code, state }, reader, context = {}) {
  const spec = PROVIDERS[provider], keys = keysOf(provider);
  if (!spec || !keys?.id) throw fail('Unknown sign-in provider.', 404);
  // The state is spent the moment it is read: a callback cannot be replayed.
  const saved = /^[0-9a-f]{48}$/.test(String(state)) ? await db.one('delete from oauth_states where state_hash = $1 returning provider, redirect_uri, code_verifier, nonce, expires_at > now() as fresh', [sha(state)]) : null;
  if (!saved || saved.provider !== provider || !saved.fresh || typeof code !== 'string' || !code) throw fail('That sign-in link has expired. Try again.');
  const answer = await fetch(spec.token, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: keys.id, client_secret: keys.secret, code, redirect_uri: saved.redirect_uri, grant_type: 'authorization_code', code_verifier: saved.code_verifier }), signal: AbortSignal.timeout(15_000),
  });
  const tokens = await answer.json().catch(() => ({}));
  if (!answer.ok || !tokens.access_token) throw fail(`${spec.label} did not accept the sign-in.`, 502);
  // An ID token came straight from the provider over TLS, so its claims can be read without
  // checking the signature (OpenID Connect Core 3.1.3.7); they must still be meant for us.
  if (spec.issuer && tokens.id_token) {
    let claims = null;
    try { claims = JSON.parse(Buffer.from(String(tokens.id_token).split('.')[1], 'base64url').toString('utf8')); } catch {}
    const audience = [].concat(claims?.aud || []);
    if (!claims || claims.nonce !== saved.nonce || !audience.includes(keys.id) || (!stub && !spec.issuer.includes(claims.iss))) throw fail(`${spec.label} did not accept the sign-in.`, 502);
  }
  const get = async url => {
    const response = await fetch(url, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json', 'user-agent': 'demoepos' }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw fail(`${spec.label} did not answer.`, 502);
    return response.json();
  };
  const me = await spec.read(get);
  if (me.sub == null) throw fail(`${spec.label} did not say who you are.`, 502);
  const subject = String(me.sub);
  const where = await mark(context.address);

  const uid = await db.tx(async t => {
    const known = await t.one('select i.user_id, u.status from user_identities i join users u on u.id = i.user_id where i.provider = $1 and i.subject = $2', [provider, subject]);
    if (known) {
      if (known.status !== 'active') throw fail('This account has been banned.', 403);
      await t.query('update user_identities set last_used_at = now(), email = coalesce($3, email) where provider = $1 and subject = $2', [provider, subject, me.email]);
      return known.user_id;
    }
    if (me.email) {
      // The provider vouches for this address, so the account that holds it is theirs. If the
      // address was never proven before, someone else may have registered it first: their
      // password and their sessions are dropped.
      const held = await t.one('select e.user_id, e.verified_at is not null as verified, u.status from user_emails e join users u on u.id = e.user_id where e.email = $1 for update of e', [me.email]);
      if (held) {
        if (held.status !== 'active') throw fail('This account has been banned.', 403);
        if (!held.verified) {
          await t.query('delete from user_passwords where user_id = $1', [held.user_id]);
          await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [held.user_id]);
          await t.query('update user_emails set verified_at = now() where email = $1', [me.email]);
        }
        await t.query('insert into user_identities (provider, subject, user_id, email, last_used_at) values ($1, $2, $3, $4, now())', [provider, subject, held.user_id, me.email]);
        return held.user_id;
      }
    }
    const made = await createUser(t, { name: me.name, email: me.email, emailVerified: Boolean(me.email), reader });
    await t.query('insert into user_identities (provider, subject, user_id, email, last_used_at) values ($1, $2, $3, $4, now())', [provider, subject, made, me.email]);
    return made;
  });
  await audit('login.ok', { actor: uid, target: uid, address: where, detail: { method: provider } });
  return startSession(uid, provider, context);
}

// ---- roles and user administration (the desk; callers check 'iam.view' / 'iam.manage') ----------
export const listRoles = () => db.many(`select r.id, r.description, r.rank, array(select permission_id from role_permissions where role_id = r.id order by 1) as permissions from roles r order by r.rank`);

const USER_ROW = `u.id, u.username, u.display_name as name, u.status, u.created_at as "createdAt", u.last_login_at as "lastLoginAt",
  (select e.email from user_emails e where e.user_id = u.id and e.is_primary) as email,
  (select e.verified_at is not null from user_emails e where e.user_id = u.id and e.is_primary) as "emailVerified",
  array(select i.provider from user_identities i where i.user_id = u.id order by 1) as providers,
  array(select ur.role_id from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id order by r.rank desc) as roles,
  (select count(*)::int from sessions s where s.user_id = u.id and s.revoked_at is null and s.expires_at > now() and s.idle_expires_at > now()) as sessions,
  u.status_reason as "statusReason", u.status_changed_at as "statusChangedAt"`;

// Keyset pages, newest first: `before` is the createdAt of the last row of the previous page.
export async function listUsers({ search = '', role = null, status = null, before = null, limit = 50 } = {}) {
  const like = clean(search, 80).toLowerCase();
  const rows = await db.many(
    `select ${USER_ROW} from users u
     where ($1 = '' or u.username like $1 || '%' or lower(u.display_name) like '%' || $1 || '%' or exists (select 1 from user_emails e where e.user_id = u.id and e.email like $1 || '%'))
       and ($2::text is null or exists (select 1 from user_roles ur where ur.user_id = u.id and ur.role_id = $2))
       and ($3::timestamptz is null or u.created_at < $3)
       and ($5::text is null or u.status = $5)
     order by u.created_at desc limit $4`, [like, role, before, Math.min(200, Math.max(1, Number(limit) || 50)), status === 'active' || status === 'disabled' ? status : null]);
  return rows;
}
// Everyone who may open the desk.
export const listStaff = () => db.many(`select ${USER_ROW} from users u where exists (select 1 from user_roles ur join role_permissions rp on rp.role_id = ur.role_id where ur.user_id = u.id and rp.permission_id = 'desk.view') order by u.created_at`);

async function findUser(who) {
  const text = clean(who, 200);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) return db.one('select id, display_name as name from users where id = $1', [text]);
  const email = emailOf(text);
  if (email) return db.one('select u.id, u.display_name as name from users u join user_emails e on e.user_id = u.id where e.email = $1', [email]);
  const username = usernameOf(text);
  return username ? db.one('select id, display_name as name from users where username = $1', [username]) : null;
}

// There must always be someone who can manage access.
async function guardLastOwner(t, uid) {
  const others = await t.one(`select count(*)::int as n from user_roles ur join users u on u.id = ur.user_id join role_permissions rp on rp.role_id = ur.role_id where rp.permission_id = 'iam.manage' and u.status = 'active' and u.id <> $1`, [uid]);
  const holds = await t.one(`select 1 from user_roles ur join role_permissions rp on rp.role_id = ur.role_id where ur.user_id = $1 and rp.permission_id = 'iam.manage'`, [uid]);
  if (holds && others.n === 0) throw fail('This is the last user who can manage access. Give that to someone else first.', 409);
}

// Grants or takes back one role. `who` is a user id, an email or a username. Permissions are
// read from the database on every request, so the change holds from the user's next click.
export async function setRole(actor, who, role, on = true) {
  const target = await findUser(who);
  if (!target) throw fail('No account matches that. They need to sign up on the reader page first.', 404);
  if (!await db.one('select 1 from roles where id = $1', [role])) throw fail('Unknown role.', 400);
  if (role === 'reader' && !on) throw fail('Everyone with an account is a reader.', 400);
  await db.tx(async t => {
    if (on) await t.query(`insert into user_roles (user_id, role_id, granted_by, source) values ($1, $2, $3, 'desk') on conflict (user_id, role_id) do nothing`, [target.id, role, actor?.uid || null]);
    else {
      if (role === 'owner') await guardLastOwner(t, target.id);
      await t.query('delete from user_roles where user_id = $1 and role_id = $2', [target.id, role]);
    }
  });
  await audit(on ? 'role.grant' : 'role.revoke', { actor: actor?.uid || null, target: target.id, detail: { role } });
  return { id: target.id, name: target.name, role, on };
}

export async function setStatus(actor, who, status) {
  if (status !== 'active' && status !== 'disabled') throw fail('The status is "active" or "disabled".');
  const target = await findUser(who);
  if (!target) throw fail('No account matches that.', 404);
  if (target.id === actor?.uid && status === 'disabled') throw fail('You cannot disable yourself.', 409);
  await db.tx(async t => {
    if (status === 'disabled') { await guardLastOwner(t, target.id); await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [target.id]); }
    await t.query('update users set status = $2, updated_at = now() where id = $1', [target.id, status]);
  });
  await audit(`user.${status === 'disabled' ? 'disable' : 'enable'}`, { actor: actor?.uid || null, target: target.id });
  return { id: target.id, name: target.name, status };
}

export async function signOutUser(actor, who) {
  const target = await findUser(who);
  if (!target) throw fail('No account matches that.', 404);
  await guardRank(actor, target);
  await endSessions(target.id, { except: target.id === actor?.uid ? actor.session : null });
  await audit('session.revoke_all', { actor: actor?.uid || null, target: target.id });
  return { id: target.id, name: target.name };
}

export const recentAudit = (limit = 100) => db.many(
  `select a.id, a.at, a.action, a.detail, actor.display_name as actor, target.display_name as target
   from audit_log a left join users actor on actor.id = a.actor_id left join users target on target.id = a.target_id
   order by a.id desc limit $1`, [Math.min(500, Math.max(1, Number(limit) || 100))]);

// ---- moderation of users (callers check 'iam.view', 'user.ban', 'user.delete') ------------------
export const userCounts = () => db.one(`select count(*)::int as total, count(*) filter (where status = 'disabled')::int as banned, count(*) filter (where created_at > now() - interval '7 days')::int as "newThisWeek" from users`);

// Everything the desk shows about one user. `app` is the id their comments carry in the story
// files and `reader` their voting id: both stay on the server, for looking up what they wrote.
export async function userDetail(who) {
  const found = await findUser(who);
  if (!found) throw fail('No account matches that.', 404);
  const user = await db.one(
    `select ${USER_ROW}, coalesce(u.legacy_id, u.id::text) as app, u.reader_id as reader, u.credits,
       (select display_name from users b where b.id = u.status_changed_by) as "statusChangedBy",
       exists (select 1 from auth_seed a where a.user_id = u.id) as seeded,
       exists (select 1 from user_passwords p where p.user_id = u.id) as "hasPassword",
       (select coalesce(max(r.rank), 0) from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id) as rank
     from users u where u.id = $1`, [found.id]);
  const sessions = await db.many(
    `select id, method, created_at as "createdAt", last_seen_at as "lastSeenAt", user_agent as device from sessions
     where user_id = $1 and revoked_at is null and expires_at > now() and idle_expires_at > now() order by last_seen_at desc limit 20`, [found.id]);
  const grants = await db.many(`select ur.role_id as role, ur.source, ur.granted_at as "grantedAt", g.display_name as "grantedBy" from user_roles ur join roles r on r.id = ur.role_id left join users g on g.id = ur.granted_by where ur.user_id = $1 order by r.rank desc`, [found.id]);
  const history = await db.many(
    `select a.at, a.action, a.detail, actor.display_name as actor from audit_log a left join users actor on actor.id = a.actor_id
     where a.target_id = $1 or a.actor_id = $1 order by a.id desc limit 25`, [found.id]);
  const favorites = (await db.one('select count(*)::int as n from user_favorites where user_id = $1', [found.id])).n;
  return { ...user, reader: user.reader.trim(), sessionList: sessions, grants, history, favorites };
}

// Whose comment is this? Comments in the story files carry the author's app id.
export async function usersByAppId(ids) {
  const wanted = [...new Set(ids.filter(id => typeof id === 'string'))];
  if (!wanted.length) return new Map();
  const rows = await db.many(`select u.id, coalesce(u.legacy_id, u.id::text) as app, u.display_name as name, u.status from users u where u.legacy_id = any($1) or u.id::text = any($1)`, [wanted]);
  return new Map(rows.map(row => [row.app, row]));
}

// A moderator acts only on people below them; whoever manages access may act on anyone.
async function guardRank(actor, target) {
  if (!actor || can(actor, 'iam.manage')) return;
  const rank = uid => db.one(`select coalesce(max(r.rank), 0) as rank from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = $1`, [uid]);
  if ((await rank(target.id)).rank >= (await rank(actor.uid)).rank) throw fail('That user has the same standing as you, or a higher one. Ask an owner.', 403);
}

// A ban: the account is disabled with a reason, every session ends, and signing in (by password
// or through a provider) is refused. The address stays taken, so it cannot simply register again.
export async function banUser(actor, who, reason) {
  const target = await findUser(who);
  if (!target) throw fail('No account matches that.', 404);
  if (target.id === actor?.uid) throw fail('You cannot ban yourself.', 409);
  await guardRank(actor, target);
  const why = clean(reason, 300) || null;
  await db.tx(async t => {
    await guardLastOwner(t, target.id);
    await t.query(`update users set status = 'disabled', status_reason = $2, status_changed_at = now(), status_changed_by = $3, updated_at = now() where id = $1`, [target.id, why, actor?.uid || null]);
    await t.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [target.id]);
  });
  await audit('user.ban', { actor: actor?.uid || null, target: target.id, detail: { reason: why } });
  return { id: target.id, name: target.name, status: 'disabled' };
}
export async function unbanUser(actor, who) {
  const target = await findUser(who);
  if (!target) throw fail('No account matches that.', 404);
  await guardRank(actor, target);
  await db.query(`update users set status = 'active', status_reason = null, status_changed_at = now(), status_changed_by = $2, updated_at = now() where id = $1`, [target.id, actor?.uid || null]);
  await audit('user.unban', { actor: actor?.uid || null, target: target.id });
  return { id: target.id, name: target.name, status: 'active' };
}

// Gone for good: the user and everything that hangs on it (addresses, passwords, provider
// links, roles, sessions, favourites). The audit trail keeps what happened, without the person.
// The caller removes what they wrote in the story files first.
export async function deletable(actor, who) {
  const target = await findUser(who);
  if (!target) throw fail('No account matches that.', 404);
  if (target.id === actor?.uid) throw fail('You cannot delete yourself.', 409);
  await guardRank(actor, target);
  if (await db.one('select 1 from auth_seed where user_id = $1', [target.id])) throw fail('This user comes from auth.json and would be made again at the next start. Take them out of that file instead.', 409);
  await db.tx(t => guardLastOwner(t, target.id));
  return target;
}
export async function deleteUser(actor, who) {
  const target = await deletable(actor, who);
  await db.tx(async t => {
    await guardLastOwner(t, target.id);
    await t.query('delete from users where id = $1', [target.id]);
  });
  await audit('user.delete', { actor: actor?.uid || null, detail: { name: target.name } });
  return { id: target.id, name: target.name, deleted: true };
}
export const requireRankOver = async (actor, who) => { const target = await findUser(who); if (!target) throw fail('No account matches that.', 404); await guardRank(actor, target); return target; };

// ---- housekeeping ------------------------------------------------------------------------------
// Called from the cron tick; does its work at most once an hour per instance.
let swept = 0;
export async function housekeep() {
  if (!enabled() || Date.now() - swept < 3600_000) return;
  swept = Date.now();
  await db.query(`delete from sessions where expires_at < now() - interval '30 days' or revoked_at < now() - interval '30 days'`);
  await db.query('delete from oauth_states where expires_at < now()');
  await db.query(`delete from rate_limits where window_start < now() - interval '1 day'`);
  await db.query(`delete from audit_log where at < now() - interval '400 days'`);
  await db.query(`delete from hits where at < now() - interval '400 days'`).catch(() => {});
}
