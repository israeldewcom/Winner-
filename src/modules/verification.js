import { all, get, run, tx, id } from '../db.js';
import { NETWORKS, config } from '../config.js';
import { fail, notFound, isHash, units, log } from '../lib/util.js';
import { audit } from '../lib/audit.js';
import { notify } from './notifications.js';
import { event, sums } from './invoices.js';
import * as chain from './chain.js';

const GRACE = 7 * 864e5;

function candidates(t) {
  return all(`SELECT * FROM invoices WHERE business_id=? AND network=? AND token_id=? AND address=? AND status!='cancelled' AND start_block < ? ORDER BY created_at`,
    t.business_id, t.network, t.token_id, t.recipient, t.block);
}
/** Automatic matching is deliberately strict: never guess from a similar amount. */
function match(t) {
  const c = candidates(t), onTime = c.filter(i => t.block_time <= i.expires_at);
  let m = onTime.find(i => !i.dedicated && i.units === t.value && (s => s.confirmed + s.pending)(sums(i.id)) < BigInt(i.units));
  // A dedicated address accepts any amount, but only when no other invoice could claim the transfer.
  if (!m && c.length === 1 && c[0].dedicated) m = onTime[0];
  if (m) return { invoice: m };
  const late = c.some(i => t.block_time > i.expires_at && (i.dedicated || i.units === t.value));
  return { note: late ? 'Late payment: arrived after invoice expiry' : 'No safe automatic match. Review and assign.' };
}
/** Record one on-chain Transfer log. Idempotent by (network, hash, log index). */
export async function recordTransfer(network, token, businessId, l) {
  const logIndex = Number(l.logIndex), hash = l.transactionHash.toLowerCase(), block = Number(l.blockNumber);
  const find = () => get('SELECT * FROM transactions WHERE network=? AND tx_hash=? AND log_index=?', network, hash, logIndex);
  let t = find();
  if (!t) {
    const time = await chain.blockTime(network, block);
    tx(() => {
      if (find()) return;
      const row = { id: id(), business_id: businessId, network, token_id: token.id, recipient: chain.fromTopic(l.topics[2]), value: BigInt(l.data).toString(), block, block_time: time };
      run(`INSERT INTO transactions(id,business_id,network,tx_hash,log_index,token_id,sender,recipient,value,block,block_hash,block_time,detected_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, businessId, network, hash, logIndex, token.id, chain.fromTopic(l.topics[1]), row.recipient, row.value, block, l.blockHash, time, Date.now());
      const m = match(row);
      if (m.invoice) {
        run("UPDATE transactions SET invoice_id=?, match_method='auto' WHERE id=?", m.invoice.id, row.id);
        event(m.invoice.id, `Transfer detected: ${units(row.value, token.decimals)} ${token.symbol}`);
      } else {
        run('UPDATE transactions SET note=? WHERE id=?', m.note, row.id);
        if (get('SELECT rule_unmatched r FROM businesses WHERE id=?', businessId).r)
          notify(businessId, 'Unmatched transfer', `${units(row.value, token.decimals)} ${token.symbol} needs review`);
      }
      audit(businessId, null, 'transfer.detected', hash);
    });
    t = find();
  } else if (t.status === 'reorged') {
    run("UPDATE transactions SET status='pending', misses=0, block=?, block_hash=?, block_time=? WHERE id=?", block, l.blockHash, await chain.blockTime(network, block), t.id);
  }
  return t;
}
const sameLog = (l, t, token) => chain.isTransfer(l) && Number(l.logIndex) === t.log_index && l.address.toLowerCase() === token.address
  && chain.fromTopic(l.topics[2]) === t.recipient && BigInt(l.data).toString() === t.value;

/** Re-check a transfer against its receipt: execution, contents and finality. */
export async function refresh(t, headBlock) {
  const token = get('SELECT * FROM tokens WHERE id=?', t.token_id);
  const need = get('SELECT confirmations c FROM businesses WHERE id=?', t.business_id).c;
  const r = await chain.receipt(t.network, t.tx_hash);
  headBlock ??= await chain.head(t.network);
  if (!r) {
    // Tolerate a lagging node: only call it a reorg after three consecutive misses.
    const misses = t.misses + 1;
    run('UPDATE transactions SET misses=?, status=?, note=? WHERE id=?', misses, misses >= 3 ? 'reorged' : t.status, misses >= 3 ? 'No longer found on chain' : t.note, t.id);
  } else if (r.status !== '0x1') {
    run("UPDATE transactions SET status='rejected', note='Transaction execution failed' WHERE id=?", t.id);
  } else if (!r.logs.some(l => sameLog(l, t, token))) {
    run("UPDATE transactions SET status='reorged', note='Transfer log changed after a chain reorganisation' WHERE id=?", t.id);
  } else {
    const block = Number(r.blockNumber), conf = Math.max(0, headBlock - block + 1), final = conf >= need;
    run('UPDATE transactions SET misses=0, block=?, block_hash=?, confirmations=?, status=?, confirmed_at=? WHERE id=?',
      block, r.blockHash, conf, final ? 'confirmed' : 'pending', final ? (t.confirmed_at || Date.now()) : null, t.id);
    if (final && t.status !== 'confirmed') audit(t.business_id, null, 'transfer.confirmed', t.tx_hash);
  }
}
/** Derive invoice statuses from the transaction ledger. */
export function reconcile(businessId) {
  const where = businessId ? ' AND business_id=?' : '', p = businessId ? [businessId] : [];
  // The background run skips long-settled invoices. A seller's own action (verify, assign) re-checks all of theirs.
  const recent = businessId ? '' : ` AND (status NOT IN ('paid','expired') OR expires_at > ${Date.now() - GRACE}
    OR EXISTS(SELECT 1 FROM transactions t WHERE t.invoice_id=invoices.id AND t.status!='confirmed'))`;
  const rows = all(`SELECT * FROM invoices WHERE status!='cancelled'${recent}${where}`, ...p);
  for (const i of rows) tx(() => {
    const { confirmed, pending } = sums(i.id), need = BigInt(i.units);
    const status = confirmed > need ? 'overpaid' : confirmed === need ? 'paid' : confirmed > 0n ? 'underpaid'
      : pending > 0n ? 'pending' : Date.now() > i.expires_at ? 'expired' : 'awaiting';
    const rules = get('SELECT * FROM businesses WHERE id=?', i.business_id);
    if (status !== i.status) {
      run('UPDATE invoices SET status=? WHERE id=?', status, i.id);
      event(i.id, `Status: ${i.status} → ${status}`);
      audit(i.business_id, null, 'invoice.status', `${i.ref} ${status}`);
      const who = `${i.ref} (${get('SELECT name FROM customers WHERE id=?', i.customer_id).name})`;
      if (status === 'paid') notify(i.business_id, 'Payment confirmed', who, i.id);
      if (status === 'overpaid') notify(i.business_id, 'Overpayment', who + ' paid more than required', i.id);
      if (status === 'underpaid' && rules.rule_underpaid) notify(i.business_id, 'Underpaid', who, i.id);
      if (status === 'expired') notify(i.business_id, 'Invoice expired', who, i.id);
    }
    if (status === 'awaiting' && !i.reminded && rules.rule_reminder && i.expires_at - Date.now() < 600000) {
      run('UPDATE invoices SET reminded=1 WHERE id=?', i.id);
      notify(i.business_id, 'Expiring soon', i.ref + ' expires within 10 minutes', i.id);
    }
  });
}

async function doScan() {
  const groups = new Map(), errors = [];
  for (const w of all(`SELECT network, token_id, address, business_id, MIN(start_block) start FROM invoices
      WHERE status!='cancelled' AND expires_at > ? GROUP BY network, token_id, address`, Date.now() - GRACE)) {
    const k = w.network + '|' + w.token_id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(w);
  }
  for (const [key, watch] of groups) {
    const [network, tokenId] = key.split('|');
    if (!NETWORKS[network]) continue;
    try {
      const token = get('SELECT * FROM tokens WHERE id=?', tokenId), latest = await chain.head(network);
      const cursor = get('SELECT block FROM cursors WHERE key=?', key)?.block;
      // Re-read the last 20 blocks to cover lagging nodes and short reorgs.
      const first = Math.min(...watch.map(w => w.start)) + 1;
      let from = cursor === undefined ? first : Math.max(cursor - 20, first);
      const owner = new Map(watch.map(w => [w.address, w.business_id]));
      for (let n = 0; n < 50 && from <= latest; n++) {
        const to = Math.min(from + config.logChunk - 1, latest);
        const topics = watch.map(w => chain.topicFor(w.address));
        for (let a = 0; a < topics.length; a += 100) {
          const logs = await chain.rpc(network, 'eth_getLogs', [{ fromBlock: chain.hexNum(from), toBlock: chain.hexNum(to), address: token.address, topics: [chain.TRANSFER, null, topics.slice(a, a + 100)] }]);
          for (const l of logs) {
            if (l.removed || !chain.isTransfer(l) || l.address.toLowerCase() !== token.address) continue;
            const business = owner.get(chain.fromTopic(l.topics[2]));
            if (business) await recordTransfer(network, token, business, l);
          }
        }
        run('INSERT INTO cursors(key,block) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET block=excluded.block', key, to);
        from = to + 1;
      }
    } catch (e) { errors.push(`${network}: ${e.message}`); }
  }
  const heads = {};
  for (const t of all(`SELECT * FROM transactions WHERE status IN ('pending','reorged') OR (status='confirmed' AND confirmed_at > ?)`, Date.now() - 15 * 60000)) {
    if (!NETWORKS[t.network]) continue;
    try { await refresh(t, heads[t.network] ??= await chain.head(t.network)); }
    catch (e) { errors.push(`${t.network}: ${e.message}`); }
  }
  reconcile();
  run('INSERT INTO job_runs(at,ok,text) VALUES(?,?,?)', Date.now(), errors.length ? 0 : 1,
    errors.length ? [...new Set(errors)].join('; ').slice(0, 300) : `Checked ${groups.size} network/token group(s)`);
  run('DELETE FROM job_runs WHERE id <= (SELECT MAX(id) FROM job_runs) - 500');
  if (errors.length) log('warn', 'scan had errors', { errors: errors.slice(0, 5) });
  return { ok: !errors.length };
}
let running = null;
/** Concurrent callers share one scan. */
export function scan() { return running ??= doScan().finally(() => { running = null; }); }

export function presentCheck(r) {
  return { id: r.id, hash: r.tx_hash, network: r.network, networkName: NETWORKS[r.network]?.name, result: r.result, summary: r.summary, at: r.created_at, ...JSON.parse(r.evidence) };
}
export async function inspect(business, userId, hash, network) {
  hash = String(hash || '').trim().toLowerCase();
  if (!isHash(hash)) fail('A transaction hash is 0x followed by 64 characters');
  const nets = network ? [network] : Object.keys(NETWORKS);
  let r = null, net = nets[0], unreachable = 0;
  if (!NETWORKS[net]) fail('Unsupported network');
  for (const n of nets) {
    try { const found = await chain.receipt(n, hash); if (found) { r = found; net = n; break; } }
    catch (e) { if (nets.length === 1) throw e; unreachable++; }
  }
  if (!r && unreachable) fail('Some networks are unreachable, so this hash cannot be checked yet', 503);
  const checks = [], add = (name, ok, detail) => checks.push({ name, ok, detail });
  let result = 'rejected', summary = '', txId = null;
  if (!r) {
    add('Transaction found', false, 'No receipt. It may be unmined, on another network, or fake.');
    summary = 'Not found on ' + nets.map(n => NETWORKS[n].name).join(', ');
  } else {
    const need = get('SELECT confirmations c FROM businesses WHERE id=?', business.id).c;
    const conf = Math.max(0, (await chain.head(net)) - Number(r.blockNumber) + 1), ok = r.status === '0x1';
    add('Network', true, `${NETWORKS[net].name} (chain ${NETWORKS[net].chainId})`);
    add('Execution succeeded', ok, ok ? 'Status success' : 'Transaction reverted');
    const mine = new Set([...all('SELECT address FROM addresses WHERE business_id=?', business.id)].map(a => a.address));
    const toMe = r.logs.filter(l => chain.isTransfer(l) && mine.has(chain.fromTopic(l.topics[2])));
    add('Transfer to your address', toMe.length > 0, toMe.length ? toMe.length + ' transfer(s)' : 'No transfer to any of your addresses');
    const tokens = all('SELECT * FROM tokens WHERE network=? AND enabled=1', net);
    const good = toMe.map(l => ({ l, token: tokens.find(t => t.address === l.address.toLowerCase()) })).filter(x => x.token);
    add('Approved token contract', good.length > 0, good.length ? 'Matches the registry' : toMe.length ? 'WRONG TOKEN: ' + toMe[0].address : 'Nothing to check');
    if (ok && good.length) {
      const found = [];
      for (const g of good) found.push(await recordTransfer(net, g.token, business.id, g.l));
      for (const t of found) await refresh(get('SELECT * FROM transactions WHERE id=?', t.id));
      reconcile(business.id);
      const t = get('SELECT * FROM transactions WHERE id=?', found[0].id), final = conf >= need;
      add('Amount', true, good.map(g => `${units(BigInt(g.l.data), g.token.decimals)} ${g.token.symbol}`).join(', '));
      add('Finality', final, `${conf} of ${need} confirmations`);
      const inv = t.invoice_id && get('SELECT * FROM invoices WHERE id=?', t.invoice_id);
      add('Invoice assignment (single use)', !!inv, inv ? 'Assigned only to ' + inv.ref : t.note);
      txId = t.id;
      result = !final ? 'pending' : !inv ? 'unmatched' : sums(inv.id).confirmed < BigInt(inv.units) ? 'underpaid' : 'verified';
      summary = inv ? `${inv.ref}: ${inv.status}` : 'Valid transfer, not assigned to an invoice';
    } else summary = ok ? 'No approved token payment to you' : 'Failed transaction';
  }
  const vid = id();
  run('INSERT INTO verifications(id,business_id,network,tx_hash,result,summary,evidence,created_at) VALUES(?,?,?,?,?,?,?,?)',
    vid, business.id, net, hash, result, summary, JSON.stringify({ checks, txId, blockHash: r?.blockHash || null }), Date.now());
  audit(business.id, userId, 'verification.check', `${hash} ${result}`);
  return presentCheck(get('SELECT * FROM verifications WHERE id=?', vid));
}

export function eligible(t) {
  return t.invoice_id ? [] : candidates(t).map(i => ({ id: i.id, ref: i.ref, amountKobo: i.amount_kobo, status: i.status }));
}
export function assign(business, userId, txId, invoiceId) {
  tx(() => {
    const t = get('SELECT * FROM transactions WHERE id=? AND business_id=?', txId, business.id) || notFound('Transfer');
    const i = eligible(t).find(x => x.id === invoiceId);
    if (!i || !['pending', 'confirmed'].includes(t.status)) fail('This transfer cannot be assigned to that invoice', 409);
    run("UPDATE transactions SET invoice_id=?, match_method='manual', note='Manually assigned by seller' WHERE id=?", i.id, t.id);
    event(i.id, 'Transfer manually assigned');
    audit(business.id, userId, 'reconcile.manual', `${i.ref} ${t.tx_hash}`);
  });
  reconcile(business.id);
}
