import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDevnetRounds } from '../server/devnet-rounds.mjs';

const owner = '11111111111111111111111111111111';
const capability = '3'.repeat(64);
const otherCapability = 'a'.repeat(64);
const digest = (token) => createHash('sha256').update(token).digest('hex');
const commit = (requestId, amount = '10000') => ({
  requestId, action: 'commit', roundId: '1',
  positions: ['A', 'B'].map((id) => ({ id, stake: amount, requestedCapFp: '2000000' })),
});
const extract = (id) => ({ requestId: `extract-${id}`, action: 'extract', roundId: '1', id });
const close = { requestId: 'close-a', action: 'close' };

function fixture(overrides = {}) {
  let time = 1000;
  let serialized = null;
  let persistError;
  let verifications = 0;
  const allocation = {
    id: 'devnet-vault:1', owner, playerStake: '100000', houseReserve: '100000',
    expiresAt: time + 60_000, sessionDigest: digest(capability), ...overrides,
  };
  const options = {
    verifyAllocation: async (proof, { sessionDigest }) => {
      verifications++;
      if (proof !== 'verified-chain-receipt' || allocation.sessionDigest !== sessionDigest) throw new Error('Invalid proof.');
      return allocation;
    },
    load: async () => serialized,
    persist: async (contents) => {
      if (persistError) {
        if (persistError.commitUnknown) serialized = contents;
        throw persistError;
      }
      serialized = contents;
    },
    clock: () => time,
    random: () => Buffer.alloc(32, 7),
    queueMs: 10,
    tickMs: 10,
  };
  return {
    allocation,
    create: () => createDevnetRounds(options),
    advance: (delta) => { time += delta; },
    failSave: (error) => { persistError = error; },
    stored: () => serialized,
    verifies: () => verifications,
    open: (ledger) => ledger.open({ token: capability, proof: 'verified-chain-receipt' }),
  };
}

test('verified devnet funding makes both commitments, extractions and withdrawal checkpoint without fresh verification', async () => {
  const f = fixture();
  const ledger = f.create();
  await assert.rejects(ledger.open({ token: otherCapability, proof: 'verified-chain-receipt' }), { status: 403 });
  const { network, snapshot: initial } = await f.open(ledger);
  assert.equal(network, 'devnet');
  assert.equal(initial.balance, 100_000n);
  assert.equal(initial.reserve, 100_000n);
  assert.equal(initial.practice, false);
  const admitted = f.verifies();
  const placed = await ledger.act(capability, commit('commit-a'));
  assert.equal(placed.snapshot.balance, 80_000n);
  assert.equal(placed.snapshot.round.phase, 'queued');
  assert.ok(placed.snapshot.liability > 40_000n);
  assert.deepEqual(await ledger.act(capability, commit('commit-a')), placed);
  await assert.rejects(ledger.act(capability, commit('commit-a', '10001')), { status: 409 });
  await assert.rejects(ledger.act(capability, close), { status: 409 });
  await assert.rejects(ledger.act(capability, extract('A')), { status: 409 });

  f.advance(20);
  const a = await ledger.act(capability, extract('A'));
  assert.equal(a.snapshot.history[0].paid, 10_408n);
  assert.equal(a.snapshot.history[0].receiptId, 'devnet:devnet-vault:1:1:A');
  const b = await ledger.act(capability, extract('B'));
  assert.equal(b.snapshot.balance, 100_816n);
  assert.equal(b.snapshot.reserve, 99_184n);
  assert.equal(b.snapshot.liability, 0n);
  const closed = await ledger.act(capability, close);
  assert.equal(closed.snapshot.canQueue, false);
  assert.deepEqual(closed.checkpoint, { id: f.allocation.id, owner, playerAmount: 100_816n, houseAmount: 99_184n });
  assert.deepEqual((await ledger.act(capability, close)).receipt, closed.receipt);
  assert.deepEqual((await ledger.act(capability, extract('A'))).receipt, a.receipt);
  await assert.rejects(ledger.act(capability, { ...commit('after-close'), roundId: '2' }), { status: 409 });
  assert.equal(f.verifies(), admitted);
  assert.ok(!f.stored().includes(capability));
});

