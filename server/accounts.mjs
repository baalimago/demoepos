// Reader accounts. A reader can register with an email and a password, or sign in with Google
// or GitHub once those apps are configured (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET,
// GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET). Everything is JSON on the volume, one file per
// user, with small index files to find a user by email, by provider id and by voting id.
//
// An account carries one voting identity (`reader`, the same id the anonymous cookie holds),
// so a signed-in reader has one vote per poll on every device, and their votes can be listed.
// Room is left for what comes later: `role` and `credits` exist on every user and are unused.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { readJson, writeJson } from './store.mjs';
import { adminForEmail } from './auth.mjs';

const SESSION_DAYS = 30;
const dir = (...parts) => join(config.dataDir, 'accounts', ...parts);
const sha = value => createHash('sha256').update(String(value)).digest('hex');
const userFile = id => dir('users', `${id}.json`);
const indexFile = (kind, key) => dir(`by-${kind}`, `${sha(key)}.json`);
const sessionFile = token => dir('sessions', `${sha(token)}.json`);
const stateFile = state => dir('oauth-state', `${sha(state)}.json`);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const emailOf = value => { const email = clean(value, 200).toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null; };

export const loadUser = id => (/^[0-9a-f]{24}$/.test(String(id)) ? readJson(userFile(id)) : null);
const saveUser = user => { writeJson(userFile(user.id), user); return user; };
const byIndex = (kind, key) => { const hit = readJson(indexFile(kind, key)); return hit ? loadUser(hit.user) : null; };
const point = (kind, key, user) => writeJson(indexFile(kind, key), { user: user.id });

// What the page may know about the signed-in reader. The email goes only to its owner.
export const publicUser = user => (user ? { id: user.id, name: user.name, role: user.role === 'admin' || adminForEmail(user.email) ? 'admin' : 'reader', email: user.email || null, via: [user.hash ? 'email' : null, ...Object.keys(user.providers || {})].filter(Boolean), favorites: user.favorites || [] } : null);

function createUser({ name, email = null, emailVerified = false, hash = null, providers = {}, reader = null }) {
  // The browser's anonymous voting id becomes the account's, so earlier votes come along,
  // unless another account already owns it.
  const own = reader && /^[0-9a-f]{32}$/.test(reader) && !readJson(indexFile('reader', reader)) ? reader : randomBytes(16).toString('hex');
  const user = saveUser({
    id: randomBytes(12).toString('hex'), name: clean(name, 30) || 'Reader', email, emailVerified, hash, providers, reader: own,
    role: 'reader', credits: 0, favorites: [], createdAt: new Date().toISOString(),
  });
  point('reader', own, user);
  if (email) point('email', email, user);
  for (const [provider, sub] of Object.entries(providers)) point(provider, sub, user);
  return user;
}

// ---- throttle ------------------------------------------------------------------------------
const tries = new Map(); // client -> [timestamps]
function throttle(client, limit = 12) {
  const recent = (tries.get(client) || []).filter(at => Date.now() - at < 600_000);
  if (recent.length >= limit) throw fail('Too many attempts. Wait ten minutes.', 429);
  recent.push(Date.now());
  tries.set(client, recent);
  if (tries.size > 5000) tries.clear();
}

// ---- email and password ----------------------------------------------------------------------
const bcrypt = async () => (await import('./vendor/bcryptjs.mjs')).default;

export async function register({ email, password, name, reader }, client = 'unknown') {
  throttle(`register:${client}`, 6);
  const address = emailOf(email);
  if (!address) throw fail('Enter a valid email address.');
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw fail('The password needs at least 8 characters.');
  const shown = clean(name, 30);
  if (shown.length < 2) throw fail('Choose a name of at least 2 characters. Other readers see it on your comments.');
  if (byIndex('email', address)) throw fail('There is already an account with that email. Sign in instead.', 409);
  const user = createUser({ name: shown, email: address, hash: (await bcrypt()).hashSync(password, 10), reader });
  return startSession(user);
}

export async function login({ email, password }, client = 'unknown') {
  throttle(`login:${client}`);
  const address = emailOf(email);
  const user = address ? byIndex('email', address) : null;
  const lib = await bcrypt();
  // Compare against something even for an unknown email, so both answers take as long.
  const ok = await lib.compare(typeof password === 'string' ? password.slice(0, 200) : '', user?.hash || '$2b$10$CwTycUXWue0Thq9StjUM0uJ8rYzGk1TqkYmwzqW9vT7sVFI6Jx5bS');
  if (!user?.hash || !ok) throw fail('That email and password do not match.', 401);
  return startSession(user);
}

