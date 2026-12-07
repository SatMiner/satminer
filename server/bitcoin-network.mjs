// Public Bitcoin mainnet observations only. These are not SatMiner transactions,
// reward receipts, wallet balances, or evidence that a SatMiner contract is live.
const ORIGIN = 'https://mempool.space';
const BLOCKS_PATH = '/api/v1/blocks';
const FEES_PATH = '/api/v1/fees/recommended';
const RECENT_PATH = '/api/mempool/recent';
const HASH = /^[0-9a-fA-F]{64}$/;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RECENT_BYTES = 16 * 1024;
const MAX_SATS = 2_100_000_000_000_000;
const MAX_RETURNED_BLOCKS = 5;
const MAX_RETURNED_TRANSACTIONS = 5;

export class BitcoinNetworkError extends Error {
  constructor(message, code = 'BITCOIN_UNAVAILABLE') {
    super(message);
    this.name = 'BitcoinNetworkError';
    this.code = code;
  }
}

function integer(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new BitcoinNetworkError(`Invalid Bitcoin ${label}`, 'BAD_RESPONSE');
  }
  return value;
}

function hash(value, label) {
  if (typeof value !== 'string' || !HASH.test(value)) {
    throw new BitcoinNetworkError(`Invalid Bitcoin ${label}`, 'BAD_RESPONSE');
  }
  return value.toLowerCase();
}

function parseBlock(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BitcoinNetworkError('Invalid Bitcoin block object', 'BAD_RESPONSE');
  }
  const result = {
    height: integer(value.height, 'block height', 0, 10_000_000),
    id: hash(value.id, 'block hash'),
    timestamp: integer(value.timestamp, 'block timestamp', 0, 0xffff_ffff),
    txCount: integer(value.tx_count, 'block transaction count', 1, 50_000),
  };
  if (value.difficulty !== undefined) {
    if (typeof value.difficulty !== 'number' || !Number.isFinite(value.difficulty) || value.difficulty <= 0) {
      throw new BitcoinNetworkError('Invalid Bitcoin difficulty', 'BAD_RESPONSE');
    }
    result.difficulty = value.difficulty;
  }
  return result;
}

function parseBlocks(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) {
    throw new BitcoinNetworkError('Invalid Bitcoin block list', 'BAD_RESPONSE');
  }
  const blocks = value.map(parseBlock), hashes = new Set();
  for (let index = 0; index < blocks.length; index++) {
    if (hashes.has(blocks[index].id) || (index > 0 && blocks[index].height >= blocks[index - 1].height)) {
      throw new BitcoinNetworkError('Bitcoin blocks are duplicate or out of order', 'BAD_RESPONSE');
    }
    hashes.add(blocks[index].id);
  }
  return blocks.slice(0, MAX_RETURNED_BLOCKS);
}

function parseFees(value) {
  const result = {};
  for (const field of ['fastestFee', 'halfHourFee', 'hourFee']) {
    const rate = value?.[field];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1_000_000) {
      throw new BitcoinNetworkError(`Invalid Bitcoin fee ${field}`, 'BAD_RESPONSE');
    }
    result[field] = rate;
  }
  return result;
}

function parseTransactions(value, block) {
  if (!Array.isArray(value) || value.length !== block.txCount || value.length > 50_000) {
    throw new BitcoinNetworkError('Invalid Bitcoin transaction list length', 'BAD_RESPONSE');
  }
  const ids = value.map((id) => hash(id, 'transaction id'));
  if (new Set(ids).size !== ids.length) throw new BitcoinNetworkError('Duplicate Bitcoin transaction id', 'BAD_RESPONSE');
  return ids.slice(0, MAX_RETURNED_TRANSACTIONS).map((id) => ({ id, blockHeight: block.height }));
}

