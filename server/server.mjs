import http from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { config } from './config.mjs';
import { tick, lastTick, nudge } from './tick.mjs';
import { randomBytes } from 'node:crypto';
import * as engine from './engine.mjs';
import * as iam from './iam/iam.mjs';
import { bootstrap, seedStatus } from './iam/seed.mjs';
import * as box from './suggestions.mjs';
import * as support from './support.mjs';
import * as telemetry from './telemetry.mjs';
import { stats as popularity, visitorsPage } from './stats.mjs';
const { archiveView, engineStatus, genesisVote, heroVote, listArchive, pitchVote, publicView, shareView, suggest, vote } = engine;
import { storyDir } from './store.mjs';
import { activeJobs, getJob, recentJobs } from './jobs.mjs';
import * as db from './db.mjs';
import * as nodeCrypto from 'node:crypto';

// What this runtime can do, measured once after start and shown on /api/status.
const runtime = { node: process.version, argon2: typeof nodeCrypto.argon2 === 'function', scryptMs: null };
function probeRuntime() {
  const began = Date.now();
  try { nodeCrypto.scrypt('probe', 'saltsaltsaltsalt', 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, error => { runtime.scryptMs = error ? String(error.message).slice(0, 80) : Date.now() - began; }); }
  catch (error) { runtime.scryptMs = String(error.message).slice(0, 80); }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
};

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function serveStatic(res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
  let file = join(config.publicDir, rel || 'index.html');
  if (!file.startsWith(config.publicDir)) return send(res, 404, 'Not found');
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return send(res, 404, 'Not found');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  createReadStream(file).pipe(res);
}

// The reader page, with the tags link previews are built from (OpenGraph, Twitter cards).
// "/" describes the story; "/chapter/3" describes that chapter. The page itself is the same.
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (value, max) => (value.length <= max ? value : `${value.slice(0, max - 1).replace(/\s+\S*$/, '')}…`);
const PITCH = 'A comic you steer. Readers vote on what the heroes do, the dice decide how it goes, and the next chapter is written and painted from the result.';

export function shareTags(share, origin, n) {
  let title = 'Demoepos · A comic you steer', description = PITCH, path = '/', type = 'website';
  if (share?.chapter) {
    title = `${share.story.title}, chapter ${share.chapter.n}: ${share.chapter.title}`;
    description = clip(share.chapter.opening || share.story.tagline, 200);
    path = `/chapter/${share.chapter.n}`; type = 'article';
  } else if (share?.pitching) {
    title = `${share.story.title}: run with it or roll again? · Demoepos`;
    description = clip(`The readers founded a new comic. The pitch: ${share.story.tagline} Vote to run with it or roll again.`, 220);
  } else if (share?.founding) {
    title = 'Vote on the next story · Demoepos';
    description = 'A new comic is about to begin and it does not exist yet. Vote on its age, its world, its magic, its heroes and what they are after.';
  } else if (share) {
    title = `${share.story.title} · Demoepos`;
    const now = share.newest ? (share.newest.open ? ` Chapter ${share.newest.n} is out: vote on what happens next.` : ` ${share.newest.n} chapter${share.newest.n === 1 ? '' : 's'} so far.`) : '';
    description = clip(`${share.story.tagline}${now} A comic steered by its readers' votes and a d20.`, 220);
  }
  const url = origin + path;
  const tags = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    `<link rel="canonical" href="${esc(url)}">`,
    `<meta property="og:site_name" content="Demoepos">`,
    `<meta property="og:type" content="${type}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta property="og:locale" content="en_US">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(description)}">`,
  ];
  // No chapter picture yet (a new story, the founding vote): the logo card stands in.
  const image = share?.image || { src: '/og-default.png', w: 1200, h: 630, type: 'image/png' };
  {
    const alt = share?.image ? `Comic art from ${share.story.title}, chapter ${share.imageOf}` : 'The Demoepos logo: an inked open book, a ticked ballot on one page and comic panels on the other';
    tags.push(
      `<meta property="og:image" content="${esc(origin + image.src)}">`,
      `<meta property="og:image:type" content="${image.type || 'image/jpeg'}">`,
      `<meta property="og:image:width" content="${image.w}">`,
      `<meta property="og:image:height" content="${image.h}">`,
      `<meta property="og:image:alt" content="${esc(alt)}">`,
      `<meta name="twitter:image" content="${esc(origin + image.src)}">`,
      `<meta name="twitter:image:alt" content="${esc(alt)}">`,
    );
  }
  return tags.join('\n');
}