test('rejects an uncovered two-position commitment and reopening the funding epoch', async () => {
  const f = fixture({ houseReserve: '100' });
  const ledger = f.create();
  await f.open(ledger);
  await assert.rejects(ledger.act(capability, commit('underfunded')), { status: 409 });
  assert.equal((await ledger.read(capability)).snapshot.balance, 100_000n);
  assert.equal((await ledger.read(capability)).snapshot.round, null);
  f.allocation.sessionDigest = digest(otherCapability);
  await assert.rejects(ledger.open({ token: otherCapability, proof: 'verified-chain-receipt' }), { status: 409 });
  assert.equal((await f.open(ledger)).snapshot.balance, 100_000n);
});

test('simultaneous commitments cannot overdraw or create a second payout receipt', async () => {
  const f = fixture({ playerStake: '15000' });
  const ledger = f.create();
  await f.open(ledger);
  const a = commit('commit-a');
  a.positions = a.positions.slice(0, 1);
  const b = commit('commit-b');
  b.positions = b.positions.slice(1);
  const results = await Promise.allSettled([ledger.act(capability, a), ledger.act(capability, b)]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.status, 409);
  assert.equal((await ledger.read(capability)).snapshot.balance, 5_000n);

  f.advance(20);
  const [first, replay] = await Promise.all([ledger.act(capability, extract('A')), ledger.act(capability, extract('A'))]);
  assert.deepEqual(first.receipt, replay.receipt);
  assert.equal(first.receipt.paid, '10408');
  assert.equal(replay.snapshot.history.length, 1);
  assert.equal((await ledger.act(capability, close)).checkpoint.playerAmount, 15_408n);
});

test('definite write errors roll back while uncertain writes require restart and preserve action receipt', async () => {
  const f = fixture();
  let ledger = f.create();
  await f.open(ledger);
  const command = commit('commit-a');
  f.failSave(new Error('disk full'));
  await assert.rejects(ledger.act(capability, command), { status: 503 });
  assert.equal((await ledger.read(capability)).snapshot.balance, 100_000n);
  f.failSave(Object.assign(new Error('directory fsync failed'), { commitUnknown: true }));
  await assert.rejects(ledger.act(capability, command), { status: 503 });
  await assert.rejects(ledger.read(capability), { status: 503 });

  f.failSave(undefined);
  ledger = f.create();
  const retry = await ledger.act(capability, command);
  assert.equal(retry.receipt.acceptedAt, 1000);
  assert.equal(retry.snapshot.balance, 80_000n);
  f.advance(20);
  let settled = await ledger.act(capability, extract('A'));
  assert.equal(settled.snapshot.history[0].paid, 10_408n);
  ledger = f.create();
  settled = await ledger.act(capability, extract('B'));
  assert.equal(settled.snapshot.balance, 100_816n);
});

test('a timed-out session cannot accept a fresh commitment before funds become reclaimable', async () => {
  const f = fixture({ expiresAt: 3_000 });
  const ledger = f.create();
  await f.open(ledger);
  f.advance(1_000);
  await assert.rejects(ledger.act(capability, commit('too-late')), { status: 409 });
  assert.equal((await ledger.act(capability, close)).checkpoint.playerAmount, 100_000n);
});

test('an allocation verifier does not hold the action queue', async () => {
  const f = fixture();
  const first = f.create();
  await f.open(first);
  const checkpoint = f.stored();
  let release;
  const ledger = createDevnetRounds({
    verifyAllocation: () => new Promise((resolve) => { release = resolve; }),
    load: async () => checkpoint,
    persist: async () => {},
    clock: () => 1000,
    queueMs: 10,
    tickMs: 10,
  });
  const opening = ledger.open({ token: otherCapability, proof: null });
  const reject = assert.rejects(opening, { status: 403 });
  const committed = await ledger.act(capability, commit('commit-other-rpc'));
  release(null);
  await reject;
  assert.equal(committed.snapshot.balance, 80_000n);
});
