import { NETWORKS } from '../config.js';
import { fetchJson, fail } from '../lib/util.js';

export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const verified = new Set();
export const health = {};

async function call(url, method, params) {
  const j = await fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
/** Tries each configured RPC in turn and refuses any that reports the wrong chain ID. */
export async function rpc(network, method, params = []) {
  const net = NETWORKS[network];
  if (!net) fail('Unsupported network');
  let last;
  for (const url of net.rpcs) {
    try {
      if (!verified.has(url)) {
        if (Number(await call(url, 'eth_chainId', [])) !== net.chainId) throw new Error('wrong chain ID');
        verified.add(url);
      }
      const r = await call(url, method, params);
      health[network] = { ok: true, at: Date.now() };
      return r;
    } catch (e) { last = e; }
  }
  health[network] = { ok: false, at: Date.now(), error: last.message };
  fail(`${net.name} is unreachable right now. Please retry shortly.`, 503, 'provider_unavailable');
}
export const hexNum = n => '0x' + n.toString(16);
export const head = async network => Number(await rpc(network, 'eth_blockNumber'));
export const receipt = (network, hash) => rpc(network, 'eth_getTransactionReceipt', [hash]);
export async function blockTime(network, n) {
  const b = await rpc(network, 'eth_getBlockByNumber', [hexNum(n), false]);
  if (!b) fail('Block not available yet', 503);
  return Number(b.timestamp) * 1000;
}
export const topicFor = address => '0x' + '0'.repeat(24) + address.slice(2).toLowerCase();
export const fromTopic = t => '0x' + t.slice(26).toLowerCase();
export const isTransfer = l => l.topics?.[0] === TRANSFER && l.topics.length === 3 && /^0x[0-9a-fA-F]{1,64}$/.test(l.data);
export async function tokenDecimals(network, address) {
  const r = await rpc(network, 'eth_call', [{ to: address, data: '0x313ce567' }, 'latest']);
  if (!r || r === '0x') fail('No token contract at that address on this network');
  const d = Number(r);
  if (!Number.isInteger(d) || d > 36) fail('Unsupported token decimals');
  return d;
}
