import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAppServer } from '../server.mjs';
import { createMiningLedger } from '../server/mining-ledger.mjs';
import { createMiningStore } from '../server/mining-store.mjs';

test('wallet balance requests stay same-origin, bounded and uncached', async () => {
  const address = '11111111111111111111111111111111';
  const snapshot = { balances: { SOL: '10', USDC: '20', WBTC: '30' }, slots: { SOL: 1, USDC: 2, WBTC: 2 }, observedAt: new Date().toISOString() };
  const seen = [];
  const server = createAppServer({ walletStatsReader: async (key) => { seen.push(key); return snapshot; } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const endpoint = base + '/api/wallet/stats';
  const post = (body, origin = base) => fetch(endpoint, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await fetch(endpoint)).status, 405);
    assert.equal((await post({ address }, 'https://example.test')).status, 403);
    assert.equal((await post({ address, value: 1 })).status, 400);
    assert.equal((await post({ address: 'x'.repeat(129) })).status, 413);
    assert.deepEqual(seen, []);
    const response = await post({ address });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), snapshot);
    assert.deepEqual(seen, [address]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('practice HTTP isolates browser accounts and resumes acknowledged state after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'satminer-ledger-test-'));
  const file = join(directory, 'journal', 'ledger.json');
  let server;
  let base;
  async function start() {
    server = createAppServer({ miningLedger: createMiningLedger({ ...createMiningStore(file), queueMs: 30_000 }) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  function post(path, input, cookie, origin = base) {
    return fetch(`${base}/api/practice/ledger${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(input),
    });
  }
  try {
    await start();
    assert.equal((await fetch(`${base}/api/practice/ledger`)).status, 401);
    assert.equal((await post('/session', {}, null, 'http://example.test')).status, 403);
    assert.equal((await post('/session', { value: 'x'.repeat(2050) })).status, 413);
    const first = await post('/session', {});
    assert.equal(first.status, 200);
    const fullCookie = first.headers.get('set-cookie');
    assert.match(fullCookie, /HttpOnly; SameSite=Strict; Path=\/api\/practice\/ledger/);
    const cookie = fullCookie.split(';')[0];
    const { snapshot: initial, serverTime } = await first.json();
    assert.equal(initial.balance, '100000');
    assert.ok(Number.isSafeInteger(serverTime));
    const expiresAt = serverTime + 15_000;
    const action = { requestId: `${expiresAt}.${randomUUID()}`, expiresAt, action: 'commit', roundId: initial.nextRound, positions: [
      { id: 'A', stake: '1000', requestedCapFp: '2000000' }, { id: 'B', stake: '1000', requestedCapFp: '2000000' },
    ] };
    const accepted = await post('/actions', action, cookie);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).snapshot.balance, '98000');
    const replay = await post('/actions', action, cookie);
    assert.equal((await replay.json()).snapshot.balance, '98000');
    assert.equal((await post('/actions', { ...action, positions: action.positions.slice(0, 1) }, cookie)).status, 409);
    const second = await post('/session', {});
    assert.notEqual(second.headers.get('set-cookie').split(';')[0], cookie);
    assert.equal((await second.json()).snapshot.balance, initial.balance);
    assert.equal((await fetch(`${base}/.practice-ledger/ledger.json`)).status, 404);
    await new Promise((resolve) => server.close(resolve));
    await start();
    const resumed = await post('/session', {}, cookie);
    assert.equal(resumed.headers.get('set-cookie'), null);
    const { snapshot: restored } = await resumed.json();
    assert.equal(restored.balance, initial.balance);
    assert.deepEqual(restored.history.map((receipt) => receipt.kind), ['void', 'void']);
    const retry = await post('/actions', action, cookie);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).snapshot.history.length, 2);
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
test('preview serves only public assets and never enables live mode',async()=>{
  const server=createAppServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const home=await fetch(base);assert.equal(home.status,200);assert.match(await home.text(),/SatMiner/);assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    const health=await fetch(base+'/health');assert.equal((await health.json()).liveEnabled,false);
    const blocked=await fetch(base+'/%2e%2e%2fAGENTS.md');assert.equal(blocked.status,404);
    const post=await fetch(base+'/',{method:'POST'});assert.equal(post.status,405);
    const lib=await fetch(base+'/lib/round-math.mjs');assert.equal(lib.status,200);assert.match(lib.headers.get('content-type'),/javascript/);
    const head=await fetch(base+'/',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
    for (const [path,title] of [['/mine','SatMiner mining console'],['/brand','Brand kit']]) {
      const page = await fetch(base+path);
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes(title));
      const legacy = await fetch(`${base}${path}.html?mode=local`, { redirect: 'manual' });
      assert.equal(legacy.status, 308);
      assert.equal(legacy.headers.get('location'), `${path}?mode=local`);
    }
  }finally{await new Promise(r=>server.close(r));}
});

test('Bitcoin endpoint returns read-only data and HEAD does not fetch upstream',async()=>{
  let calls=0;
  const snapshot={available:true,network:'bitcoin-mainnet',source:'mempool.space',blocks:[]};
  const server=createAppServer({bitcoinReader:async()=>{calls++;return snapshot;}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url=`http://127.0.0.1:${server.address().port}/api/bitcoin/network`;
  try{
    const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(calls,0);
    const response=await fetch(url);assert.equal(response.status,200);assert.deepEqual(await response.json(),snapshot);assert.equal(calls,1);
    const post=await fetch(url,{method:'POST'});assert.equal(post.status,405);assert.equal(calls,1);
  }finally{await new Promise(r=>server.close(r));}
});

test('Bitcoin endpoint reports unavailable without exposing upstream errors',async()=>{
  const server=createAppServer({bitcoinReader:async()=>{throw new Error('upstream detail');}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/bitcoin/network`);
    assert.equal(response.status,503);
    assert.deepEqual(await response.json(),{available:false,network:'bitcoin-mainnet',message:'Bitcoin network data unavailable.'});
  }finally{await new Promise(r=>server.close(r));}
});

test('mempool endpoint is read-only and isolated from the confirmed-block endpoint', async () => {
  const snapshot = { available: true, network: 'bitcoin-mainnet', transactions: [] };
  let reads = 0;
  const server = createAppServer({
    bitcoinTransactionReader: async () => { if (++reads > 1) throw new Error('upstream down'); return snapshot; },
    bitcoinReader: async () => ({ available: true, blocks: [] }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/bitcoin`;
  try {
    assert.equal((await fetch(`${base}/transactions`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/transactions`, { method: 'POST' })).status, 405);
    assert.equal(reads, 0);
    assert.deepEqual(await (await fetch(`${base}/transactions`)).json(), snapshot);
    assert.equal((await fetch(`${base}/transactions`)).status, 503);
    assert.deepEqual(await (await fetch(`${base}/network`)).json(), { available: true, blocks: [] });
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('USD estimates endpoint is GET-only and HEAD never calls the price source',async()=>{
  let calls=0;
  const quote={available:true,asset:'WBTC',usdMicros:'47038940000'};
  const server=createAppServer({priceReader:async()=>{calls++;return quote;}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url=`http://127.0.0.1:${server.address().port}/api/wbtc/price`;
  try{
    assert.equal((await fetch(url,{method:'HEAD'})).status,200);assert.equal(calls,0);
    assert.deepEqual(await (await fetch(url)).json(),quote);assert.equal(calls,1);
    assert.equal((await fetch(url,{method:'POST'})).status,405);assert.equal(calls,1);
  }finally{await new Promise(r=>server.close(r));}
});
