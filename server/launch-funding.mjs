import { assertU64 } from '../lib/amounts.mjs';
import { assertPublicKey, MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_DECIMALS, WBTC_MINT } from '../lib/wbtc.mjs';

const program = 'D3gbRA7o1r6z6HxzCwd6JEJGu3naXNAqCNA5kbjnL7Ai';
const receiver = 'kFv16kmB9LKrLtQC7hC5qdBXMebqH5JLjugVrz7ED1k';
const config = '3mQtfEsyjQoTq3xo6RaVbTpVdust6sgRh43a8TsW9tq5';
const vault = 'Hwsqv1f6Sw3qQPnePUdcX1wMxa38hSTQgkqFHQ6tCnb1';
const admin = 'FjEWMdFhFyw8PY8RCY56hfPoUj2CBrxgwL4onZy3P6Ff';
const pump = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const pumpSwap = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const system = '11111111111111111111111111111111';
const target = 1_000_000n;
const maxResponseBytes = 8_192;

// Account layout comparisons use the raw bytes of the deployment keys.
function keyBytes(address) {
  let value = 0n;
  for (const digit of address) value = value * 58n + BigInt(alphabet.indexOf(digit));
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
}

const mintBytes = keyBytes(WBTC_MINT);
const adminBytes = keyBytes(admin);
const configBytes = keyBytes(config);
const vaultBytes = keyBytes(vault);

function requireValid(condition) {
  if (!condition) throw new Error('Launch funding could not be verified.');
}

// Only a trusted deployment can pin the mint and its verified Pump accounts.
// Never accept a route from the browser or fall back to a previous launch.
function fundingRoute(raw) {
  const { mint, curve, poolAuthority, pool, sharing } = JSON.parse(raw);
  const keys = [mint, curve, poolAuthority, pool, sharing];
  const pinned = [receiver, config, vault, WBTC_MINT, admin, program, pump, pumpSwap, system, SPL_TOKEN_PROGRAM_ID];
  requireValid(new Set(keys).size === keys.length);
  for (const key of keys) requireValid(!pinned.includes(assertPublicKey(key)));
  return {
    accounts: [receiver, config, vault, WBTC_MINT, curve, pool, sharing],
    satMintBytes: keyBytes(mint), poolAuthorityBytes: keyBytes(poolAuthority),
  };
}

function accountBytes(account, owner, ...lengths) {
  requireValid(account?.owner === owner && account.executable === false
    && Array.isArray(account.data) && account.data.length === 2 && account.data[1] === 'base64'
    && typeof account.data[0] === 'string' && lengths.some((length) => account.data[0].length === Math.ceil(length / 3) * 4));
  const data = Buffer.from(account.data[0], 'base64');
  requireValid(lengths.includes(data.length) && data.toString('base64') === account.data[0]);
  return data;
}

function tokenBalance(account, authority, isVault = false) {
  const data = accountBytes(account, SPL_TOKEN_PROGRAM_ID, 165);
  requireValid(data.subarray(0, 32).equals(mintBytes) && data.subarray(32, 64).equals(authority)
    && data[108] === 1 && data.readUInt32LE(109) === 0);
  if (isVault) requireValid(data.readUInt32LE(72) === 0 && data.readUInt32LE(129) === 0);
  return data.readBigUInt64LE(64);
}

function unclaimedFees(curveAccount, poolAccount, sharingAccount, { satMintBytes, poolAuthorityBytes }) {
  // Already-swept balances in creator-wide Pump accounts cannot be attributed to SAT.
  requireValid(sharingAccount === null);
  const state = accountBytes(curveAccount, pump, 206);
  requireValid(state.subarray(0, 8).toString('hex') === '17b7f83760d8ac60'
    && [0, 1].includes(state[48]) && state.subarray(49, 81).equals(adminBytes)
    && state.subarray(83, 115).equals(mintBytes) && state[81] === 0 && state[82] === 0 && state[124] === 0);
  const curveFees = state.readBigUInt64LE(125);
  if (poolAccount === null) return curveFees;
  const amm = accountBytes(poolAccount, pumpSwap, 287, 300);
  requireValid(state[48] === 1 && amm.subarray(0, 8).toString('hex') === 'f19a6d0411b16dbc'
    && amm.readUInt16LE(9) === 0 && amm.subarray(11, 43).equals(poolAuthorityBytes)
    && amm.subarray(43, 75).equals(satMintBytes) && amm.subarray(75, 107).equals(mintBytes)
    && amm.subarray(211, 243).equals(adminBytes) && amm[243] === 0 && amm[244] === 0 && amm[270] === 0);
  return assertU64(curveFees + amm.readBigUInt64LE(279));
}