function parseRecentTransactions(value) {
  if (!Array.isArray(value) || value.length > 10) {
    throw new BitcoinNetworkError('Invalid recent Bitcoin transaction list', 'BAD_RESPONSE');
  }
  const transactions = value.map((tx) => ({
    txid: hash(tx?.txid, 'transaction ID'),
    feeSats: integer(tx?.fee, 'fee in sats', 0, MAX_SATS),
    vsize: integer(tx?.vsize, 'transaction virtual size', 1, 1_000_000),
    valueSats: integer(tx?.value, 'output value in sats', 0, MAX_SATS),
  }));
  if (new Set(transactions.map(({ txid }) => txid)).size !== transactions.length) {
    throw new BitcoinNetworkError('Duplicate Bitcoin transaction ID', 'BAD_RESPONSE');
  }
  return transactions;
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

async function boundedJson(response, signal, maxBytes) {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength !== null && contentLength !== undefined && Number(contentLength) > maxBytes) {
    throw new BitcoinNetworkError('Bitcoin response exceeds size limit', 'BAD_RESPONSE');
  }
  let text = '';
  if (response.body?.getReader) {
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let bytes = 0;
    try {
      while (true) {
        if (signal.aborted) throw new BitcoinNetworkError('Bitcoin request timed out', 'TIMEOUT');
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new BitcoinNetworkError('Bitcoin response exceeds size limit', 'BAD_RESPONSE');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  } else if (typeof response.text === 'function') {
    text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new BitcoinNetworkError('Bitcoin response exceeds size limit', 'BAD_RESPONSE');
    }
  } else {
    throw new BitcoinNetworkError('Bitcoin response body is unavailable', 'BAD_RESPONSE');
  }
  try { return JSON.parse(text); }
  catch { throw new BitcoinNetworkError('Bitcoin response is not JSON', 'BAD_RESPONSE'); }
}

function createCachedReader(read, { fetchImpl = globalThis.fetch, now = Date.now, ttlMs, timeoutMs = 6_000 }) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('fetchImpl and now must be functions');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 300_000) throw new RangeError('ttlMs must be between 0 and 300000');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000) throw new RangeError('timeoutMs must be between 1 and 30000');
  let cached = null, cachedAt = 0, expiresAt = 0, inflight = null;
  const time = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) throw new TypeError('now() must return an epoch millisecond integer');
    return value;
  };

  async function refresh() {
    const controller = new AbortController();
    let timer;
    const request = async (path) => {
      if (![BLOCKS_PATH, FEES_PATH, RECENT_PATH].includes(path) && !/^\/api\/block\/[0-9a-f]{64}\/txids$/.test(path)) {
        throw new BitcoinNetworkError('Bitcoin endpoint is not allowed', 'ENDPOINT_NOT_ALLOWED');
      }
      if (controller.signal.aborted) throw new BitcoinNetworkError('Bitcoin request timed out', 'TIMEOUT');
      const response = await fetchImpl(ORIGIN + path, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { Accept: 'application/json' }, signal: controller.signal,
      });
      if (!response || response.ok !== true || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
        throw new BitcoinNetworkError('Bitcoin upstream request failed', 'UPSTREAM_STATUS');
      }
      return boundedJson(response, controller.signal, path === RECENT_PATH ? MAX_RECENT_BYTES : MAX_RESPONSE_BYTES);
    };
    const task = read(request).then((data) => {
      return freeze({ available: true, source: 'mempool.space', network: 'bitcoin-mainnet',
        observedAt: new Date(time()).toISOString(), ...data });
    });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new BitcoinNetworkError('Bitcoin request timed out', 'TIMEOUT'));
      }, timeoutMs);
    });
    try { return await Promise.race([task, deadline]); }
    catch (error) {
      controller.abort();
      if (error instanceof BitcoinNetworkError) throw error;
      throw new BitcoinNetworkError('Bitcoin network data is unavailable', 'BITCOIN_UNAVAILABLE');
    } finally { clearTimeout(timer); }
  }

  return async function readSnapshot() {
    const current = time();
    if (cached && current >= cachedAt && current < expiresAt) return cached;
    if (inflight) return inflight;
    const pending = refresh().then((result) => {
      const observed = time();
      cached = result; cachedAt = observed; expiresAt = observed + ttlMs;
      return result;
    });
    inflight = pending;
    try { return await pending; }
    finally { if (inflight === pending) inflight = null; }
  };
}

/** Deduplicates and bounds confirmed block lookups separately from the mempool feed. */
export function createBitcoinReader(options = {}) {
  return createCachedReader(async (request) => {
    const [rawBlocks, rawFees] = await Promise.all([request(BLOCKS_PATH), request(FEES_PATH)]);
    const blocks = parseBlocks(rawBlocks), fees = parseFees(rawFees), latestBlock = blocks[0];
    const transactions = parseTransactions(await request(`/api/block/${latestBlock.id}/txids`), latestBlock);
    return { latestBlock, blocks, transactions, fees };
  }, { ttlMs: 15_000, ...options });
}

export function createBitcoinTransactionReader(options = {}) {
  return createCachedReader(async (request) => ({
    transactions: parseRecentTransactions(await request(RECENT_PATH)),
  }), { ttlMs: 4_500, timeoutMs: 4_000, ...options });
}
