import assert from 'node:assert/strict';
import test from 'node:test';
import { MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '../lib/wbtc.mjs';
import { createLaunchFundingReader } from '../server/launch-funding.mjs';
import { createAppServer } from '../server.mjs';

const mint = Buffer.from('233cea474d6cb513dad421c82e681f80ed7512455dfb91fc68363b99d9156582', 'hex');
const admin = Buffer.from('dad5484a22b2140890c34e2bf86b162dd3e2b0988673b5158f1e5323a634a216', 'hex');
const config = Buffer.from('2917f156927aa43a1e9bbb2ce27c9b078e69bcf092c8952804d9de058efcdb60', 'hex');
const vault = Buffer.from('fbc9d7e032a204f4d095891127f05408fdaa52cd45d3a946d5d0616e8aa0f6d0', 'hex');
const program = 'D3gbRA7o1r6z6HxzCwd6JEJGu3naXNAqCNA5kbjnL7Ai';
// Synthetic mint and its test PDAs. No production launch route in source.
const satMint = Buffer.alloc(32, 91);
const poolAuthority = Buffer.from('045b631bbeed297c4b59097aff40f6b5f9d07830a73908f07e338d04ce28fe69', 'hex');
const route = {
  mint: '79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML',
  curve: 'CY9wJW8JrMnHNAZBJdnRKPVg1s4ddGYSg6ksd5d2QxV8',
  poolAuthority: 'J1TLQCe9nfkUoqeBrKfP9j619E7YbY7Q1RVf19AnXRi',
  pool: 'ArMKMCRxZjQSFZpHe8BLEoDPw2K6s4KYWzyTXQvPjdAp',
  sharing: '9QQGxrQuCeumLAAMXGHbYgQtMvZVhiz9oe9FqsqqPdfR',
};
const pump = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const pumpSwap = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';

function configuredReader(options) {
  return createLaunchFundingReader({ launchRoute: JSON.stringify(route), ...options });
}

test('no launch route reports a pending mint without inventing balances or querying RPC', async () => {
  for (const launchRoute of [null, '']) {
    const read = createLaunchFundingReader({ launchRoute, fetchImpl: () => assert.fail('unexpected RPC') });
    assert.deepEqual(await read(), { available: false, reason: 'mint-unconfigured' });
  }
});

test('a partial, malformed or overlapping route fails closed', () => {
  for (const launchRoute of ['bad', '{}', ...[ { mint: WBTC_MINT }, { pool: route.curve },
    { poolAuthority: 'wrong' }, { sharing: null } ].map((change) => JSON.stringify({ ...route, ...change }))]) {
    assert.throws(() => createLaunchFundingReader({ launchRoute }));
  }
});

function tokenAccount(authority, amount) {
  const data = Buffer.alloc(165);
  mint.copy(data);
  authority.copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  data[108] = 1;
  return data;
}

function account(data, owner = SPL_TOKEN_PROGRAM_ID) {
  return { owner, executable: false, data: [data.toString('base64'), 'base64'] };
}

function snapshot({ receiver = 250_000n, reserve = 650_001n, accounted = reserve, backing = 700_000n,
  unclaimedCurve = 1_454n, unclaimedPool = null, curveComplete = unclaimedPool !== null } = {}) {
  const state = Buffer.alloc(146);
  state[0] = 2;
  admin.copy(state, 1);
  mint.copy(state, 33);
  vault.copy(state, 65);
  state.writeBigUInt64LE(reserve, 97);
  state.writeBigUInt64LE(accounted, 105);
  state[145] = 1;
  const mintState = Buffer.alloc(82);
  mintState[44] = 8;
  mintState[45] = 1;
  const curveState = Buffer.alloc(206);
  Buffer.from('17b7f83760d8ac60', 'hex').copy(curveState);
  curveState[48] = Number(curveComplete);
  admin.copy(curveState, 49);
  mint.copy(curveState, 83);
  curveState.writeBigUInt64LE(unclaimedCurve, 125);
  // Protocol fees in the same account must never count toward this reserve.
  curveState.writeBigUInt64LE(10_000n, 133);
  const poolState = Buffer.alloc(287);
  Buffer.from('f19a6d0411b16dbc', 'hex').copy(poolState);
  poolAuthority.copy(poolState, 11);
  satMint.copy(poolState, 43);
  mint.copy(poolState, 75);
  admin.copy(poolState, 211);
  poolState.writeBigUInt64LE(unclaimedPool ?? 0n, 279);
  return {
    context: { slot: 478463666 },
    value: [
      receiver === null ? null : account(tokenAccount(admin, receiver)),
      account(state, program),
      account(tokenAccount(config, backing)),
      account(mintState),
      account(curveState, pump),
      unclaimedPool === null ? null : account(poolState, pumpSwap),
      null,
    ],
  };
}

function mockRpc(result, genesis = MAINNET_GENESIS_HASH, requests = []) {
  return async (_, { body }) => {
    const { method, id, params } = JSON.parse(body);
    requests.push({ method, params });
    if (method === 'getMultipleAccounts') {
      assert.deepEqual(params, [
        ['kFv16kmB9LKrLtQC7hC5qdBXMebqH5JLjugVrz7ED1k', '3mQtfEsyjQoTq3xo6RaVbTpVdust6sgRh43a8TsW9tq5',
          'Hwsqv1f6Sw3qQPnePUdcX1wMxa38hSTQgkqFHQ6tCnb1', WBTC_MINT, route.curve, route.pool, route.sharing],
        { commitment: 'finalized', encoding: 'base64' },
      ]);
    }
    return Response.json({ jsonrpc: '2.0', id, result: method === 'getGenesisHash' ? genesis : result });
  };
}

test('observes mint-specific unclaimed fees alongside the fee wallet and free reserve in one finalized slot', async () => {
  const requests = [];
  const result = snapshot();
  const now = Date.parse('2026-12-07T05:11:00Z');
  const read = configuredReader({ fetchImpl: mockRpc(result, MAINNET_GENESIS_HASH, requests), now: () => now });
  const [first, concurrent] = await Promise.all([read(), read()]);
  const cached = await read();
  assert.equal(requests.length, 2);
  assert.equal(first, concurrent);
  assert.equal(first, cached);
  assert.deepEqual(first, {
    available: true, slot: result.context.slot, feeReceiverAtoms: '250000',
    reserveAtoms: '650001', unclaimedFeeAtoms: '1454', progressAtoms: '901455', targetAtoms: '1000000',
    observedAt: '2026-12-07T05:11:00.000Z',
  });
});

test('preserves total progress across claim and vault credit and rejects stale RPC data after expiry', async () => {
  let data = snapshot();
  let now = 100;
  let unavailable = false;
  const read = configuredReader({
    now: () => now,
    ttlMs: 20,
    fetchImpl: (...args) => unavailable ? Response.json({}, { status: 500 }) : mockRpc(data)(...args),
  });
  assert.equal((await read()).progressAtoms, '901455');
  now += 20;
  data = snapshot({ receiver: 251_454n, unclaimedCurve: 0n });
  assert.equal((await read()).progressAtoms, '901455');
  now += 20;
  data = snapshot({ receiver: 0n, reserve: 901_455n, backing: 1_000_000n, unclaimedCurve: 0n });
  assert.equal((await read()).progressAtoms, '901455');
  now += 20;
  unavailable = true;
  await assert.rejects(read, /could not be verified/);
});

test('accepts a genuinely absent fee ATA as zero and separates vault assets from free reserve', async () => {
  const read = configuredReader({ fetchImpl: mockRpc(snapshot({
    receiver: null, reserve: 400_000n, accounted: 600_000n, backing: 700_000n, unclaimedCurve: 0n,
  })) });
  const result = await read();
  assert.equal(result.feeReceiverAtoms, '0');
  assert.equal(result.progressAtoms, '400000');
});

test('adds canonical PumpSwap fees after migration and keeps curve fees while the pool is absent', async () => {
  const migrated = await configuredReader({ fetchImpl: mockRpc(snapshot({ unclaimedPool: 200_000n })) })();
  assert.equal(migrated.unclaimedFeeAtoms, '201454');
  assert.equal(migrated.progressAtoms, '1101455');
  const waiting = await configuredReader({ fetchImpl: mockRpc(snapshot({ curveComplete: true })) })();
  assert.equal(waiting.unclaimedFeeAtoms, '1454');
});

test('rejects unverified Pump fee routes and amount overflow', async () => {
  const wrongCreator = snapshot();
  const curveState = Buffer.from(wrongCreator.value[4].data[0], 'base64');
  config.copy(curveState, 49);
  wrongCreator.value[4] = account(curveState, pump);
  const wrongQuote = snapshot({ unclaimedPool: 1_454n });
  const poolState = Buffer.from(wrongQuote.value[5].data[0], 'base64');
  config.copy(poolState, 75);
  wrongQuote.value[5] = account(poolState, pumpSwap);
  const shared = snapshot();
  shared.value[6] = account(Buffer.alloc(120), program);
  const missing = snapshot();
  missing.value[4] = null;
  for (const value of [wrongCreator, wrongQuote, shared, missing, snapshot({ unclaimedPool: 1n, curveComplete: false })]) {
    await assert.rejects(configuredReader({ fetchImpl: mockRpc(value) })(), /could not be verified/);
  }
  await assert.rejects(configuredReader({
    fetchImpl: mockRpc(snapshot({ unclaimedCurve: (1n << 64n) - 1n })),
  })(), /exceeds u64 bounds/);
});

test('rejects mismatched mint, authority, backing, account kind, and network', async () => {
  const wrongReceiver = snapshot();
  wrongReceiver.value[0] = account(tokenAccount(config, 250_000n));
  const invalidMint = snapshot();
  invalidMint.value[3] = account(Buffer.alloc(82));
  const badConfig = snapshot();
  badConfig.value[1] = { ...badConfig.value[1], owner: WBTC_MINT };
  for (const value of [wrongReceiver, invalidMint, badConfig, snapshot({ backing: 10n }),
    snapshot({ reserve: 50n, accounted: 40n })]) {
    await assert.rejects(configuredReader({ fetchImpl: mockRpc(value) })(), /could not be verified/);
  }
  await assert.rejects(configuredReader({ fetchImpl: mockRpc(snapshot(), 'other cluster') })(), /could not be verified/);
});

test('serves the fixed funding observation without trusting account input', async () => {
  let calls = 0;
  const read = configuredReader({ fetchImpl: mockRpc(snapshot()) });
  const server = createAppServer({
    launchFundingReader: () => {
      calls += 1;
      if (calls > 1) throw new Error('private upstream detail');
      return read();
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/launch/funding?account=unexpected`;
  try {
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(calls, 0);
    const success = await fetch(url);
    assert.equal(success.status, 200);
    assert.equal((await success.json()).progressAtoms, '901455');
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const error = await fetch(url);
    assert.equal(error.status, 503);
    assert.deepEqual(await error.json(), { available: false });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