function decodeSnapshot(result, route) {
  const slot = result?.context?.slot;
  requireValid(Number.isSafeInteger(slot) && slot > 0 && Array.isArray(result?.value)
    && result.value.length === route.accounts.length);
  const [source, configAccount, vaultAccount, mintAccount, curveAccount, poolAccount, sharingAccount] = result.value;
  const mint = accountBytes(mintAccount, SPL_TOKEN_PROGRAM_ID, 82);
  requireValid(mint[44] === WBTC_DECIMALS && mint[45] === 1 && mint.readUInt32LE(46) === 0);

  let feeReceiver = 0n;
  if (source?.owner === system) accountBytes(source, system, 0);
  else if (source !== null) feeReceiver = tokenBalance(source, adminBytes);

  const state = accountBytes(configAccount, program, 146);
  requireValid(state[0] === 2 && state.subarray(1, 33).equals(adminBytes)
    && state.subarray(33, 65).equals(mintBytes) && state.subarray(65, 97).equals(vaultBytes)
    && [0, 1].includes(state[145]));
  const reserve = state.readBigUInt64LE(97);
  const accounted = state.readBigUInt64LE(105);
  const backing = tokenBalance(vaultAccount, configBytes, true);
  requireValid(reserve <= accounted && accounted <= backing);
  const unclaimed = unclaimedFees(curveAccount, poolAccount, sharingAccount, route);
  return {
    available: true, slot,
    feeReceiverAtoms: feeReceiver.toString(),
    reserveAtoms: reserve.toString(),
    unclaimedFeeAtoms: unclaimed.toString(),
    progressAtoms: assertU64(feeReceiver + reserve + unclaimed).toString(),
    targetAtoms: target.toString(),
  };
}

async function readJson(response) {
  requireValid(response.ok && response.headers.get('content-type')?.includes('application/json')
    && Number(response.headers.get('content-length')) <= maxResponseBytes && response.body);
  const stream = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      length += value.byteLength;
      requireValid(length <= maxResponseBytes);
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    void stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

/** Observe exact Portal WBTC balances at one finalized slot without signing or submitting transactions. */
export function createLaunchFundingReader({
  rpcUrl = process.env.SATMINER_WALLET_RPC_URL || 'https://solana-rpc.publicnode.com',
  launchRoute = process.env.SATMINER_LAUNCH_ROUTE,
  fetchImpl = fetch,
  now = Date.now,
  ttlMs = 30_000,
  timeoutMs = 4_000,
} = {}) {
  const endpoint = new URL(rpcUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
    throw new TypeError('Invalid launch funding RPC URL.');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 60_000
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8_000) {
    throw new RangeError('Invalid launch funding time limits.');
  }
  if (launchRoute == null || launchRoute === '') {
    const pending = Object.freeze({ available: false, reason: 'mint-unconfigured' });
    return async () => pending;
  }
  const route = fundingRoute(launchRoute);
  let cached;
  let cachedAt;
  let inflight;

  async function rpc(method, params, id, signal) {
    const reply = await readJson(await fetchImpl(endpoint.href, {
      method: 'POST', signal, redirect: 'error',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }));
    requireValid(reply?.jsonrpc === '2.0' && reply.id === id && !reply.error);
    return reply.result;
  }

  async function observe() {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Launch funding request timed out.'));
      }, timeoutMs);
    });
    try {
      const [genesis, snapshot] = await Promise.race([deadline, Promise.all([
        rpc('getGenesisHash', [], 1, controller.signal),
        rpc('getMultipleAccounts', [route.accounts, { commitment: 'finalized', encoding: 'base64' }], 2, controller.signal),
      ])]);
      requireValid(genesis === MAINNET_GENESIS_HASH);
      return Object.freeze({ ...decodeSnapshot(snapshot, route), observedAt: new Date(now()).toISOString() });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  return async function readLaunchFunding() {
    const time = now();
    if (cached && time >= cachedAt && time - cachedAt < ttlMs) return cached;
    if (!inflight) {
      inflight = observe().then((value) => {
        cached = value;
        cachedAt = Date.parse(value.observedAt);
        return value;
      }).finally(() => { inflight = undefined; });
    }
    return inflight;
  };
}
