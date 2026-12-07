import test from 'node:test';
import assert from 'node:assert/strict';
import { PracticeSession, INITIAL_BALANCE, INITIAL_RESERVE } from '../lib/practice.mjs';
import { FP, payoutFor } from '../lib/amounts.mjs';
import { canonicalCapFp, slotCollapses, yieldAt } from '../lib/round-math.mjs';

const cache = new Map();
async function hashFor(round, index, collapse = false) {
  const key = `${round}:${index}:${collapse}`;
  if (cache.has(key)) return cache.get(key);
  for (let seed = 0; seed < 20_000; seed++) {
    const bytes = new Uint8Array(32); bytes[0] = seed & 255; bytes[1] = seed >> 8;
    if (await slotCollapses(bytes, BigInt(round), BigInt(index)) === collapse) { cache.set(key, bytes); return bytes; }
  }
  throw new Error('Fixture hash not found');
}
const conserved = (session, total = INITIAL_BALANCE + INITIAL_RESERVE) => {
  const s = session.snapshot; assert.equal(s.balance + s.reserve, total); assert.ok(s.liability <= s.reserve);
};

test('two rigs share one round and collapse stream, but extract independently', async () => {
  const session = new PracticeSession();
  session.queue('A', 1_000n, 2n * FP); session.queue('B', 2_000n, 5n * FP);
  assert.equal(session.snapshot.round.id, 1n); assert.equal(session.snapshot.nextRound, 2n);
  assert.equal(session.snapshot.round.rigs.A.phase, 'queued');
  await session.advance(await hashFor(1, 0)); await session.advance(await hashFor(1, 1));
  session.extract('A');
  const sealed = payoutFor(1_000n, yieldAt(1n));
  assert.equal(session.snapshot.round.rigs.A.amountDue, sealed);
  assert.equal(session.snapshot.round.rigs.B.phase, 'active');
  session.paymentPending('A'); session.pay('A');
  await session.advance(await hashFor(1, 2, true));
  assert.equal(session.snapshot.round.rigs.A.phase, 'paid');
  assert.equal(session.snapshot.round.rigs.B.phase, 'collapsed');
  assert.equal(session.snapshot.round.rigs.A.amountDue, sealed);
  assert.equal(session.snapshot.balance, INITIAL_BALANCE - 3_000n + sealed);
  assert.equal(session.snapshot.round.phase, 'closed');
  conserved(session);
});

test('an instant shared collapse loses both committed stakes exactly once', async () => {
  const s = new PracticeSession(); s.queue('A', 500n, 2n * FP); s.queue('B', 700n, 2n * FP);
  await s.advance(await hashFor(1, 0, true));
  assert.equal(s.snapshot.balance, INITIAL_BALANCE - 1_200n);
  assert.equal(s.snapshot.history.length, 2);
  assert.ok(s.snapshot.history.every((r) => r.kind === 'collapsed' && r.paid === 0n));
  assert.equal(await s.advance(await hashFor(1, 1, true)), false);
  assert.throws(() => s.extract('A')); assert.throws(() => s.pay('B'));
  conserved(s);
});

test('auto extraction uses the canonical produced-slot cap, not typed target', async () => {
  const s = new PracticeSession(); s.queue('A', 1_000n, 2n * FP);
  const cap = canonicalCapFp(2n * FP);
  assert.ok(cap > 2n * FP);
  assert.equal(s.snapshot.round.rigs.A.maximumPayout, payoutFor(1_000n, cap));
  let index = 0;
  while (s.snapshot.round.rigs.A.phase !== 'extractionsealed') {
    await s.advance(await hashFor(1, index++));
    assert.ok(index < 120);
  }
  assert.equal(s.snapshot.round.rigs.A.multiplierFp, cap);
  s.paymentPending('A'); s.pay('A');
  assert.equal(s.snapshot.history[0].paid, payoutFor(1_000n, cap));
  assert.equal(s.snapshot.history[0].kind, 'capped');
  conserved(s);
});

