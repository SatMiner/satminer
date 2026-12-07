import assert from 'node:assert/strict';
import test from 'node:test';
import { SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '../lib/wbtc.mjs';
import { createWalletStatsReader, WalletStatsError } from '../server/wallet-stats.mjs';

const ADDRESS = '11111111111111111111111111111111';
const OTHER = 'SysvarRent111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const RPC_URL = 'https://rpc.example.invalid/';

function tokenAccount({
  key = OTHER,
  mint = USDC,
  decimals = 6,
  amount = '1250000',
  owner = ADDRESS,
  program = SPL_TOKEN_PROGRAM_ID,
  state = 'initialized',
} = {}) {
  return {
    pubkey: key,
    account: {
      owner: program,
      executable: false,
      data: {
        program: 'spl-token',
        parsed: { type: 'account', info: { owner, mint, state, isNative: false, tokenAmount: { decimals, amount } } },
      },
    },
  };
}

function fixtureFetch(results, calls = []) {
  return async (url, init) => {
    const rpc = JSON.parse(init.body);
    assert.equal(url, RPC_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    calls.push(rpc);
    return Response.json({
      jsonrpc: '2.0',
      id: rpc.id,
      result: { context: { slot: 1000 + rpc.id }, value: results[rpc.id - 1] },
    });
  };
}

function reader(options) {
  return createWalletStatsReader({ rpcUrl: RPC_URL, ...options });
}

function hasCode(code) {
  return (error) => error instanceof WalletStatsError && error.code === code;
}

test('uses finalized reads restricted to native SOL, exact USDC and exact Portal WBTC', async () => {
  const calls = [];
  const stats = await reader({
    fetchImpl: fixtureFetch([1234, [tokenAccount(), tokenAccount({
      key: 'SysvarC1ock11111111111111111111111111111111', state: 'frozen', amount: '9007199254740993',
    })], [tokenAccount({ key: 'SysvarRecentB1ockHashes11111111111111111111', mint: WBTC_MINT, decimals: 8, amount: '87575000' })]], calls),
    now: () => 1_000,
  })(ADDRESS);
  assert.deepEqual(calls.map(({ method, params }) => [method, params]), [
    ['getBalance', [ADDRESS, { commitment: 'finalized' }]],
    ['getTokenAccountsByOwner', [ADDRESS, { mint: USDC }, { commitment: 'finalized', encoding: 'jsonParsed' }]],
    ['getTokenAccountsByOwner', [ADDRESS, { mint: WBTC_MINT }, { commitment: 'finalized', encoding: 'jsonParsed' }]],
  ]);
  assert.deepEqual(stats, {
    balances: { SOL: '1234', USDC: '9007199255990993', WBTC: '87575000' },
    slots: { SOL: 1001, USDC: 1002, WBTC: 1003 },
    observedAt: '1970-01-01T00:00:01.000Z',
  });
});

test('preserves native SOL wire precision on supported Node versions', async () => {
  let supportsSource = false;
  JSON.parse('0', (_, value, context) => {
    supportsSource = context?.source === '0';
    return value;
  });
  const standard = fixtureFetch([0, [], []]);
  const read = reader({
    fetchImpl: (url, init) => JSON.parse(init.body).id !== 1 ? standard(url, init) : new Response(
      '{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":1001},"value":9007199254740993}}',
      { headers: { 'content-type': 'application/json' } },
    ),
  });
  if (supportsSource) assert.equal((await read(ADDRESS)).balances.SOL, '9007199254740993');
  else await assert.rejects(read(ADDRESS), hasCode('unavailable'));
});

test('rejects mismatched owners, mint decimals, token program and mint or duplicate balances', async () => {
  const invalid = [
    [tokenAccount({ owner: OTHER })],
    [tokenAccount({ decimals: 8 })],
    [tokenAccount({ program: OTHER })],
    [tokenAccount({ mint: WBTC_MINT })],
    [tokenAccount({ amount: '01' })],
    [tokenAccount({ amount: '18446744073709551616' })],
    [tokenAccount(), tokenAccount()],
    [{ ...tokenAccount(), account: { owner: SPL_TOKEN_PROGRAM_ID, executable: false } }],
  ];
  for (const accounts of invalid) {
    const read = reader({ fetchImpl: fixtureFetch([0, accounts, []]) });
    await assert.rejects(read(ADDRESS), hasCode('unavailable'));
  }
});

test('rejects malformed wallet addresses before any upstream call', async () => {
  const calls = [];
  const read = reader({ fetchImpl: fixtureFetch([0, [], []], calls) });
  for (const value of [null, '0x00', '<script>', '2'.repeat(32)]) {
    await assert.rejects(read(value), hasCode('invalid_address'));
  }
  assert.equal(calls.length, 0);
});

test('coalesces concurrent reads, bounds unique requests and expires successes', async () => {
  const calls = [];
  let complete;
  const release = new Promise((resolve) => { complete = resolve; });
  const standard = fixtureFetch([0, [], []], calls);
  let now = 100;
  const read = reader({
    fetchImpl: async (...args) => { await release; return standard(...args); },
    now: () => now,
    cacheMs: 10,
    maxConcurrent: 1,
  });
  const first = read(ADDRESS);
  const duplicate = read(ADDRESS);
  await assert.rejects(read(OTHER), hasCode('busy'));
  complete();
  assert.equal(await first, await duplicate);
  assert.equal(await read(ADDRESS), await first);
  assert.equal(calls.length, 3);
  now += 10;
  assert.notEqual(await read(ADDRESS), await first);
  assert.equal(calls.length, 6);
});

test('times out even if fetch ignores cancellation and allows a future retry', async () => {
  const standard = fixtureFetch([0, [], []]);
  let hanging = true;
  const read = reader({
    timeoutMs: 10,
    fetchImpl: (...args) => hanging ? new Promise(() => {}) : standard(...args),
  });
  await assert.rejects(read(ADDRESS), hasCode('unavailable'));
  hanging = false;
  assert.deepEqual((await read(ADDRESS)).balances, { SOL: '0', USDC: '0', WBTC: '0' });
});

test('rejects oversized bodies, mismatched RPC identifiers and unavailable responses', async () => {
  const badResponses = [
    () => new Response('x'.repeat(300_000), { headers: { 'content-type': 'application/json' } }),
    () => Response.json({ jsonrpc: '2.0', id: 999, result: { context: { slot: 1 }, value: 0 } }),
    () => new Response('service unavailable', { status: 503 }),
  ];
  for (const fetchImpl of badResponses) {
    await assert.rejects(reader({ fetchImpl })(ADDRESS), hasCode('unavailable'));
  }
});
