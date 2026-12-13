import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from '../config.js';

export class AppError extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}
export const fail = (m, s, c) => { throw new AppError(m, s, c); };
export const notFound = what => fail(what + ' not found', 404, 'not_found');

export const log = (level, msg, extra = {}) => {
  if (process.env.LOG_SILENT === 'true') return;
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }) + '\n');
};

export const sha256 = s => createHash('sha256').update(s).digest('hex');
export const hmac = (s, key = config.appKey) => createHmac('sha256', key).update(s).digest('hex');
export const token = (n = 32) => randomBytes(n).toString('base64url');
export const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

const scryptA = promisify(scrypt);
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export async function hashPassword(pw) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await scryptA(pw, salt, 64, SCRYPT)).toString('hex');
}
export async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const h = await scryptA(pw, Buffer.from(salt, 'hex'), 64, SCRYPT);
  return timingSafeEqual(h, Buffer.from(hash, 'hex'));
}

const encKey = () => createHash('sha256').update('enc:' + config.appKey).digest();
export function encrypt(text) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
export function decrypt(blob) {
  const b = Buffer.from(blob, 'base64'), d = createDecipheriv('aes-256-gcm', encKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotpSecret = () => [...randomBytes(32)].map(x => B32[x % 32]).join('');
export function totpCode(secret, step = Math.floor(Date.now() / 30000)) {
  const bits = [...secret].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(msg).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
/** Returns the matched time step (newer than lastStep, so codes cannot be replayed) or 0. */
export function totpStep(secret, code, lastStep = 0) {
  const now = Math.floor(Date.now() / 30000);
  for (const d of [-1, 0, 1]) if (now + d > lastStep && safeEqual(totpCode(secret, now + d), code || '')) return now + d;
  return 0;
}

// Money: naira as integer kobo, tokens as BigInt base units. No floating point.
export function parseKobo(input) {
  const m = String(input ?? '').replace(/[,₦\s]/g, '').replace(/^ngn/i, '').match(/^(\d{1,12})(?:\.(\d{1,2}))?([km])?$/i);
  if (!m) return null;
  let k = BigInt(m[1]) * 100n + BigInt((m[2] || '').padEnd(2, '0'));
  if (m[3]) k *= m[3].toLowerCase() === 'k' ? 1000n : 1000000n;
  return k > 0n && k <= 10n ** 13n ? Number(k) : null;
}
export const ngn = k => '₦' + (k / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function units(v, dec) {
  v = BigInt(v || 0); const b = 10n ** BigInt(dec), f = (v % b).toString().padStart(dec, '0').replace(/0+$/, '');
  return (v / b).toString() + (f ? '.' + f : '');
}

export function str(v, name, { min = 0, max = 200 } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') fail(name + ' must be text');
  v = v.trim();
  if (v.length < min) fail(name + ' is required' + (min > 1 ? ` (at least ${min} characters)` : ''));
  if (v.length > max) fail(name + ' is too long');
  return v;
}
export const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(a);
export const isHash = h => /^0x[0-9a-fA-F]{64}$/.test(h);
export const isEmail = e => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e) && e.length <= 254;
export const intIn = (v, name, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(`${name} must be between ${lo} and ${hi}`); return n; };

export async function fetchJson(url, opt = {}, ms = 12000) {
  const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
