import { createHash } from 'node:crypto';
import { U64_MAX } from '../lib/amounts.mjs';
import { SPL_TOKEN_PROGRAM_ID, WBTC_MINT, assertPublicKey } from '../lib/wbtc.mjs';

const BUILD_URL = 'https://api.jup.ag/swap/v2/build';
const INPUT_MINTS = Object.freeze({
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
});
const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const JUPITER_EVENT_AUTHORITY = 'D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const COMPUTE_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const MAX_RESPONSE_BYTES = 262_144;
const ROUTE_V2 = 'bb64facc31c4af14';
const SHARED_ACCOUNTS_ROUTE_V2 = 'd19853937cfed8e9';

export class FundingRouteError extends Error {
  constructor(code) {
    super({
      invalid_request: 'Invalid funding route request.',
      busy: 'Funding quotes are busy. Try again shortly.',
      unavailable: 'A verified funding route is unavailable. Refresh the quote.',
    }[code]);
    this.name = 'FundingRouteError';
    this.code = code;
  }
}

function requireValid(condition) {
  if (!condition) throw new Error('Unexpected funding route');
}

function publicKey(value) {
  assertPublicKey(value);
  requireValid(createHash('sha256').update(value).digest('hex') !== EXCLUDED_ACCOUNT_DIGEST);
  return value;
}

function atomicAmount(value) {
  requireValid(typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value));
  const amount = BigInt(value);
  requireValid(amount <= U64_MAX);
  return amount;
}

async function readJson(response, signal) {
  requireValid(response.ok && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
    && !(Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) && response.body);
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireValid(size <= MAX_RESPONSE_BYTES);
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}

function normalizeInstruction(value, taker) {
  requireValid(Array.isArray(value?.accounts) && value.accounts.length <= 128 && typeof value.data === 'string'
    && value.data.length > 0 && value.data.length <= 1_644);
  const programId = publicKey(value.programId);
  const data = Buffer.from(value.data, 'base64');
  requireValid(data.toString('base64') === value.data);
  const accounts = value.accounts.map(({ pubkey, isSigner, isWritable }) => {
    requireValid(typeof isSigner === 'boolean' && typeof isWritable === 'boolean'
      && (!isSigner || pubkey === taker));
    return Object.freeze({ pubkey: publicKey(pubkey), isSigner, isWritable });
  });
  return { programId, data, accounts };
}

function matchAccounts(accounts, expected, { includeRemaining = false } = {}) {
  requireValid(includeRemaining ? accounts.length >= expected.length : accounts.length === expected.length);
  for (const [index, [pubkey, isWritable = false, isSigner = false]] of expected.entries()) {
    const actual = accounts[index];
    requireValid(actual.pubkey === pubkey && actual.isWritable === isWritable && actual.isSigner === isSigner);
  }
}

function validateSwap({ programId, data, accounts }, binding, amountOut) {
  requireValid(programId === JUPITER_PROGRAM);
  const discriminator = data.subarray(0, 8).toString('hex');
  requireValid(discriminator === ROUTE_V2 || discriminator === SHARED_ACCOUNTS_ROUTE_V2);
  const shared = discriminator === SHARED_ACCOUNTS_ROUTE_V2;
  const argsOffset = shared ? 9 : 8;
  requireValid(data.length > argsOffset + 26 && data.readBigUInt64LE(argsOffset) === binding.amount
    && data.readBigUInt64LE(argsOffset + 8) === amountOut
    && data.readUInt16LE(argsOffset + 16) === binding.slippageBps
    && data.readUInt16LE(argsOffset + 18) === 0 && data.readUInt16LE(argsOffset + 20) === 0
    && data.readUInt32LE(argsOffset + 22) > 0 && data.readUInt32LE(argsOffset + 22) <= 16);
  const assets = [
    [binding.inputMint], [WBTC_MINT], [SPL_TOKEN_PROGRAM_ID], [SPL_TOKEN_PROGRAM_ID],
  ];
  const routeAccounts = shared
    ? [
        [accounts[0]?.pubkey], [binding.taker, false, true], [binding.inputTokenAccount, true],
        [accounts[3]?.pubkey, true], [accounts[4]?.pubkey, true], [binding.stagingAccount, true], ...assets,
      ]
    : [
        [binding.taker, false, true], [binding.inputTokenAccount, true], [binding.walletWbtcAccount, true],
        ...assets, [binding.stagingAccount, true],
      ];
  routeAccounts.push([JUPITER_EVENT_AUTHORITY], [JUPITER_PROGRAM]);
  matchAccounts(accounts, routeAccounts, { includeRemaining: true });
  requireValid(accounts.slice(routeAccounts.length).every((account) => !account.isSigner || !account.isWritable));
}

