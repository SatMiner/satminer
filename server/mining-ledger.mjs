import { createHash, randomBytes } from 'node:crypto';
import { assertMultiplier, assertU64 } from '../lib/amounts.mjs';
import { INITIAL_BALANCE, INITIAL_RESERVE, PracticeSession } from '../lib/practice.mjs';

const positions = ['A', 'B'];
const tokenPattern = /^[a-f0-9]{64}$/;
const requestPattern = /^[A-Za-z0-9._-]{1,100}$/;
const expiringIdPattern = /^([1-9][0-9]{0,15})\.[a-f0-9-]{36}$/;
const maxRequestAge = 60_000;
const accountKey = (token) => createHash('sha256').update(token).digest('hex');
const fingerprint = (value) => JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field);

function fault(status, message, cause) {
  return Object.assign(new Error(message, { cause }), { status });
}

function units(value, label) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new Error(`Invalid ${label}.`);
  return assertU64(BigInt(value), label);
}

function requestExpiry(requestId, expiresAt) {
  const match = expiringIdPattern.exec(requestId);
  if (match && (Number(match[1]) !== expiresAt || !Number.isSafeInteger(expiresAt))) throw new Error('Request expiry must match the request ID.');
  return match ? expiresAt : null;
}

function parseAction(input) {
  try {
    const { requestId, action, expiresAt = null } = input;
    if (typeof requestId !== 'string' || !requestPattern.test(requestId)) throw new Error('Invalid request ID.');
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt < 1)) throw new Error('Invalid request expiry.');
    const retainUntil = requestExpiry(requestId, expiresAt);
    const command = { requestId, action, expiresAt };
    if (action === 'reset') return { command, retainUntil };
    if (!['commit', 'extract'].includes(action)) throw new Error('Unknown mining action.');
    command.roundId = units(input.roundId, 'round ID');
    if (!command.roundId) throw new Error('Invalid round ID.');
    if (action === 'extract') {
      if (!positions.includes(input.id)) throw new Error('Select position A or B.');
      command.id = input.id;
      return { command, retainUntil };
    }
    if (!Array.isArray(input.positions) || input.positions.length < 1 || input.positions.length > 2) throw new Error('Commit one or two positions.');
    command.positions = input.positions.map(({ id, stake, requestedCapFp }) => {
      const amount = units(stake, 'commitment');
      if (!positions.includes(id) || !amount) throw new Error('Invalid position or commitment.');
      return { id, stake: amount, requestedCapFp: assertMultiplier(units(requestedCapFp, 'extraction cap')) };
    }).sort((left, right) => left.id.localeCompare(right.id));
    if (command.positions.length === 2 && command.positions[0].id === command.positions[1].id) throw new Error('Each position may be committed once per action.');
    return { command, retainUntil };
  } catch (cause) {
    throw fault(400, 'Invalid mining action.', cause);
  }
}

function settlePositions(session) {
  const { round } = session.snapshot;
  for (const id of positions) {
    if (round.rigs[id].phase === 'extractionsealed') {
      session.paymentPending(id);
      session.pay(id);
    }
  }
}

