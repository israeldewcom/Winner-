import { all, get, run } from '../db.js';
import { config, NETWORKS } from '../config.js';
import { ngn, units, fetchJson, log, AppError } from '../lib/util.js';
import * as inv from './invoices.js';
import { scan, inspect } from './verification.js';
import { getRate } from './rates.js';
import { verifiedSince, startOfToday } from './analytics.js';

const line = i => `${i.ref} · ${i.customer} · ${ngn(i.amountKobo)} · ${i.expected} ${i.symbol} · ${i.status}`;
const like = s => '%' + String(s).trim().slice(0, 80) + '%';
function findByPerson(business, who, open) {
  if (/^inv-\d+$/i.test(who)) { try { return inv.findInvoice(business, who); } catch { return null; } }
  const rows = all(`SELECT i.id, i.status FROM invoices i JOIN customers c ON c.id=i.customer_id
    WHERE i.business_id=? AND c.name LIKE ? AND i.status!='cancelled' ORDER BY i.created_at DESC`, business.id, like(who));
  const row = rows.find(r => ['awaiting', 'pending', 'underpaid'].includes(r.status)) || (open ? null : rows[0]);
  return row ? inv.findInvoice(business, row.id) : null;
}

// The only operations the assistant can perform. Replies are produced here from backend data, never by the model.
export const TOOLS = {
  create_invoice: { description: 'Create an invoice in naira for a customer', props: { name: 'string', amount: 'string', symbol: 'string', description: 'string' }, required: ['name', 'amount'],
    async run({ business, user }, a) {
      const symbol = a.symbol?.toUpperCase();
      const token = symbol ? get('SELECT id FROM tokens WHERE symbol=? AND enabled=1 ORDER BY rowid', symbol) : null;
      if (symbol && !token) return symbol + ' has no approved contract yet.';
      const i = await inv.createInvoice(business, user.id, { name: a.name, amount: String(a.amount), tokenId: token?.id, description: a.description });
      return 'Invoice created. Your payment request is ready.\n\n' + inv.paymentText(business, i);
    } },
  get_invoice: { description: 'Show one invoice by reference', props: { ref: 'string' }, required: ['ref'],
    run: ({ business }, a) => line(inv.findInvoice(business, a.ref)) },
  list_invoices: { description: 'List outstanding (unpaid) invoices', props: {}, required: [],
    run({ business }) { const r = inv.listInvoices(business, { status: 'awaiting,pending,underpaid', size: 20 }); return r.total ? r.items.map(line).join('\n') + (r.total > 20 ? `\n…and ${r.total - 20} more` : '') : 'No outstanding invoices.'; } },
  get_exchange_quote: { description: 'Current NGN rate for USDC or USDT', props: { symbol: 'string' }, required: [],
    async run({ business }, a) { const s = String(a.symbol || 'USDC').toUpperCase(); const r = await getRate(business, s); return `1 ${s} = ${ngn(r.kobo)} (${r.source})`; } },
  create_payment_request: { description: 'Show the payment instructions for an invoice', props: { customer_or_ref: 'string' }, required: ['customer_or_ref'],
    run({ business }, a) { const i = findByPerson(business, a.customer_or_ref, true); return i ? inv.paymentText(business, i) : 'No open invoice found.'; } },
  check_payment_status: { description: 'Check whether a customer or invoice has been paid', props: { customer_or_ref: 'string' }, required: ['customer_or_ref'],
    async run({ business }, a) {
      const scanned = await scan();
      const i = findByPerson(business, a.customer_or_ref, false);
      if (!i) return 'No invoice found for ' + a.customer_or_ref + '.';
      const head = ['paid', 'overpaid'].includes(i.status) ? 'Yes. Verified on-chain.' : i.status === 'pending' ? 'A transfer was detected but is not final yet.'
        : i.status === 'underpaid' ? 'Only partly.' : 'No matching confirmed transfer has been detected.';
      return `${head}\n${line(i)}\nConfirmed: ${i.received} ${i.symbol}` + (scanned.ok ? '' : '\n⚠ A blockchain provider had errors, so this may be out of date.');
    } },
  verify_transaction: { description: 'Verify a transaction hash on-chain', props: { hash: 'string' }, required: ['hash'],
    async run({ business, user }, a) { const r = await inspect(business, user.id, a.hash); return `Result: ${r.result.toUpperCase()}. ${r.summary}\n` + r.checks.map(c => `${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n'); } },
  list_transactions: { description: 'List recent blockchain transfers received', props: {}, required: [],
    run: ({ business }) => all(`SELECT t.tx_hash, t.status, t.value, k.symbol, k.decimals FROM transactions t JOIN tokens k ON k.id=t.token_id WHERE t.business_id=? ORDER BY t.block_time DESC LIMIT 10`, business.id)
      .map(t => `${t.tx_hash.slice(0, 10)}… · ${units(t.value, t.decimals)} ${t.symbol} · ${t.status}`).join('\n') || 'No transfers yet.' },
  get_customer: { description: 'Find a customer', props: { name: 'string' }, required: ['name'],
    run: ({ business }, a) => all(`SELECT c.name, c.contact, COUNT(i.id) n FROM customers c LEFT JOIN invoices i ON i.customer_id=c.id WHERE c.business_id=? AND c.name LIKE ? GROUP BY c.id LIMIT 10`, business.id, like(a.name))
      .map(c => `${c.name} ${c.contact} · ${c.n} invoice(s)`).join('\n') || 'No customer matches.' },
  get_payment_summary: { description: "Summary of today's verified payments", props: {}, required: [],
    run({ business }) { const s = verifiedSince(business, startOfToday()); return s.count ? `Today: ${s.count} verified transfer(s): ` + Object.entries(s.totals).map(([k, v]) => `${v} ${k}`).join(', ') : 'Today: no verified payments yet.'; } },
  resend_invoice: { description: 'Email the payment request to the customer again', props: { customer_or_ref: 'string' }, required: ['customer_or_ref'],
    run({ business, user }, a) {
      const i = findByPerson(business, a.customer_or_ref, true);
      if (!i) return 'No open invoice found.';
      const r = inv.sendInvoice(business, user.id, i.id);
      return (r.emailed ? 'Queued for email to ' + i.contact : 'Not emailed (no customer email or email service). Copy and send this:') + '\n\n' + r.text;
    } },
  cancel_invoice: { description: 'Request cancellation of an invoice (the user must confirm)', props: { ref: 'string' }, required: ['ref'],
    run({ business }, a) {
      const i = inv.findInvoice(business, a.ref);
      run('INSERT OR REPLACE INTO pending_actions(business_id,invoice_id,ref,expires_at) VALUES(?,?,?,?)', business.id, i.id, i.ref, Date.now() + 5 * 60000);
      return `Cancel ${line(i)}?\nReply "yes" to confirm.`;
    } },
};

const HELP = 'I can do these:\n• Invoice Musa ₦50,000\n• Has Musa paid?\n• Show unpaid invoices\n• Verify transaction 0x…\n• Cancel invoice INV-001\n• Show today\'s payments\n• Find customer Musa\n• Resend Musa\'s invoice\n• USDC rate';

/** Deterministic intent parser, used when no LLM key is set or the LLM is unavailable. */
export function parse(q) {
  let m;
  if ((m = q.match(/0x[0-9a-fA-F]{64}/))) return ['verify_transaction', { hash: m[0] }];
  if ((m = q.match(/^cancel\s+(?:invoice\s+)?(inv-\d+)/i))) return ['cancel_invoice', { ref: m[1] }];
  if ((m = q.match(/^resend\s+(inv-\d+)/i)) || (m = q.match(/^resend\s+(.+?)(?:'s|’s)?\s+invoice/i))) return ['resend_invoice', { customer_or_ref: m[1] }];
  if ((m = q.match(/^(?:create\s+)?(?:an?\s+)?invoice\s+(?:for\s+)?(.+?)\s+(?:for\s+)?((?:₦|ngn\s*)?\d[\d,.]*[km]?)(?:\s+(usdt|usdc))?(?:\s+for\s+(.+))?$/i)))
    return ['create_invoice', { name: m[1], amount: m[2], symbol: m[3], description: m[4] }];
  if ((m = q.match(/^(?:has|did)\s+(.+?)\s+(?:paid|pay)\??$/i))) return ['check_payment_status', { customer_or_ref: m[1] }];
  if (/unpaid|outstanding|pending invoices/i.test(q)) return ['list_invoices', {}];
  if (/today|how much/i.test(q)) return ['get_payment_summary', {}];
  if ((m = q.match(/^(?:find|search)\s+(?:customer\s+)?(.+)/i))) return ['get_customer', { name: m[1] }];
  if (/\b(rate|quote)\b/i.test(q)) return ['get_exchange_quote', { symbol: /usdt/i.test(q) ? 'USDT' : 'USDC' }];
  if ((m = q.match(/inv-\d+/i))) return ['get_invoice', { ref: m[0] }];
  if (/transactions|transfers/i.test(q)) return ['list_transactions', {}];
  return null;
}
async function llmParse(q) {
  const tools = Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description,
    input_schema: { type: 'object', properties: Object.fromEntries(Object.entries(t.props).map(([k, type]) => [k, { type }])), required: t.required } }));
  const r = await fetchJson('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.anthropicModel, max_tokens: 500, tools,
      system: `You route a Nigerian seller's request to at most one tool. Networks: ${Object.values(NETWORKS).map(n => n.name).join(', ')}. Never invent amounts, names or hashes. If no tool fits or details are missing, call no tool.`,
      messages: [{ role: 'user', content: q }] }) }, 15000);
  const use = r.content?.find(c => c.type === 'tool_use');
  return use && Object.hasOwn(TOOLS, use.name) ? [use.name, use.input] : null;
}
export async function handle(ctx, q) {
  const b = ctx.business.id;
  const save = (role, text) => run('INSERT INTO messages(business_id,role,text,at) VALUES(?,?,?,?)', b, role, text, Date.now());
  save('user', q);
  let reply;
  try {
    const pending = get('SELECT * FROM pending_actions WHERE business_id=? AND expires_at>?', b, Date.now());
    run('DELETE FROM pending_actions WHERE business_id=?', b);
    if (pending && /^(yes|confirm|y)$/i.test(q)) reply = inv.cancelInvoice(ctx.business, ctx.user.id, pending.invoice_id).ref + ' is cancelled.';
    else if (pending && /^(no|abort|n)$/i.test(q)) reply = 'Cancellation aborted. Nothing changed.';
    else {
      let call = null;
      if (config.anthropicKey) { try { call = await llmParse(q); } catch (e) { log('warn', 'llm unavailable', { error: e.message }); } }
      call ??= parse(q);
      if (!call) reply = HELP;
      else {
        const [name, args] = call;
        const tool = TOOLS[name];
        if (tool.required.some(k => !args?.[k])) reply = HELP;
        else {
          run('INSERT INTO ai_actions(business_id,tool,input,at) VALUES(?,?,?,?)', b, name, q.slice(0, 300), Date.now());
          reply = await tool.run(ctx, args);
        }
      }
    }
  } catch (e) {
    if (!(e instanceof AppError)) log('error', 'assistant', { error: e.stack });
    reply = 'Could not complete that: ' + (e instanceof AppError ? e.message : 'internal error');
  }
  save('assistant', reply);
  return reply;
}