function servePage(req, res, n, plain = false) {
  const html = readFileSync(join(config.publicDir, 'index.html'), 'utf8');
  const host = String(req.headers.host || 'localhost').replace(/[^a-zA-Z0-9.:\-\[\]]/g, '');
  const origin = config.publicUrl || `${/^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https'}://${host}`;
  let share = null;
  try { share = plain ? null : shareView(n); } catch (error) { console.error('share tags failed', error); }
  const page = html.replace(/<!-- share:start -->[\s\S]*<!-- share:end -->/, () => shareTags(share, origin, n));
  res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-cache' });
  res.end(page);
}

// Once per instance, after the schema is in place: the one-time import and the auth.json seed.
db.onReady(bootstrap);

// The last unexpected error, shown on /api/status: there is no log access on the edge.
let lastServerError = null;

export function status() {
  return {
    app: 'demoepos',
    version: config.version,
    time: new Date().toISOString(),
    lastTick: lastTick(),
    activeJobs: activeJobs(),
    engine: engineStatus(),
    lastServerError,
    db: db.dbStatus(),
    iam: seedStatus(),
    runtime,
    support: support.supportStatus(),
    openrouter: { keyConfigured: Boolean(config.openrouterKey), textModel: engine.modelNames().text || null, imageModel: engine.modelNames().image || null },
  };
}

// Voting identity for the proof of concept: an anonymous id in a cookie (architecture, open
// decision 4). One vote per id per poll, changeable until the poll closes.
async function readerOf(req, res, create) {
  // A signed-in reader votes as their account, on any device.
  const user = await iam.sessionOf(req);
  if (user) return user.reader;
  const found = /(?:^|;\s*)reader=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie || '');
  if (found) return found[1];
  if (!create) return null;
  const id = randomBytes(16).toString('hex');
  res.setHeader('set-cookie', `reader=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`);
  return id;
}

function readBody(req, limit = 2048) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return Promise.reject(Object.assign(new Error('Send JSON'), { status: 415 }));
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { return reject(Object.assign(new Error('Body must be JSON'), { status: 400 })); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(Object.assign(new Error('Body must be a JSON object'), { status: 400 }));
      resolve(body);
    });
    req.on('error', reject);
  });
}

// The exact bytes of a request, for a webhook whose signature is made over them.
function readRaw(req, limit = 262_144) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// The support page's numbers: this month's AI bill from the ledger, what passes brought in, who is listed.
const supportView = async req => { const costs = engine.costSummary(); return support.view({ user: await iam.sessionOf(req).catch(() => null), billUsd: costs.monthUsd, month: costs.month }); };

function serveMedia(res, story, name) {
  const file = join(storyDir(story), 'img', name);
  if (!existsSync(file)) return send(res, 404, 'Not found');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' });
  createReadStream(file).pipe(res);
}

// Who is asking, for the sign-in throttle: the first hop the edge proxy reports, else the socket.
// Counted from the right of X-Forwarded-For: the edge proxy appends the address it saw, so the
// last entry (config.forwardedHop = 1) is the one a client cannot forge. Anything further left
// is whatever the client sent.
function clientOf(req) {
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(hop => hop.trim()).filter(Boolean);
  return hops.at(-config.forwardedHop) || hops[0] || req.socket.remoteAddress || 'unknown';
}

// A plain per-address budget for the vote endpoint, kept in this instance's memory: enough to
// stop a script hammering it. The per-poll cap in the engine is what limits repeat voting.
const voteHits = new Map();
function voteBudget(address) {
  const minute = Math.floor(Date.now() / 60_000);
  if (voteHits.size > 20_000) voteHits.clear();
  const entry = voteHits.get(address);
  if (!entry || entry.minute !== minute) { voteHits.set(address, { minute, count: 1 }); return true; }
  entry.count += 1;
  return entry.count <= config.voteRequestsPerMinute;
}