test('combined maximum liabilities bound the second rig and Max calculation', () => {
  const s = new PracticeSession({ initialBalance: 10_000n, initialReserve: 100n });
  s.queue('A', 90n, 2n * FP);
  const before = s.snapshot;
  assert.throws(() => s.queue('B', 20n, 2n * FP), /both rigs/);
  assert.deepEqual(s.snapshot, before);
  const max = s.maximumStake(2n * FP);
  assert.ok(payoutFor(max, canonicalCapFp(2n * FP)) <= before.reserve - before.liability + max);
  assert.ok(payoutFor(max + 1n, canonicalCapFp(2n * FP)) > before.reserve - before.liability + max + 1n);
  s.queue('B', max, 2n * FP);
  conserved(s, 10_100n);
});

test('no late entry, duplicate commit, reset while pending or out-of-order payment', async () => {
  const s = new PracticeSession(); s.queue('A', 100n, 2n * FP);
  assert.throws(() => s.queue('A', 100n, 2n * FP), /already committed/);
  assert.throws(() => s.reset(), /Finish or recover/);
  await s.advance(await hashFor(1, 0));
  assert.throws(() => s.queue('B', 100n, 2n * FP), /has started/);
  assert.throws(() => s.pay('A'), /no pending/);
  s.extract('A'); assert.throws(() => s.pay('A'), /no pending/);
  s.paymentPending('A'); s.pay('A');
  const before = s.snapshot; assert.throws(() => s.pay('A')); assert.deepEqual(s.snapshot, before);
  s.reset(); assert.equal(s.snapshot.balance, INITIAL_BALANCE); assert.equal(s.snapshot.round, null);
});

test('restoring queued or active practice refunds open stakes without resurrecting paid results', async () => {
  const queued = new PracticeSession(); queued.queue('A', 100n, 2n * FP); queued.queue('B', 200n, 2n * FP);
  const recovered = PracticeSession.restore(queued.serialize());
  assert.equal(recovered.snapshot.balance, INITIAL_BALANCE); assert.equal(recovered.snapshot.history.length, 2);
  assert.ok(recovered.snapshot.history.every((r) => r.kind === 'void'));
  assert.deepEqual(PracticeSession.restore(recovered.serialize()).snapshot.history, recovered.snapshot.history);
  const s = new PracticeSession(); s.queue('A', 100n, 2n * FP); s.queue('B', 200n, 2n * FP);
  await s.advance(await hashFor(1, 0)); await s.advance(await hashFor(1, 1)); s.extract('A'); s.paymentPending('A'); s.pay('A');
  const paid = s.snapshot.round.rigs.A.amountDue;
  const restored = PracticeSession.restore(s.serialize());
  assert.equal(restored.snapshot.balance, INITIAL_BALANCE - 100n + paid);
  assert.equal(restored.snapshot.round.rigs.A.kind, 'extracted');
  assert.equal(restored.snapshot.round.rigs.B.kind, 'void');
  conserved(restored);
});

test('restoring a sealed or payment-pending extraction honors exact result once', async () => {
  for (const phase of ['extractionsealed', 'paymentpending']) {
    const s = new PracticeSession(); s.queue('A', 3_000n, 2n * FP);
    await s.advance(await hashFor(1, 0)); await s.advance(await hashFor(1, 1)); s.extract('A');
    if (phase === 'paymentpending') s.paymentPending('A');
    const expected = s.snapshot.round.rigs.A.amountDue;
    const restored = PracticeSession.restore(s.serialize());
    assert.equal(restored.snapshot.balance, INITIAL_BALANCE - 3_000n + expected);
    assert.equal(restored.snapshot.history.length, 1);
    const again = PracticeSession.restore(restored.serialize()); assert.equal(again.snapshot.balance, restored.snapshot.balance);
    conserved(again);
  }
});

