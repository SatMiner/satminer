import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { FP, payoutFor } from '../lib/amounts.mjs';
import { canonicalCapFp, slotCollapses, yieldAt } from '../lib/round-math.mjs';
import { INITIAL_BALANCE } from '../lib/practice.mjs';
import { createMiningLedger } from '../server/mining-ledger.mjs';

const QUEUE_MS = 2_500;
const TICK_MS = 440;
const position = (id, stake = 100n, requestedCapFp = 2n * FP) => ({
  id, stake: String(stake), requestedCapFp: String(requestedCapFp),
});
const commit = (roundId, ...positions) => ({ requestId: randomUUID(), action: 'commit', roundId: String(roundId), positions });
const extract = (roundId, id) => ({ requestId: randomUUID(), action: 'extract', roundId: String(roundId), id });
const reset = () => ({ requestId: randomUUID(), action: 'reset' });

async function drawFor(roundId, layer, collapse) {
  const hash = new Uint8Array(32);
  const view = new DataView(hash.buffer);
  for (let i = 0; i < 10_000; i++) {
    view.setUint32(0, i);
    if (await slotCollapses(hash, roundId, BigInt(layer)) === collapse) return hash;
  }
  throw new Error(`No fixture draw for round ${roundId}, layer ${layer}`);
}

function fixture(t, options = {}) {
  let now = 100_000, journal = null, failure = null;
  const hashes = [];
  const openLedger = () => {
    const ledger = createMiningLedger({
      clock: () => now, queueMs: QUEUE_MS, tickMs: TICK_MS, autostart: false,
      random: () => {
        assert.ok(hashes.length > 0, 'An unexpected server draw was requested');
        return hashes.shift();
      },
      load: async () => journal,
      persist: async (contents) => {
        if (failure === 'before-write') throw new Error('fixture interrupted before writing');
        journal = contents;
        if (failure === 'after-write') throw Object.assign(new Error('fixture interrupted after writing'), { commitUnknown: true });
      },
      ...options,
    });
    t.after(() => ledger.close());
    return ledger;
  };
  return {
    openLedger,
    failWrites: (value) => { failure = value; },
    advance: (ms) => { now += ms; },
    draws: (...values) => hashes.push(...values),
  };
}

test('session and request limits fail closed while existing requests can still replay', async (t) => {
  const ledger = fixture(t, { maxAccounts: 1, maxRequests: 1 }).openLedger();
  const { token, snapshot } = await ledger.open();
  await assert.rejects(ledger.open(), { status: 429 });
  await assert.rejects(ledger.read('0'.repeat(64)), { status: 401 });
  await assert.rejects(ledger.act(token, commit(snapshot.nextRound, position('A', 1n << 64n))), { status: 400 });
  const action = commit(snapshot.nextRound, position('A'));
  const allowed = await ledger.act(token, action);
  await assert.rejects(ledger.act(token, commit(snapshot.nextRound, position('B'))), { status: 429 });
  const replay = await ledger.act(token, action);
  assert.equal(replay.balance, allowed.balance);
  assert.equal(replay.round.rigs.B.phase, 'ready');
});

test('expiration reclaims inactive practice sessions on admission without dropping open positions', async (t) => {
  const f = fixture(t, { maxAccounts: 1, idleAccountMs: 2_000 });
  let ledger = f.openLedger();
  const { token, snapshot } = await ledger.open();
  await ledger.act(token, commit(snapshot.nextRound, position('A')));
  f.advance(2_001);
  assert.ok((await ledger.read(token)).pending);
  await assert.rejects(ledger.open(), { status: 429 });
  await ledger.close();

  ledger = f.openLedger();
  assert.ok(Number.isSafeInteger((await ledger.ready()).serverTime));
  await assert.rejects(ledger.read(token), { status: 401 });
  const fresh = await ledger.open();
  assert.notEqual(fresh.token, token);
  assert.equal(fresh.snapshot.balance, INITIAL_BALANCE);
  assert.equal(fresh.snapshot.reserve, snapshot.reserve);
  assert.equal(fresh.snapshot.liability, 0n);
});

