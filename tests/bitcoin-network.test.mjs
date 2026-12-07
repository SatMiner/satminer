import test from 'node:test';
import assert from 'node:assert/strict';
import { BitcoinNetworkError, createBitcoinReader, createBitcoinTransactionReader } from '../server/bitcoin-network.mjs';

const blockHash = (value) => value.toString(16).padStart(64, '0');
const blocks = Array.from({ length: 7 }, (_, i) => ({ height: 975000 - i, id: blockHash(100 - i),
  timestamp: 1796600000 - i * 600, tx_count: 7, difficulty: 150_000_000_000_000, unknown: '<script>' }));
const txids = Array.from({ length: 7 }, (_, i) => blockHash(200 + i));
const fees = { fastestFee: 4, halfHourFee: 3, hourFee: 2, ignoredField: 'do not expose' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

function fakeSource({ blockData = blocks, feeData = fees, transactionData = txids, status = 200 } = {}) {
  const calls = [];
  return { calls, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url === 'https://mempool.space/api/v1/blocks') return json(blockData, status);
    if (url === 'https://mempool.space/api/v1/fees/recommended') return json(feeData, status);
    if (url === `https://mempool.space/api/block/${blockHash(100)}/txids`) return json(transactionData, status);
    throw new Error(`Unexpected endpoint: ${url}`);
  } };
}

test('returns bounded, immutable mainnet observations from GET-only fixed endpoints', async () => {
  const source = fakeSource();
  const reader = createBitcoinReader({ fetchImpl: source.fetchImpl, now: () => 1796600000000 });
  const result = await reader();
  assert.equal(result.available, true);
  assert.equal(result.source, 'mempool.space');
  assert.equal(result.network, 'bitcoin-mainnet');
  assert.equal(result.observedAt, '2026-12-06T23:33:20.000Z');
  assert.equal(result.blocks.length, 5); assert.equal(result.transactions.length, 5);
  assert.equal(result.latestBlock.txCount, 7);
  assert.deepEqual(result.transactions[0], { id: txids[0], blockHeight: 975000 });
  assert.deepEqual(result.fees, { fastestFee: 4, halfHourFee: 3, hourFee: 2 });
  assert.equal(result.latestBlock.unknown, undefined);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.blocks[0]));
  assert.equal(source.calls.length, 3);
  for (const { url, options } of source.calls) {
    assert.match(url, /^https:\/\/mempool\.space\/api\/(v1\/blocks|v1\/fees\/recommended|block\/[a-f0-9]{64}\/txids)$/);
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit');
    assert.equal(options.body, undefined); assert.ok(options.signal instanceof AbortSignal);
  }
});

test('deduplicates concurrent reads and reuses cache only within TTL', async () => {
  let clock = 1796600000000;
  const source = fakeSource();
  const reader = createBitcoinReader({ fetchImpl: source.fetchImpl, now: () => clock, ttlMs: 15000 });
  const [a, b] = await Promise.all([reader(), reader()]);
  assert.equal(a, b); assert.equal(source.calls.length, 3);
  clock += 14999; assert.equal(await reader(), a); assert.equal(source.calls.length, 3);
  clock += 1; const c = await reader();
  assert.notEqual(c, a); assert.equal(source.calls.length, 6);
});

test('an expired snapshot is not returned when refresh fails', async () => {
  let clock = 1796600000000, failed = false;
  const source = fakeSource();
  const reader = createBitcoinReader({ now: () => clock, ttlMs: 10,
    fetchImpl: (...args) => failed ? Promise.reject(new Error('offline')) : source.fetchImpl(...args) });
  await reader(); clock += 11; failed = true;
  await assert.rejects(reader(), (error) => error instanceof BitcoinNetworkError && error.code === 'BITCOIN_UNAVAILABLE');
  failed = false; assert.equal((await reader()).available, true);
});

test('clock rollback cannot keep an old snapshot live', async () => {
  let clock = 1796600000000;
  const source = fakeSource();
  const reader = createBitcoinReader({ fetchImpl: source.fetchImpl, now: () => clock });
  const first = await reader(); clock -= 60_000;
  assert.notEqual(await reader(), first);
  assert.equal(source.calls.length, 6);
});

test('malformed block IDs cannot become endpoint URLs', async () => {
  const source = fakeSource({ blockData: [{ ...blocks[0], id: '../../wallet/send' }] });
  const reader = createBitcoinReader({ fetchImpl: source.fetchImpl });
  await assert.rejects(reader(), /block hash/);
  assert.equal(source.calls.length, 2);
});

