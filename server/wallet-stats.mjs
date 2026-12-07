import { createHash } from 'node:crypto';
import { SPL_TOKEN_PROGRAM_ID, WBTC_DECIMALS, WBTC_MINT, assertPublicKey } from '../lib/wbtc.mjs';

const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const U64_MAX = 18_446_744_073_709_551_615n;
const MAX_BYTES = 262_144;
const MAX_CACHE_ENTRIES = 128;
const FINALIZED = Object.freeze({ commitment: 'finalized' });

export class WalletStatsError extends Error {
  constructor(code) {
    super({
      invalid_address: 'Unsupported wallet address',
      unavailable: 'Solana wallet balances are unavailable',
      busy: 'Solana wallet balance service is busy',
    }[code]);
    this.code = code;
  }
}

function walletKey(address) {
  try {
    assertPublicKey(address);
  } catch {
    throw new WalletStatsError('invalid_address');
  }
  const digest = createHash('sha256').update(address).digest('hex');
  if (digest === EXCLUDED_ACCOUNT_DIGEST) throw new WalletStatsError('invalid_address');
  return digest;
}

function atomicAmount(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value)) throw new Error('Invalid amount');
  const parsed = BigInt(value);
  if (parsed > U64_MAX) throw new Error('Amount outside u64');
  return parsed;
}

async function readJson(response) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')
    || Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) {
    throw new Error('Invalid RPC response');
  }
  const stream = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('RPC response too large');
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    void stream.cancel().catch(() => {});
    stream.releaseLock();
  }
  // Native SOL arrives as a JSON number. On runtimes with source-aware JSON
  // parsing, retain its full u64 precision. Older runtimes fail closed.
  return JSON.parse(body, (key, value, context) => {
    if (key === 'value' && typeof value === 'number' && !Number.isSafeInteger(value)) {
      return typeof context?.source === 'string' ? atomicAmount(context.source) : null;
    }
    return value;
  });
}

function sumTokenAccounts(value, address, mint, decimals) {
  if (!Array.isArray(value)) throw new Error('Invalid token account list');
  const accountKeys = new Set();
  let total = 0n;
  for (const { pubkey, account } of value) {
    assertPublicKey(pubkey, 'token account address');
    const { data } = account;
    const info = data?.parsed?.info;
    if (accountKeys.has(pubkey) || account.owner !== SPL_TOKEN_PROGRAM_ID || account.executable !== false
      || data?.program !== 'spl-token' || data.parsed?.type !== 'account'
      || info?.owner !== address || info?.mint !== mint || info?.isNative !== false
      || !['initialized', 'frozen'].includes(info.state) || info.tokenAmount?.decimals !== decimals) {
      throw new Error('Unexpected token account');
    }
    accountKeys.add(pubkey);
    total += atomicAmount(info.tokenAmount.amount);
    if (total > U64_MAX) throw new Error('Token balance outside u64');
  }
  return total.toString();
}

/** Read finalized SOL and exact SPL token balances. Frozen tokens are included. */
export function createWalletStatsReader({
  rpcUrl = process.env.SATMINER_WALLET_RPC_URL || MAINNET_RPC,
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs = 4_000,
  cacheMs = 7_000,
  maxConcurrent = 8,
} = {}) {
  const endpoint = new URL(rpcUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) throw new TypeError('Invalid wallet RPC URL');
  if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('Invalid reader functions');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8_000
    || !Number.isSafeInteger(cacheMs) || cacheMs < 0 || cacheMs > 60_000
    || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32) {
    throw new RangeError('Invalid wallet stats limits');
  }
  const cache = new Map();
  const inflight = new Map();

  async function rpc(method, params, id, signal) {
    const response = await fetchImpl(endpoint.href, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      redirect: 'error',
      signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const reply = await readJson(response);
    const { result } = reply;
    if (reply.jsonrpc !== '2.0' || reply.id !== id || reply.error || !result || !Object.hasOwn(result, 'value')
      || !Number.isSafeInteger(result.context?.slot) || result.context.slot < 0) throw new Error('Invalid RPC result');
    return { value: result.value, slot: result.context.slot };
  }

  async function observe(address, digest, startedAt) {
    const controller = new AbortController();
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new WalletStatsError('unavailable'));
      }, timeoutMs);
    });
    const request = async () => {
      const config = { ...FINALIZED, encoding: 'jsonParsed' };
      const [sol, usdc, wbtc] = await Promise.all([
        rpc('getBalance', [address, FINALIZED], 1, controller.signal),
        rpc('getTokenAccountsByOwner', [address, { mint: USDC_MINT }, config], 2, controller.signal),
        rpc('getTokenAccountsByOwner', [address, { mint: WBTC_MINT }, config], 3, controller.signal),
      ]);
      if (!(typeof sol.value === 'bigint' || (Number.isSafeInteger(sol.value) && sol.value >= 0))) {
        throw new Error('Invalid SOL balance');
      }
      const balances = Object.freeze({
        SOL: atomicAmount(String(sol.value)).toString(),
        USDC: sumTokenAccounts(usdc.value, address, USDC_MINT, 6),
        WBTC: sumTokenAccounts(wbtc.value, address, WBTC_MINT, WBTC_DECIMALS),
      });
      const observed = now();
      if (controller.signal.aborted || !Number.isSafeInteger(observed) || observed < startedAt) {
        throw new Error('Invalid observation time');
      }
      const stats = Object.freeze({
        balances,
        slots: Object.freeze({ SOL: sol.slot, USDC: usdc.slot, WBTC: wbtc.slot }),
        observedAt: new Date(observed).toISOString(),
      });
      if (cacheMs) {
        if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
        cache.set(digest, { stats, observed });
      }
      return stats;
    };
    try {
      return await Promise.race([request(), deadline]);
    } catch {
      throw new WalletStatsError('unavailable');
    } finally {
      clearTimeout(timeout);
      controller.abort();
      inflight.delete(digest);
    }
  }

  return async function readWalletStats(address, { refresh = false } = {}) {
    const digest = walletKey(address);
    const startedAt = now();
    if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new WalletStatsError('unavailable');
    const cached = cache.get(digest);
    if (!refresh && cached && startedAt >= cached.observed && startedAt - cached.observed < cacheMs) return cached.stats;
    cache.delete(digest);
    const pending = inflight.get(digest);
    if (pending) return pending;
    if (inflight.size >= maxConcurrent) throw new WalletStatsError('busy');
    const observation = observe(address, digest, startedAt);
    inflight.set(digest, observation);
    return observation;
  };
}