function validateSetup(setup, binding) {
  const { taker, inputTokenAccount, walletWbtcAccount, amount } = binding;
  const fromSol = binding.asset === 'SOL';
  const actions = setup.map(({ programId, accounts, data }) => {
    if (programId === ATA_PROGRAM && data.length === 1 && data[0] === 1) {
      const wrapsSol = fromSol && accounts[1]?.pubkey === inputTokenAccount;
      matchAccounts(accounts, [
        [taker, true, true], [wrapsSol ? inputTokenAccount : walletWbtcAccount, true], [taker],
        [wrapsSol ? binding.inputMint : WBTC_MINT], [SYSTEM_PROGRAM], [SPL_TOKEN_PROGRAM_ID],
      ]);
      return wrapsSol ? 'wrapAccount' : 'outputAccount';
    }
    if (fromSol && programId === SYSTEM_PROGRAM && data.length === 12 && data.readUInt32LE(0) === 2
      && data.readBigUInt64LE(4) === amount) {
      matchAccounts(accounts, [[taker, true, true], [inputTokenAccount, true]]);
      return 'transfer';
    }
    requireValid(fromSol && programId === SPL_TOKEN_PROGRAM_ID && data.length === 1 && data[0] === 17);
    matchAccounts(accounts, [[inputTokenAccount, true]]);
    return 'sync';
  });
  requireValid(new Set(actions).size === actions.length);
  if (fromSol) {
    const beforeSwap = actions.filter((action) => action !== 'outputAccount').join(',');
    requireValid(beforeSwap === 'wrapAccount,transfer,sync' || beforeSwap === 'transfer,sync');
  }
}

function feePrice(instructions, maxFeePrice) {
  if (instructions.length === 0) return '0';
  const [{ programId, data, accounts }] = instructions;
  requireValid(instructions.length === 1 && programId === COMPUTE_PROGRAM && accounts.length === 0
    && data.length === 9 && data[0] === 3);
  const price = data.readBigUInt64LE(1);
  requireValid(price <= maxFeePrice);
  return price.toString();
}

function instructionList(values, limit, taker) {
  requireValid(Array.isArray(values) && values.length <= limit);
  return values.map((value) => normalizeInstruction(value, taker));
}

function toWire({ programId, accounts, data }) {
  return Object.freeze({ programId, accounts: Object.freeze(accounts), data: data.toString('base64') });
}

function lookupTables(value) {
  if (value === null) return Object.freeze({});
  requireValid(value && typeof value === 'object' && !Array.isArray(value));
  const entries = Object.entries(value);
  requireValid(entries.length <= 16);
  return Object.freeze(Object.fromEntries(entries.map(([key, accounts]) => {
    requireValid(Array.isArray(accounts) && accounts.length > 0 && accounts.length <= 256);
    return [publicKey(key), Object.freeze(accounts.map(publicKey))];
  })));
}

function blockhashMetadata(value, now) {
  const { blockhash, lastValidBlockHeight, fetchedAt } = value ?? {};
  requireValid(Array.isArray(blockhash) && blockhash.length === 32 && blockhash.some(Boolean)
    && blockhash.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    && Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight > 0
    && Number.isSafeInteger(fetchedAt?.secs_since_epoch) && fetchedAt.secs_since_epoch > 0
    && Number.isInteger(fetchedAt.nanos_since_epoch) && fetchedAt.nanos_since_epoch >= 0
    && fetchedAt.nanos_since_epoch < 1_000_000_000);
  const fetchedAtMs = fetchedAt.secs_since_epoch * 1_000 + Math.floor(fetchedAt.nanos_since_epoch / 1_000_000);
  requireValid(Number.isSafeInteger(now) && Number.isSafeInteger(fetchedAtMs)
    && now - fetchedAtMs <= 30_000 && fetchedAtMs - now <= 5_000);
  return Object.freeze({ blockhash: Object.freeze(blockhash.slice()), lastValidBlockHeight, fetchedAtMs });
}

