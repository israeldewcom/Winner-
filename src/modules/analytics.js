import { all, get } from '../db.js';
import { units } from '../lib/util.js';

const lagosDay = t => new Date(t + 36e5).toISOString().slice(0, 10); // Nigeria is UTC+1 all year
export const startOfToday = () => Date.parse(lagosDay(Date.now()) + 'T00:00:00+01:00');

export function verifiedSince(business, since) {
  const by = {}; let count = 0;
  for (const r of all(`SELECT t.value, k.symbol, k.decimals FROM transactions t JOIN tokens k ON k.id=t.token_id
      WHERE t.business_id=? AND t.status='confirmed' AND t.invoice_id IS NOT NULL AND t.block_time>=?`, business.id, since)) {
    count++;
    const s = by[r.symbol] ??= { v: 0n, d: r.decimals };
    // Normalise to the first decimals seen for this symbol.
    s.v += BigInt(r.value) * 10n ** BigInt(Math.max(s.d - r.decimals, 0)) / 10n ** BigInt(Math.max(r.decimals - s.d, 0));
  }
  return { count, totals: Object.fromEntries(Object.entries(by).map(([k, s]) => [k, units(s.v, s.d)])) };
}
export function overview(business) {
  const b = business.id;
  const byStatus = {};
  for (const r of all('SELECT status, COUNT(*) n, SUM(amount_kobo) k FROM invoices WHERE business_id=? GROUP BY status', b)) byStatus[r.status] = { count: r.n, kobo: r.k };
  const pick = (keys, f) => keys.reduce((a, s) => a + (byStatus[s]?.[f] || 0), 0);
  const active = Object.keys(byStatus).filter(s => s !== 'cancelled');
  const count = pick(active, 'count'), paidCount = pick(['paid', 'overpaid'], 'count');
  const days = [...Array(7)].map((_, i) => lagosDay(Date.now() - (6 - i) * 864e5));
  const since = Date.parse(days[0] + 'T00:00:00+01:00');
  const invoiced = Object.fromEntries(days.map(d => [d, 0])), paid = { ...invoiced };
  for (const r of all("SELECT created_at, amount_kobo, status FROM invoices WHERE business_id=? AND created_at>=? AND status!='cancelled'", b, since)) {
    const d = lagosDay(r.created_at);
    invoiced[d] += r.amount_kobo;
    if (r.status === 'paid' || r.status === 'overpaid') paid[d] += r.amount_kobo;
  }
  return {
    totalKobo: pick(active, 'kobo'), paidKobo: pick(['paid', 'overpaid'], 'kobo'), outstandingKobo: pick(['awaiting', 'pending', 'underpaid'], 'kobo'),
    byStatus, successRate: count ? Math.round(paidCount / count * 100) : 0,
    underpaidRate: count ? Math.round(pick(['underpaid'], 'count') / count * 100) : 0,
    avgConfirmSeconds: Math.round((get('SELECT AVG(confirmed_at-block_time) a FROM transactions WHERE business_id=? AND confirmed_at IS NOT NULL', b).a || 0) / 1000),
    series: days.map(d => ({ day: d, invoicedKobo: invoiced[d], paidKobo: paid[d] })),
    transfers: all('SELECT status, COUNT(*) n FROM transactions WHERE business_id=? GROUP BY status', b),
    unmatched: get('SELECT COUNT(*) n FROM transactions WHERE business_id=? AND invoice_id IS NULL', b).n,
    checks: all('SELECT result, COUNT(*) n FROM verifications WHERE business_id=? GROUP BY result', b),
    topCustomers: all(`SELECT c.name, SUM(i.amount_kobo) kobo FROM invoices i JOIN customers c ON c.id=i.customer_id
      WHERE i.business_id=? AND i.status IN ('paid','overpaid') GROUP BY c.id ORDER BY kobo DESC LIMIT 10`, b),
    today: verifiedSince(business, startOfToday()),
  };
}
