import { createHash, createHmac, randomBytes } from 'node:crypto';
import { assertMultiplier, assertU64 } from '../lib/amounts.mjs';
import { CAP_INDEX } from '../lib/round-math.mjs';
import { PracticeSession } from '../lib/practice.mjs';
import { assertPublicKey } from '../lib/wbtc.mjs';

const tokenPattern = /^[a-f0-9]{64}$/;
const actionIdPattern = /^[A-Za-z0-9._-]{1,100}$/;
const allocationIdPattern = /^[A-Za-z0-9.:_-]{1,160}$/;
const excludedAddressDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const positions = ['A', 'B'];
const digest = (value) => createHash('sha256').update(value).digest('hex');
const wire = (value) => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item);

function fault(status, message, cause) {
  return Object.assign(new Error(message, { cause }), { status });
}

function units(value, label) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new TypeError(`Invalid ${label}.`);
  return assertU64(BigInt(value), label);
}

function capability(token) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) throw fault(401, 'Unknown devnet session.');
  return digest(token);
}

function allocationFor(proof, key) {
  if (!proof || typeof proof.id !== 'string' || !allocationIdPattern.test(proof.id)
      || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt < 1 || proof.sessionDigest !== key) {
    throw new TypeError('Invalid devnet allocation.');
  }
  const owner = assertPublicKey(proof.owner);
  if (digest(owner) === excludedAddressDigest) throw new TypeError('Invalid devnet allocation.');
  const playerStake = units(proof.playerStake, 'player stake');
  const houseReserve = units(proof.houseReserve, 'house reserve');
  if (!playerStake) throw new RangeError('Devnet allocation is empty.');
  assertU64(playerStake + houseReserve, 'allocation total');
  return { id: proof.id, owner, playerStake, houseReserve, expiresAt: proof.expiresAt };
}

function actionFor(input, network) {
  try {
    const { requestId, action } = input;
    if (typeof requestId !== 'string' || !actionIdPattern.test(requestId)) throw new Error('Invalid request ID.');
    if (action === 'close') return { requestId, action };
    const expiry = network === 'mainnet-beta' ? { expiresAt: input.expiresAt } : {};
    if (network === 'mainnet-beta' && (!Number.isSafeInteger(expiry.expiresAt) || expiry.expiresAt <= 0)) {
      throw new Error('A live action deadline is required.');
    }
    const roundId = units(input.roundId, 'round ID');
    if (!roundId) throw new Error('Invalid round ID.');
    if (action === 'extract' && positions.includes(input.id)) return { requestId, action, roundId, id: input.id, ...expiry };
    if (action !== 'commit' || !Array.isArray(input.positions) || input.positions.length < 1 || input.positions.length > 2) {
      throw new Error('Select one or two positions.');
    }
    const commitments = input.positions.map(({ id, stake, requestedCapFp }) => {
      const amount = units(stake, 'commitment');
      if (!positions.includes(id) || !amount) throw new Error('Invalid position or commitment.');
      return { id, stake: amount, requestedCapFp: assertMultiplier(units(requestedCapFp, 'extraction cap')) };
    }).sort((a, b) => a.id.localeCompare(b.id));
    if (commitments.length === 2 && commitments[0].id === commitments[1].id) throw new Error('Duplicate position.');
    return { requestId, action, roundId, positions: commitments, ...expiry };
  } catch (cause) {
    throw fault(400, 'Invalid devnet mining action.', cause);
  }
}

function sessionOptions(allocation) {
  return { initialBalance: allocation.playerStake, initialReserve: allocation.houseReserve, recoverInterrupted: false };
}

function pay(session) {
  for (const id of positions) {
    if (session.snapshot.round.rigs[id].phase !== 'extractionsealed') continue;
    session.paymentPending(id);
    session.pay(id);
  }
}

function assertAllocation(record) {
  const { balance, reserve } = record.session.snapshot;
  const { playerStake, houseReserve } = record.allocation;
  if (balance + reserve !== playerStake + houseReserve || (record.closed && record.session.hasPending)) {
    throw new Error('Devnet session failed to reconcile.');
  }
}

