import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { config, SEED_TOKENS } from './config.js';

export const sql = new DatabaseSync(config.dbPath);
sql.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');

const cache = new Map();
const prep = q => { let s = cache.get(q); if (!s) cache.set(q, s = sql.prepare(q)); return s; };
export const all = (q, ...p) => prep(q).all(...p);
export const get = (q, ...p) => prep(q).get(...p);
export const run = (q, ...p) => prep(q).run(...p);
export const id = () => randomUUID();
/** Synchronous transaction. Never await inside fn. */
export function tx(fn) {
  sql.exec('BEGIN IMMEDIATE');
  try { const r = fn(); sql.exec('COMMIT'); return r; }
  catch (e) { sql.exec('ROLLBACK'); throw e; }
}

const MIGRATIONS = [`
CREATE TABLE users(id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pass_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0, totp_secret TEXT, totp_pending TEXT, totp_last_step INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0, suspended INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, user_agent TEXT, ip TEXT);
CREATE TABLE email_tokens(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE businesses(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL UNIQUE REFERENCES users(id), name TEXT NOT NULL DEFAULT '',
  confirmations INTEGER NOT NULL DEFAULT 12, manual_rate_kobo INTEGER, expiry_mins INTEGER NOT NULL DEFAULT 60,
  webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL, next_ref INTEGER NOT NULL DEFAULT 1,
  rule_reminder INTEGER NOT NULL DEFAULT 1, rule_underpaid INTEGER NOT NULL DEFAULT 1, rule_unmatched INTEGER NOT NULL DEFAULT 1,
  rule_email_seller INTEGER NOT NULL DEFAULT 1);
-- An address belongs to one business forever, so tenants cannot claim each other's transfers.
CREATE TABLE addresses(address TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), network TEXT NOT NULL,
  kind TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE tokens(id TEXT PRIMARY KEY, network TEXT NOT NULL, symbol TEXT NOT NULL, address TEXT NOT NULL,
  decimals INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, UNIQUE(network, address));
CREATE TABLE customers(id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), name TEXT NOT NULL,
  name_key TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, UNIQUE(business_id, name_key));
CREATE TABLE invoices(id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), ref TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers(id), description TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  amount_kobo INTEGER NOT NULL CHECK(amount_kobo > 0), token_id TEXT NOT NULL REFERENCES tokens(id), network TEXT NOT NULL,
  address TEXT NOT NULL, dedicated INTEGER NOT NULL, units TEXT NOT NULL, rate_kobo INTEGER NOT NULL, rate_source TEXT NOT NULL,
  quoted_at INTEGER NOT NULL, start_block INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'awaiting', reminded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, idempotency_key TEXT, UNIQUE(business_id, ref), UNIQUE(business_id, idempotency_key));
CREATE UNIQUE INDEX shared_amount ON invoices(network, token_id, address, units) WHERE dedicated = 0;
CREATE UNIQUE INDEX dedicated_address ON invoices(address) WHERE dedicated = 1;
CREATE INDEX invoices_business ON invoices(business_id, created_at);
CREATE TRIGGER quote_immutable BEFORE UPDATE OF amount_kobo, token_id, network, address, units, rate_kobo, rate_source, quoted_at ON invoices
  BEGIN SELECT RAISE(ABORT, 'invoice quote is immutable'); END;
CREATE TABLE invoice_events(id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id TEXT NOT NULL REFERENCES invoices(id), text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE transactions(id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), network TEXT NOT NULL,
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, token_id TEXT NOT NULL REFERENCES tokens(id), sender TEXT NOT NULL,
  recipient TEXT NOT NULL, value TEXT NOT NULL, block INTEGER NOT NULL, block_hash TEXT NOT NULL, block_time INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', confirmations INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0,
  invoice_id TEXT REFERENCES invoices(id), match_method TEXT, note TEXT NOT NULL DEFAULT '', detected_at INTEGER NOT NULL,
  confirmed_at INTEGER, UNIQUE(network, tx_hash, log_index));
CREATE INDEX tx_business ON transactions(business_id, block_time);
CREATE INDEX tx_invoice ON transactions(invoice_id);
CREATE TABLE verifications(id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), network TEXT NOT NULL,
  tx_hash TEXT NOT NULL, result TEXT NOT NULL, summary TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TRIGGER verif_no_update BEFORE UPDATE ON verifications BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END;
CREATE TRIGGER verif_no_delete BEFORE DELETE ON verifications BEGIN SELECT RAISE(ABORT, 'evidence is immutable'); END;
CREATE TABLE notifications(id TEXT PRIMARY KEY, business_id TEXT NOT NULL REFERENCES businesses(id), title TEXT NOT NULL,
  body TEXT NOT NULL, invoice_id TEXT, is_read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE outbox(id TEXT PRIMARY KEY, business_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', last_error TEXT, created_at INTEGER NOT NULL);
CREATE TABLE audit_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, business_id TEXT, user_id TEXT, action TEXT NOT NULL,
  detail TEXT NOT NULL, at INTEGER NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, business_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE ai_actions(id INTEGER PRIMARY KEY AUTOINCREMENT, business_id TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE pending_actions(business_id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, ref TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE cursors(key TEXT PRIMARY KEY, block INTEGER NOT NULL);
CREATE TABLE job_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, ok INTEGER NOT NULL, text TEXT NOT NULL);
CREATE TABLE webhook_seen(id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`];

export function migrate() {
  const v = get('PRAGMA user_version').user_version;
  for (let i = v; i < MIGRATIONS.length; i++) tx(() => { sql.exec(MIGRATIONS[i]); sql.exec('PRAGMA user_version=' + (i + 1)); });
  for (const [network, symbol, address, decimals] of SEED_TOKENS)
    run('INSERT OR IGNORE INTO tokens(id,network,symbol,address,decimals) VALUES(?,?,?,?,?)', `${network}-${symbol.toLowerCase()}`, network, symbol, address.toLowerCase(), decimals);
}
migrate();