test('parallel retries commit both positions exactly once and bind the request ID to its inputs', async (t) => {
  const ledger = fixture(t).openLedger();
  const { token, snapshot } = await ledger.open();
  const action = commit(snapshot.nextRound, position('A', 100n), position('B', 200n));
  const replies = await Promise.all([ledger.act(token, action), ledger.act(token, action)]);
  for (const result of replies) {
    assert.equal(result.round.id, snapshot.nextRound);
    assert.equal(result.round.rigs.A.phase, 'queued');
    assert.equal(result.round.rigs.B.phase, 'queued');
    assert.equal(result.balance, INITIAL_BALANCE - 300n);
    assert.ok(result.queueDeadline > 0);
  }
  await assert.rejects(ledger.act(token, { ...action, positions: [position('A', 5n)] }), { status: 409 });
  assert.equal((await ledger.read(token)).balance, INITIAL_BALANCE - 300n);
});

test('malformed or unfunded second positions never commit the first one', async (t) => {
  const ledger = fixture(t, { initialBalance: 200n, initialReserve: 110n }).openLedger();
  const { token, snapshot } = await ledger.open();
  await assert.rejects(ledger.act(token, commit(snapshot.nextRound, position('A'), { ...position('B'), stake: '1.5' })), { status: 400 });
  await assert.rejects(ledger.act(token, commit(snapshot.nextRound, position('A'), position('B'))), { status: 409 });
  const current = await ledger.read(token);
  assert.equal(current.balance, snapshot.balance);
  assert.equal(current.nextRound, snapshot.nextRound);
  assert.equal(current.round, null);
});

