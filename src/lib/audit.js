import { all, get, run } from '../db.js';
import { hmac } from './util.js';

const digest = r => hmac(JSON.stringify([r.prev, r.business_id, r.user_id, r.action, r.detail, r.at]));
/** Append to the keyed hash chain. Synchronous, so entries never interleave. */
export function audit(businessId, userId, action, detail = '') {
  const prev = get('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1')?.hash || 'genesis';
  const row = { prev, business_id: businessId ?? null, user_id: userId ?? null, action, detail: String(detail).slice(0, 500), at: Date.now() };
  run('INSERT INTO audit_log(business_id,user_id,action,detail,at,prev,hash) VALUES(?,?,?,?,?,?,?)',
    row.business_id, row.user_id, action, row.detail, row.at, prev, digest(row));
}
export function auditIntact() {
  let prev = 'genesis';
  for (const r of all('SELECT * FROM audit_log ORDER BY seq')) {
    if (r.prev !== prev || r.hash !== digest(r)) return false;
    prev = r.hash;
  }
  return true;
}
