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
const dbc = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN';
const pool = '6q9vbKuAMxq2iFVzXLX68gVdyvxeGS545sW5R3Js9Y5e';
const poolConfig = '5rUASySW9S2ZYuK9ytNTSKNzexKQLBQHiTW2oK4YW252';

test('no launch route reports a pending mint without inventing balances or querying RPC', async () => {
  for (const launchRoute of [null, '']) {
    const read = createLaunchFundingReader({ launchRoute, fetchImpl: () => assert.fail('unexpected RPC') });
    assert.deepEqual(await read(), { available: false, reason: 'mint-unconfigured' });
  }
});

test('only the pinned DBC route is accepted', () => {
  assert.throws(() => createLaunchFundingReader({ launchRoute: 'other' }));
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
  creatorFee = 1_454n } = {}) {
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
  const poolState = Buffer.alloc(424);
  poolState.write('d5e005d16245775c', 0, 'hex');
  poolState.write('481aeba7f34823794da1b618b26026d2bc85390c4e8a46d7920569ad5afa30e5', 72, 'hex');
  poolState.write('98e05e31778d79c08bdfd4d4d8109e9b6d20057b40ce3398702efe3aed0a6e0a', 104, 'hex');
  poolState.write('fde301c0c93e13f95feea01ac3500fc8ee7031d44489993d2643e0a9c3218dc2', 136, 'hex');
  poolState.writeBigUInt64LE(19_000n, 352);
  poolState.writeBigUInt64LE(creatorFee, 360);
  const settings = Buffer.alloc(1048);
  settings.write('1a6c0e7b74e6812b', 0, 'hex');
  mint.copy(settings, 8);
  settings.write('b182f4f28af25bb9982bda9be15d35168272a2d13b5c1b9b940bfa265f357750', 40, 'hex');
  settings[233] = 1;
  settings[235] = 6;
  settings[245] = 75;
  return {
    context: { slot: 478463666 },
    value: [
      receiver === null ? null : account(tokenAccount(admin, receiver)),
      account(state, program),
      account(tokenAccount(config, backing)),
      account(mintState),
      account(poolState, dbc),
      account(settings, dbc),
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
          'Hwsqv1f6Sw3qQPnePUdcX1wMxa38hSTQgkqFHQ6tCnb1', WBTC_MINT, pool, poolConfig],
        { commitment: 'finalized', encoding: 'base64' },
      ]);
    }
    return Response.json({ jsonrpc: '2.0', id, result: method === 'getGenesisHash' ? genesis : result });
  };
}

test('observes DBC creator fees separately from finalized treasury balances', async () => {
  const requests = [];
  const result = snapshot();
  const now = Date.parse('2026-12-07T05:11:00Z');
  const read = createLaunchFundingReader({ fetchImpl: mockRpc(result, MAINNET_GENESIS_HASH, requests), now: () => now });
  const [first, concurrent] = await Promise.all([read(), read()]);
  const cached = await read();
  assert.equal(requests.length, 2);
  assert.equal(first, concurrent);
  assert.equal(first, cached);
  assert.deepEqual(first, {
    available: true, slot: result.context.slot, feeReceiverAtoms: '250000',
    venue: 'meteora-dbc', poolCreatorFeeAtoms: '1454',
    reserveAtoms: '650001', unclaimedFeeAtoms: '0', progressAtoms: '900001', targetAtoms: '1000000',
    observedAt: '2026-12-07T05:11:00.000Z',
  });
});

test('preserves total progress across claim and vault credit and rejects stale RPC data after expiry', async () => {
  let data = snapshot();
  let now = 100;
  let unavailable = false;
  const read = createLaunchFundingReader({
    now: () => now,
    ttlMs: 20,
    fetchImpl: (...args) => unavailable ? Response.json({}, { status: 500 }) : mockRpc(data)(...args),
  });
  assert.equal((await read()).progressAtoms, '900001');
  now += 20;
  data = snapshot({ receiver: 250_000n, creatorFee: 0n });
  assert.equal((await read()).progressAtoms, '900001');
  now += 20;
  data = snapshot({ receiver: 0n, reserve: 900_001n, backing: 1_000_000n, creatorFee: 0n });
  assert.equal((await read()).progressAtoms, '900001');
  now += 20;
  unavailable = true;
  await assert.rejects(read, /could not be verified/);
});

test('accepts a genuinely absent fee ATA as zero and separates vault assets from free reserve', async () => {
  const read = createLaunchFundingReader({ fetchImpl: mockRpc(snapshot({
    receiver: null, reserve: 400_000n, accounted: 600_000n, backing: 700_000n, creatorFee: 0n,
  })) });
  const result = await read();
  assert.equal(result.feeReceiverAtoms, '0');
  assert.equal(result.progressAtoms, '400000');
});

test('migration, invalid DBC metadata or absent accounts disable only the pool fee observation', async () => {
  const unverified = async (data) => {
    const observed = await createLaunchFundingReader({ fetchImpl: mockRpc(data) })();
    assert.equal(observed.poolCreatorFeeAtoms, null);
    assert.equal(observed.progressAtoms, '900001');
  };
  for (const [index, offsets] of [[4, [0, 72, 104, 136, 305, 308]], [5, [0, 8, 40, 232, 233, 235, 237, 238, 245]]]) {
    for (const offset of offsets) {
      const data = snapshot();
      const bytes = Buffer.from(data.value[index].data[0], 'base64');
      bytes[offset] ^= 1;
      data.value[index] = account(bytes, dbc);
      await unverified(data);
    }
    for (const entry of [null, { ...snapshot().value[index], owner: program }, account(Buffer.alloc(16), dbc)]) {
      const data = snapshot();
      data.value[index] = entry;
      await unverified(data);
    }
  }
});

test('creator fees never count toward the reserve and treasury arithmetic rejects overflow', async () => {
  const max = (1n << 64n) - 1n;
  for (const creatorFee of [0n, max]) {
    const result = await createLaunchFundingReader({ fetchImpl: mockRpc(snapshot({ creatorFee, receiver: 0n, reserve: 0n })) })();
    assert.equal(result.poolCreatorFeeAtoms, creatorFee.toString());
    assert.equal(result.progressAtoms, '0');
  }
  await assert.rejects(createLaunchFundingReader({ fetchImpl: mockRpc(snapshot({ receiver: max })) })(), /exceeds u64 bounds/);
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
    await assert.rejects(createLaunchFundingReader({ fetchImpl: mockRpc(value) })(), /could not be verified/);
  }
  await assert.rejects(createLaunchFundingReader({ fetchImpl: mockRpc(snapshot(), 'other cluster') })(), /could not be verified/);
});

test('serves the fixed funding observation without trusting account input', async () => {
  let calls = 0;
  const read = createLaunchFundingReader({ fetchImpl: mockRpc(snapshot()) });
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
    assert.equal((await success.json()).progressAtoms, '900001');
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const error = await fetch(url);
    assert.equal(error.status, 503);
    assert.deepEqual(await error.json(), { available: false });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
