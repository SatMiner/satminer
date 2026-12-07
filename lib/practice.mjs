import { FP, U64_MAX, assertU64, assertMultiplier, parseWbtc, payoutFor } from './amounts.mjs';
import { canonicalCapFp, slotCollapses, yieldAt, CAP_INDEX, bytesToHex } from './round-math.mjs';

export const INITIAL_BALANCE = parseWbtc('0.001');
export const INITIAL_RESERVE = parseWbtc('0.05');
export const PRACTICE_SCHEMA = 2;
const IDS = ['A', 'B'];
const UNFINISHED = new Set(['queued', 'active', 'extractionsealed', 'paymentpending']);
const PHASES = new Set(['ready', ...UNFINISHED, 'paid', 'collapsed']);
const KINDS = new Set(['extracted', 'capped', 'collapsed', 'void']);
const blankRig = (id) => ({ id, phase: 'ready', stake: 0n, requestedCapFp: 10n * FP, capFp: canonicalCapFp(10n * FP), maximumPayout: 0n, amountDue: null, multiplierFp: FP, extractionIndex: null, kind: null, receiptId: null });
const deepFreeze = (value) => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
const clone = (value) => structuredClone(value);

function integerString(value, name) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new Error(`Invalid saved ${name}`);
  return assertU64(BigInt(value), name);
}
function validateIndex(index, label) {
  if (!Number.isSafeInteger(index) || index < -1 || index > CAP_INDEX) throw new Error(`Invalid ${label}`);
  return index;
}

/** Pure local practice ledger. It cannot connect a wallet or move real assets. */
export class PracticeSession {
  #balance;
  #reserve;
  #initialBalance;
  #initialReserve;
  #nextRound = 1n;
  #round = null;
  #history = [];
  #generation = 0;
  #advancing = false;
  #recovery = null;

  constructor({ initialBalance = INITIAL_BALANCE, initialReserve = INITIAL_RESERVE } = {}) {
    this.#initialBalance = this.#balance = assertU64(initialBalance, 'initial practice balance');
    this.#initialReserve = this.#reserve = assertU64(initialReserve, 'initial practice reserve');
    assertU64(initialBalance + initialReserve, 'total practice funds');
  }