test('concurrent accounts cannot reserve the same funds and extraction releases unused capacity', async (t) => {
  const f = fixture(t, { initialBalance: 100n, initialReserve: 180n });
  const ledger = f.openLedger();
  const accounts = [await ledger.open(), await ledger.open()];
  const commands = accounts.map(({ snapshot }) => commit(snapshot.nextRound, position('A')));
  const results = await Promise.allSettled(accounts.map(({ token }, index) => ledger.act(token, commands[index])));
  const winner = results.findIndex((result) => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  const available = 1 - winner;
  assert.equal(results[available].status, 'rejected');
  assert.equal(results[available].reason.status, 409);
  assert.equal((await ledger.read(accounts[available].token)).balance, 100n);

  const roundId = results[winner].value.round.id;
  f.draws(await drawFor(roundId, 0, false));
  f.advance(QUEUE_MS);
  const paid = await ledger.act(accounts[winner].token, extract(roundId, 'A'));
  assert.equal(paid.round.rigs.A.phase, 'paid');
  assert.equal(paid.balance, 100n);
  const next = await ledger.act(accounts[available].token, commit(accounts[available].snapshot.nextRound, position('A')));
  assert.equal(next.balance, 0n);
  assert.equal(next.round.rigs.A.phase, 'queued');
});

test('failed persistence never acknowledges a debit and the same request retries once', async (t) => {
  const f = fixture(t);
  const ledger = f.openLedger();
  const { token, snapshot } = await ledger.open();
  const action = commit(snapshot.nextRound, position('A'));

  f.failWrites('before-write');
  await assert.rejects(ledger.act(token, action), { status: 503 });
  f.failWrites(null);
  const before = await ledger.read(token);
  assert.equal(before.balance, snapshot.balance);
  assert.equal(before.round, null);

  const after = await ledger.act(token, action);
  assert.equal(after.balance, INITIAL_BALANCE - 100n);
  assert.equal((await ledger.act(token, action)).balance, after.balance);
});

test('an ambiguous write fails closed until the ledger can recover from disk', async (t) => {
  const f = fixture(t);
  const original = f.openLedger();
  const { token, snapshot } = await original.open();
  const action = commit(snapshot.nextRound, position('A'));
  f.failWrites('after-write');
  await assert.rejects(original.act(token, action), { status: 503 });
  f.failWrites(null);
  await assert.rejects(original.read(token), { status: 503 });
  await assert.rejects(original.act(token, action), { status: 503 });
  await original.close();

  const restored = f.openLedger();
  const replay = await restored.act(token, action);
  assert.equal(replay.balance, snapshot.balance);
  assert.equal(replay.round.rigs.A.kind, 'void');
  assert.equal(replay.history.length, 1);
});

test('a delayed first submission expires while a previously applied request can still be retried', async (t) => {
  const f = fixture(t, { maxRequests: 1 });
  const ledger = f.openLedger();
  const { token, snapshot } = await ledger.open();
  const expiresAt = snapshot.serverTime + 100;
  const timed = (id) => ({ ...commit(snapshot.nextRound, position(id)), requestId: `${expiresAt}.${randomUUID()}`, expiresAt });
  const action = timed('A');
  const committed = await ledger.act(token, action);

  f.advance(101);
  await assert.rejects(ledger.act(token, timed('B')), { status: 409 });
  const replay = await ledger.act(token, action);
  assert.equal(replay.balance, committed.balance);
  assert.equal(replay.round.rigs.A.phase, 'queued');
  assert.equal(replay.round.rigs.B.phase, 'ready');

  const fresh = await ledger.act(token, commit(snapshot.nextRound, position('B')));
  assert.equal(fresh.balance, INITIAL_BALANCE - 200n);
  assert.equal(fresh.round.rigs.B.phase, 'queued');
  await assert.rejects(ledger.act(token, action), { status: 409 });
  await assert.rejects(ledger.act(token, { ...action, expiresAt: expiresAt + 1_000 }), { status: 400 });
  assert.equal((await ledger.read(token)).balance, fresh.balance);
});

test('authoritative time advances independently of the browser and pays only an in-time extraction', async (t) => {
  const f = fixture(t);
  const ledger = f.openLedger();
  const { token, snapshot } = await ledger.open();
  const roundId = snapshot.nextRound;
  await ledger.act(token, commit(roundId, position('A', 1_000n), position('B', 2_000n)));
  f.draws(await drawFor(roundId, 0, false), await drawFor(roundId, 1, false), await drawFor(roundId, 2, true));
  f.advance(QUEUE_MS + TICK_MS);

  const action = extract(roundId, 'A');
  const paid = await ledger.act(token, action);
  const expected = payoutFor(1_000n, yieldAt(1n));
  assert.equal(paid.round.index, 1);
  assert.equal(paid.round.rigs.A.phase, 'paid');
  assert.equal(paid.round.rigs.A.amountDue, expected);
  assert.equal(paid.round.rigs.B.phase, 'active');
  assert.equal(paid.balance, INITIAL_BALANCE - 3_000n + expected);
  assert.equal(paid.history.length, 1);

  f.advance(TICK_MS);
  await assert.rejects(ledger.act(token, extract(roundId, 'B')), { status: 409 });
  const closed = await ledger.act(token, action);
  assert.equal(closed.round.rigs.A.phase, 'paid');
  assert.equal(closed.round.rigs.B.phase, 'collapsed');
  assert.equal(closed.balance, paid.balance);
  assert.equal(closed.history.length, 2);
});

test('an extraction received before collapse remains in time when another account is writing', { timeout: 2_000 }, async (t) => {
  let notifyWrite, allowWrite;
  let writeGate = null;
  const writeStarted = new Promise((resolve) => { notifyWrite = resolve; });
  const releaseWrite = new Promise((resolve) => { allowWrite = resolve; });
  const f = fixture(t, {
    async persist() {
      if (!writeGate) return;
      const gate = writeGate;
      writeGate = null;
      notifyWrite();
      await gate;
    },
  });
  const ledger = f.openLedger();
  const miner = await ledger.open();
  const other = await ledger.open();
  const roundId = miner.snapshot.nextRound;
  await ledger.act(miner.token, commit(roundId, position('A')));
  f.draws(await drawFor(roundId, 0, false), await drawFor(roundId, 1, true));
  f.advance(QUEUE_MS);
  await ledger.read(miner.token);

  writeGate = releaseWrite;
  const first = ledger.act(other.token, commit(other.snapshot.nextRound, position('A')));
  await writeStarted;
  const waitingExtract = ledger.act(miner.token, extract(roundId, 'A'));
  f.advance(TICK_MS);
  allowWrite();
  const [, paid] = await Promise.all([first, waitingExtract]);
  assert.equal(paid.round.rigs.A.kind, 'extracted');
  assert.equal(paid.round.rigs.A.extractionIndex, 0);
  assert.equal(paid.balance, INITIAL_BALANCE);
});

test('server advances capped positions and credits the exact canonical cap without an extract request', async (t) => {
  const f = fixture(t);
  const ledger = f.openLedger();
  const { token, snapshot } = await ledger.open();
  const roundId = snapshot.nextRound;
  const cap = canonicalCapFp(2n * FP);
  let layer = 0;
  for (; yieldAt(BigInt(layer)) < cap; layer++) f.draws(await drawFor(roundId, layer, false));
  f.draws(await drawFor(roundId, layer, false));
  await ledger.act(token, commit(roundId, position('A', 1_000n)));
  f.advance(QUEUE_MS + TICK_MS * layer);
  const paid = await ledger.read(token);
  assert.equal(paid.round.rigs.A.phase, 'paid');
  assert.equal(paid.history.length, 1);
  assert.equal(paid.history[0].kind, 'capped');
  assert.equal(paid.history[0].multiplierFp, cap);
  assert.equal(paid.balance, INITIAL_BALANCE - 1_000n + payoutFor(1_000n, cap));
});

test('server timer closes abandoned rounds without a read or action', { timeout: 2_000 }, async (t) => {
  let resolveClosed, collapseHash;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  const ledger = createMiningLedger({
    queueMs: 20, tickMs: 20,
    random: () => collapseHash,
    persist: (contents) => {
      if (contents.includes('"collapsed"')) resolveClosed();
    },
  });
  t.after(() => ledger.close());
  const { token, snapshot } = await ledger.open();
  collapseHash = await drawFor(snapshot.nextRound, 0, true);
  await ledger.act(token, commit(snapshot.nextRound, position('A')));
  const timeout = setTimeout(() => resolveClosed(false), 1_000);
  try { assert.notEqual(await closed, false, 'the server timer did not close the abandoned round'); }
  finally { clearTimeout(timeout); }
  const current = await ledger.read(token);
  assert.equal(current.round.phase, 'closed');
  assert.equal(current.history[0].kind, 'collapsed');
});

test('restart preserves a lost extraction response, refunds unfinished positions and never reuses the round ID', async (t) => {
  const f = fixture(t);
  const before = f.openLedger();
  const { token, snapshot } = await before.open();
  const roundId = snapshot.nextRound;
  const originalCommit = commit(roundId, position('A', 1_000n), position('B', 2_000n));
  await before.act(token, originalCommit);
  f.draws(await drawFor(roundId, 0, false), await drawFor(roundId, 1, false));
  f.advance(QUEUE_MS + TICK_MS);
  const action = extract(roundId, 'A');
  await before.act(token, action);
  await before.close();

  const after = f.openLedger();
  const result = await after.act(token, action);
  assert.equal(result.round.rigs.A.kind, 'extracted');
  assert.equal(result.round.rigs.B.kind, 'void');
  assert.equal(result.balance, INITIAL_BALANCE - 1_000n + payoutFor(1_000n, yieldAt(1n)));
  assert.equal(result.history.length, 2);
  await after.act(token, reset());
  const duplicate = await after.act(token, originalCommit);
  assert.equal(duplicate.balance, INITIAL_BALANCE);
  assert.equal(duplicate.round, null);
  await assert.rejects(after.act(token, commit(roundId, position('B'))), { status: 409 });
  const fresh = await after.act(token, commit(duplicate.nextRound, position('B')));
  assert.ok(fresh.round.id > roundId);
});
