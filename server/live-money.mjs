import { createHash, randomUUID } from 'node:crypto';
import { assertU64 } from '../lib/amounts.mjs';
import { assertPublicKey } from '../lib/wbtc.mjs';
import { createDevnetRounds } from './devnet-rounds.mjs';
import { createLiveHistory } from './live-history.mjs';

const network = 'mainnet-beta';
const maxStake = 100_000n;
const sessionSlots = 1_050n;
const quoteLifetime = 30_000;
const transferRetention = 7 * 86_400_000;
const settlementMargin = 200n;
const digestPattern = /^[a-f0-9]{64}$/;
const transferId = /^(?:[a-f0-9-]{36}|settlement:[1-9A-HJ-NP-Za-km-z]{32,44}:[1-9][0-9]{0,19})$/;
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const min = (a, b) => a < b ? a : b;

function amount(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) throw fail(400, 'Enter a positive amount.');
  try { return assertU64(BigInt(value)); } catch { throw fail(400, 'Amount is too large.'); }
}

function publicReceipt(record) {
  const { id, kind, owner, state, signature, credited, epoch } = record;
  return { id, kind, owner, state, signature, credited, epoch };
}

function historyReceipt(record) {
  const { id, owner, kind, state, signature, createdAt, submittedAt, finalizedAt } = record;
  const amount = record.credited ?? record.amount ?? (record.plan?.kind === 'deposit'
    ? record.plan.asset === 'WBTC' ? record.plan.amount : undefined : record.plan?.amount);
  return { id, owner, kind, state, signature, amount, createdAt, submittedAt, finalizedAt };
}

// The signed bytes and their immutable message plan reach durable storage before
// the first submission. A worker may recover the same signature after restart.
function createTransfers(store, now) {
  let records;
  let queue = Promise.resolve();
  let uncertain = false;
  function run(operation) {
    const work = queue.then(async () => {
      if (uncertain) throw fail(503, 'Transfer storage requires recovery.');
      if (!records) {
        const raw = await store.load();
        const saved = raw ? JSON.parse(raw) : { schema: 1, network, records: [] };
        if (saved.schema !== 1 || saved.network !== network || !Array.isArray(saved.records)) {
          throw new Error('Invalid mainnet transfer journal.');
        }
        records = new Map(saved.records.map((record) => [record.id, record]));
        if (records.size !== saved.records.length) throw new Error('Duplicate transfer record.');
      }
      return operation(records);
    });
    queue = work.catch(() => {});
    return work;
  }
  return {
    ready: () => run(() => true),
    get: (id) => run((book) => book.get(id)),
    outstanding: () => run((book) => [...book.values()].filter((item) => item.state === 'pending')),
    history: (owner) => run(async (book) => {
      const active = [...book.values()].filter((item) => item.owner === owner && item.state !== 'prepared').map(historyReceipt);
      const archived = await store.history?.(owner) ?? [];
      return [...new Map([...archived, ...active].map((item) => [item.id, item])).values()];
    }),
    change: (id, update) => run(async (book) => {
      const previous = book.get(id);
      const updated = update(previous);
      if (updated === previous) return previous;
      const time = now();
      const next = { ...updated, createdAt: updated.createdAt ?? previous?.createdAt ?? time };
      if (next.signature && [...book.values()].some((entry) => entry.id !== id && entry.signature === next.signature)) {
        throw fail(409, 'This transaction is already tracked. Check the existing transfer.');
      }
      const copy = new Map(book);
      const archived = [];
      for (const [key, item] of copy) {
        if (item.state === 'prepared' && item.expiresAt <= time) copy.delete(key);
        if (store.history && key !== id && item.kind !== 'settlement' && item.finalizedAt
            && item.finalizedAt + transferRetention <= time) {
          archived.push(historyReceipt(item));
          copy.delete(key);
        }
      }
      if (!previous && copy.size >= 8_192) throw fail(429, 'Transfer capacity reached. Try again later.');
      copy.set(id, next);
      try { await store.persist(JSON.stringify({ schema: 1, network, records: [...copy.values()] }), archived); }
      catch (error) {
        if (error.commitUnknown) uncertain = true;
        throw error;
      }
      records = copy;
      return next;
    }),
  };
}