// Reader accounts: who is signed in, registering, signing in and out, favourites, comments, and
// the Google and GitHub round trip.
const originOf = req => {
  const host = String(String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || 'localhost').replace(/[^a-zA-Z0-9.:\-\[\]]/g, '');
  return config.publicUrl || `${/^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https'}://${host}`;
};
const contextOf = req => ({ address: clientOf(req), userAgent: req.headers['user-agent'] || '' });
function sessionCookies(session) {
  return [
    iam.sessionCookie(session),
    `reader=${session.user.reader}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`,
    // Cookies from before the single session cookie.
    'account=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure', 'admin=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure',
  ];
}
const signedOutCookies = () => [...iam.clearCookies(), 'reader=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'];
// A write must come from one of our own pages: the Origin header (which a page cannot forge)
// has to name this host. Behind the edge proxy a custom domain can arrive with the proxy's own
// Host and the visitor's in X-Forwarded-Host. This is the CSRF defence, on top of SameSite.
function sameOrigin(req) {
  const origin = req.headers.origin;
  let host = null;
  try { host = origin ? new URL(origin).host : req.headers.host; } catch {}
  const ours = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',').map(item => item.trim()), config.publicUrl ? new URL(config.publicUrl).host : null].filter(Boolean);
  return ours.includes(host) ? null : `Cross-site request refused (this page is ${host}, the server answers as ${ours.join(', ')}).`;
}
const meView = async user => ({ user: await iam.publicUser(user), providers: iam.providers(), accounts: iam.enabled(), story: engine.currentStoryKey(), votes: user ? engine.voteHistory(user.reader) : [] });
async function account(req, res, pathname) {
  const anonymous = /(?:^|;\s*)reader=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || null;
  const oauth = pathname.match(/^\/auth\/(google|github)(\/callback)?$/);
  if (oauth && req.method === 'GET') {
    const redirectUri = `${originOf(req)}/auth/${oauth[1]}/callback`;
    try {
      if (!oauth[2]) { res.writeHead(302, { location: await iam.startOAuth(oauth[1], redirectUri), 'cache-control': 'no-store' }); return res.end(); }
      const query = new URL(req.url, 'http://localhost').searchParams;
      const session = await iam.finishOAuth(oauth[1], { code: query.get('code'), state: query.get('state') }, anonymous, contextOf(req));
      res.writeHead(302, { location: '/', 'set-cookie': sessionCookies(session), 'cache-control': 'no-store' });
      return res.end();
    } catch (error) {
      if (!error.status) console.error('oauth failed', error);
      res.writeHead(302, { location: `/?signin=${encodeURIComponent(String(error.status ? error.message : 'Sign-in failed.').slice(0, 120))}`, 'cache-control': 'no-store' });
      return res.end();
    }
  }
  if (pathname === '/api/me' && req.method === 'GET') return send(res, 200, await meView(await iam.sessionOf(req)));
  if (pathname === '/api/account/sessions' && req.method === 'GET') {
    const user = await iam.sessionOf(req, { strict: true });
    return user ? send(res, 200, { sessions: await iam.listSessions(user) }) : send(res, 401, { error: 'Sign in first.' });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
  if (req.headers.origin && sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });
  const client = clientOf(req);
  if (!voteBudget(client)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });
  const body = await readBody(req, 4096);
  if (pathname === '/api/account/register' || pathname === '/api/account/login') {
    const session = pathname.endsWith('register') ? await iam.register({ ...body, reader: anonymous }, contextOf(req)) : await iam.login({ identifier: body.email ?? body.username ?? body.name, password: body.password }, contextOf(req));
    if (pathname.endsWith('register')) telemetry.record('signup', req, { address: client, reader: session.user?.reader, user: session.user });
    res.setHeader('set-cookie', sessionCookies(session));
    return send(res, 200, await meView(session.user));
  }
  if (pathname === '/api/account/logout') {
    await iam.signOut(req);
    // The voting id goes with the account; this browser starts afresh as an anonymous reader.
    res.setHeader('set-cookie', signedOutCookies());
    return send(res, 200, await meView(null));
  }
  const user = await iam.sessionOf(req, { strict: true });
  if (!user) return send(res, 401, { error: 'Sign in first.' });
  if (pathname === '/api/account/password') {
    const session = await iam.changePassword(user, body, contextOf(req));
    res.setHeader('set-cookie', sessionCookies(session));
    return send(res, 200, await meView(session.user));
  }
  if (pathname === '/api/account/sessions/revoke') return send(res, 200, { sessions: await iam.revokeSessions(user, { id: body.id, others: body.others === true }) });
  if (pathname === '/api/favorite') {
    if (!iam.can(user, 'favorite.write')) return send(res, 403, { error: 'Your account cannot do that.' });
    await iam.setFavorite(user, engine.favoriteTarget(body.chapter), body.on !== false);
    return send(res, 200, await meView(user));
  }
  if (pathname === '/api/comment') {
    if (!iam.can(user, 'comment.write')) return send(res, 403, { error: 'Your account cannot do that.' });
    engine.addComment(user, body.chapter, body);
    telemetry.record('comment', req, { address: client, reader: user.reader, chapter: body.chapter });
    return send(res, 200, publicView(user.reader));
  }
  if (pathname === '/api/comment/remove') { engine.removeComment(body.chapter, String(body.id), user); return send(res, 200, publicView(user.reader)); }
  return send(res, 404, { error: 'Not found' });
}

