import { assertU64, payoutFor } from '/lib/amounts.mjs';
import { canonicalCapFp } from '/lib/round-math.mjs';
import { liveRequest } from './live-client.mjs';

const ENDPOINT = '/api/practice/ledger';
const PENDING_KEY = 'satminer.server-practice.pending.v1';
const integerFields = new Set(['balance', 'reserve', 'nextRound', 'liability', 'availableCapacity', 'roundId', 'stake', 'requestedCapFp', 'capFp', 'maximumPayout', 'amountDue', 'multiplierFp', 'paid']);

function readInteger(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new Error('Invalid practice amount.');
  return assertU64(BigInt(value));
}

class LedgerRejection extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function savedAction(key, live) {
  try {
    const action = JSON.parse(sessionStorage.getItem(key));
    const pattern = live ? /^[a-f0-9-]{36}$/ : /^\d{13}\.[a-f0-9-]{36}$/;
    const allowed = live ? ['commit', 'extract', 'close'] : ['commit', 'extract', 'reset'];
    if (pattern.test(action?.requestId) && Number.isSafeInteger(action.expiresAt) && allowed.includes(action.action)) return action;
  } catch { /* Storage is optional for practice. */ }
  return null;
}

function saveAction(key, action) {
  try {
    if (action) sessionStorage.setItem(key, JSON.stringify(action));
    else sessionStorage.removeItem(key);
  } catch { /* In-page retries still work without storage. */ }
}

export class ServerPractice {
  #pending;
  #reading;
  #sending = false;
  #timer;
  #bootstrapped = false;
  #offset = 0;
  #nextConnectionAttempt = 0;
  #onChange;
  #onResult;
  #live;
  #key;
  #stopped = false;
  #lifecycle = new AbortController();

  constructor(onChange, onResult, live = null) {
    this.#live = live;
    this.#key = live ? `${PENDING_KEY}.live.${live.owner}.${live.epoch}` : PENDING_KEY;
    this.#pending = savedAction(this.#key, live);
    this.snapshot = null;
    this.status = this.#pending ? 'reconciling' : 'connecting';
    this.#onChange = onChange;
    this.#onResult = onResult;
  }

