import { all, get, run, tx, id } from '../db.js';
import { config, NETWORKS } from '../config.js';
import { fail, notFound, str, isAddress, parseKobo, intIn, ngn, units, hmac, safeEqual, checkPassword, totpStep, decrypt, sha256 } from '../lib/util.js';
import { route, limit } from '../lib/http.js';
import { audit, auditIntact } from '../lib/audit.js';
import * as inv from './invoices.js';
import * as ver from './verification.js';
import { overview } from './analytics.js';
import { handle } from './assistant.js';
import { getRate } from './rates.js';
import { assertPublicUrl } from './notifications.js';
import { health, head, tokenDecimals } from './chain.js';
import { publicUser } from './auth.js';

const pageArgs = q => { const size = 25, page = Math.max(Number(q.page) || 1, 1); return { size, page, offset: (page - 1) * size }; };
function paged(select, from, params, order, q) {
  const { size, page, offset } = pageArgs(q);
  return { page, size, total: get('SELECT COUNT(*) n ' + from, ...params).n, items: all(`${select} ${from} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, size, offset) };
}

/* ---------- session, business, settings ---------- */
function businessView(b) {
  const addresses = {}, pool = [];
  for (const a of all('SELECT * FROM addresses WHERE business_id=? AND active=1 ORDER BY created_at, rowid', b.id)) {
    if (a.kind === 'default') for (const n of a.network.split(',')) addresses[n] = a.address;
    else pool.push({ network: a.network, address: a.address, used: !!get('SELECT 1 x FROM invoices WHERE address=?', a.address) });
  }
  return { name: b.name, confirmations: b.confirmations, manualRate: b.manual_rate_kobo ? String(b.manual_rate_kobo / 100) : '', expiry: b.expiry_mins,
    webhookUrl: b.webhook_url, webhookSecret: b.webhook_secret, addresses, pool,
    rules: { reminder: !!b.rule_reminder, underpaid: !!b.rule_underpaid, unmatched: !!b.rule_unmatched, emailSeller: !!b.rule_email_seller } };
}
route('GET', '/api/me', ({ user, business }) => ({
  user: publicUser(user), business: businessView(business),
  networks: Object.entries(NETWORKS).map(([key, n]) => ({ key, name: n.name, chainId: n.chainId, explorer: n.explorer, testnet: n.testnet })),
  tokens: all('SELECT id, network, symbol, address, decimals FROM tokens WHERE enabled=1 ORDER BY rowid').filter(t => NETWORKS[t.network]),
  features: { email: !!config.resendKey, llm: !!config.anthropicKey, mainnet: config.mainnet, sessionExpires: user.expires_at },
  unread: get('SELECT COUNT(*) n FROM notifications WHERE business_id=? AND is_read=0', business.id).n,
}));

route('PUT', '/api/business', ({ business, user, body }) => {
  const name = str(body.name, 'Business name', { max: 100 });
  run('UPDATE businesses SET name=? WHERE id=?', name, business.id);
  audit(business.id, user.id, 'business.update', name);
  return { ok: true };
});

// Changing where money goes requires the password again (and the authenticator code if 2FA is on).
route('PUT', '/api/business/addresses', async ({ business, user, body }) => {
  limit('addr:' + user.id, 10, 15 * 60000);
  if (!await checkPassword(String(body.password || ''), user.pass_hash)) fail('Password is wrong', 403);
  if (user.totp_secret) {
    const step = totpStep(decrypt(user.totp_secret), String(body.code || ''), user.totp_last_step);
    if (!step) fail('Enter a fresh authenticator code', 403);
    run('UPDATE users SET totp_last_step=? WHERE id=?', step, user.id);
  }
  const wanted = [];
  for (const net of Object.keys(NETWORKS)) {
    const d = str(body.addresses?.[net], 'Address', { max: 42 });
    if (d) wanted.push({ network: net, address: d, kind: 'default' });
    for (const a of String(body.pools?.[net] || '').split(/\s+/).filter(Boolean)) wanted.push({ network: net, address: a, kind: 'pool' });
  }
  if (wanted.length > 500) fail('Too many addresses');
  const seen = new Map();
  for (const w of wanted) {
    if (!isAddress(w.address) || /^0x0{40}$/.test(w.address)) fail('Invalid address: ' + w.address.slice(0, 50));
    w.address = w.address.toLowerCase();
    const prev = seen.get(w.address);
    // One wallet may be the default on several EVM networks, but a pool address is used once only.
    if (prev && (prev.kind === 'pool' || w.kind === 'pool')) fail('A pool address cannot be repeated: ' + w.address);
    seen.set(w.address, w);
  }
  tx(() => {
    for (const a of seen.keys()) {
      const owner = get('SELECT business_id FROM addresses WHERE address=?', a);
      if (owner && owner.business_id !== business.id) fail('That address is already registered to another business', 409);
    }
    run('UPDATE addresses SET active=0 WHERE business_id=?', business.id);
    run("DELETE FROM addresses WHERE business_id=? AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.address=addresses.address)", business.id);
    for (const w of wanted) {
      // One row per wallet; 'network' lists every network it serves.
      const row = get('SELECT * FROM addresses WHERE address=?', w.address);
      if (!row) run('INSERT INTO addresses(address,business_id,network,kind,created_at) VALUES(?,?,?,?,?)', w.address, business.id, w.network, w.kind, Date.now());
      else {
        const nets = row.active ? new Set(row.network.split(',')) : new Set();
        nets.add(w.network);
        run('UPDATE addresses SET active=1, kind=?, network=? WHERE address=?', w.kind, [...nets].join(','), w.address);
      }
    }
    audit(business.id, user.id, 'business.addresses', [...seen.keys()].join(' '));
  });
  return { ok: true };
});

route('PUT', '/api/business/preferences', async ({ business, user, body }) => {
  let manual = null;
  if (String(body.manualRate || '').trim()) manual = parseKobo(body.manualRate) ?? fail('Manual rate is not a valid amount');
  const url = str(body.webhookUrl, 'Webhook URL', { max: 500 });
  if (url) { try { await assertPublicUrl(url); } catch (e) { fail(e.message.startsWith('Webhook') ? e.message : 'Webhook host cannot be resolved'); } }
  run('UPDATE businesses SET confirmations=?, manual_rate_kobo=?, expiry_mins=?, webhook_url=? WHERE id=?',
    intIn(body.confirmations, 'Confirmations', 1, 500), manual, intIn(body.expiry, 'Expiry (minutes)', 5, 10080), url, business.id);
  audit(business.id, user.id, 'business.preferences', `confirmations=${body.confirmations} manualRate=${manual ?? 'live'}`);
  return { ok: true };
});
route('PUT', '/api/automations/rules', ({ business, user, body }) => {
  run('UPDATE businesses SET rule_reminder=?, rule_underpaid=?, rule_unmatched=?, rule_email_seller=? WHERE id=?',
    ...['reminder', 'underpaid', 'unmatched', 'emailSeller'].map(k => body[k] ? 1 : 0), business.id);
  audit(business.id, user.id, 'automation.rules', JSON.stringify(body));
  return { ok: true };
});

/* ---------- invoices ---------- */
route('GET', '/api/dashboard', ({ business }) => ({ ...overview(business), recent: inv.listInvoices(business, { size: 6 }).items }));
route('GET', '/api/analytics/overview', ({ business }) => overview(business));
route('GET', '/api/rates/quote', async ({ business, user, query }) => {
  limit('quote:' + user.id, 60, 60000);
  const t = get('SELECT * FROM tokens WHERE id=? AND enabled=1', query.tokenId) || notFound('Token');
  const kobo = parseKobo(query.amount) ?? fail('Enter a valid naira amount');
  const r = await getRate(business, t.symbol), rk = BigInt(r.kobo);
  return { rateKobo: r.kobo, source: r.source, symbol: t.symbol, estimate: units((BigInt(kobo) * 10n ** BigInt(t.decimals) + rk - 1n) / rk, t.decimals) };
});
route('GET', '/api/invoices', ({ business, query }) => inv.listInvoices(business, query));
route('POST', '/api/invoices', ({ business, user, body, req }) => {
  limit('invoice:' + user.id, 30, 60000);
  const key = String(req.headers['idempotency-key'] || '').slice(0, 80) || null;
  return inv.createInvoice(business, user.id, body, key);
});
route('GET', '/api/invoices/export', ({ business }) => {
  const q = v => { v = String(v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const rows = [['Reference', 'Customer', 'NGN', 'Token', 'Expected', 'Received', 'Network', 'Status', 'Created']];
  const total = inv.listInvoices(business, { size: 1 }).total;
  for (let p = 1; p <= Math.ceil(total / 100); p++)
    for (const i of inv.listInvoices(business, { page: p, size: 100 }).items)
      rows.push([i.ref, i.customer, i.amountKobo / 100, i.symbol, i.expected, i.received, i.networkName, i.status, new Date(i.createdAt).toISOString()]);
  return { csv: rows.map(r => r.map(q).join(',')).join('\n') };
});
route('GET', '/api/invoices/:id', ({ business, params }) => {
  const i = inv.findInvoice(business, params.id);
  return { ...i, paymentText: inv.paymentText(business, i),
    events: all('SELECT text, at FROM invoice_events WHERE invoice_id=? ORDER BY id DESC', i.id),
    transactions: all(TX + ' WHERE t.invoice_id=? ORDER BY t.block_time DESC', i.id).map(txView) };
});
route('PATCH', '/api/invoices/:id', ({ business, user, params, body }) => inv.editInvoice(business, user.id, params.id, body));
route('POST', '/api/invoices/:id/cancel', ({ business, user, params }) => inv.cancelInvoice(business, user.id, params.id));
route('POST', '/api/invoices/:id/send', ({ business, user, params }) => inv.sendInvoice(business, user.id, params.id));
route('POST', '/api/payment-requests', ({ business, body }) => { const i = inv.findInvoice(business, body.invoiceId); return { text: inv.paymentText(business, i), invoice: i }; });

/* ---------- transactions + verification ---------- */
const TX = 'SELECT t.*, k.symbol, k.decimals, k.address contract, i.ref FROM transactions t JOIN tokens k ON k.id=t.token_id LEFT JOIN invoices i ON i.id=t.invoice_id';
const txView = t => ({ id: t.id, hash: t.tx_hash, logIndex: t.log_index, network: t.network, networkName: NETWORKS[t.network]?.name, explorer: NETWORKS[t.network]?.explorer,
  symbol: t.symbol, contract: t.contract, sender: t.sender, recipient: t.recipient, raw: t.value, amount: units(t.value, t.decimals), block: t.block,
  confirmations: t.confirmations, status: t.status, time: t.block_time, invoiceId: t.invoice_id, ref: t.ref, note: t.note, method: t.match_method });
route('GET', '/api/transactions', ({ business, query }) => {
  const where = ['t.business_id=?'];
  const f = { confirmed: "t.status='confirmed'", pending: "t.status='pending'", rejected: "t.status IN ('rejected','reorged')", unmatched: 't.invoice_id IS NULL' }[query.filter];
  if (f) where.push(f);
  if (query.customerId) where.push('i.customer_id=?');
  const from = `FROM transactions t JOIN tokens k ON k.id=t.token_id LEFT JOIN invoices i ON i.id=t.invoice_id WHERE ${where.join(' AND ')}`;
  const r = paged('SELECT t.*, k.symbol, k.decimals, k.address contract, i.ref', from, [business.id, ...(query.customerId ? [query.customerId] : [])], 't.block_time DESC', query);
  return { ...r, items: r.items.map(txView) };
});
route('GET', '/api/transactions/:id', ({ business, params }) => {
  const t = get(TX + ' WHERE t.id=? AND t.business_id=?', params.id, business.id) || notFound('Transfer');
  return { ...txView(t), eligible: ver.eligible(t) };
});
route('POST', '/api/transactions/:id/assign', ({ business, user, params, body }) => { ver.assign(business, user.id, params.id, body.invoiceId); return { ok: true }; });
route('POST', '/api/scan', async ({ user }) => { limit('scan:' + user.id, 12, 60000); return ver.scan(); });
route('POST', '/api/verification/check', ({ business, user, body }) => { limit('verify:' + user.id, 20, 60000); return ver.inspect(business, user.id, body.hash, body.network || null); });
route('GET', '/api/verification', ({ business, query }) => {
  const extra = query.filter === 'failed' ? " AND result='rejected'" : '';
  const r = paged('SELECT *', 'FROM verifications WHERE business_id=?' + extra, [business.id], 'created_at DESC', query);
  return { ...r, items: r.items.map(ver.presentCheck) };
});
route('GET', '/api/verification/:id', ({ business, params }) => ver.presentCheck(get('SELECT * FROM verifications WHERE id=? AND business_id=?', params.id, business.id) || notFound('Verification')));

/* ---------- customers ---------- */
const CUSTOMER_STATS = `c.id, c.name, c.contact, COUNT(CASE WHEN i.status!='cancelled' THEN 1 END) invoices,
  COALESCE(SUM(CASE WHEN i.status!='cancelled' THEN i.amount_kobo END),0) invoicedKobo,
  COALESCE(SUM(CASE WHEN i.status IN ('paid','overpaid') THEN i.amount_kobo END),0) paidKobo,
  COALESCE(SUM(CASE WHEN i.status IN ('awaiting','pending','underpaid') THEN i.amount_kobo END),0) outstandingKobo`;
route('GET', '/api/customers', ({ business, query }) => {
  const { size, page, offset } = pageArgs(query), q = '%' + String(query.q || '').slice(0, 80) + '%';
  return { page, size, total: get('SELECT COUNT(*) n FROM customers WHERE business_id=? AND name LIKE ?', business.id, q).n,
    items: all(`SELECT ${CUSTOMER_STATS} FROM customers c LEFT JOIN invoices i ON i.customer_id=c.id WHERE c.business_id=? AND c.name LIKE ? GROUP BY c.id ORDER BY c.name LIMIT ? OFFSET ?`, business.id, q, size, offset) };
});
route('POST', '/api/customers', ({ business, body }) => ({ id: inv.upsertCustomer(business, body.name, body.contact) }));
route('GET', '/api/customers/:id', ({ business, params }) => {
  const c = get(`SELECT ${CUSTOMER_STATS} FROM customers c LEFT JOIN invoices i ON i.customer_id=c.id WHERE c.business_id=? AND c.id=? GROUP BY c.id`, business.id, params.id) || notFound('Customer');
  return { ...c, activity: all('SELECT i.ref, e.text, e.at FROM invoice_events e JOIN invoices i ON i.id=e.invoice_id WHERE i.customer_id=? ORDER BY e.id DESC LIMIT 100', c.id) };
});

/* ---------- assistant ---------- */
route('POST', '/api/assistant/message', async ({ business, user, body }) => {
  limit('ai:' + user.id, 30, 60000);
  return { reply: await handle({ business, user }, str(body.text, 'Message', { min: 1, max: 500 })) };
});
route('GET', '/api/assistant', ({ business }) => ({
  messages: all('SELECT role, text, at FROM messages WHERE business_id=? ORDER BY id DESC LIMIT 60', business.id).reverse(),
  actions: all('SELECT tool, input, at FROM ai_actions WHERE business_id=? ORDER BY id DESC LIMIT 50', business.id),
  pending: get('SELECT ref, expires_at expiresAt FROM pending_actions WHERE business_id=? AND expires_at>?', business.id, Date.now()) || null,
}));
route('DELETE', '/api/assistant', ({ business }) => { run('DELETE FROM messages WHERE business_id=?', business.id); run('DELETE FROM pending_actions WHERE business_id=?', business.id); return { ok: true }; });

/* ---------- notifications, automations, integrations ---------- */
route('GET', '/api/notifications', ({ business }) => all('SELECT id, title, body, invoice_id invoiceId, is_read read, created_at at FROM notifications WHERE business_id=? ORDER BY created_at DESC LIMIT 100', business.id));
route('POST', '/api/notifications/read', ({ business }) => { run('UPDATE notifications SET is_read=1 WHERE business_id=?', business.id); return { ok: true }; });
route('GET', '/api/automations', ({ business }) => ({
  rules: businessView(business).rules,
  logs: all('SELECT at, ok, text FROM job_runs ORDER BY id DESC LIMIT 50').map(j => ({ at: j.at, ok: !!j.ok, text: j.ok ? j.text : 'Run had provider errors' })),
  errors: all("SELECT kind job, last_error msg, created_at at, attempts, status FROM outbox WHERE business_id=? AND last_error IS NOT NULL AND status!='sent' ORDER BY created_at DESC LIMIT 50", business.id),
}));
route('GET', '/api/integrations', () => ({
  networks: Object.entries(NETWORKS).map(([key, n]) => ({ key, name: n.name, ...(health[key] ? { ok: health[key].ok, at: health[key].at } : {}) })),
  email: !!config.resendKey, llm: !!config.anthropicKey,
}));
route('POST', '/api/integrations/test', async ({ user }) => {
  limit('health:' + user.id, 6, 60000);
  return Promise.all(Object.entries(NETWORKS).map(async ([key, n]) => { try { return { key, name: n.name, ok: true, block: await head(key) }; } catch { return { key, name: n.name, ok: false }; } }));
});

/* ---------- platform admin ---------- */
const admin = { admin: true };
route('GET', '/api/admin/overview', () => ({
  ...get(`SELECT (SELECT COUNT(*) FROM users) users, (SELECT COUNT(*) FROM businesses) businesses, (SELECT COUNT(*) FROM invoices) invoices,
    (SELECT COUNT(*) FROM transactions) transactions, (SELECT COUNT(*) FROM verifications) verifications, (SELECT COUNT(*) FROM outbox WHERE status='failed') failedJobs`),
  health, lastRuns: all('SELECT at, ok, text FROM job_runs ORDER BY id DESC LIMIT 20'),
}), admin);
route('GET', '/api/admin/users', ({ query }) => paged('SELECT u.id, u.email, u.name, u.suspended, u.is_admin admin, u.created_at at, b.name business', 'FROM users u JOIN businesses b ON b.owner_id=u.id', [], 'u.created_at DESC', query), admin);
route('POST', '/api/admin/users/:id/suspend', ({ user, params, body }) => {
  if (params.id === user.id) fail('You cannot suspend yourself');
  run('UPDATE users SET suspended=? WHERE id=?', body.suspended ? 1 : 0, params.id);
  if (body.suspended) run('DELETE FROM sessions WHERE user_id=?', params.id);
  audit(null, user.id, body.suspended ? 'admin.suspend' : 'admin.unsuspend', params.id);
  return { ok: true };
}, admin);
route('GET', '/api/admin/tokens', () => all('SELECT * FROM tokens ORDER BY rowid'), admin);
route('POST', '/api/admin/tokens', async ({ user, body }) => {
  const network = String(body.network), symbol = String(body.symbol).toUpperCase(), address = str(body.address, 'Contract', { min: 42, max: 42 }).toLowerCase();
  if (!NETWORKS[network] || !['USDC', 'USDT'].includes(symbol) || !isAddress(address)) fail('Invalid network, symbol or address');
  const decimals = await tokenDecimals(network, address);
  if (get('SELECT 1 x FROM tokens WHERE network=? AND address=?', network, address)) fail('Token already registered', 409);
  run('INSERT INTO tokens(id,network,symbol,address,decimals) VALUES(?,?,?,?,?)', id(), network, symbol, address, decimals);
  audit(null, user.id, 'admin.token_add', `${network} ${symbol} ${address}`);
  return { ok: true };
}, admin);
route('POST', '/api/admin/tokens/:id/toggle', ({ user, params, body }) => {
  run('UPDATE tokens SET enabled=? WHERE id=?', body.enabled ? 1 : 0, params.id);
  audit(null, user.id, 'admin.token_toggle', `${params.id} ${!!body.enabled}`);
  return { ok: true };
}, admin);
route('GET', '/api/admin/audit', ({ query }) => ({ intact: auditIntact(), ...paged('SELECT seq, action, detail, at, hash', 'FROM audit_log', [], 'seq DESC', query) }), admin);

/* ---------- inbound webhook: only a nudge to re-read the chain ---------- */
route('POST', '/api/webhooks/blockchain', ({ req, raw }) => {
  if (!config.blockchainWebhookSecret) notFound('Webhook');
  const ts = String(req.headers['x-timestamp'] || ''), sig = String(req.headers['x-signature'] || '');
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300 || !safeEqual(sig, hmac(ts + '.' + raw, config.blockchainWebhookSecret))) fail('Bad signature', 401);
  const key = sha256(sig);
  if (get('SELECT 1 x FROM webhook_seen WHERE id=?', key)) return { duplicate: true };
  run('INSERT INTO webhook_seen(id,at) VALUES(?,?)', key, Date.now());
  ver.scan().catch(() => {});
  return { accepted: true };
}, { auth: false, signed: true });
route('GET', '/api/health', () => ({ ok: !!get('SELECT 1 x') }), { auth: false });
