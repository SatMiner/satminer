/** Integer token arithmetic. Never pass a JavaScript Number as a token amount. */
export const U64_MAX = (1n << 64n) - 1n;
export const FP = 1_000_000n;
export const MAX_MULTIPLIER_FP = 100n * FP;
export const WBTC_DECIMALS = 8;
export const WBTC_SCALE = 100_000_000n;

export function assertU64(value, label = 'amount') {
  if (typeof value !== 'bigint') throw new TypeError(`${label} must be a bigint`);
  if (value < 0n || value > U64_MAX) throw new RangeError(`${label} exceeds u64 bounds`);
  return value;
}

function parseDecimal(value, decimals, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a decimal string`);
  if (value.length > 32 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) {
    throw new TypeError(`${label} must be an unsigned plain decimal string`);
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > decimals) throw new RangeError(`${label} has too many decimal places`);
  return assertU64(BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(fraction.padEnd(decimals, '0') || '0'), label);
}

export function parseWbtc(value) { return parseDecimal(value, WBTC_DECIMALS, 'WBTC amount'); }

export function formatWbtc(value, { trim = true } = {}) {
  assertU64(value, 'WBTC amount');
  const whole = value / WBTC_SCALE;
  let fraction = (value % WBTC_SCALE).toString().padStart(WBTC_DECIMALS, '0');
  if (trim) fraction = fraction.replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function assertMultiplier(multiplierFp) {
  assertU64(multiplierFp, 'multiplier');
  if (multiplierFp < FP || multiplierFp > MAX_MULTIPLIER_FP) throw new RangeError('multiplier must be between 1x and 100x');
  return multiplierFp;
}

export function parseMultiplier(value) { return assertMultiplier(parseDecimal(value, 6, 'multiplier')); }

/** Preserve floor(stake * multiplier / 1e6) with a wide intermediate. */
export function payoutFor(stake, multiplierFp) {
  assertU64(stake, 'stake');
  assertMultiplier(multiplierFp);
  return assertU64((stake * multiplierFp) / FP, 'payout');
}
