import { lookup } from 'node:dns/promises';
import { all, get, run, id } from '../db.js';
import { config } from '../config.js';
import { hmac, log, isEmail } from '../lib/util.js';

export function queue(businessId, kind, payload) {
  run('INSERT INTO outbox(id,business_id,kind,payload,next_at,created_at) VALUES(?,?,?,?,?,?)', id(), businessId, kind, JSON.stringify(payload), Date.now(), Date.now());
}
export const queueEmail = (businessId, to, subject, text) => {
  if (!isEmail(to)) return false;
  if (!config.resendKey) { if (!config.production) log('info', 'email (dev, not sent)', { to, subject, text }); return false; }
  queue(businessId, 'email', { to, subject, text });
  return true;
};
export function notify(businessId, title, body, invoiceId = null) {
  run('INSERT INTO notifications(id,business_id,title,body,invoice_id,created_at) VALUES(?,?,?,?,?,?)', id(), businessId, title, body, invoiceId, Date.now());
  const b = get('SELECT b.*, u.email FROM businesses b JOIN users u ON u.id=b.owner_id WHERE b.id=?', businessId);
  if (b.webhook_url) queue(businessId, 'webhook', { title, body, invoiceId, at: Date.now() });
  if (b.rule_email_seller) queueEmail(businessId, b.email, 'NairaPay: ' + title, body);
}

const privateIp = ip => /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip.replace(/^::ffff:/, ''))
  || ip === '::1' || ip === '::' || /^f[cde]/i.test(ip);
export async function assertPublicUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:') throw new Error('Webhook must use https');
  const addrs = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (addrs.some(a => privateIp(a.address))) throw new Error('Webhook must point to a public address');
}

async function deliver(row) {
  const p = JSON.parse(row.payload);
  let res;
  if (row.kind === 'email') {
    res = await fetch(config.mailUrl, { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + config.resendKey, 'content-type': 'application/json', 'idempotency-key': row.id },
      body: JSON.stringify({ from: config.mailFrom, to: [p.to], subject: p.subject, text: p.text }) });
  } else {
    const b = get('SELECT webhook_url, webhook_secret FROM businesses WHERE id=?', row.business_id);
    if (!b?.webhook_url) return;
    await assertPublicUrl(b.webhook_url);
    const body = JSON.stringify({ id: row.id, ...p }), ts = String(Math.floor(Date.now() / 1000));
    res = await fetch(b.webhook_url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-nairapay-timestamp': ts, 'x-nairapay-signature': hmac(ts + '.' + body, b.webhook_secret) }, body });
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
}

let busy = false;
export async function flushOutbox() {
  if (busy) return;
  busy = true;
  try {
    for (const row of all("SELECT * FROM outbox WHERE status='queued' AND next_at<=? ORDER BY next_at LIMIT 20", Date.now())) {
      try { await deliver(row); run("UPDATE outbox SET status='sent', payload='{}' WHERE id=?", row.id); }
      catch (e) {
        const n = row.attempts + 1;
        run('UPDATE outbox SET attempts=?, next_at=?, status=?, last_error=? WHERE id=?',
          n, Date.now() + 30000 * 2 ** n, n >= 6 ? 'failed' : 'queued', String(e.message).slice(0, 200), row.id);
      }
    }
  } finally { busy = false; }
}
