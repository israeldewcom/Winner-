import { config } from '../config.js';
import { fetchJson, fail } from '../lib/util.js';

const cache = new Map();
export async function getRate(business, symbol) {
  if (business.manual_rate_kobo) return { kobo: business.manual_rate_kobo, source: 'Manual rate set by seller', at: Date.now() };
  const coin = { USDC: 'usd-coin', USDT: 'tether' }[symbol];
  if (!coin) fail('No rate source for ' + symbol);
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < 60000) return hit;
  let value;
  try {
    const u = new URL(config.rateUrl);
    u.searchParams.set('ids', coin); u.searchParams.set('vs_currencies', 'ngn');
    const j = await fetchJson(u, config.rateKey ? { headers: { 'x-cg-demo-api-key': config.rateKey } } : {});
    value = j?.[coin]?.ngn;
  } catch { value = null; }
  if (!(value > 0)) fail('Live exchange rate is unavailable. Set a manual rate in Settings.', 503, 'rate_unavailable');
  const quote = { kobo: Math.round(value * 100), source: 'CoinGecko', at: Date.now() };
  cache.set(symbol, quote);
  return quote;
}