// ---- sessions ------------------------------------------------------------------------------
function startSession(user) {
  const token = randomBytes(32).toString('hex');
  writeJson(sessionFile(token), { user: user.id, expires: Date.now() + SESSION_DAYS * 86_400_000 });
  return { token, user, maxAge: SESSION_DAYS * 86_400 };
}
const tokenOf = req => /(?:^|;\s*)account=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || null;
export function userOf(req) {
  const token = tokenOf(req);
  if (!token) return null;
  const session = readJson(sessionFile(token));
  return session && session.expires > Date.now() ? loadUser(session.user) : null;
}
export function endSession(req) {
  const token = tokenOf(req);
  if (token) { try { unlinkSync(sessionFile(token)); } catch {} }
}

// ---- favourites ----------------------------------------------------------------------------
// target: { story, storyTitle, n, title } from the engine, which checked the chapter exists.
export function setFavorite(user, target, on) {
  const rest = (user.favorites || []).filter(item => !(item.story === target.story && item.n === target.n));
  const favorites = on ? [...rest, { ...target, at: new Date().toISOString() }].slice(-200) : rest;
  return saveUser({ ...user, favorites });
}

// ---- Google and GitHub -----------------------------------------------------------------------
// Plain OAuth 2 code flow. OAUTH_STUB points both providers at a stand-in server (tests).
const stub = process.env.OAUTH_STUB || '';
const PROVIDERS = {
  google: {
    label: 'Google', scope: 'openid email profile',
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
export const providers = () => Object.fromEntries(Object.keys(PROVIDERS).map(name => [name, Boolean(keysOf(name)?.id && keysOf(name)?.secret)]));

export function startOAuth(provider, redirectUri) {
  const spec = PROVIDERS[provider], keys = keysOf(provider);
  if (!spec) throw fail('Unknown sign-in provider.', 404);
  if (!keys?.id || !keys?.secret) throw fail(`${spec.label} sign-in is not set up yet.`, 503);
  const state = randomBytes(24).toString('hex');
  writeJson(stateFile(state), { provider, redirectUri, expires: Date.now() + 600_000 });
  const url = new URL(spec.authorize);
  url.search = new URLSearchParams({ client_id: keys.id, redirect_uri: redirectUri, response_type: 'code', scope: spec.scope, state }).toString();
  return url.toString();
}

export async function finishOAuth(provider, { code, state }, reader) {
  const spec = PROVIDERS[provider], keys = keysOf(provider);
  if (!spec || !keys?.id) throw fail('Unknown sign-in provider.', 404);
  const saved = /^[0-9a-f]{48}$/.test(String(state)) ? readJson(stateFile(state)) : null;
  if (saved) { try { unlinkSync(stateFile(state)); } catch {} }
  if (!saved || saved.provider !== provider || saved.expires < Date.now() || typeof code !== 'string' || !code) throw fail('That sign-in link has expired. Try again.');
  const answer = await fetch(spec.token, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: keys.id, client_secret: keys.secret, code, redirect_uri: saved.redirectUri, grant_type: 'authorization_code' }), signal: AbortSignal.timeout(15_000),
  });
  const token = (await answer.json().catch(() => ({}))).access_token;
  if (!answer.ok || !token) throw fail(`${spec.label} did not accept the sign-in.`, 502);
  const get = async url => {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': 'demoepos' }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw fail(`${spec.label} did not answer.`, 502);
    return response.json();
  };
  const me = await spec.read(get);
  if (me.sub == null) throw fail(`${spec.label} did not say who you are.`, 502);
  let user = byIndex(provider, me.sub);
  if (!user && me.email) {
    // The provider vouches for this email, so the account that holds it is theirs. A password
    // set on it before the email was ever proven is dropped: someone else may have set it.
    const held = byIndex('email', me.email);
    if (held) {
      user = saveUser({ ...held, providers: { ...held.providers, [provider]: String(me.sub) }, hash: held.emailVerified ? held.hash : null, emailVerified: true });
      point(provider, me.sub, user);
    }
  }
  if (!user) user = createUser({ name: me.name, email: me.email && !byIndex('email', me.email) ? me.email : null, emailVerified: Boolean(me.email), providers: { [provider]: String(me.sub) }, reader });
  return startSession(user);
}

// ---- roles -----------------------------------------------------------------------------------
// Two roles for now: 'reader' and 'admin'. An admin account may use the director's desk.
// Admin by link (auth.json names this account's email) or by role (granted at the desk).
export const deskName = user => (user ? adminForEmail(user.email) || (user.role === 'admin' ? user.name : null) : null);
export const isAdmin = user => Boolean(deskName(user));
export function setRole(email, role) {
  if (role !== 'admin' && role !== 'reader') throw fail('The role is "admin" or "reader".');
  const address = emailOf(email);
  const user = address ? byIndex('email', address) : null;
  if (!user) throw fail('No account is registered with that email. They need to sign up on the reader page first.', 404);
  saveUser({ ...user, role });
  return { name: user.name, role };
}
export function listAdmins() {
  let files = [];
  try { files = readdirSync(dir('users')); } catch {}
  return files.map(file => readJson(dir('users', file))).filter(isAdmin).map(user => ({ name: user.name, email: user.email || null }));
}
