import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeWorld, client } from './helpers.js';

const A = '0x' + 'ab'.repeat(20), POOL = ['0x' + 'cd'.repeat(20), '0x' + 'ee'.repeat(20), '0x' + 'aa'.repeat(20)];
let world, app, api, mods;

before(async () => {
  world = await fakeWorld();
  Object.assign(process.env, { DB_PATH: ':memory:', NODE_ENV: 'test', LOG_SILENT: 'true', APP_URL: 'http://localhost:4000', HOST: '127.0.0.1',
    RPC_BASE_SEPOLIA: world.url + '/base', RPC_ETH_SEPOLIA: world.url + '/eth', RATE_API_URL: world.url + '/rate',
    RESEND_API_KEY: '', ANTHROPIC_API_KEY: '', REQUIRE_EMAIL_VERIFICATION: 'false', BLOCKCHAIN_WEBHOOK_SECRET: 'hook-secret' });
  const { start } = await import('../src/server.js');
  mods = { db: await import('../src/db.js'), ver: await import('../src/modules/verification.js'), util: await import('../src/lib/util.js'), audit: await import('../src/lib/audit.js') };
  app = await start({ port: 0, worker: false });
  api = client(`http://127.0.0.1:${app.server.address().port}`);
});
after(async () => { await app.stop(); world.close(); });

const creds = { name: 'Rock', email: 'rock@example.com', password: 'a-long-password' };
const invoice = async (name, amount, headers) => (await api('POST', '/api/invoices', { name, amount }, headers)).body;
const get = async id => (await api('GET', '/api/invoices/' + id)).body;
const settle = async () => { world.head += 20; await mods.ver.scan(); };
const say = async text => (await api('POST', '/api/assistant/message', { text })).body.reply;

