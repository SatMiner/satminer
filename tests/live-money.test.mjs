import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createLiveMoney } from '../server/live-money.mjs';
import { createLiveHandler, serveLiveGateway } from '../server/live-transport.mjs';

const owner = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';
const capability = '8'.repeat(64);
const digest = createHash('sha256').update(capability).digest('hex');
const store = () => {
  let state;
  return { load: () => state, persist: (value) => { state = value; } };
};

function fixture() {
  let time = 1_000;
  let paused = false;
  let verification = 'pending';
  let builds = 0;
  let reads = 0;
  let state = null;
  const transfersStore = store();
  const roundsStore = store();
  const sent = [];
  const build = (kind, args) => {
    builds++;
    return {
      transaction: `unsigned-${kind}`, outAmount: args.amount ?? '0', minimumOutput: args.amount ?? '0',
      feeLamports: '5000', rentLamports: '1000',
      plan: { lastValidBlockHeight: 200, kind, allocationStake: args.allocation?.stake, args },
    };
  };
  const vault = {
    readConfig: () => ({ slot: 30, paused, houseFree: '1200000' }),
    readUser: () => { reads++; return state; },
    getSlot: () => 30,
    buildDeposit: (args) => build('deposit', args),
    buildWithdrawal: (args) => build('withdrawal', args),
    buildAllocation: (args) => build('allocation', args),
    buildRefund: (args) => build('refund', args),
    buildSettlement: (args) => build('settlement', args),
    inspectSigned({ transaction, plan }) {
      if (transaction !== `signed-${plan.kind}`) throw new Error('Message mismatch');
      return { signature: `sig-${plan.kind}` };
    },
    async sendSigned(bytes) {
      assert.ok(transfersStore.load().includes(bytes), 'must persist signed bytes before broadcast');
      sent.push(bytes);
      throw new Error('RPC outcome unknown');
    },
    async verifyTransaction({ plan }) { return { status: verification, amount: plan.args.amount, user: state }; },
  };
  return {
    open: () => createLiveMoney({ vault, transfersStore, roundsStore, signSettlement: async () => 'signed-settlement',
      verifyDeployment: async () => {}, now: () => time }),
    state: (value) => { state = value; }, events: sent, reads: () => reads, builds: () => builds,
    confirmed: () => { verification = 'finalized'; }, pause: () => { paused = true; }, advance: (ms) => { time += ms; },
  };
}

const quote = { kind: 'deposit', asset: 'WBTC', amount: '1000', owner, sessionDigest: digest };
const funded = { slot: 30, free: '500', stake: '1000', reserve: '10000', epoch: '1', expiry: '1080', digest };

test('a signed funding transaction persists once, survives restart and confirms exact credited amount', async () => {
  const test = fixture();
  let service = test.open();
  await service.ready();
  assert.equal((await service.status(owner)).free, '0');
  const prepared = await service.prepare(quote);
  assert.equal(prepared.allocationStake, '1000');
  await assert.rejects(service.submit({ id: prepared.id, transaction: 'signed-unknown' }), { status: 400 });
  assert.equal(test.events.length, 0);
  const transaction = { id: prepared.id, transaction: 'signed-deposit' };
  const pending = await service.submit(transaction);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.signature, 'sig-deposit');
  service = test.open();
  assert.deepEqual(await service.submit(transaction), pending);
  await service.tick();
  assert.deepEqual(test.events, ['signed-deposit', 'signed-deposit']);
  test.state(funded);
  test.confirmed();
  await service.tick();
  assert.equal((await service.receipt(prepared.id)).credited, '1000');
  assert.equal((await service.receipt(prepared.id)).state, 'finalized');
  assert.equal(test.builds(), 1);
});

test('operator checkpoints recover from the round journal and continue when deposits are paused', async () => {
  const test = fixture();
  test.state(funded);
  let service = test.open();
  const initial = await service.open({ token: capability, proof: { owner, epoch: '1' } });
  assert.equal(initial.snapshot.balance, 1000n);
  const reads = test.reads();
  const closed = await service.act(capability, { action: 'close', requestId: 'close-1' });
  assert.equal(test.reads(), reads);
  assert.deepEqual(await service.receipt(closed.settlement.id), closed.settlement);
  assert.equal(closed.settlement.state, 'queued');
  service = test.open();
  test.pause();
  assert.equal((await service.health()).acceptingDeposits, false);
  await assert.rejects(service.prepare(quote), { status: 503 });
  const withdrawal = await service.prepare({ owner, kind: 'withdraw', asset: 'WBTC', amount: '500' });
  assert.equal(withdrawal.transaction, 'unsigned-withdrawal');
  await service.tick();
  assert.equal((await service.receipt(closed.settlement.id)).state, 'pending');
  test.confirmed();
  await service.tick();
  assert.equal((await service.receipt(closed.settlement.id)).state, 'finalized');
});

test('expired quotes never broadcast and automatic checkpoints handle inactive sessions', async () => {
  const test = fixture();
  const service = test.open();
  await service.ready();
  const prepared = await service.prepare(quote);
  test.advance(30_001);
  await assert.rejects(service.submit({ id: prepared.id, transaction: 'signed-deposit' }), { status: 409 });
  test.state(funded);
  await service.open({ token: capability, proof: { owner, epoch: '1' } });
  test.advance(256_000);
  await service.tick();
  assert.deepEqual(test.events, ['signed-settlement']);
});

test('late live commits fail, and retrying a previously accepted action preserves its receipt', async () => {
  const test = fixture();
  const service = test.open();
  test.state(funded);
  await service.ready();
  await service.open({ token: capability, proof: { owner, epoch: '1' } });
  const request = { action: 'commit', requestId: 'first-live-commit', roundId: '1', expiresAt: 2_000,
    positions: [{ id: 'A', stake: '100', requestedCapFp: '2000000' }] };
  const accepted = await service.act(capability, request);
  test.advance(1_100);
  assert.deepEqual((await service.act(capability, request)).receipt, accepted.receipt);
  await assert.rejects(service.act(capability, { ...request, requestId: 'stale-new' }), { status: 409 });
  assert.equal((await service.snapshot(capability)).snapshot.balance, 900n);
});

function mockResponse() {
  return { headers: {}, setHeader(key, value) { this.headers[key] = value; },
    end(value) { this.data = JSON.parse(Buffer.from(value ?? '').toString() || '{}'); } };
}

test('live origin only serves authenticated exact paths and validates browser gateway origin', async () => {
  const key = 'e'.repeat(64);
  const route = createLiveHandler({ money: { status: (address) => ({ owner: address }) }, key });
  const request = { headers: {}, method: 'GET', url: `/api/live/status?owner=${owner}`, resume() {} };
  let response = mockResponse();
  await route(request, response);
  assert.equal(response.statusCode, 403);
  request.headers['x-satminer-live-key'] = key;
  response = mockResponse();
  await route(request, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.data.owner, owner);
  response = mockResponse();
  request.headers.host = 'spoof.invalid';
  await serveLiveGateway(request, response, 'status', { origin: 'https://origin.invalid', key }, () => {
    assert.fail('Cross-origin request reached the backend');
  });
  assert.equal(response.statusCode, 403);
});
