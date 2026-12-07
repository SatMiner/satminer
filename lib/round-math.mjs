import { assertU64 } from './amounts.mjs';

export const RESOLVE_DOMAIN_TEXT = "SATMINER-PRACTICE-ROUND-V1";
export const RESOLVE_DOMAIN = new TextEncoder().encode(RESOLVE_DOMAIN_TEXT);
export const FP = 1_000_000n;
export const GROWTH_FP = 1_040_858n;
export const MAX_WIN_FP = 100_000_000n;
export const INSTANT_MOD = 27n;
export const COLLAPSE_THRESHOLD = ((GROWTH_FP - FP) * (1n << 64n)) / GROWTH_FP;
export const CAP_INDEX = 115;

export function u64le(value) {
  let n = BigInt(value);
  if (n < 0n || n > 0xffff_ffff_ffff_ffffn) throw new RangeError("u64 out of range");
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function readU64Le(bytes) {
  let out = 0n;
  for (let i = 7; i >= 0; i--) out = (out << 8n) | BigInt(bytes[i]);
  return out;
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes32(hex) {
  const clean = String(hex).replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error("expected exactly 32 bytes of hex");
  const out = new Uint8Array(32);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function slotDigest(slothash, blockId, producedIndex) {
  if (!(slothash instanceof Uint8Array) || slothash.length !== 32) {
    throw new Error("slothash must be exactly 32 bytes");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    concat(RESOLVE_DOMAIN, slothash, u64le(blockId), u64le(producedIndex)),
  );
  return new Uint8Array(digest);
}

export async function slotDraw(slothash, blockId, producedIndex) {
  return readU64Le((await slotDigest(slothash, blockId, producedIndex)).subarray(0, 8));
}

export async function slotCollapses(slothash, blockId, producedIndex) {
  const index = BigInt(producedIndex);
  const draw = await slotDraw(slothash, blockId, index);
  return index === 0n ? draw % INSTANT_MOD === 0n : draw < COLLAPSE_THRESHOLD;
}

export function yieldAt(producedIndex) {
  let acc = FP;
  let base = GROWTH_FP;
  let exp = BigInt(producedIndex);
  while (exp > 0n) {
    if (exp & 1n) {
      acc = (acc * base) / FP;
      if (acc >= MAX_WIN_FP) return MAX_WIN_FP;
    }
    exp >>= 1n;
    if (exp > 0n) {
      base = (base * base) / FP;
      if (base >= MAX_WIN_FP) base = MAX_WIN_FP;
    }
  }
  return acc;
}

// `produced` must contain [{ slot: bigint, hash: Uint8Array }] in chain order. Slot gaps are
// expected; array position is the produced index. A caller may append later slots and rerun this
// function: the first-collapse result is immutable.
export async function scanProducedSlots(produced, blockId) {
  let priorSlot = null;
  for (let i = 0; i < produced.length; i++) {
    const { slot, hash } = produced[i];
    const actualSlot = BigInt(slot);
    if (priorSlot !== null && actualSlot <= priorSlot) throw new Error("produced slots must be strictly ascending");
    priorSlot = actualSlot;
    if (await slotCollapses(hash, blockId, BigInt(i))) {
      return { decided: true, cappedOut: false, collapseIndex: BigInt(i), collapseSlot: actualSlot };
    }
    if (i >= CAP_INDEX) {
      return { decided: true, cappedOut: true, collapseIndex: BigInt(CAP_INDEX), collapseSlot: actualSlot };
    }
  }
  return { decided: false, cappedOut: false, collapseIndex: null, collapseSlot: null };
}

/** Round the cap up to a produced layer. */
export function canonicalCapFp(targetFp) {
  assertU64(targetFp, 'cap');
  if (targetFp < FP || targetFp > 100n * FP) throw new RangeError('Cap must be between 1x and 100x');
  for (let index = 0; index <= CAP_INDEX; index++) {
    const point = yieldAt(index);
    if (point >= targetFp) return point;
  }
  throw new Error('No canonical cap found');
}