function result(record, time, receipt = null, network = 'devnet') {
  const snapshot = structuredClone(record.session.snapshot);
  const receiptId = (id) => id && `${network}:${record.allocation.id}:${id.slice('practice:'.length)}`;
  snapshot.practice = false;
  snapshot.history = snapshot.history.map((item) => ({ ...item, practice: false, receiptId: receiptId(item.receiptId) }));
  for (const rig of Object.values(snapshot.round?.rigs ?? {})) rig.receiptId = receiptId(rig.receiptId);
  snapshot.serverTime = time;
  snapshot.canQueue = !record.closed && time < record.allocation.expiresAt && record.session.canQueue;
  snapshot.queueDeadline = snapshot.round?.phase === 'queued' ? record.dueAt : 0;
  return {
    network,
    expiresAt: record.allocation.expiresAt,
    snapshot,
    receipt: receipt ? { ...receipt } : null,
    checkpoint: record.closed ? {
      id: record.allocation.id,
      owner: record.allocation.owner,
      playerAmount: snapshot.balance,
      houseAmount: snapshot.reserve,
    } : null,
  };
}

/**
 * Single-writer devnet ledger. The injected verifier checks a finalized
 * allocation and binds its session digest to the caller's capability.
 * Only admission uses RPC. Commit, Extract, and Close write the local ledger.
 */
