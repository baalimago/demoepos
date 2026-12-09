import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { config } from './config.mjs';
import { tick, lastTick } from './tick.mjs';
import { activeJobs, getJob, recentJobs } from './jobs.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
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
    app: 'tidebound',
    version: config.version,
    time: new Date().toISOString(),
    lastTick: lastTick(),
    activeJobs: activeJobs(),
    openrouter: { keyConfigured: Boolean(config.openrouterKey), textModel: config.textModel || null, imageModel: config.imageModel || null },
  };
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
      if (pathname === '/api/jobs' && req.method === 'GET') return send(res, 200, { jobs: recentJobs() });
      const job = pathname.match(/^\/api\/jobs\/([0-9]{8}-[0-9a-f]{8})$/);
      if (job) return (found => found ? send(res, 200, found) : send(res, 404, { error: 'Unknown job' }))(getJob(job[1]));
      if (pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      return serveStatic(res, pathname);
    } catch (error) {
      console.error(error);
      return send(res, error.status || 500, { error: error.status ? error.message : 'Internal error' });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.mjs')) {
  createServer().listen(config.port, () => console.log(`tidebound ${config.version} listening on :${config.port}`));
}