  get snapshot() {
    return deepFreeze(clone({ schema: PRACTICE_SCHEMA, practice: true, balance: this.#balance, reserve: this.#reserve, nextRound: this.#nextRound, liability: this.#liability(), availableCapacity: this.#reserve - this.#liability(), round: this.#round, history: this.#history, recovery: this.#recovery, pending: this.hasPending }));
  }
  get hasPending() { return Boolean(this.#round && IDS.some((id) => UNFINISHED.has(this.#round.rigs[id].phase))); }
  get canQueue() { return !this.#round || this.#round.phase === 'closed' || this.#round.phase === 'queued'; }
  #rig(id) { if (!IDS.includes(id)) throw new Error('Select rig A or B'); return this.#round?.rigs[id] ?? blankRig(id); }
  #liability() {
    if (!this.#round) return 0n;
    return IDS.reduce((sum, id) => {
      const rig = this.#round.rigs[id];
      return sum + (['queued', 'active'].includes(rig.phase) ? rig.maximumPayout : ['extractionsealed', 'paymentpending'].includes(rig.phase) ? rig.amountDue : 0n);
    }, 0n);
  }
  #assertLedger() {
    assertU64(this.#balance, 'practice balance'); assertU64(this.#reserve, 'practice reserve');
    if (this.#balance + this.#reserve !== this.#initialBalance + this.#initialReserve) throw new Error('Practice funds do not reconcile');
    if (this.#liability() > this.#reserve) throw new Error('Practice liabilities exceed funded reserve');
  }
  #updatePhase() {
    if (!this.#round) return;
    const phases = IDS.map((id) => this.#round.rigs[id].phase);
    this.#round.phase = phases.includes('active') ? 'active' : phases.includes('queued') ? 'queued' : phases.some((p) => ['extractionsealed', 'paymentpending'].includes(p)) ? 'settling' : 'closed';
  }

  maximumStake(requestedCapFp) {
    const cap = canonicalCapFp(assertMultiplier(requestedCapFp));
    const free = this.#reserve - this.#liability();
    let low = 0n, high = this.#balance;
    while (low < high) {
      const mid = (low + high + 1n) / 2n;
      let fits = false;
      try { fits = payoutFor(mid, cap) <= free + mid; } catch { /* u64 payout overflow is not a valid bet */ }
      if (fits) low = mid; else high = mid - 1n;
    }
    return low;
  }

  queue(id, stake, requestedCapFp) {
    return this.queueMany([{ id, stake, requestedCapFp }]);
  }

  /** Validate the entire batch before touching any balance, round or position. */
  queueMany(commitments) {
    if (!Array.isArray(commitments) || commitments.length < 1 || commitments.length > 2) throw new Error('Commit one or two positions.');
    if (!this.canQueue) throw new Error('This round has started. Wait for the next commit window.');
    const newRound = !this.#round || this.#round.phase === 'closed';
    if (newRound && this.#nextRound === U64_MAX) throw new Error('Practice round limit reached. Reset practice.');
    const seen = new Set();
    const prepared = commitments.map((entry) => {
      if (!entry || typeof entry !== 'object') throw new Error('Invalid position commitment.');
      const { id, stake, requestedCapFp } = entry;
      this.#rig(id); assertU64(stake, `position ${id} commitment`); assertMultiplier(requestedCapFp);
      if (seen.has(id)) throw new Error(`Position ${id} is duplicated in this batch.`);
      seen.add(id);
      if (!stake) throw new Error(`Position ${id}: commit at least 0.00000001 WBTC.`);
      if (!newRound && this.#round.rigs[id].phase !== 'ready') throw new Error(`Rig ${id} is already committed to this round.`);
      const capFp = canonicalCapFp(requestedCapFp);
      return { id, stake, requestedCapFp, capFp, maximumPayout: payoutFor(stake, capFp) };
    });
    const totalStake = assertU64(prepared.reduce((sum, entry) => sum + entry.stake, 0n), 'combined commitment');
    const totalPayout = prepared.reduce((sum, entry) => sum + entry.maximumPayout, 0n);
    if (totalStake > this.#balance) throw new Error('The combined commitment exceeds your practice balance.');
    if (this.#liability() + totalPayout > this.#reserve + totalStake) throw new Error('The funded practice reserve cannot cover both rigs at their caps.');
    if (newRound) {
      this.#round = { id: this.#nextRound++, phase: 'queued', index: -1, multiplierFp: FP, hashes: [], rigs: { A: blankRig('A'), B: blankRig('B') } };
      this.#generation += 1;
      this.#recovery = null;
    }
    for (const entry of prepared) Object.assign(this.#round.rigs[entry.id], entry, { phase: 'queued' });
    this.#balance -= totalStake; this.#reserve += totalStake;
    this.#assertLedger(); return this.snapshot;
  }

  /** One local hash advances both rigs. A late async hash cannot affect a newer round. */
  async advance(hash) {
    if (!(hash instanceof Uint8Array) || hash.length !== 32) throw new Error('Practice hash must contain 32 bytes.');
    if (!this.#round || !['queued', 'active'].includes(this.#round.phase) || this.#advancing) return false;
    const generation = this.#generation, roundId = this.#round.id, index = this.#round.index + 1;
    if (index > CAP_INDEX) throw new Error('Practice depth exceeded the protocol cap.');
    this.#advancing = true;
    try {
      const hashCopy = new Uint8Array(hash);
      const collapses = await slotCollapses(hashCopy, roundId, BigInt(index));
      if (generation !== this.#generation || this.#round?.id !== roundId || this.#round.index + 1 !== index || !['queued', 'active'].includes(this.#round.phase)) return false;
      this.#round.index = index; this.#round.multiplierFp = yieldAt(BigInt(index)); this.#round.hashes.push(bytesToHex(hashCopy));
      for (const id of IDS) {
        const rig = this.#round.rigs[id];
        if (!['queued', 'active'].includes(rig.phase)) continue;
        rig.phase = 'active';
        if (collapses) this.#collapse(rig);
        else if (this.#round.multiplierFp >= rig.capFp || index === CAP_INDEX) this.#seal(rig, 'capped', rig.capFp);
      }
      this.#updatePhase(); this.#assertLedger(); return true;
    } finally { if (generation === this.#generation) this.#advancing = false; }
  }

  extract(id) {
    const rig = this.#rig(id);
    if (rig.phase !== 'active') throw new Error('This rig is not active.');
    this.#seal(rig, 'extracted', this.#round.multiplierFp);
    this.#updatePhase(); this.#assertLedger(); return this.snapshot;
  }
  #seal(rig, kind, multiplierFp) {
    rig.phase = 'extractionsealed'; rig.kind = kind; rig.multiplierFp = multiplierFp;
    rig.amountDue = kind === 'void' ? rig.stake : payoutFor(rig.stake, multiplierFp);
    rig.extractionIndex = this.#round.index;
  }
  #collapse(rig) {
    rig.phase = 'collapsed'; rig.kind = 'collapsed'; rig.amountDue = 0n;
    rig.multiplierFp = this.#round.multiplierFp; rig.extractionIndex = this.#round.index;
    this.#receipt(rig);
  }
  paymentPending(id) {
    const rig = this.#rig(id);
    if (rig.phase !== 'extractionsealed') throw new Error('An extraction must be sealed before payment.');
    rig.phase = 'paymentpending'; this.#updatePhase(); return this.snapshot;
  }
  pay(id) {
    const rig = this.#rig(id);
    if (rig.phase !== 'paymentpending') throw new Error('This rig has no pending practice payment.');
    if (rig.receiptId || rig.amountDue === null || rig.amountDue > this.#reserve) throw new Error('Practice payment cannot be reconciled.');
    this.#reserve -= rig.amountDue; this.#balance += rig.amountDue; rig.phase = 'paid';
    this.#receipt(rig); this.#updatePhase(); this.#assertLedger(); return this.snapshot;
  }
  #receipt(rig) {
    const receiptId = `practice:${this.#round.id}:${rig.id}`;
    if (rig.receiptId || this.#history.some((row) => row.receiptId === receiptId)) throw new Error('Duplicate practice receipt.');
    rig.receiptId = receiptId;
    this.#history.unshift({ receiptId, roundId: this.#round.id, rigId: rig.id, stake: rig.stake, multiplierFp: rig.multiplierFp, paid: rig.amountDue, kind: rig.kind, index: rig.extractionIndex, hash: this.#round.hashes[rig.extractionIndex] ?? null, practice: true });
    this.#history = this.#history.slice(0, 32);
  }

  /** Refund unresolved local positions, but preserve already sealed results. */
  recoverInterrupted(reason = 'Interrupted local practice recovered.') {
    this.#generation += 1; this.#advancing = false;
    let recovered = 0;
    if (this.#round) for (const id of IDS) {
      const rig = this.#round.rigs[id];
      if (['queued', 'active'].includes(rig.phase)) { this.#seal(rig, 'void', FP); recovered++; }
      if (rig.phase === 'extractionsealed') this.paymentPending(id);
      if (rig.phase === 'paymentpending') { this.pay(id); recovered++; }
    }
    this.#recovery = recovered ? reason : null;
    this.#updatePhase(); this.#assertLedger(); return this.snapshot;
  }
  reset({ preserveRoundSequence = false } = {}) {
    if (this.hasPending) throw new Error('Finish or recover both practice positions before resetting.');
    this.#generation += 1; this.#advancing = false;
    this.#balance = this.#initialBalance; this.#reserve = this.#initialReserve;
    if (!preserveRoundSequence) this.#nextRound = 1n;
    this.#round = null; this.#history = []; this.#recovery = null;
    return this.snapshot;
  }

  serialize() {
    return JSON.stringify({ schema: PRACTICE_SCHEMA, initialBalance: this.#initialBalance, initialReserve: this.#initialReserve, balance: this.#balance, reserve: this.#reserve, nextRound: this.#nextRound, round: this.#round, history: this.#history }, (_, value) => typeof value === 'bigint' ? value.toString() : value);
  }

  static restore(serialized, { recoverInterrupted = true, ...options } = {}) {
    if (typeof serialized !== 'string' || serialized.length > 60_000) throw new Error('Invalid saved practice data.');
    const data = JSON.parse(serialized), session = new PracticeSession(options);
    if (data?.schema !== PRACTICE_SCHEMA || integerString(data.initialBalance, 'initial balance') !== session.#initialBalance || integerString(data.initialReserve, 'initial reserve') !== session.#initialReserve) throw new Error('Incompatible practice ledger.');
    session.#balance = integerString(data.balance, 'balance'); session.#reserve = integerString(data.reserve, 'reserve');
    session.#nextRound = integerString(data.nextRound, 'next round');
    if (session.#nextRound < 1n) throw new Error('Invalid saved next round.');
    if (!Array.isArray(data.history) || data.history.length > 32) throw new Error('Invalid saved receipts.');
    const seen = new Set();
    session.#history = data.history.map((row) => {
      const roundId = integerString(row.roundId, 'receipt round');
      if (roundId < 1n || roundId >= session.#nextRound || !IDS.includes(row.rigId) || !KINDS.has(row.kind) || row.receiptId !== `practice:${roundId}:${row.rigId}` || seen.has(row.receiptId) || row.practice !== true) throw new Error('Invalid saved receipt binding.');
      seen.add(row.receiptId);
      const result = { ...row, roundId, stake: integerString(row.stake, 'receipt stake'), multiplierFp: integerString(row.multiplierFp, 'receipt multiplier'), paid: integerString(row.paid, 'receipt amount'), index: validateIndex(row.index, 'receipt depth') };
      if (result.stake === 0n || ![null, undefined].includes(result.hash) && !/^[a-f0-9]{64}$/.test(result.hash)) throw new Error('Invalid saved receipt.');
      const owed = result.kind === 'collapsed' ? 0n : result.kind === 'void' ? result.stake : payoutFor(result.stake, result.multiplierFp);
      if (owed !== result.paid) throw new Error('Saved receipt does not reconcile.');
      return result;
    });
    if (data.round !== null) {
      const row = data.round;
      const id = integerString(row.id, 'round id');
      if (id < 1n || id + 1n !== session.#nextRound) throw new Error('Invalid saved round sequence.');
      const index = validateIndex(row.index, 'round depth');
      if (!Array.isArray(row.hashes) || row.hashes.length !== index + 1 || row.hashes.some((h) => !/^[a-f0-9]{64}$/.test(h))) throw new Error('Invalid saved hash archive.');
      const multiplierFp = integerString(row.multiplierFp, 'round multiplier');
      if (multiplierFp !== yieldAt(BigInt(Math.max(0, index)))) throw new Error('Invalid saved round multiplier.');
      const rigs = {};
      for (const rigId of IDS) {
        const raw = row.rigs?.[rigId];
        if (!raw || raw.id !== rigId || !PHASES.has(raw.phase)) throw new Error('Invalid saved rig.');
        const rig = { ...raw, stake: integerString(raw.stake, 'stake'), requestedCapFp: integerString(raw.requestedCapFp, 'requested cap'), capFp: integerString(raw.capFp, 'cap'), maximumPayout: integerString(raw.maximumPayout, 'reserved payout'), amountDue: raw.amountDue === null ? null : integerString(raw.amountDue, 'amount due'), multiplierFp: integerString(raw.multiplierFp, 'rig multiplier') };
        if (rig.capFp !== canonicalCapFp(rig.requestedCapFp)) throw new Error('Saved cap is not canonical.');
        if (rig.phase === 'ready') { if (rig.stake !== 0n || rig.maximumPayout !== 0n || rig.amountDue !== null || rig.receiptId !== null) throw new Error('Invalid empty rig.'); }
        else {
          if (!rig.stake || rig.maximumPayout !== payoutFor(rig.stake, rig.capFp)) throw new Error('Invalid saved liability.');
          if (['queued', 'active'].includes(rig.phase)) { if (rig.amountDue !== null || rig.receiptId !== null || rig.kind !== null) throw new Error('Invalid open rig.'); }
          else {
            if (!KINDS.has(rig.kind) || rig.multiplierFp > rig.capFp) throw new Error('Invalid saved outcome.');
            if (rig.phase === 'collapsed' && rig.kind !== 'collapsed' || rig.phase !== 'collapsed' && rig.kind === 'collapsed') throw new Error('Invalid saved outcome phase.');
            validateIndex(rig.extractionIndex, 'extraction depth');
            if (rig.extractionIndex > index) throw new Error('Saved extraction is ahead of the round.');
            const owed = rig.kind === 'collapsed' ? 0n : rig.kind === 'void' ? rig.stake : payoutFor(rig.stake, rig.multiplierFp);
            if (owed !== rig.amountDue) throw new Error('Invalid saved entitlement.');
            if (['paid', 'collapsed'].includes(rig.phase)) {
              if (rig.receiptId !== `practice:${id}:${rigId}` || !seen.has(rig.receiptId)) throw new Error('Missing saved payment receipt.');
              const receipt = session.#history.find((r) => r.receiptId === rig.receiptId);
              if (receipt.stake !== rig.stake || receipt.paid !== rig.amountDue || receipt.kind !== rig.kind || receipt.multiplierFp !== rig.multiplierFp || receipt.index !== rig.extractionIndex) throw new Error('Saved payment receipt does not match its position.');
            }
            if (['extractionsealed', 'paymentpending'].includes(rig.phase) && rig.receiptId !== null) throw new Error('Pending claim already has receipt.');
          }
        }
        rigs[rigId] = rig;
      }
      session.#round = { id, phase: row.phase, index, multiplierFp, hashes: [...row.hashes], rigs };
      session.#updatePhase();
    }
    session.#assertLedger();
    if (recoverInterrupted) session.recoverInterrupted('Interrupted practice recovered: open positions refunded; sealed outcomes preserved.');
    return session;
  }
}