  get available() { return this.status === 'connected' && !this.#pending; }
  get canQueue() { return this.available && (this.#live ? this.snapshot.canQueue : (!this.snapshot.round || ['queued', 'closed'].includes(this.snapshot.round.phase))); }
  get pendingAction() { return this.#pending; }
  get now() { return Date.now() + this.#offset; }

  maximumStake(requestedCapFp) {
    if (!this.available) return 0n;
    const cap = canonicalCapFp(requestedCapFp);
    let low = 0n, high = this.snapshot.balance;
    while (low < high) {
      const middle = (low + high + 1n) / 2n;
      let fits = false;
      try { fits = payoutFor(middle, cap) <= this.snapshot.availableCapacity + middle; }
      catch { /* An overflowing payout cannot be accepted. */ }
      if (fits) low = middle; else high = middle - 1n;
    }
    return low;
  }

  start() {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void this.refresh();
    }, { signal: this.#lifecycle.signal });
    window.addEventListener('online', () => void this.refresh(), { signal: this.#lifecycle.signal });
    void this.refresh();
  }

  stop() {
    this.#stopped = true;
    this.#lifecycle.abort();
    this.#reading?.abort();
    clearTimeout(this.#timer);
  }

  send(command) {
    if (!this.available) return;
    const expiresAt = Math.round(this.now + (command.action === 'extract' ? 1800 : 4000));
    this.#pending = {
      ...command,
      requestId: this.#live ? crypto.randomUUID() : `${expiresAt}.${crypto.randomUUID()}`,
      expiresAt,
    };
    saveAction(this.#key, this.#pending);
    this.#reading?.abort();
    clearTimeout(this.#timer);
    this.#onChange();
    void this.#submit();
  }

  async refresh() {
    clearTimeout(this.#timer);
    if (this.#stopped || this.#reading || this.#sending || this.status === 'expired') return;
    if (this.#pending) {
      await this.#submit();
      return;
    }
    if (Date.now() < this.#nextConnectionAttempt) { this.#schedule(); return; }
    const controller = new AbortController();
    this.#reading = controller;
    try {
      const opening = this.#live ? { token: this.#live.token, proof: { owner: this.#live.owner, epoch: this.#live.epoch } } : {};
      const snapshot = await this.#request(this.#bootstrapped ? '' : '/session', this.#bootstrapped ? undefined : opening, controller.signal);
      if (controller.signal.aborted) return;
      this.#bootstrapped = true;
      this.#nextConnectionAttempt = 0;
      this.#receive(snapshot, 'connected');
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause.status === 429) this.#nextConnectionAttempt = Date.now() + (cause.retryAfterMs || 15000);
      this.#receive(this.snapshot, cause.status === 401 ? 'expired' : cause.status === 429 ? 'busy' : 'offline');
    } finally {
      this.#reading = null;
      if (!controller.signal.aborted) this.#schedule();
    }
  }

  reconnect() {
    if (this.status === 'expired') {
      this.snapshot = null;
      this.#bootstrapped = false;
      this.#receive(null, 'connecting');
    }
    void this.refresh();
  }

  async #submit() {
    if (this.#sending || !this.#pending) return;
    this.#sending = true;
    const command = this.#pending;
    try {
      const snapshot = await this.#request('/actions', command);
      this.#forget();
      this.#bootstrapped = true;
      this.#receive(snapshot, 'connected');
      if (!this.#stopped) this.#onResult(command, null);
    } catch (cause) {
      if (cause instanceof LedgerRejection) {
        this.#forget();
        this.#bootstrapped = true;
        const status = cause.status === 401 ? 'expired' : 'syncing';
        this.#receive(this.snapshot, status);
        if (!this.#stopped) this.#onResult(command, cause);
      } else {
        this.#receive(this.snapshot, 'reconciling');
      }
    } finally {
      this.#sending = false;
      this.#schedule();
    }
  }

  #forget() {
    this.#pending = null;
    saveAction(this.#key, null);
  }

  #receive(snapshot, status) {
    if (this.#stopped) return;
    const previous = this.snapshot;
    const previousStatus = this.status;
    this.snapshot = snapshot;
    this.status = status;
    if (previous !== snapshot || previousStatus !== status || status === 'syncing') this.#onChange(previous);
  }

  #schedule() {
    if (this.#stopped || document.hidden || this.status === 'expired') return;
    const busyRound = ['queued', 'active'].includes(this.snapshot?.round?.phase);
    const delay = this.status === 'syncing' ? 0 : this.status !== 'connected' ? 1500 : busyRound ? 180 : 4000;
    this.#timer = setTimeout(() => void this.refresh(), Math.max(delay, this.#nextConnectionAttempt - Date.now()));
  }

  async #request(path, body, cancellation) {
    const start = Date.now();
    const timeout = AbortSignal.timeout(2200);
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    if (this.#live) {
      let data;
      try {
        data = await liveRequest(path.slice(1) || 'snapshot', { body, token: path === '/session' ? undefined : this.#live.token, signal });
      } catch (cause) {
        if ([400, 401, 403, 409, 410, 422, 429].includes(cause.status)) throw new LedgerRejection(cause.status, cause.message);
        throw cause;
      }
      const state = this.#readState(data, false);
      this.settlement = data.settlement ?? (data.checkpoint?.id ? { id: `settlement:${data.checkpoint.id}` } : this.settlement);
      this.expiresAt = Number.isSafeInteger(data.expiresAt) ? data.expiresAt : this.expiresAt;
      const time = data.serverTime ?? state.serverTime;
      if (Number.isSafeInteger(time)) this.#offset = time - Math.round((start + Date.now()) / 2);
      return state;
    }
    const response = await fetch(`${ENDPOINT}${path}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
      ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (response.status >= 400 && response.status < 500) {
      const data = await response.json().catch(() => null);
      const rejection = new LedgerRejection(response.status, typeof data?.message === 'string' ? data.message : 'The practice server declined this request.');
      const delay = response.headers.get('retry-after');
      if (/^\d{1,4}$/.test(delay ?? '')) rejection.retryAfterMs = Number(delay) * 1000;
      throw rejection;
    }
    if (!response.ok) throw new Error('Practice server unavailable.');
    const data = await response.json();
    const state = this.#readState(data, true);
    if (!cancellation?.aborted && Number.isSafeInteger(data.serverTime)) this.#offset = data.serverTime - Math.round((start + Date.now()) / 2);
    return state;
  }

  #readState(data, practice) {
    const state = JSON.parse(JSON.stringify(data?.snapshot ?? null), (key, value) => {
      if (integerFields.has(key) && value !== null) return readInteger(value);
      if (key === 'id' && /^\d+$/.test(value)) return readInteger(value);
      return value;
    });
    if ((!practice && data?.network !== 'mainnet-beta') || state?.practice !== practice || typeof state.balance !== 'bigint'
      || !Array.isArray(state.history) || !Number.isSafeInteger(state.queueDeadline)) {
      throw new Error('Invalid round state.');
    }
    return state;
  }
}