export function createLiveMoney({ vault, transfersStore, roundsStore, signSettlement, verifyDeployment,
  now = Date.now, maxSessions = 512, depositLimit = 100_000n, houseLiquidityFloor = 1_000_000n,
  isExcluded = () => false, report = () => {},
} = {}) {
  function wallet(value) {
    try { assertPublicKey(value); } catch { throw fail(400, 'A valid Solana wallet is required.'); }
    if (hash(value) === protectedDigest || isExcluded(value)) throw fail(400, 'This wallet is unavailable.');
    return value;
  }
  const transfers = createTransfers(transfersStore, now);
  const history = createLiveHistory({ list: (owner) => transfers.history(owner), now, isExcluded });
  const allocationId = (owner, epoch) => `${owner}:${epoch}`;
  const rounds = createDevnetRounds({
    ...roundsStore, network, clock: now, maxSessions,
    async verifyAllocation(proof, { sessionDigest }) {
      const owner = wallet(proof?.owner);
      const epoch = amount(proof?.epoch).toString();
      const state = await vault.readUser(owner);
      if (!state || state.epoch !== epoch || state.digest !== sessionDigest || !BigInt(state.stake)) {
        throw fail(403, 'This wallet has no verified funded session.');
      }
      const slots = BigInt(state.expiry) - BigInt(state.slot) - settlementMargin;
      if (slots <= 0n) throw fail(409, 'This allocation is too close to expiry.');
      return { id: allocationId(owner, epoch), owner, sessionDigest,
        playerStake: state.stake, houseReserve: state.reserve, expiresAt: now() + Number(slots) * 300 };
    },
  });
  const settling = new Map();
  let tickPromise;
  let transferPromise;
  let deploymentCheck;
  let verifiedUntil = 0;
  let transferCursor = 0;
  let lastWorkerHealth = -Infinity;

  async function verified() {
    if (now() < verifiedUntil) return;
    deploymentCheck ??= Promise.resolve().then(verifyDeployment).then(() => {
      verifiedUntil = now() + 15_000;
      report('vault-verification', false);
    }).catch((error) => {
      report('vault-verification', true);
      throw error;
    }).finally(() => { deploymentCheck = undefined; });
    await deploymentCheck;
  }

  async function readyForDeposits() {
    await verified();
    const config = await vault.readConfig();
    if (config.paused || config.settlementReady === false || BigInt(config.houseFree) < houseLiquidityFloor || !await rounds.available()
        || now() - lastWorkerHealth > 20_000) {
      throw fail(503, 'New funded sessions are paused. Withdrawals are available.');
    }
    return config;
  }

  async function reconcile(record) {
    const existing = await vault.verifyTransaction({ signature: record.signature, plan: record.plan });
    if (existing.status === 'pending') {
      try { await vault.sendSigned(record.transaction); } catch { /* Read the existing signature before retrying. */ }
      return record;
    }
    return transfers.change(record.id, (current) => {
      if (current?.signature !== record.signature || current.state !== 'pending') return current;
      return { ...current, state: existing.status, credited: existing.amount,
        epoch: current.plan.allocation?.epoch ?? current.epoch, finalizedAt: now(), transaction: undefined };
    });
  }

  async function settleCheckpoint(checkpoint) {
    const id = `settlement:${checkpoint.id}`;
    if (settling.has(id)) return settling.get(id);
    const task = (async () => {
      let record = await transfers.get(id);
      if (record?.state === 'pending') record = await reconcile(record);
      if (['pending', 'finalized'].includes(record?.state)) return record;
      const { owner, playerAmount } = checkpoint;
      const epoch = checkpoint.id.slice(owner.length + 1);
      const user = await vault.readUser(owner);
      if (!user || user.epoch !== epoch || !BigInt(user.stake) || BigInt(user.expiry) < BigInt(user.slot)) {
        return record?.state === 'expired' && record.closedAt ? record : transfers.change(id, () => ({
          ...record, id, kind: 'settlement', owner, state: 'expired', epoch, closedAt: now(),
        }));
      }
      const prepared = await vault.buildSettlement({ owner, epoch, amount: playerAmount.toString() });
      const transaction = await signSettlement(prepared.transaction);
      const { signature } = vault.inspectSigned({ transaction, plan: prepared.plan });
      record = await transfers.change(id, () => ({ id, kind: 'settlement', owner, epoch, signature, transaction,
        plan: prepared.plan, state: 'pending', submittedAt: now() }));
      try { await vault.sendSigned(transaction); } catch { /* The pending signature remains recoverable. */ }
      return record;
    })().finally(() => settling.delete(id));
    settling.set(id, task);
    return task;
  }

  function tick() {
    tickPromise ??= (async () => {
      await verified();
      const config = await vault.readConfig();
      report('reserve-below-floor', BigInt(config.houseFree) < houseLiquidityFloor, {
        availableAtoms: config.houseFree.toString(), requiredAtoms: houseLiquidityFloor.toString(),
      });
      report('settlement-authority', config.settlementReady === false);
      if (config.settlementReady === false) return;
      const feeReady = typeof vault.settlementFeeReady !== 'function' || await vault.settlementFeeReady();
      report('settlement-fee-balance', !feeReady);
      if (!feeReady) return;
      const checkpoints = await rounds.checkpoints();
      const unfinished = [];
      for (const checkpoint of checkpoints) {
        const record = await transfers.get(`settlement:${checkpoint.id}`);
        if (record?.state !== 'finalized' && !record?.closedAt) unfinished.push(checkpoint);
      }
      const results = await Promise.allSettled(unfinished.slice(0, 8).map(settleCheckpoint));
      const delayed = results.filter((result) => result.status === 'rejected'
        || (result.value?.state === 'pending' && now() - result.value.submittedAt > 30_000)).length;
      report('settlement-delay', delayed > 0, { affected: delayed });
      if (!delayed) lastWorkerHealth = now();
    })().then(() => report('settlement-worker', false)).catch((error) => {
      report('settlement-worker', true);
      throw error;
    }).finally(() => { tickPromise = undefined; });
    transferPromise ??= (async () => {
      await verified();
      const pending = (await transfers.outstanding()).filter((item) => item.kind !== 'settlement');
      if (transferCursor >= pending.length) transferCursor = 0;
      const batch = pending.slice(transferCursor, transferCursor + 8);
      transferCursor += batch.length;
      const results = await Promise.allSettled(batch.map(reconcile));
      const stale = pending.filter((record) => now() - record.submittedAt > 120_000).length;
      const failures = results.filter((result) => result.status === 'rejected').length;
      report('transfer-delay', stale > 0, { affected: stale });
      report('transfer-reconciliation', failures > 0, { affected: failures });
    })().then(() => report('transfer-worker', false)).catch((error) => {
      report('transfer-worker', true);
      throw error;
    }).finally(() => { transferPromise = undefined; });
    return Promise.all([tickPromise, transferPromise]);
  }

  async function settlementView(result) {
    if (!result.checkpoint) return result;
    const id = `settlement:${result.checkpoint.id}`;
    const record = await transfers.change(id, (current) => current ?? {
      id, owner: result.checkpoint.owner, kind: 'settlement', state: 'queued',
    });
    return { ...result, settlement: publicReceipt(record) };
  }

  return {
    history,
    async ready() { await Promise.all([transfers.ready(), rounds.ready(), verified()]); await tick(); },
    async health() {
      await verified();
      const config = await vault.readConfig();
      return { network, liveEnabled: true, acceptingDeposits: !config.paused && config.settlementReady !== false
        && BigInt(config.houseFree) >= houseLiquidityFloor
        && now() - lastWorkerHealth <= 20_000 && await rounds.available() };
    },
    async status(owner) {
      if (!owner) return this.health();
      owner = wallet(owner);
      await verified();
      const user = await vault.readUser(owner);
      const { free, stake, reserve, epoch, expiry, slot } = user ?? {
        free: '0', stake: '0', reserve: '0', epoch: '0', expiry: '0', slot: await vault.getSlot(),
      };
      return { network, owner, free, stake, reserve, epoch, expiry, slot, serverTime: now() };
    },
    async prepare(input) {
      const owner = wallet(input?.owner);
      const { kind, asset, sessionDigest } = input;
      if (!['deposit', 'withdraw', 'refund', 'allocate'].includes(kind)
          || (kind === 'deposit' ? !['SOL','USDC','WBTC'].includes(asset) : asset !== 'WBTC')) {
        throw fail(400, 'Unsupported wallet operation.');
      }
      const units = amount(input.amount);
      await verified();
      const user = await vault.readUser(owner);
      let prepared;
      if (kind === 'withdraw') {
        if (!user || BigInt(user.free) < units) throw fail(409, 'Insufficient withdrawable WBTC.');
        prepared = await vault.buildWithdrawal({ owner, amount: units.toString() });
      } else if (kind === 'refund') {
        if (!user || user.epoch !== input.epoch || BigInt(user.stake) !== units || BigInt(user.expiry) >= BigInt(user.slot)) {
          throw fail(409, 'No expired allocation is ready to refund.');
        }
        prepared = await vault.buildRefund({ owner, epoch: user.epoch });
      } else {
        const config = await readyForDeposits();
        if (kind === 'allocate' || sessionDigest != null) {
          if (typeof sessionDigest !== 'string' || !digestPattern.test(sessionDigest) || /^0+$/.test(sessionDigest)) {
            throw fail(400, 'A valid session authorization is required.');
          }
          if (user && BigInt(user.stake)) throw fail(409, 'Close or recover the active session first.');
        }
        const stake = min(maxStake, kind === 'allocate' || asset === 'WBTC' ? units : maxStake);
        const expiry = (BigInt(config.slot) + sessionSlots).toString();
        const allocation = sessionDigest ? { stake: stake.toString(), reserve: (10n * stake).toString(),
          reserveRatio: 10, expiry, digest: sessionDigest } : undefined;
        if (kind === 'allocate') {
          if (!user || BigInt(user.free) < stake) throw fail(409, 'Insufficient withdrawable WBTC.');
          prepared = await vault.buildAllocation({ owner, allocation });
        } else {
          prepared = await vault.buildDeposit({ owner, asset, amount: units.toString(), allocation, maximumOutput: depositLimit.toString() });
          if (BigInt(prepared.outAmount) > depositLimit) throw fail(409, 'This deposit exceeds the pilot limit.');
        }
      }
      const id = randomUUID();
      const expiresAt = now() + quoteLifetime;
      await transfers.change(id, () => ({ id, state: 'prepared', kind, owner, expiresAt, plan: prepared.plan }));
      const { transaction, outAmount, minimumOutput, feeLamports, rentLamports } = prepared;
      return { id, owner, kind, asset, amount: units.toString(), transaction, outAmount, minimumOutput, feeLamports, rentLamports,
        lastValidBlockHeight: prepared.plan.lastValidBlockHeight, allocationStake: prepared.plan.allocationStake ?? '0', expiresAt };
    },
    async submit({ id, transaction } = {}) {
      if (typeof id !== 'string' || !transferId.test(id)) throw fail(404, 'Transfer not found.');
      const previous = await transfers.get(id);
      if (!previous || previous.kind === 'settlement') throw fail(404, 'Transfer not found.');
      if (previous.state === 'prepared' && now() >= previous.expiresAt) throw fail(409, 'The quote expired. Get a new quote.');
      let signature;
      try { ({ signature } = vault.inspectSigned({ transaction, plan: previous.plan })); }
      catch { throw fail(400, 'The signed transaction does not match this transfer.'); }
      if (previous.state !== 'prepared') {
        if (previous.signature !== signature) throw fail(409, 'A different signature already owns this transfer.');
        return publicReceipt(previous);
      }
      await verified();
      const record = await transfers.change(id, (current) => {
        if (!current || (current.state === 'prepared' && now() >= current.expiresAt)) throw fail(409, 'The quote expired. Get a new quote.');
        if (current.signature && current.signature !== signature) throw fail(409, 'A different signature already owns this transfer.');
        return current.state === 'prepared' ? { ...current, state: 'pending', transaction, signature, submittedAt: now() } : current;
      });
      if (record.state === 'pending') void vault.sendSigned(transaction).catch(() => {});
      return publicReceipt(record);
    },
    async receipt(id) {
      if (typeof id !== 'string' || !transferId.test(id)) throw fail(404, 'Transfer not found.');
      const record = await transfers.get(id);
      if (!record) throw fail(404, 'Transfer not found.');
      return publicReceipt(record);
    },
    async open(body) { await verified(); return settlementView(await rounds.open(body)); },
    async snapshot(token) { return settlementView(await rounds.read(token)); },
    async act(token, body) {
      const canCommit = now() - lastWorkerHealth <= 20_000;
      return settlementView(await rounds.act(token, body, { canCommit }));
    },
    tick,
  };
}