test('stale asynchronous advance cannot overwrite recovery or a new round', async () => {
  const s = new PracticeSession(); s.queue('A', 100n, 2n * FP);
  const hash = await hashFor(1, 0);
  const stale = s.advance(hash);
  s.recoverInterrupted(); s.queue('B', 200n, 2n * FP);
  assert.equal(await stale, false);
  assert.equal(s.snapshot.round.id, 2n); assert.equal(s.snapshot.round.index, -1); assert.equal(s.snapshot.round.rigs.B.phase, 'queued');
  conserved(s);
});

test('tampered or incompatible saved accounting is rejected', () => {
  const s = new PracticeSession(); s.queue('A', 100n, 2n * FP);
  for (const edit of [
    (d) => { d.balance = '0'; }, (d) => { d.round.rigs.A.maximumPayout = '1'; },
    (d) => { d.round.rigs.A.capFp = '2000000'; }, (d) => { d.round.hashes = ['f'.repeat(64)]; },
    (d) => { d.schema = 1; }, (d) => { d.reserve = '-1'; },
  ]) { const d = JSON.parse(s.serialize()); edit(d); assert.throws(() => PracticeSession.restore(JSON.stringify(d))); }
  assert.throws(() => s.queue('C', 100n, 2n * FP));
  assert.throws(() => s.queue('B', 1.5, 2n * FP));
});

test('batch commitment puts both positions in one round with one atomic balance change', () => {
  const s = new PracticeSession();
  s.queueMany([{ id: 'A', stake: 1_000n, requestedCapFp: 2n * FP }, { id: 'B', stake: 2_000n, requestedCapFp: 5n * FP }]);
  assert.equal(s.snapshot.round.id, 1n); assert.equal(s.snapshot.nextRound, 2n);
  assert.equal(s.snapshot.round.rigs.A.phase, 'queued'); assert.equal(s.snapshot.round.rigs.B.phase, 'queued');
  assert.equal(s.snapshot.balance, INITIAL_BALANCE - 3_000n);
  assert.equal(s.snapshot.liability, payoutFor(1_000n, canonicalCapFp(2n * FP)) + payoutFor(2_000n, canonicalCapFp(5n * FP)));
  conserved(s);
});

test('an invalid second commitment cannot consume the first stake or allocate a round', () => {
  const valid = { id: 'A', stake: 1_000n, requestedCapFp: 2n * FP };
  for (const invalid of [
    { id: 'B', stake: 0n, requestedCapFp: 2n * FP }, { id: 'B', stake: 1.5, requestedCapFp: 2n * FP },
    { id: 'A', stake: 100n, requestedCapFp: 2n * FP }, { id: 'C', stake: 100n, requestedCapFp: 2n * FP },
    { id: 'B', stake: 100n, requestedCapFp: 101n * FP }, { id: 'B', stake: INITIAL_BALANCE, requestedCapFp: 2n * FP },
  ]) {
    const s = new PracticeSession(), before = s.serialize();
    assert.throws(() => s.queueMany([valid, invalid]));
    assert.equal(s.serialize(), before);
  }
  const s = new PracticeSession({ initialBalance: 1_000n, initialReserve: 100n });
  const before = s.serialize();
  assert.throws(() => s.queueMany([{ id: 'A', stake: 90n, requestedCapFp: 2n * FP }, { id: 'B', stake: 90n, requestedCapFp: 2n * FP }]), /both rigs/);
  assert.equal(s.serialize(), before);
});

test('batch rejects duplicates and late entry without disturbing committed positions', async () => {
  const batch = [{ id: 'A', stake: 100n, requestedCapFp: 2n * FP }, { id: 'B', stake: 200n, requestedCapFp: 2n * FP }];
  const s = new PracticeSession(); s.queueMany(batch);
  let before = s.serialize(); assert.throws(() => s.queueMany(batch)); assert.equal(s.serialize(), before);
  await s.advance(await hashFor(1, 0)); before = s.serialize();
  assert.throws(() => s.queueMany(batch), /has started/); assert.equal(s.serialize(), before);
});
