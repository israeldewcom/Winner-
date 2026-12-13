import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { sql, get, run } from './db.js';
import { AppError, fail, log } from './lib/util.js';
import { match, readBody, clientIp, limit } from './lib/http.js';
import './modules/auth.js';
import './modules/api.js';
import { scan } from './modules/verification.js';
import { flushOutbox } from './modules/notifications.js';
import { currentUser } from './modules/auth.js';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

function headers(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (config.production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}
const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };

async function serveStatic(res, pathname) {
  const file = normalize(join(config.staticDir, pathname === '/' ? 'index.html' : decodeURIComponent(pathname)));
  if (!file.startsWith(config.staticDir + sep) || file.split(sep).some(p => p.startsWith('.'))) fail('Not found', 404);
  try {
    if (!(await stat(file)).isFile() || !TYPES[extname(file)]) throw new Error();
    res.writeHead(200, { 'content-type': TYPES[extname(file)], 'cache-control': 'no-cache' });
    res.end(await readFile(file));
  } catch { fail('Not found', 404); }
}

async function onRequest(req, res) {
  headers(res);
  try {
    const url = new URL(req.url, 'http://local');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') fail('Method not allowed', 405);
      return await serveStatic(res, url.pathname);
    }
    const ip = clientIp(req);
    limit('ip:' + ip, 600, 60000);
    const route = match(req.method, url.pathname);
    if (!route) fail('Not found', 404, 'not_found');
    const ctx = { req, res, ip, params: route.params, query: Object.fromEntries(url.searchParams), body: {} };
    if (req.method !== 'GET') {
      // CSRF defence: custom header (needs CORS to send cross-site) plus an Origin check.
      if (!route.opts.signed) {
        if (req.headers['x-requested-with'] !== 'nairapay') fail('Missing request header', 403);
        if (req.headers.origin && !config.allowedOrigins.includes(req.headers.origin)) fail('Origin not allowed. Check APP_URL.', 403);
      }
      ctx.raw = await readBody(req);
      try { ctx.body = ctx.raw ? JSON.parse(ctx.raw) : {}; } catch { fail('Invalid JSON'); }
      if (!ctx.body || typeof ctx.body !== 'object') fail('Invalid JSON');
    }
    if (route.opts.auth) {
      ctx.user = currentUser(req) || fail('Please log in', 401, 'unauthorised');
      if (route.opts.admin && !ctx.user.is_admin) fail('Admin only', 403);
      ctx.business = get('SELECT * FROM businesses WHERE owner_id=?', ctx.user.id);
    }
    json(res, 200, await route.handler(ctx));
  } catch (e) {
    if (e instanceof AppError) return json(res, e.status, { error: e.message, code: e.code });
    if (e instanceof URIError) return json(res, 400, { error: 'Bad request' });
    log('error', 'request failed', { url: req.url?.split('?')[0], error: e.stack });
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong', code: 'internal' });
  }
}

function housekeeping() {
  const now = Date.now();
  run('DELETE FROM sessions WHERE expires_at<?', now);
  run('DELETE FROM email_tokens WHERE expires_at<?', now);
  run('DELETE FROM webhook_seen WHERE at<?', now - 864e5);
  run("DELETE FROM outbox WHERE status='sent' AND created_at<?", now - 7 * 864e5);
}

export function start({ port = config.port, worker = true } = {}) {
  const server = createServer(onRequest);
  server.requestTimeout = 60000; server.headersTimeout = 15000;
  const timers = [];
  if (worker) {
    const tick = () => scan().catch(e => log('error', 'scan failed', { error: e.stack }));
    timers.push(setInterval(tick, config.scanMs), setInterval(() => flushOutbox().catch(() => {}), 5000), setInterval(housekeeping, 36e5));
    housekeeping(); tick();
  }
  return new Promise(resolve => server.listen(port, config.host, () => {
    log('info', 'NairaPay listening', { port: server.address().port, mainnet: config.mainnet });
    resolve({ server, stop: () => new Promise(r => { timers.forEach(clearInterval); server.close(r); server.closeIdleConnections(); }) });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await start();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await Promise.race([app.stop(), new Promise(r => setTimeout(r, 5000))]); sql.close(); process.exit(0); });
}