test('auth protects the API and blocks cross-site writes', async () => {
  assert.equal((await api('GET', '/api/invoices')).status, 401);
  assert.equal((await api('POST', '/api/auth/register', creds)).status, 200);
  assert.equal((await api('POST', '/api/auth/login', { ...creds, password: 'wrong-password' })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', creds)).status, 200);
  assert.equal((await api('PUT', '/api/business', { name: 'x' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await api('PUT', '/api/business', { name: 'x' }, { 'x-requested-with': '' })).status, 403);
  assert.equal((await api('GET', '/api/admin/users')).status, 403);
});
test('address change needs the password', async () => {
  const body = { addresses: { 'base-sepolia': A }, pools: {} };
  assert.equal((await api('PUT', '/api/business/addresses', body)).status, 403);
  assert.equal((await api('PUT', '/api/business/addresses', { ...body, password: creds.password })).status, 200);
  assert.equal((await api('GET', '/api/me')).body.business.addresses['base-sepolia'], A);
});
test('shared-address invoice: pending, then paid exactly once', async () => {
  const i = await invoice('Musa', '50,000', { 'idempotency-key': 'k1' });
  assert.equal(i.units, '33334001');
  assert.equal((await invoice('Musa', '50,000', { 'idempotency-key': 'k1' })).id, i.id);
  const hash = world.pay(A, i.units);
  await mods.ver.scan();
  assert.equal((await get(i.id)).status, 'pending');
  await settle(); await settle();
  const after = await get(i.id);
  assert.equal(after.status, 'paid');
  assert.equal(after.transactions.length, 1);
  assert.match(await say('Has Musa paid?'), /Yes\. Verified/);
  assert.equal((await api('POST', '/api/verification/check', { hash })).body.result, 'verified');
  assert.equal((await api('POST', '/api/verification/check', { hash })).body.result, 'verified');
  assert.equal((await get(i.id)).transactions.length, 1);
});
test('fake hash and wrong token are rejected', async () => {
  const fake = await api('POST', '/api/verification/check', { hash: '0x' + 'f'.repeat(64) });
  assert.equal(fake.body.result, 'rejected');
  const wrong = await api('POST', '/api/verification/check', { hash: world.pay(A, 1e6, '0x' + '99'.repeat(20)) });
  assert.equal(wrong.body.result, 'rejected');
  assert.ok(wrong.body.checks.some(c => c.detail.startsWith('WRONG TOKEN')));
});
test('underpaid, partial, overpaid, late, cancel', async () => {
  await api('PUT', '/api/business/addresses', { addresses: { 'base-sepolia': A }, pools: { 'base-sepolia': POOL.join('\n') }, password: creds.password });
  const ada = await invoice('Ada', '15000');
  assert.equal(ada.address, POOL[0]);
  world.pay(POOL[0], 4e6); await settle();
  assert.equal((await get(ada.id)).status, 'underpaid');
  world.pay(POOL[0], 6e6); await settle();
  assert.equal((await get(ada.id)).status, 'paid');
  const bola = await invoice('Bola', '1.5k');
  world.pay(POOL[1], 2e6); await settle();
  assert.equal((await get(bola.id)).status, 'overpaid');
  const chi = await invoice('Chi', '3000');
  mods.db.run('UPDATE invoices SET expires_at=? WHERE id=?', Date.now() - 5000, chi.id);
  world.pay(POOL[2], 2e6); await settle();
  assert.equal((await get(chi.id)).status, 'expired');
  const late = (await api('GET', '/api/transactions?filter=unmatched')).body.items;
  assert.ok(late.some(t => /Late payment/.test(t.note)));
  assert.match(await say(`Cancel invoice ${chi.ref}`), /confirm/i);
  assert.match(await say('yes'), /cancelled/);
});
test('manual assignment of a partial payment on a shared address', async () => {
  await api('PUT', '/api/business/addresses', { addresses: { 'base-sepolia': A }, pools: {}, password: creds.password });
  const i = await invoice('Dan', '15000');
  world.pay(A, 3e6); await settle();
  const t = (await api('GET', '/api/transactions?filter=unmatched')).body.items.find(x => x.recipient === A && x.amount === '3');
  const detail = (await api('GET', '/api/transactions/' + t.id)).body;
  assert.ok(detail.eligible.some(e => e.id === i.id));
  assert.equal((await api('POST', `/api/transactions/${t.id}/assign`, { invoiceId: i.id })).status, 200);
  assert.equal((await get(i.id)).status, 'underpaid');
  assert.equal((await api('POST', `/api/transactions/${t.id}/assign`, { invoiceId: i.id })).status, 409);
});
test('provider outage never changes a settled invoice', async () => {
  world.down = true;
  assert.equal((await mods.ver.scan()).ok, false);
  world.down = false;
  assert.equal((await api('GET', '/api/invoices?status=paid')).body.total, 2);
});
test('tenants are isolated and cannot claim each other\'s address', async () => {
  const other = client(`http://127.0.0.1:${app.server.address().port}`);
  await other('POST', '/api/auth/register', { ...creds, email: 'other@example.com' });
  await other('POST', '/api/auth/login', { ...creds, email: 'other@example.com' });
  assert.equal((await other('GET', '/api/invoices')).body.total, 0);
  assert.equal((await other('GET', '/api/invoices/INV-001')).status, 404);
  assert.equal((await other('PUT', '/api/business/addresses', { addresses: { 'base-sepolia': A }, password: creds.password })).status, 409);
});
test('2FA blocks login without a fresh code', async () => {
  const { secret } = (await api('POST', '/api/auth/mfa/setup', {})).body;
  assert.equal((await api('POST', '/api/auth/mfa/enable', { code: mods.util.totpCode(secret) })).status, 200);
  assert.equal((await api('POST', '/api/auth/login', creds)).body.code, 'mfa_required');
  const code = mods.util.totpCode(secret);
  assert.equal((await api('POST', '/api/auth/login', { ...creds, code })).status, 200);
  assert.equal((await api('POST', '/api/auth/login', { ...creds, code })).status, 401);
});
test('signed webhook is accepted once; bad signatures are refused', async () => {
  const body = '{"event":"transfer"}', ts = String(Math.floor(Date.now() / 1000));
  const headers = { 'x-timestamp': ts, 'x-signature': mods.util.hmac(ts + '.' + body, 'hook-secret') };
  assert.equal((await api('POST', '/api/webhooks/blockchain', body, { ...headers, 'x-signature': 'nope' })).status, 401);
  assert.equal((await api('POST', '/api/webhooks/blockchain', body, headers)).body.accepted, true);
  assert.equal((await api('POST', '/api/webhooks/blockchain', body, headers)).body.duplicate, true);
});
test('audit log and evidence cannot be edited', async () => {
  assert.equal(mods.audit.auditIntact(), true);
  assert.throws(() => mods.db.run("UPDATE audit_log SET detail='x'"), /append-only/);
  assert.throws(() => mods.db.run('DELETE FROM verifications'), /immutable/);
  assert.throws(() => mods.db.run("UPDATE invoices SET units='1'"), /immutable/);
});
test('concurrent retries create one invoice', async () => {
  const make = () => api('POST', '/api/invoices', { name: 'Eve', amount: '2000' }, { 'idempotency-key': 'race' });
  const [a, b] = await Promise.all([make(), make()]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(a.body.id, b.body.id);
});
test('a late payment can be assigned to a long-expired invoice', async () => {
  const i = await invoice('Femi', '3000');
  mods.db.run('UPDATE invoices SET expires_at=?, status=? WHERE id=?', Date.now() - 9 * 864e5, 'expired', i.id);
  const hash = world.pay(A, i.units);
  await api('POST', '/api/verification/check', { hash, network: 'base-sepolia' });
  world.head += 20;
  await api('POST', '/api/verification/check', { hash, network: 'base-sepolia' });
  const t = (await api('GET', '/api/transactions?filter=unmatched')).body.items.find(x => x.hash === hash);
  assert.equal((await api('POST', `/api/transactions/${t.id}/assign`, { invoiceId: i.id })).status, 200);
  assert.equal((await get(i.id)).status, 'paid');
});