// The director's API. What each action needs, as a permission: roles are sets of these
// (db/migrations/001_iam.sql), so who may do what is data, not code.
const DESK = {
  dials: 'story.direct', 'genre/preview': 'story.direct', 'novel/draft': 'story.generate', 'novel/start': 'story.restart', 'novel/readapt': 'story.generate', 'novel/retitle': 'story.direct', 'novel/people': 'story.direct', 'novel/portrait': 'story.direct', restore: 'story.restart', 'archive/show': 'story.direct', 'novel/effects': 'story.direct', 'novel/index': 'story.direct', 'novel/atlas': 'story.generate', 'novel/levels': 'story.generate', models: 'story.direct', 'draft/save': 'story.direct', 'draft/publish': 'story.direct', option: 'story.direct', pause: 'story.direct', resume: 'story.direct',
  'soundtrack/remove': 'story.direct', 'genesis/close': 'story.direct', 'pitch/count': 'story.direct', 'pitch/proceed': 'story.direct', 'pitch/reroll': 'story.direct',
  generate: 'story.generate', 'draft/rewrite': 'story.generate', repaint: 'story.generate', trial: 'story.generate', bench: 'story.generate', 'cast/sheets': 'story.generate', soundtrack: 'story.generate', 'chapter/rewrite': 'story.generate', relayout: 'story.generate',
  restart: 'story.restart', letters: 'story.letter', effect: 'story.letter', level: 'story.direct',
  'comment/remove': 'comment.moderate', 'box/status': 'suggestion.moderate', 'box/remove': 'suggestion.moderate', 'suggestion/approve': 'suggestion.moderate', 'suggestion/reject': 'suggestion.moderate',
  role: 'iam.manage', 'users/role': 'iam.manage', 'users/status': 'iam.manage',
  'users/signout': 'user.ban', 'users/ban': 'user.ban', 'users/unban': 'user.ban', 'users/content/remove': 'user.ban', 'users/delete': 'user.delete',
};
// One user for the desk: the account, plus what they wrote and how they voted on the running story.
async function userView(who) {
  const { app, reader, ...detail } = await iam.userDetail(who);
  return { ...detail, comments: engine.commentsBy(app).map(({ by, ...item }) => item), suggestions: engine.suggestionsBy(reader), votes: engine.voteHistory(reader) };
}
async function removeContentOf(actor, uid) {
  const { app, reader } = await iam.userDetail(uid);
  const removed = { comments: engine.removeCommentsBy(app), suggestions: engine.rejectSuggestionsBy(reader) };
  await iam.audit('user.content_remove', { actor: actor.uid, target: uid, detail: removed });
  return removed;
}
const staffView = async () => (await iam.listStaff()).map(user => ({ name: user.name, username: user.username, email: user.email || null, roles: user.roles }));
async function admin(req, res, pathname) {
  const action = pathname.slice('/api/admin/'.length);
  const post = req.method === 'POST';
  if (post) {
    const refused = sameOrigin(req);
    if (refused) return send(res, 403, { error: refused });
  }
  if (action === 'login' && post) {
    const body = await readBody(req);
    // The same sign-in as the reader page (a username or an email), but only for people who may open the desk.
    const session = await iam.login({ identifier: body.name ?? body.username ?? body.email, password: body.key ?? body.password, require: 'desk.view' }, contextOf(req));
    res.setHeader('set-cookie', sessionCookies(session));
    return send(res, 200, { name: session.user.username || session.user.name });
  }
  const user = await iam.sessionOf(req, { strict: true });
  if (!user) return send(res, 401, { error: 'Sign in first.' });
  if (action === 'logout' && post) {
    await iam.signOut(req);
    res.setHeader('set-cookie', iam.clearCookies());
    return send(res, 200, { ok: true });
  }
  if (!iam.can(user, 'desk.view')) return send(res, 403, { error: 'Your account has no access to the desk.' });
  const name = user.username || user.name;
  const mine = { admin: name, roles: user.roles, permissions: [...user.permissions] };
  if (req.method === 'GET') {
    // How this request reached us, for checking which address the limits see.
    if (action === 'whoami') return send(res, 200, { client: clientOf(req), forwardedFor: req.headers['x-forwarded-for'] || null, realIp: req.headers['x-real-ip'] || null, socket: req.socket.remoteAddress || null, headers: Object.keys(req.headers).filter(name => /forward|real-ip|client|via|cf-|fly-|true-/.test(name)) });
    if (action === 'visitors') { const q = new URL(req.url, 'http://localhost').searchParams; return send(res, 200, await visitorsPage({ sort: q.get('sort'), who: q.get('who'), find: q.get('find'), page: q.get('page'), size: q.get('size') })); }
    if (action === 'stats') return send(res, 200, await popularity({ days: new URL(req.url, 'http://localhost').searchParams.get('days') }));
    if (action === 'state') return send(res, 200, { ...mine, boxNew: await box.waiting().catch(() => 0), admins: await staffView(), ...engine.directorView(), jobs: recentJobs(8), lastTick: lastTick() });
    if (action === 'users' || action === 'roles' || action === 'audit') {
      if (!iam.can(user, 'iam.view')) return send(res, 403, { error: 'Your role does not allow that.' });
      const query = new URL(req.url, 'http://localhost').searchParams;
      if (action === 'roles') return send(res, 200, { roles: await iam.listRoles() });
      if (action === 'audit') return send(res, 200, { entries: await iam.recentAudit(query.get('limit')) });
      return send(res, 200, { users: await iam.listUsers({ search: query.get('search') || '', role: query.get('role') || null, status: query.get('status') || null, before: query.get('before') || null, limit: query.get('limit') }), counts: await iam.userCounts() });
    }
    if (action === 'models') return send(res, 200, await engine.modelsView(new URL(req.url, 'http://localhost').searchParams.get('fresh') === '1'));
    if (action === 'costs') return send(res, 200, engine.costReport());
    if (action === 'atlas') return send(res, 200, engine.atlasView());
    if (action === 'genre/previews') return send(res, 200, engine.genrePreviews());
    if (action === 'trials') return send(res, 200, engine.trialsView());
    if (action === 'bench') return send(res, 200, engine.benchView());
    // The pipeline view: every generation run, and one run step by step (from `after` on, for following a run that is under way).
    if (action === 'runs') return send(res, 200, engine.pipelineList());
    if (action === 'run') {
      const query = new URL(req.url, 'http://localhost').searchParams;
      const found = engine.pipelineRun(query.get('id'), Number.parseInt(query.get('after') || '0', 10));
      return found ? send(res, 200, found) : send(res, 404, { error: 'Unknown run' });
    }
    // A floor plan as the painter gets it (chapter and panel, or a level alone), drawn on request.
    if (action === 'plan.jpg') {
      const query = new URL(req.url, 'http://localhost').searchParams;
      const bytes = engine.planImage({ chapter: query.get('chapter'), panel: query.get('panel') || 0, level: query.get('level') });
      if (!bytes) return send(res, 404, { error: 'No such plan' });
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': bytes.length, 'cache-control': 'no-store' });
      return res.end(bytes);
    }
    if (action === 'support') return send(res, 200, await support.list());
    if (action === 'box') return send(res, 200, await box.list({ status: new URL(req.url, 'http://localhost').searchParams.get('status') }));
    // One user, with what they wrote and how they voted.
    if (action === 'user') {
      if (!iam.can(user, 'iam.view')) return send(res, 403, { error: 'Your role does not allow that.' });
      return send(res, 200, { user: await userView(new URL(req.url, 'http://localhost').searchParams.get('id')) });
    }
    // The newest comments on the running story, each with its author, for moderation.
    if (action === 'comments') {
      if (!iam.can(user, 'comment.moderate')) return send(res, 403, { error: 'Your role does not allow that.' });
      const comments = engine.allComments(100), authors = await iam.usersByAppId(comments.map(item => item.by));
      return send(res, 200, { comments: comments.map(({ by, ...item }) => ({ ...item, user: authors.get(by)?.id || null, banned: authors.get(by)?.status === 'disabled' })) });
    }
  }
  if (!post) return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
  const needs = DESK[action];
  if (!needs) return send(res, 404, { error: 'Not found' });
  if (!iam.can(user, needs)) return send(res, 403, { error: `Your role does not allow that (it needs "${needs}").` });
  const body = await readBody(req, action === 'restore' ? 4_000_000 : 32_768);
  let job = null, changed = null;
  switch (action) {
    // The desk's "Who can use the desk" form: an email (or username) and 'admin' or 'reader'.
    case 'role': {
      if (body.role !== 'admin' && body.role !== 'reader') return send(res, 400, { error: 'The role is "admin" or "reader".' });
      const result = await iam.setRole(user, body.email, 'admin', body.role === 'admin');
      return send(res, 200, { ok: true, name: result.name, role: body.role, admins: await staffView() });
    }
    case 'users/role': changed = await iam.setRole(user, body.user, String(body.role), body.on !== false); break;
    case 'users/status': changed = await iam.setStatus(user, body.user, body.status); break;
    case 'users/signout': changed = await iam.signOutUser(user, body.user); break;
    case 'users/ban': {
      changed = await iam.banUser(user, body.user, body.reason);
      if (body.removeContent) changed.removed = await removeContentOf(user, changed.id);
      break;
    }
    case 'box/status': await box.setStatus(body.id, body.status); return send(res, 200, { ok: true, ...(await box.list()) });
    case 'box/remove': { const removed = await box.remove(body.id, { sameAddress: body.sameAddress === true }); return send(res, 200, { ok: true, removed, ...(await box.list()) }); }
    case 'users/unban': changed = await iam.unbanUser(user, body.user); break;
    case 'users/content/remove': {
      const target = await iam.requireRankOver(user, body.user);
      changed = { id: target.id, name: target.name, removed: await removeContentOf(user, target.id) };
      break;
    }
    case 'users/delete': {
      // What they wrote goes first: once the user is gone, nothing says whose it was.
      const target = await iam.deletable(user, body.user);
      const removed = await removeContentOf(user, target.id);
      changed = { ...(await iam.deleteUser(user, target.id)), removed };
      break;
    }
    case 'novel/draft': return send(res, 200, engine.startNovelDraft(body));
    case 'novel/start': return send(res, 200, engine.startNovelStory(body));
    case 'novel/effects': return send(res, 200, await engine.novelEffects(body));
    case 'novel/index': return send(res, 200, await engine.novelIndex(body));
    case 'novel/readapt': return send(res, 200, await engine.readaptNovelChapter(body));
    case 'novel/retitle': return send(res, 200, await engine.retitleNovelChapter(body));
    case 'novel/people': return send(res, 200, engine.novelPeople(body));
    case 'novel/portrait': return send(res, 200, engine.novelPortrait(body));
    case 'restore': return send(res, 200, engine.restoreStory(body));
    case 'novel/atlas': return send(res, 200, await engine.drawNovelAtlas(body));
    case 'novel/levels': return send(res, 200, await engine.stageNovelChapter(body));
    case 'genre/preview': return send(res, 200, engine.startGenrePreview({ genre: body.genre, picks: body.picks || {} }));
    case 'dials': engine.setDials(body); break;
    case 'models': await engine.setModels(body); break;
    case 'generate': job = engine.generateNow(body); break;
    case 'draft/save': engine.saveDraft(body.script); break;
    case 'draft/publish': engine.publishDraft(); break;
    case 'draft/rewrite': job = engine.rewriteDraft(body.note); break;
    case 'repaint': job = engine.repaint(body.chapter, body.panel, body.note); break;
    case 'trial': job = engine.trial(body.chapter, body.panel, body.setups, body.stage || null); break;
    case 'bench': job = engine.bench(body); break;
    case 'level': engine.saveLevel(body.id, body.level); break;
    case 'letters': engine.setLetters(body.chapter, body.panel, body.spots); break;
    case 'effect': engine.setEffect(body.chapter, body.panel, body.effect, body.at, body.wind, body.sfx, { color: body.color, to: body.to }); break;
    case 'cast/sheets': job = engine.writeSheets(body.note); break;
    case 'comment/remove': engine.removeComment(body.chapter, body.id); break;
    case 'soundtrack': job = engine.makeSoundtrack(body.note); break;
    case 'soundtrack/remove': engine.removeSoundtrack(); break;
    case 'chapter/rewrite': job = engine.rewriteChapter(body.note, body.force === true); break;
    case 'relayout': job = engine.relayout(); break;
    case 'option': engine.editOption(body.index, body); break;
    case 'pause': engine.setPaused(true); break;
    case 'resume': engine.setPaused(false); nudge(true); break;
    case 'restart': engine.restartStory(body); nudge(true); break;
    case 'archive/show': engine.setArchiveShown(body.id, body.shown === true); break;
    case 'genesis/close': job = engine.closeGenesisNow(); break;
    case 'pitch/count': job = engine.settlePitch(null); break;
    case 'pitch/proceed': job = engine.settlePitch('proceed'); break;
    case 'pitch/reroll': job = engine.settlePitch('reroll'); break;
    case 'suggestion/approve': { const idea = engine.moderate(body.id, 'approve'); support.awardIdea(idea?.reader, `idea:${idea?.id}`).catch(() => {}); break; }
    case 'suggestion/reject': engine.moderate(body.id, 'reject'); break;
    default: return send(res, 404, { error: 'Not found' });
  }
  console.log(`admin ${name}: ${action}`);
  if (!changed) iam.audit(`desk.${action}`, { actor: user.uid }).catch(() => {});
  return send(res, 200, { ok: true, job, changed, ...mine, admins: await staffView(), ...engine.directorView(), jobs: recentJobs(8), lastTick: lastTick() });
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      // Parsed inside the try: a malformed request target must answer 400, not take the process down.
      let pathname;
      try { ({ pathname } = new URL(req.url, 'http://localhost')); } catch { return send(res, 400, { error: 'Bad request' }); }
      if (pathname === '/healthz') return send(res, 200, 'ok');
      if (pathname === '/api/status' && req.method === 'GET') return send(res, 200, status());
      if (pathname === '/api/tick') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        iam.housekeep().catch(() => {});
        support.awardWins({ force: true }).catch(() => {});
        return send(res, 202, await tick({ source: req.headers['user-agent'] || 'unknown' }));
      }
      if (pathname === '/api/story' && req.method === 'GET') {
        nudge();
        support.awardWins().catch(() => {});
        return send(res, 200, publicView(await readerOf(req, res, false)));
      }
      if (pathname === '/api/view') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        const address = clientOf(req);
        if (!voteBudget(`view:${address}`)) return send(res, 429, { error: 'Too many requests.' }, { 'retry-after': '60' });
        const body = await readBody(req);
        // The desk's own reading is not readership.
        const staff = await iam.sessionOf(req).catch(() => null);
        if (staff && iam.can(staff, 'desk.view')) return send(res, 200, { counted: false });
        const viewer = await readerOf(req, res, false);
        const counted = engine.recordView(viewer, address, body.chapter);
        telemetry.record('read', req, { address, reader: viewer, chapter: body.chapter, path: counted ? null : 'again' });
        return send(res, 200, { counted });
      }
      if (pathname === '/api/vote') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        const address = clientOf(req);
        if (!voteBudget(address)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });
        const body = await readBody(req);
        const reader = await readerOf(req, res, true);
        if (body.hero !== undefined) heroVote(reader, body.hero, body.option, body.label, address);
        else if (body.pitch !== undefined) pitchVote(reader, body.pitch, address);
        else if (body.genesis !== undefined) genesisVote(reader, body.genesis, body.option, body.label, address);
        else vote(reader, body.chapter, body.option, body.label, address, body.question);
        telemetry.record('vote', req, { address, reader, chapter: Number.isInteger(body.chapter) ? body.chapter : null, path: body.hero !== undefined ? 'hero' : body.pitch !== undefined ? 'pitch' : body.genesis !== undefined ? 'founding' : null });
        return send(res, 200, publicView(reader));
      }
      if (pathname === '/api/me' || pathname.startsWith('/api/account/') || pathname === '/api/favorite' || pathname.startsWith('/api/comment') || pathname.startsWith('/auth/')) return await account(req, res, pathname);
      if (pathname === '/api/archive' && req.method === 'GET') return send(res, 200, { stories: listArchive().filter(story => !story.hidden).map(({ hidden, ...story }) => story) });
      const old = pathname.match(/^\/api\/archive\/(archive-[0-9]{14})$/);
      if (old && req.method === 'GET') {
        const staff = engine.archiveHidden(old[1]) && iam.can(await iam.sessionOf(req).catch(() => null), 'desk.view');
        return (found => found ? send(res, 200, found) : send(res, 404, { error: 'Unknown story' }))(archiveView(old[1], { staff }));
      }
      // The suggestion box: anyone may write to the makers; limited per network address.
      if (pathname === '/api/suggestion') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        if (req.headers.origin && sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });
        const address = clientOf(req);
        if (!voteBudget(address)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });
        const sender = await iam.sessionOf(req);
        const sent = await box.submit(await readBody(req, 4096), { address, raw: telemetry.cleanAddress(address), user: sender });
        telemetry.record('suggestion', req, { address, reader: sender?.reader || null });
        return send(res, 200, sent);
      }
      // Votes as a currency: how it works and the reader's balance, adding votes to an option,
      // buying a pack at Stripe, and Stripe telling us it was paid.
      if (pathname === '/api/support' && req.method === 'GET') return send(res, 200, await supportView(req));
      if (pathname === '/api/votes/spend' || pathname === '/api/votes/buy' || pathname === '/api/support/confirm') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        if (sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });
        // A guard against a script hammering the endpoint. How many votes a reader adds, and how often, is not limited.
        if (!voteBudget(`votes:${clientOf(req)}`)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });
        const body = await readBody(req, 2048);
        if (pathname.endsWith('/confirm')) return send(res, 200, { payment: await support.confirm(body.session), ...(await supportView(req)) });
        const user = await iam.sessionOf(req, { strict: true });
        if (pathname.endsWith('/buy')) return send(res, 200, await support.buy(body, { user, origin: originOf(req) }));
        const spent = await support.spend(body, { user });
        return send(res, 200, { ...spent, story: publicView(user.reader) });
      }
      if (pathname === '/api/stripe/webhook') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        return send(res, 200, await support.webhook(await readRaw(req), req.headers['stripe-signature']));
      }
      // Telemetry: every page a person opens (not its scripts, pictures or API calls).
      if (req.method === 'GET' && (/^\/(?:index\.html|support|welcome|about|drafts(?:\/.*)?)?$/.test(pathname) || /^\/chapter\/[1-9][0-9]{0,4}\/?$/.test(pathname) || /^\/archive\/archive-[0-9]{14}\/?$/.test(pathname))) {
        telemetry.record('page', req, { address: clientOf(req), reader: (/(?:^|;\s*)reader=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie || '') || [])[1] || null, path: pathname, chapter: Number((pathname.match(/^\/chapter\/(\d+)/) || [])[1]) || null });
      }
      if (pathname === '/support' && (req.method === 'GET' || req.method === 'HEAD')) return serveStatic(res, '/support.html');
      if ((pathname === '/welcome' || pathname === '/about') && (req.method === 'GET' || req.method === 'HEAD')) return serveStatic(res, '/welcome.html');
      if ((pathname === '/drafts' || pathname.startsWith('/drafts/')) && (req.method === 'GET' || req.method === 'HEAD')) return serveStatic(res, '/drafts.html');
      if (pathname === '/api/drafts' && req.method === 'GET') return send(res, 200, engine.novelDrafts());
      if (pathname.startsWith('/api/drafts/') && req.method === 'GET') return send(res, 200, engine.novelDraft(pathname.slice('/api/drafts/'.length)));
      if (pathname === '/api/suggest') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        const address = clientOf(req);
        if (!voteBudget(address)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'retry-after': '60' });
        const body = await readBody(req);
        const reader = await readerOf(req, res, true);
        suggest(reader, body.genesis, body.label, body.detail, address);
        return send(res, 200, publicView(reader));
      }
      const mediaFile = pathname.match(/^\/media\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,60}\.(?:png|jpg|webp|mp3|wav|ogg|flac|m4a))$/);
      if (mediaFile && req.method === 'GET') return serveMedia(res, mediaFile[1], mediaFile[2]);
      if (pathname.startsWith('/api/admin/')) return await admin(req, res, pathname);
      if (pathname === '/favicon.ico') return serveStatic(res, '/favicon-32.png');
      if (pathname === '/admin') return serveStatic(res, '/admin.html');
      const chapterPage = pathname.match(/^\/chapter\/([1-9][0-9]{0,4})\/?$/);
      const archivePage = /^\/archive\/archive-[0-9]{14}\/?$/.test(pathname);
      if (archivePage && req.method === 'GET') return servePage(req, res, null, true);
      if ((pathname === '/' || pathname === '/index.html' || chapterPage) && (req.method === 'GET' || req.method === 'HEAD')) return servePage(req, res, chapterPage ? Number(chapterPage[1]) : null);
      if (pathname === '/api/jobs' && req.method === 'GET') return send(res, 200, { jobs: recentJobs() });
      const job = pathname.match(/^\/api\/jobs\/([0-9]{8}-[0-9a-f]{8})$/);
      if (job) return (found => found ? send(res, 200, found) : send(res, 404, { error: 'Unknown job' }))(getJob(job[1]));
      if (pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      return serveStatic(res, pathname);
    } catch (error) {
      if (!error.status && !/^script rejected/.test(error?.message || '')) {
        console.error(error);
        lastServerError = { at: new Date().toISOString(), path: req.url.split('?')[0].slice(0, 80), error: String(error?.message || error).slice(0, 300) };
      }
      const rejected = /^script rejected/.test(error?.message || '');
      return send(res, error.status || (rejected ? 400 : 500), { error: error.status || rejected ? error.message : 'Internal error' });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.mjs')) {
  // Backstop: log, never die, on an error that escaped a handler or a background job.
  process.on('unhandledRejection', error => console.error('unhandled rejection', error));
  process.on('uncaughtException', error => console.error('uncaught exception', error));
  createServer().listen(config.port, () => console.log(`demoepos ${config.version} listening on :${config.port}`));
  probeRuntime();
  if (db.configured()) db.ready().then(() => telemetry.fillClouds()).catch(() => {});
}