test('rejects malformed block lists, height/order, timestamp, difficulty and tx counts', async () => {
  for (const data of [[], {}, new Array(31).fill(blocks[0]), [{ ...blocks[0], height: 1.5 }],
    [blocks[0], blocks[0]], [{ ...blocks[0], timestamp: -1 }], [{ ...blocks[0], difficulty: -1 }],
    [{ ...blocks[0], tx_count: 0 }], [{ ...blocks[0], tx_count: 50001 }]]) {
    const source = fakeSource({ blockData: data });
    await assert.rejects(createBitcoinReader({ fetchImpl: source.fetchImpl })(), (error) => error.code === 'BAD_RESPONSE');
  }
});

test('rejects non-JSON and unsuccessful HTTP responses', async () => {
  await assert.rejects(createBitcoinReader({ fetchImpl: async () => new Response('maintenance') })(), /not JSON/);
  await assert.rejects(createBitcoinReader({ fetchImpl: fakeSource({ status: 503 }).fetchImpl })(), (error) => error.code === 'UPSTREAM_STATUS');
});

test('rejects malformed, duplicate or incomplete latest-block transaction IDs', async () => {
  for (const data of [null, [], txids.slice(0, 6), ['https://bad.example', ...txids.slice(1)], new Array(7).fill(txids[0])]) {
    const reader = createBitcoinReader({ fetchImpl: fakeSource({ transactionData: data }).fetchImpl });
    await assert.rejects(reader(), (error) => error.code === 'BAD_RESPONSE');
  }
});

test('rejects invalid fee values and does not synthesize fee estimates', async () => {
  for (const feeData of [{}, { ...fees, fastestFee: '4' }, { ...fees, hourFee: -1 }, { ...fees, halfHourFee: 1000001 }]) {
    await assert.rejects(createBitcoinReader({ fetchImpl: fakeSource({ feeData }).fetchImpl })(), /fee/);
  }
});

test('rejects oversized response bodies before exposing data', async () => {
  const fetchImpl = async () => new Response(' '.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(createBitcoinReader({ fetchImpl })(), /size limit/);
});

test('times out even if an upstream ignores abort, then allows retry', async () => {
  let hang = true;
  const source = fakeSource();
  const signals = [];
  const reader = createBitcoinReader({ timeoutMs: 10, fetchImpl: (url, options) => {
    signals.push(options.signal);
    return hang ? new Promise(() => {}) : source.fetchImpl(url, options);
  } });
  await assert.rejects(reader(), (error) => error.code === 'TIMEOUT');
  assert.ok(signals.every((signal) => signal.aborted));
  hang = false; assert.equal((await reader()).available, true);
});

test('constructor and time inputs are bounded', async () => {
  for (const options of [{ ttlMs: -1 }, { ttlMs: 300001 }, { timeoutMs: 0 }, { timeoutMs: 30001 }, { fetchImpl: null }]) {
    assert.throws(() => createBitcoinReader(options));
  }
  await assert.rejects(createBitcoinReader({ now: () => NaN })(), /epoch/);
});

const mempoolTx = { txid: blockHash(300), fee: 450, vsize: 150, value: 250000, ignored: true };

test('recent mempool samples preserve immutable integer data, cache briefly and deduplicate reads', async () => {
  let now = 1796600000000;
  const requests = [];
  const reader = createBitcoinTransactionReader({ now: () => now, fetchImpl: async (url, options) => {
    requests.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    return json(requests.length === 1 ? [mempoolTx] : []);
  } });
  const [result, same] = await Promise.all([reader(), reader()]);
  assert.equal(same, result);
  assert.deepEqual(result, { available: true, source: 'mempool.space', network: 'bitcoin-mainnet',
    observedAt: new Date(now).toISOString(), transactions: [{ txid: mempoolTx.txid, feeSats: 450, vsize: 150, valueSats: 250000 }] });
  assert.ok(Object.isFrozen(result.transactions[0]));
  now += 4_499;
  assert.equal(await reader(), result);
  now++;
  assert.deepEqual((await reader()).transactions, []);
  assert.deepEqual(requests, Array(2).fill('https://mempool.space/api/mempool/recent'));
});

test('recent mempool reader rejects bad, duplicate and oversized payloads', async () => {
  for (const data of [null, [null], [mempoolTx, mempoolTx], [{ ...mempoolTx, txid: '/tx/other' }],
    [{ ...mempoolTx, fee: -1 }], [{ ...mempoolTx, vsize: 0 }], [{ ...mempoolTx, value: 1.5 }]]) {
    await assert.rejects(createBitcoinTransactionReader({ fetchImpl: async () => json(data) })(), { code: 'BAD_RESPONSE' });
  }
  const fetchImpl = async () => new Response(' '.repeat(16 * 1024 + 1));
  await assert.rejects(createBitcoinTransactionReader({ fetchImpl })(), /size limit/);
});
