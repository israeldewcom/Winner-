import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = resolve(root, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}
const e = process.env;
const production = e.NODE_ENV === 'production';
const list = (v, d) => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : d);
const mainnet = e.ENABLE_MAINNET === 'true';

const appKey = e.APP_KEY || (production ? '' : 'dev-only-key-do-not-use-in-production-000');
if (appKey.length < 32) throw new Error('APP_KEY must be at least 32 characters. Generate: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
const appUrl = (e.APP_URL || 'http://localhost:4000').replace(/\/$/, '');
if (production && !appUrl.startsWith('https://')) throw new Error('APP_URL must be https in production');

const net = (name, chainId, explorer, envKey, rpcs, testnet) => ({ name, chainId, explorer, testnet, rpcs: list(e[envKey], rpcs) });
export const NETWORKS = {
  'base-sepolia': net('Base Sepolia', 84532, 'https://sepolia.basescan.org', 'RPC_BASE_SEPOLIA', ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'], true),
  'eth-sepolia': net('Ethereum Sepolia', 11155111, 'https://sepolia.etherscan.io', 'RPC_ETH_SEPOLIA', ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org'], true),
  ...(mainnet ? {
    base: net('Base', 8453, 'https://basescan.org', 'RPC_BASE', ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'], false),
    ethereum: net('Ethereum', 1, 'https://etherscan.io', 'RPC_ETHEREUM', ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'], false),
  } : {}),
};
// USDC contracts as published by Circle. Verify again before real-money use.
export const SEED_TOKENS = [
  ['base-sepolia', 'USDC', '0x036CbD53842c5426634e7929541eC2318f3dCF7e', 6],
  ['eth-sepolia', 'USDC', '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', 6],
  ...(mainnet ? [
    ['base', 'USDC', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6],
    ['ethereum', 'USDC', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6],
  ] : []),
];

const dbPath = e.DB_PATH || resolve(root, 'data/nairapay.db');
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

export const config = {
  root, production, mainnet, appKey, appUrl, dbPath,
  port: Number(e.PORT || 4000),
  host: e.HOST || '0.0.0.0',
  staticDir: resolve(root, e.STATIC_DIR || '../nairapay-frontend'),
  trustProxy: e.TRUST_PROXY === 'true',
  allowedOrigins: [new URL(appUrl).origin, ...list(e.EXTRA_ORIGINS, [])],
  scanMs: Number(e.SCAN_INTERVAL_MS || 20000),
  logChunk: Number(e.LOG_CHUNK || 2000),
  rateUrl: e.RATE_API_URL || 'https://api.coingecko.com/api/v3/simple/price',
  rateKey: e.COINGECKO_API_KEY || '',
  resendKey: e.RESEND_API_KEY || '',
  mailFrom: e.MAIL_FROM || '',
  mailUrl: e.MAIL_API_URL || 'https://api.resend.com/emails',
  anthropicKey: e.ANTHROPIC_API_KEY || '',
  anthropicModel: e.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  blockchainWebhookSecret: e.BLOCKCHAIN_WEBHOOK_SECRET || '',
};
config.requireEmailVerification = e.REQUIRE_EMAIL_VERIFICATION ? e.REQUIRE_EMAIL_VERIFICATION === 'true' : Boolean(config.resendKey);