/** Server-authoritative practice balance with one shared, finite reserve of test credits. */
export function createMiningLedger({
  initialBalance = INITIAL_BALANCE,
  initialReserve = INITIAL_RESERVE,
  maxAccounts = 64,
  maxRequests = 512,
  idleAccountMs = 0,
  queueMs = 2_500,
  tickMs = 440,
  clock = Date.now,
  random = () => randomBytes(32),
  autostart = true,
  load = () => null,
  persist = () => {},
} = {}) {
  for (const number of [maxAccounts, maxRequests, queueMs, tickMs]) {
    if (!Number.isSafeInteger(number) || number < 1) throw new RangeError('Invalid mining ledger limits.');
  }
  if (!Number.isSafeInteger(idleAccountMs) || idleAccountMs < 0) throw new RangeError('Invalid account lifetime.');
  assertU64(initialReserve, 'initial reserve');
  assertU64(initialBalance, 'initial balance');
  // Each simulation has a virtual upper bound. The actual shared reserve is
  // independently reconciled from every account's net movement and liability.
  const sessionReserve = assertU64(initialReserve + initialBalance * BigInt(maxAccounts - 1), 'session reserve');
  assertU64(sessionReserve + initialBalance, 'total test credits');
  const sessionOptions = { initialBalance, initialReserve: sessionReserve, recoverInterrupted: false };
  const configuration = fingerprint({ initialBalance, initialReserve, maxAccounts });
  let accounts = new Map(), initialized = false, unavailable = false, closed = false;
  let latestTime = 0, appliedTime = 0, pending = Promise.resolve();
  let timer, scheduledAt, timerQueued = false;

  function now() {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0) throw fault(503, 'Mining clock is unavailable.');
    latestTime = Math.max(latestTime, time);
    return latestTime;
  }

  function makeRecord(session, requests, dueAt, lastActionAt) {
    return { session, state: session.snapshot, requests, dueAt, lastActionAt };
  }

  function reconcile(book) {
    let reserve = initialReserve, liability = 0n;
    for (const { state } of book.values()) {
      reserve += initialBalance - state.balance;
      liability += state.liability;
    }
    assertU64(reserve, 'shared reserve');
    if (liability > reserve) throw new Error('The funded practice reserve cannot cover the outstanding capped payouts.');
    return { reserve, liability, availableCapacity: reserve - liability };
  }

  async function save(book) {
    const contents = JSON.stringify({
      schema: 1,
      configuration,
      time: appliedTime,
      accounts: Array.from(book, ([key, { session, requests, dueAt, lastActionAt }]) => [
        key, { session: JSON.parse(session.serialize()), requests: [...requests], dueAt, lastActionAt },
      ]),
    });
    try { await persist(contents); }
    catch (cause) {
      if (cause?.commitUnknown === true) unavailable = true;
      throw fault(503, 'Unable to save the practice ledger.', cause);
    }
    accounts = book;
  }

  async function initialize() {
    if (initialized) return;
    try {
      const contents = await load();
      if (contents !== null && contents !== undefined) {
        const data = JSON.parse(contents);
        if (data.schema !== 1 || data.configuration !== configuration || !Array.isArray(data.accounts) || data.accounts.length > maxAccounts ||
          !Number.isSafeInteger(data.time) || data.time < 0) throw new Error('Incompatible practice ledger.');
        latestTime = Math.max(latestTime, data.time);
        appliedTime = data.time;
        const recovered = new Map();
        let interrupted = false;
        for (const [key, value] of data.accounts) {
          if (!tokenPattern.test(key) || recovered.has(key) || !Array.isArray(value.requests) || value.requests.length > maxRequests) throw new Error('Invalid saved practice account.');
          const session = PracticeSession.restore(JSON.stringify(value.session), sessionOptions);
          const requests = new Map();
          for (const [id, request] of value.requests) {
            if (typeof id !== 'string' || !requestPattern.test(id) || requests.has(id) || typeof request?.fingerprint !== 'string' ||
              request.retainUntil !== requestExpiry(id, request.retainUntil)) throw new Error('Invalid saved request ID.');
            requests.set(id, request);
          }
          if (session.hasPending) {
            interrupted = true;
            session.recoverInterrupted('Server restarted. Open practice positions were refunded.');
          }
          const lastActionAt = value.lastActionAt ?? data.time;
          if (!Number.isSafeInteger(lastActionAt) || lastActionAt < 0 || lastActionAt > data.time) throw new Error('Invalid saved practice activity time.');
          recovered.set(key, makeRecord(session, requests, null, lastActionAt));
        }
        reconcile(recovered);
        if (interrupted) await save(recovered);
        else accounts = recovered;
      }
      initialized = true;
    } catch (cause) {
      unavailable = true;
      throw fault(503, 'Unable to load the practice ledger.', cause);
    }
  }

  function schedule() {
    if (!autostart || unavailable || closed || timerQueued) return;
    let next = Infinity;
    for (const { dueAt } of accounts.values()) if (dueAt !== null) next = Math.min(next, dueAt);
    if (timer && scheduledAt === next) return;
    clearTimeout(timer);
    timer = undefined;
    if (next === Infinity) return;
    scheduledAt = next;
    timer = setTimeout(() => {
      timer = undefined;
      timerQueued = true;
      const reschedule = () => {
        timerQueued = false;
        schedule();
      };
      run((time) => advanceDue(time)).then(reschedule, reschedule);
    }, Math.min(2 ** 31 - 1, Math.max(0, next - now())));
    timer.unref();
  }

  function run(operation) {
    let arrival;
    try { arrival = now(); }
    catch (cause) { return Promise.reject(cause); }
    const work = pending.then(async () => {
      if (unavailable || closed) throw fault(503, 'The practice ledger is unavailable.');
      try {
        await initialize();
        // Prior disk writes may delay execution. Judge the action against the
        // layer due when the complete request reached this queue.
        appliedTime = Math.max(appliedTime, arrival);
        return await operation(appliedTime);
      } finally { schedule(); }
    });
    pending = work.catch(() => {});
    return work;
  }

  function view(record) {
    const totals = reconcile(accounts);
    return {
      ...structuredClone(record.state),
      ...totals,
      serverTime: now(),
      canQueue: record.session.canQueue,
      queueDeadline: record.state.round?.phase === 'queued' ? record.dueAt : 0,
    };
  }

  function expired(record, time) {
    return idleAccountMs > 0 && !record.state.pending && time - record.lastActionAt >= idleAccountMs;
  }

  function removeExpired(time) {
    const book = new Map(accounts);
    if (!idleAccountMs) return book;
    let { availableCapacity } = reconcile(book);
    for (const [key, record] of book) {
      if (!expired(record, time)) continue;
      const startingCreditDifference = initialBalance - record.state.balance;
      if (startingCreditDifference > availableCapacity) continue;
      availableCapacity -= startingCreditDifference;
      book.delete(key);
    }
    return book;
  }

  function requireAccount(token, time) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw fault(401, 'Unknown practice account.');
    const key = accountKey(token);
    const record = accounts.get(key);
    if (!record || expired(record, time)) throw fault(401, 'Unknown or expired practice account.');
    return key;
  }

  function copySession(record) {
    return PracticeSession.restore(record.session.serialize(), sessionOptions);
  }

  async function advanceDue(time, target) {
    const changed = new Map();
    const dueAccounts = target ? [[target, accounts.get(target)]] : accounts;
    try {
      for (const [key, record] of dueAccounts) {
        let { dueAt } = record;
        if (dueAt === null || dueAt > time) continue;
        const session = copySession(record);
        while (dueAt !== null && dueAt <= time) {
          if (!await session.advance(random())) throw new Error('Unable to advance a scheduled mining layer.');
          settlePositions(session);
          dueAt = session.hasPending ? dueAt + tickMs : null;
        }
        changed.set(key, makeRecord(session, record.requests, dueAt, record.lastActionAt));
      }
      if (changed.size) {
        const book = new Map([...accounts, ...changed]);
        reconcile(book);
        await save(book);
      }
    } catch (cause) {
      // A restart refunds open positions from the last durable state. Never
      // replace an outcome from this process with a reroll after a write error.
      unavailable = true;
      throw fault(503, 'The practice round could not be advanced safely.', cause);
    }
  }

  return {
    ready() {
      return run(async () => ({ serverTime: now() }));
    },

    open() {
      return run(async (time) => {
        const book = removeExpired(time);
        if (book.size >= maxAccounts) throw fault(429, 'The practice ledger has reached its account limit.');
        const token = randomBytes(32).toString('hex');
        const key = accountKey(token);
        if (accounts.has(key)) throw fault(503, 'Unable to allocate a practice account.');
        const session = new PracticeSession(sessionOptions);
        const record = makeRecord(session, new Map(), null, time);
        await save(book.set(key, record));
        return { token, snapshot: view(record) };
      });
    },

    read(token) {
      return run(async (time) => {
        const key = requireAccount(token, time);
        await advanceDue(time, key);
        return view(accounts.get(key));
      });
    },

    act(token, input) {
      return run(async (time) => {
        const key = requireAccount(token, time);
        const { command, retainUntil } = parseAction(input);
        await advanceDue(time, key);
        const current = accounts.get(key);
        const mark = fingerprint(command);
        const previous = current.requests.get(command.requestId);
        if (previous) {
          if (previous.fingerprint !== mark) throw fault(409, 'This request ID belongs to a different action.');
          return view(current);
        }
        if (command.expiresAt !== null && (command.expiresAt <= time || command.expiresAt > time + maxRequestAge)) throw fault(409, 'This action expired or has an invalid deadline. Review the round and try again.');
        const requests = new Map([...current.requests].filter(([, entry]) => entry.retainUntil === null || entry.retainUntil > time));
        if (requests.size >= maxRequests) throw fault(429, 'The practice account has reached its request limit.');

        const session = copySession(current);
        let dueAt = current.dueAt;
        let record, book;
        try {
          if (command.action === 'commit') {
            const expected = current.state.round?.phase === 'queued' ? current.state.round.id : current.state.nextRound;
            if (command.roundId !== expected) throw new Error('The commit window changed. Check the round before committing.');
            session.queueMany(command.positions);
            dueAt ??= time + queueMs;
          } else if (command.action === 'extract') {
            if (command.roundId !== current.state.round?.id) throw new Error('The round changed before extraction.');
            session.extract(command.id);
            settlePositions(session);
            if (!session.hasPending) dueAt = null;
          } else {
            session.reset({ preserveRoundSequence: true });
          }
          requests.set(command.requestId, { fingerprint: mark, retainUntil });
          record = makeRecord(session, requests, dueAt, time);
          book = new Map(accounts).set(key, record);
          reconcile(book);
        } catch (cause) {
          throw fault(409, cause.message, cause);
        }
        await save(book);
        return view(record);
      });
    },

    close() {
      closed = true;
      clearTimeout(timer);
      return pending;
    },
  };
}
