import { config } from '../config.js';
import { AppError, fail } from './util.js';

export const routes = [];
/** route('GET', '/api/x/:id', handler, { auth: false }) */
export function route(method, path, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, opts: { auth: true, ...opts } });
}
export function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = pathname.match(r.re);
    if (m) return { ...r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
  }
}
export async function readBody(req, limit = 100_000) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) fail('Request too large', 413); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
export function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(p => p.trim().split('=')).filter(p => p.length === 2));
}
export function setSession(res, value, maxAge) {
  res.setHeader('Set-Cookie', `npa=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.production ? '; Secure' : ''}`);
}
export function clientIp(req) {
  // Only the last hop is added by our own proxy; earlier entries are client-controlled.
  if (config.trustProxy && req.headers['x-forwarded-for']) return req.headers['x-forwarded-for'].split(',').pop().trim();
  return req.socket.remoteAddress || '';
}
const buckets = new Map();
export function limit(key, max, windowMs) {
  const now = Date.now(); let b = buckets.get(key);
  if (!b || b.reset < now) buckets.set(key, b = { n: 0, reset: now + windowMs });
  if (++b.n > max) throw new AppError('Too many requests. Please wait and try again.', 429, 'rate_limited');
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k); }, 60000).unref();