function validateBuild(body, binding, maxFeePrice, now) {
  requireValid(body?.transactionVersion === 0 && body.swapMode === 'ExactIn'
    && body.inputMint === binding.inputMint && body.outputMint === WBTC_MINT
    && body.inAmount === binding.amount.toString() && body.slippageBps === binding.slippageBps
    && Array.isArray(body.routePlan) && body.routePlan.length > 0 && body.routePlan.length <= 16
    && body.tipInstruction === null && Array.isArray(body.otherInstructions) && body.otherInstructions.length === 0);
  const out = atomicAmount(body.outAmount);
  const minimum = atomicAmount(body.otherAmountThreshold);
  const floor = (out * BigInt(10_000 - binding.slippageBps) + 9_999n) / 10_000n;
  requireValid(minimum >= floor && minimum <= out && minimum >= binding.minimum);

  const compute = instructionList(body.computeBudgetInstructions, 1, binding.taker);
  const setup = instructionList(body.setupInstructions, 4, binding.taker);
  const swap = normalizeInstruction(body.swapInstruction, binding.taker);
  const cleanup = body.cleanupInstruction === null ? null : normalizeInstruction(body.cleanupInstruction, binding.taker);
  const priorityFeeMicroLamports = feePrice(compute, maxFeePrice);
  validateSetup(setup, binding);
  validateSwap(swap, binding, out);
  if (binding.asset === 'SOL') {
    requireValid(cleanup?.programId === SPL_TOKEN_PROGRAM_ID && cleanup.data.length === 1 && cleanup.data[0] === 9);
    matchAccounts(cleanup.accounts, [[binding.inputTokenAccount, true], [binding.taker, true], [binding.taker, false, true]]);
  } else {
    requireValid(cleanup === null);
  }
  return Object.freeze({
    asset: binding.asset,
    inputMint: binding.inputMint,
    outputMint: WBTC_MINT,
    taker: binding.taker,
    stagingAccount: binding.stagingAccount,
    inAmount: body.inAmount,
    outAmount: body.outAmount,
    minimumOutput: minimum.toString(),
    slippageBps: binding.slippageBps,
    priorityFeeMicroLamports,
    computeBudgetInstructions: Object.freeze(compute.map(toWire)),
    setupInstructions: Object.freeze(setup.map(toWire)),
    swapInstruction: toWire(swap),
    cleanupInstruction: cleanup && toWire(cleanup),
    addressesByLookupTableAddress: lookupTables(body.addressesByLookupTableAddress),
    blockhashWithMetadata: blockhashMetadata(body.blockhashWithMetadata, now),
  });
}

function fundingRequest(input) {
  const { asset, amount, taker, stagingAccount, inputTokenAccount, walletWbtcAccount, minimumOutput,
    slippageBps = 50, maxBytes = 800 } = input ?? {};
  requireValid(Object.hasOwn(INPUT_MINTS, asset) && Number.isInteger(slippageBps)
    && slippageBps >= 0 && slippageBps <= 100 && Number.isInteger(maxBytes) && maxBytes >= 1 && maxBytes <= 1_000);
  const inputMint = INPUT_MINTS[asset];
  const keys = [taker, stagingAccount, inputTokenAccount, walletWbtcAccount].map(publicKey);
  requireValid(new Set([...keys, inputMint, WBTC_MINT, SYSTEM_PROGRAM, SPL_TOKEN_PROGRAM_ID]).size === 8);
  return {
    asset, inputMint, amount: atomicAmount(amount), taker, stagingAccount, inputTokenAccount, walletWbtcAccount,
    minimum: minimumOutput === undefined ? 0n : atomicAmount(minimumOutput), slippageBps, maxBytes,
  };
}

/** The trusted transaction compiler supplies the verified stage and taker's two canonical token accounts. */
export function createFundingRouteBuilder({
  fetchImpl = fetch,
  apiKey = process.env.SATMINER_JUPITER_API_KEY,
  now = Date.now,
  timeoutMs = 4_000,
  maxPriorityFeeMicroLamports = 100_000n,
  maxConcurrent = 8,
} = {}) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function'
    || (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(apiKey)))
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8_000
    || typeof maxPriorityFeeMicroLamports !== 'bigint' || maxPriorityFeeMicroLamports < 0n
    || maxPriorityFeeMicroLamports > U64_MAX
    || !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32) {
    throw new TypeError('Invalid funding route configuration');
  }
  let pending = 0;
  return async function buildFundingRoute(input) {
    let binding;
    try {
      binding = fundingRequest(input);
    } catch {
      throw new FundingRouteError('invalid_request');
    }
    if (pending >= maxConcurrent) throw new FundingRouteError('busy');
    const endpoint = new URL(BUILD_URL);
    endpoint.search = new URLSearchParams({
      inputMint: binding.inputMint, outputMint: WBTC_MINT, amount: binding.amount.toString(),
      taker: binding.taker, destinationTokenAccount: binding.stagingAccount, slippageBps: String(binding.slippageBps),
      maxBytes: String(binding.maxBytes), transactionVersion: '0', wrapAndUnwrapSol: 'true',
    });
    const headers = { accept: 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FundingRouteError('unavailable'));
      }, timeoutMs);
    });
    const request = async () => {
      const response = await fetchImpl(endpoint.href, {
        method: 'GET', headers, redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      if (response.status === 429) throw new FundingRouteError('busy');
      return validateBuild(await readJson(response, controller.signal), binding, maxPriorityFeeMicroLamports, now());
    };
    pending++;
    try {
      return await Promise.race([request(), deadline]);
    } catch (error) {
      if (error instanceof FundingRouteError) throw error;
      throw new FundingRouteError('unavailable');
    } finally {
      clearTimeout(timer);
      controller.abort();
      pending--;
    }
  };
}