export function createDevnetRounds({
  verifyAllocation, load, persist,
  network = 'devnet',
  clock = Date.now,
  random = () => randomBytes(32),
  queueMs = 2_500,
  tickMs = 440,
  maxSessions = 64,
  maxActions = 512,
} = {}) {
  if (!['devnet', 'mainnet-beta'].includes(network)) throw new Error('Invalid funded ledger network.');
  const view = (record, time, receipt) => result(record, time, receipt, network);
  for (const dependency of [verifyAllocation, load, persist, clock, random]) {
    if (typeof dependency !== 'function') throw new TypeError('Devnet ledger dependencies are required.');
  }
  for (const limit of [queueMs, tickMs, maxSessions, maxActions]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid devnet ledger limit.');
  }
  const roundDuration = queueMs + CAP_INDEX * tickMs;
  if (!Number.isSafeInteger(roundDuration)) throw new RangeError('Invalid devnet round duration.');
  const config = wire({ queueMs, tickMs });
  let records = new Map(), loaded = false, unavailable = false, latestTime = 0;
  let appliedTime = 0;
  let pending = Promise.resolve();

  function timeNow() {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0) throw fault(503, 'Devnet ledger clock is unavailable.');
    latestTime = Math.max(latestTime, time);
    return latestTime;
  }

  async function initialize() {
    const saved = await load();
    if (saved != null) {
      const data = JSON.parse(saved);
      if (data.schema !== 1 || data.network !== network || data.config !== config
          || !Array.isArray(data.records) || data.records.length > maxSessions
          || !Number.isSafeInteger(data.time) || data.time < 0) throw new Error('Invalid devnet ledger.');
      latestTime = Math.max(latestTime, data.time);
      appliedTime = data.time;
      const ids = new Set();
      for (const [key, item] of data.records) {
        if (!tokenPattern.test(key) || records.has(key) || !tokenPattern.test(item.seed)
            || typeof item.closed !== 'boolean' || !Array.isArray(item.actions)
            || item.actions.length > maxActions + 1) throw new Error('Invalid devnet session.');
        const allocation = allocationFor({ ...item.allocation, sessionDigest: key }, key);
        if (ids.has(allocation.id)) throw new Error('Reused devnet allocation.');
        ids.add(allocation.id);
        const actions = new Map(item.actions);
        if (actions.size !== item.actions.length) throw new Error('Duplicate action receipt.');
        for (const [id, entry] of actions) {
          if (!actionIdPattern.test(id) || typeof entry?.fingerprint !== 'string' || entry.receipt?.requestId !== id
              || !['commit', 'extract', 'close'].includes(entry.receipt.action)
              || !Number.isSafeInteger(entry.receipt.acceptedAt) || entry.receipt.acceptedAt > data.time) {
            throw new Error('Invalid devnet action receipt.');
          }
        }
        const session = PracticeSession.restore(item.session, sessionOptions(allocation));
        if (session.hasPending !== (item.dueAt !== null) || (item.dueAt !== null
            && (!Number.isSafeInteger(item.dueAt) || item.dueAt < 0 || item.dueAt > allocation.expiresAt))) {
          throw new Error('Invalid devnet layer schedule.');
        }
        const record = { ...item, allocation, session, actions };
        assertAllocation(record);
        records.set(key, record);
      }
    }
    loaded = true;
  }

  function run(operation) {
    let arrival;
    try { arrival = timeNow(); }
    catch (cause) { return Promise.reject(cause); }
    const work = pending.then(async () => {
      if (unavailable) throw fault(503, 'Devnet ledger requires recovery.');
      if (!loaded) {
        try {
          await initialize();
        } catch (cause) {
          unavailable = true;
          throw fault(503, 'Unable to load the devnet ledger.', cause);
        }
      }
      appliedTime = Math.max(appliedTime, arrival);
      return operation(appliedTime);
    });
    pending = work.catch(() => {});
    return work;
  }

  async function save(key, record) {
    assertAllocation(record);
    const book = new Map(records).set(key, record);
    const contents = wire({
      schema: 1, network, config, time: appliedTime,
      records: [...book].map(([capabilityKey, item]) => [capabilityKey, {
        ...item,
        session: item.session.serialize(),
        actions: [...item.actions],
      }]),
    });
    try { await persist(contents); }
    catch (cause) {
      if (cause?.commitUnknown === true) unavailable = true;
      throw fault(503, 'Unable to save the devnet ledger.', cause);
    }
    records = book;
  }

  function copy(record) {
    return {
      ...record,
      session: PracticeSession.restore(record.session.serialize(), sessionOptions(record.allocation)),
      actions: new Map(record.actions),
    };
  }

  async function advance(record, time) {
    if (record.dueAt === null || record.dueAt > time) return record;
    const next = copy(record);
    while (next.dueAt !== null && next.dueAt <= time) {
      const { id, index } = next.session.snapshot.round;
      // The seed stays in the durable ledger and never enters a browser view.
      // Replaying an interrupted write resolves the same layer.
      const hash = createHmac('sha256', Buffer.from(next.seed, 'hex'))
        .update(`satminer-devnet-layer-v1\0${id}\0${index + 1}`).digest();
      if (!await next.session.advance(hash)) throw new Error('Could not advance devnet round.');
      pay(next.session);
      next.dueAt = next.session.hasPending ? next.dueAt + tickMs : null;
    }
    return next;
  }

  function requireRecord(key) {
    const record = records.get(key);
    if (!record) throw fault(401, 'Unknown devnet session.');
    return record;
  }

  return {
    ready: () => run(() => true),
    available: () => run(() => records.size < maxSessions),

    checkpoints() {
      return run(async (time) => {
        const checkpoints = [];
        for (const [key, current] of records) {
          if (!current.closed && time >= current.allocation.expiresAt) {
            const advanced = await advance(current, time);
            if (advanced.session.hasPending) throw new Error('Expired funded round did not settle.');
            await save(key, { ...advanced, closed: true });
          }
          const checkpoint = view(records.get(key), time).checkpoint;
          if (checkpoint) checkpoints.push({ ...checkpoint, expiresAt: current.allocation.expiresAt });
        }
        return checkpoints.sort((first, second) => first.expiresAt - second.expiresAt);
      });
    },

    async open({ token, proof }) {
      const key = capability(token);
      const existing = await run(async (time) => {
        const record = records.get(key);
        return record ? view(record, time) : null;
      });
      if (existing) return existing;
      let allocation;
      try { allocation = allocationFor(await verifyAllocation(proof, { sessionDigest: key }), key); }
      catch (cause) { throw fault(403, 'A verified devnet allocation is required.', cause); }
      return run(async (time) => {
        if (records.has(key)) {
          const record = records.get(key);
          if (record.allocation.id !== allocation.id) throw fault(409, 'This capability belongs to another allocation.');
          return view(record, time);
        }
        if (records.size >= maxSessions) throw fault(429, 'Devnet session limit reached.');
        if (time + roundDuration >= allocation.expiresAt
            || [...records.values()].some((item) => item.allocation.id === allocation.id)) {
          throw fault(409, 'Devnet allocation expired or already opened.');
        }
        const entropy = random();
        if (!(entropy instanceof Uint8Array) || entropy.length !== 32) throw fault(503, 'Devnet entropy is unavailable.');
        const record = {
          allocation, seed: Buffer.from(entropy).toString('hex'), closed: false,
          session: new PracticeSession(sessionOptions(allocation)), actions: new Map(), dueAt: null,
        };
        await save(key, record);
        return view(record, time);
      });
    },

    read(token) {
      const key = capability(token);
      return run(async (time) => {
        const record = requireRecord(key);
        const next = await advance(record, time);
        if (next !== record) await save(key, next);
        return view(next, time);
      });
    },

    act(token, input, { canCommit = true } = {}) {
      const key = capability(token);
      const command = actionFor(input, network);
      return run(async (time) => {
        const current = requireRecord(key);
        const fingerprint = wire(command);
        const previous = current.actions.get(command.requestId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw fault(409, 'This request ID belongs to another action.');
          const updated = await advance(current, time);
          if (updated !== current) await save(key, updated);
          return view(updated, time, previous.receipt);
        }
        if (command.expiresAt !== undefined && (time >= command.expiresAt || command.expiresAt > time + 10_000)) {
          throw fault(409, 'The action expired. Check the current round.');
        }
        if (!canCommit && command.action === 'commit') throw fault(409, 'Settlement is recovering. New commitments are paused.');
        if (current.closed) throw fault(409, 'This devnet session is closed.');
        if (current.actions.size >= maxActions && command.action !== 'close') throw fault(429, 'Devnet action limit reached. Close this session.');
        const advanced = await advance(current, time);
        const next = advanced === current ? copy(current) : advanced;
        try {
          const stage = next.session.snapshot;
          if (command.action === 'commit') {
            const queued = stage.round?.phase === 'queued';
            const expectedRound = queued ? stage.round.id : stage.nextRound;
            if (command.roundId !== expectedRound) throw new Error('The commitment window changed.');
            if (!queued && time + roundDuration >= next.allocation.expiresAt) throw new Error('This session has insufficient time for a new round.');
            next.session.queueMany(command.positions);
            next.dueAt ??= time + queueMs;
          } else if (command.action === 'extract') {
            if (time >= next.allocation.expiresAt || command.roundId !== stage.round?.id) throw new Error('The extraction window closed.');
            next.session.extract(command.id);
            pay(next.session);
            if (!next.session.hasPending) next.dueAt = null;
          } else {
            if (next.session.hasPending) throw new Error('Finish both positions before closing this session.');
            next.closed = true;
          }
        } catch (cause) {
          // Save deterministic outcomes even when an action arrives too late.
          // Start from an untouched replay if an action ever throws after mutation.
          if (advanced !== current) await save(key, await advance(current, time));
          throw fault(409, cause.message.replaceAll('practice', 'devnet'), cause);
        }
        const receipt = {
          requestId: command.requestId,
          action: command.action,
          acceptedAt: time,
          roundId: command.roundId?.toString() ?? null,
          position: command.id ?? null,
          balanceAfter: next.session.snapshot.balance.toString(),
          paid: command.action === 'extract'
            ? next.session.snapshot.round.rigs[command.id].amountDue.toString()
            : null,
        };
        next.actions.set(command.requestId, { fingerprint, receipt });
        await save(key, next);
        return view(next, time, receipt);
      });
    },
  };
}
