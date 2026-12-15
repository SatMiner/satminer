import { assertU64 } from '../lib/amounts.mjs';
import { MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_DECIMALS, WBTC_MINT } from '../lib/wbtc.mjs';

const program = 'D3gbRA7o1r6z6HxzCwd6JEJGu3naXNAqCNA5kbjnL7Ai';
const receiver = 'kFv16kmB9LKrLtQC7hC5qdBXMebqH5JLjugVrz7ED1k';
const config = '3mQtfEsyjQoTq3xo6RaVbTpVdust6sgRh43a8TsW9tq5';
const vault = 'Hwsqv1f6Sw3qQPnePUdcX1wMxa38hSTQgkqFHQ6tCnb1';
const admin = 'FjEWMdFhFyw8PY8RCY56hfPoUj2CBrxgwL4onZy3P6Ff';
const dbc = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN';
const pool = '6q9vbKuAMxq2iFVzXLX68gVdyvxeGS545sW5R3Js9Y5e';
const poolConfig = '5rUASySW9S2ZYuK9ytNTSKNzexKQLBQHiTW2oK4YW252';
const accounts = [receiver, config, vault, WBTC_MINT, pool, poolConfig];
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

// This pool's creator is separate from the vault admin. Never count these
// outstanding fees as treasury funds or carry a DBC balance across migration.
function poolCreatorFees(poolAccount, settingsAccount) {
  if (!poolAccount || !settingsAccount) return null;
  let state, settings;
  try {
    state = accountBytes(poolAccount, dbc, 424);
    settings = accountBytes(settingsAccount, dbc, 1048);
  } catch {
    // A missing or upgraded DBC account must not hide a verified vault balance.
    return null;
  }
  if (state.subarray(0, 8).toString('hex') !== 'd5e005d16245775c'
    || !state.subarray(72, 104).equals(keyBytes(poolConfig))
    || !state.subarray(104, 136).equals(keyBytes('BHmQL25aX2HhY2o6zrdJAVomzfkPGH9TAzpYSW1hoWVo'))
    || !state.subarray(136, 168).equals(keyBytes('J64uz9kaYJc2RpN2JSKwUTx9EysrLPGwouqAGPtRbnyF'))
    || state[305] !== 0 || state[308] !== 0
    || settings.subarray(0, 8).toString('hex') !== '1a6c0e7b74e6812b'
    || !settings.subarray(8, 40).equals(mintBytes)
    || !settings.subarray(40, 72).equals(keyBytes('CwvyvNt9DrvcVjtaPCmkdhsquoNshxFRta7HyzJxSVEw'))
    || settings[232] !== 0 || settings[233] !== 1 || settings[235] !== 6
    || settings[237] !== 0 || settings[238] !== 0 || settings[245] !== 75) return null;
  return state.readBigUInt64LE(360).toString();
}

function decodeSnapshot(result) {
  const slot = result?.context?.slot;
  requireValid(Number.isSafeInteger(slot) && slot > 0 && Array.isArray(result?.value)
    && result.value.length === accounts.length);
  const [source, configAccount, vaultAccount, mintAccount, poolAccount, settingsAccount] = result.value;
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
  return {
    available: true, slot,
    feeReceiverAtoms: feeReceiver.toString(),
    reserveAtoms: reserve.toString(),
    venue: 'meteora-dbc',
    poolCreatorFeeAtoms: poolCreatorFees(poolAccount, settingsAccount),
    unclaimedFeeAtoms: '0',
    progressAtoms: assertU64(feeReceiver + reserve).toString(),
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
  launchRoute = 'meteora-dbc',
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
  requireValid(launchRoute === 'meteora-dbc');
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
        rpc('getMultipleAccounts', [accounts, { commitment: 'finalized', encoding: 'base64' }], 2, controller.signal),
      ])]);
      requireValid(genesis === MAINNET_GENESIS_HASH);
      return Object.freeze({ ...decodeSnapshot(snapshot), observedAt: new Date(now()).toISOString() });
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
