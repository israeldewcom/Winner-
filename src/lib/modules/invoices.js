import { all, get, run, tx, id } from '../db.js';
import { NETWORKS } from '../config.js';
import { fail, notFound, str, parseKobo, ngn, units, intIn } from '../lib/util.js';
import { audit } from '../lib/audit.js';
import { head } from './chain.js';
import { getRate } from './rates.js';
import { queueEmail } from './notifications.js';
import { limit } from '../lib/http.js';

export const event = (invoiceId, text) => run('INSERT INTO invoice_events(invoice_id,text,at) VALUES(?,?,?)', invoiceId, text, Date.now());

const SELECT = `SELECT i.*, c.name customer, c.contact, t.symbol, t.decimals, t.address token_address FROM invoices i
  JOIN customers c ON c.id=i.customer_id JOIN tokens t ON t.id=i.token_id`;
export function sums(invoiceId) {
  let confirmed = 0n, pending = 0n;
  for (const r of all('SELECT value,status FROM transactions WHERE invoice_id=?', invoiceId)) {
    if (r.status === 'confirmed') confirmed += BigInt(r.value);
    else if (r.status === 'pending') pending += BigInt(r.value);
  }
  return { confirmed, pending };
}
export function present(r) {
  const s = sums(r.id);
  return {
    id: r.id, ref: r.ref, customerId: r.customer_id, customer: r.customer, contact: r.contact, description: r.description, note: r.note,
    amountKobo: r.amount_kobo, tokenId: r.token_id, symbol: r.symbol, tokenAddress: r.token_address, decimals: r.decimals,
    network: r.network, networkName: NETWORKS[r.network]?.name || r.network, chainId: NETWORKS[r.network]?.chainId, testnet: NETWORKS[r.network]?.testnet,
    address: r.address, dedicated: !!r.dedicated, units: r.units, expected: units(r.units, r.decimals),
    received: units(s.confirmed, r.decimals), unconfirmed: units(s.pending, r.decimals),
    remaining: String(BigInt(r.units) > s.confirmed ? BigInt(r.units) - s.confirmed : 0n),
    rateKobo: r.rate_kobo, rateSource: r.rate_source, quotedAt: r.quoted_at, status: r.status, createdAt: r.created_at, expiresAt: r.expires_at,
  };
}
export function findInvoice(business, key) {
  const r = get(SELECT + ' WHERE i.business_id=? AND (i.id=? OR i.ref=?)', business.id, key, String(key).toUpperCase());
  return r ? present(r) : notFound('Invoice');
}
export function listInvoices(business, { status, q, customerId, page = 1, size = 20 } = {}) {
  const where = ['i.business_id=?'], p = [business.id];
  if (status) { const s = String(status).split(','); where.push(`i.status IN (${s.map(() => '?').join()})`); p.push(...s); }
  if (q) { where.push('(i.ref LIKE ? OR c.name LIKE ? OR i.description LIKE ?)'); p.push(...Array(3).fill('%' + String(q).slice(0, 80) + '%')); }
  if (customerId) { where.push('i.customer_id=?'); p.push(customerId); }
  const w = ' WHERE ' + where.join(' AND ');
  const n = Math.min(Math.max(Number(size) || 20, 1), 100), pg = Math.max(Number(page) || 1, 1);
  const total = get('SELECT COUNT(*) n FROM invoices i JOIN customers c ON c.id=i.customer_id' + w, ...p).n;
  return { total, page: pg, size: n, items: all(SELECT + w + ' ORDER BY i.created_at DESC, i.ref DESC LIMIT ? OFFSET ?', ...p, n, (pg - 1) * n).map(present) };
}
export function upsertCustomer(business, name, contact = '') {
  name = str(name, 'Customer name', { min: 1, max: 80 }); contact = str(contact, 'Contact', { max: 120 });
  const key = name.toLowerCase();
  const found = get('SELECT * FROM customers WHERE business_id=? AND name_key=?', business.id, key);
  if (found) { if (contact) run('UPDATE customers SET contact=? WHERE id=?', contact, found.id); return found.id; }
  const cid = id();
  run('INSERT INTO customers(id,business_id,name,name_key,contact,created_at) VALUES(?,?,?,?,?,?)', cid, business.id, name, key, contact, Date.now());
  return cid;
}
export async function createInvoice(business, userId, input, idempotencyKey = null) {
  if (idempotencyKey) {
    const prior = get('SELECT id FROM invoices WHERE business_id=? AND idempotency_key=?', business.id, idempotencyKey);
    if (prior) return findInvoice(business, prior.id);
  }
  const name = str(input.name, 'Customer name', { min: 1, max: 80 });
  const kobo = parseKobo(input.amount) ?? fail('Enter a valid naira amount');
  const token = input.tokenId ? get('SELECT * FROM tokens WHERE id=? AND enabled=1', input.tokenId)
    : get('SELECT * FROM tokens WHERE enabled=1 ORDER BY rowid LIMIT 1');
  if (!token || !NETWORKS[token.network]) fail('That token or network is not supported');
  const mins = intIn(input.expiry || business.expiry_mins, 'Expiry (minutes)', 5, 10080);
  const description = str(input.description, 'Description', { max: 300 }), note = str(input.note, 'Instructions', { max: 300 });
  // All external calls happen before the database transaction.
  const rate = await getRate(business, token.symbol);
  const startBlock = await head(token.network);
  const invoiceId = tx(() => {
    // Checked again here: a concurrent request with the same key may have finished while we awaited.
    const raced = idempotencyKey && get('SELECT id FROM invoices WHERE business_id=? AND idempotency_key=?', business.id, idempotencyKey);
    if (raced) return raced.id;
    const free = get(`SELECT address FROM addresses a WHERE business_id=? AND instr(','||network||',', ','||?||',')>0 AND kind='pool' AND active=1
      AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.address=a.address) ORDER BY created_at, rowid LIMIT 1`, business.id, token.network);
    const def = get("SELECT address FROM addresses WHERE business_id=? AND instr(','||network||',', ','||?||',')>0 AND kind='default' AND active=1", business.id, token.network);
    const address = free?.address || def?.address;
    if (!address) fail(`Add your ${NETWORKS[token.network].name} receiving address in Settings first`, 409, 'no_address');
    const rk = BigInt(rate.kobo), scale = 10n ** BigInt(token.decimals);
    let value = (BigInt(kobo) * scale + rk - 1n) / rk; // round up so the seller is never short
    if (!free) {
      // Shared address: a tiny unique tag makes the exact amount identify the invoice.
      const step = 10n ** BigInt(Math.max(token.decimals - 3, 0)), base = ((value + step - 1n) / step) * step;
      let tag = 1n;
      while (get('SELECT 1 x FROM invoices WHERE dedicated=0 AND network=? AND token_id=? AND address=? AND units=?', token.network, token.id, address, String(base + tag))) tag++;
      value = base + tag;
    }
    const n = get('SELECT next_ref FROM businesses WHERE id=?', business.id).next_ref;
    run('UPDATE businesses SET next_ref=next_ref+1 WHERE id=?', business.id);
    const ref = 'INV-' + String(n).padStart(3, '0'), iid = id(), now = Date.now();
    const cid = upsertCustomer(business, name, input.contact);
    run(`INSERT INTO invoices(id,business_id,ref,customer_id,description,note,amount_kobo,token_id,network,address,dedicated,units,
      rate_kobo,rate_source,quoted_at,start_block,created_at,expires_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      iid, business.id, ref, cid, description, note, kobo, token.id, token.network, address, free ? 1 : 0, String(value),
      rate.kobo, rate.source, rate.at, startBlock, now, now + mins * 60000, idempotencyKey);
    event(iid, `Created. Quote locked at ${ngn(rate.kobo)} per ${token.symbol} (${rate.source})`);
    audit(business.id, userId, 'invoice.create', ref);
    return iid;
  });
  return findInvoice(business, invoiceId);
}
export function cancelInvoice(business, userId, key) {
  const i = findInvoice(business, key);
  if (!['awaiting', 'expired'].includes(i.status)) fail(`${i.ref} is ${i.status} and cannot be cancelled`, 409);
  run("UPDATE invoices SET status='cancelled' WHERE id=?", i.id);
  event(i.id, 'Cancelled by seller');
  audit(business.id, userId, 'invoice.cancel', i.ref);
  return findInvoice(business, i.id);
}
export function editInvoice(business, userId, key, input) {
  const i = findInvoice(business, key);
  run('UPDATE invoices SET description=?, note=? WHERE id=?', str(input.description, 'Description', { max: 300 }), str(input.note, 'Instructions', { max: 300 }), i.id);
  event(i.id, 'Description updated');
  audit(business.id, userId, 'invoice.edit', i.ref);
  return findInvoice(business, i.id);
}
export function paymentText(business, i) {
  return [`${business.name || 'Seller'} – ${i.ref}`, `${i.customer}: ${ngn(i.amountKobo)}`,
    `Send exactly ${i.expected} ${i.symbol} on ${i.networkName}${i.testnet ? ' (TESTNET)' : ''}`,
    `To: ${i.address}`, `Token contract: ${i.tokenAddress}`,
    `Pay before: ${new Date(i.expiresAt).toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })} (WAT)`,
    'A screenshot is not proof of payment.'].join('\n');
}
export function sendInvoice(business, userId, key) {
  const i = findInvoice(business, key);
  if (!['awaiting', 'underpaid'].includes(i.status) || i.expiresAt < Date.now()) fail(i.ref + ' is not open for payment', 409);
  limit('send:' + business.id, 20, 36e5);
  const sent = queueEmail(business.id, i.contact, `Invoice ${i.ref} from ${business.name || 'your seller'}`, paymentText(business, i));
  if (sent) { event(i.id, 'Payment request emailed to customer'); audit(business.id, userId, 'invoice.send', i.ref); }
  return { emailed: sent, text: paymentText(business, i), invoice: i };
}
