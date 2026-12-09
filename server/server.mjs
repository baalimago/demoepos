import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { config } from './config.mjs';
import { tick, lastTick, nudge } from './tick.mjs';
import { randomBytes } from 'node:crypto';
import { engineStatus, publicView, vote } from './engine.mjs';
import { storyDir } from './store.mjs';
import { activeJobs, getJob, recentJobs } from './jobs.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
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

export function status() {
  return {
    app: 'demoepos',
    version: config.version,
    time: new Date().toISOString(),
    lastTick: lastTick(),
    activeJobs: activeJobs(),
    engine: engineStatus(),
    openrouter: { keyConfigured: Boolean(config.openrouterKey), textModel: config.textModel || null, imageModel: config.imageModel || null },
  };
}

// Voting identity for the proof of concept: an anonymous id in a cookie (architecture, open
// decision 4). One vote per id per poll, changeable until the poll closes.
function readerOf(req, res, create) {
  const found = /(?:^|;\s*)reader=([0-9a-f]{32})(?:;|$)/.exec(req.headers.cookie || '');
  if (found) return found[1];
  if (!create) return null;
  const id = randomBytes(16).toString('hex');
  res.setHeader('set-cookie', `reader=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`);
  return id;
}

function readBody(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Body must be JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function serveMedia(res, story, name) {
  const file = join(storyDir(story), 'img', name);
  if (!existsSync(file)) return send(res, 404, 'Not found');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' });
  createReadStream(file).pipe(res);
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    try {
      if (pathname === '/healthz') return send(res, 200, 'ok');
      if (pathname === '/api/status' && req.method === 'GET') return send(res, 200, status());
      if (pathname === '/api/tick') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        return send(res, 202, await tick({ source: req.headers['user-agent'] || 'unknown' }));
      }
      if (pathname === '/api/story' && req.method === 'GET') {
        nudge();
        return send(res, 200, publicView(readerOf(req, res, false)));
      }
      if (pathname === '/api/vote') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        const body = await readBody(req);
        const reader = readerOf(req, res, true);
        vote(reader, Number(body.chapter), Number(body.option));
        return send(res, 200, publicView(reader));
      }
      const mediaFile = pathname.match(/^\/media\/([a-z0-9-]{1,40})\/([a-z0-9-]{1,40}\.(?:png|jpg|webp))$/);
      if (mediaFile && req.method === 'GET') return serveMedia(res, mediaFile[1], mediaFile[2]);
      if (pathname === '/api/jobs' && req.method === 'GET') return send(res, 200, { jobs: recentJobs() });
      const job = pathname.match(/^\/api\/jobs\/([0-9]{8}-[0-9a-f]{8})$/);
      if (job) return (found => found ? send(res, 200, found) : send(res, 404, { error: 'Unknown job' }))(getJob(job[1]));
      if (pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      return serveStatic(res, pathname);
    } catch (error) {
      if (!error.status) console.error(error);
      return send(res, error.status || 500, { error: error.status ? error.message : 'Internal error' });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.mjs')) {
  createServer().listen(config.port, () => console.log(`demoepos ${config.version} listening on :${config.port}`));
}
