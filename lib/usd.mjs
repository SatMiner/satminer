import { assertU64 } from './amounts.mjs';

/** Six-decimal USD quote; display estimates never enter token settlement math. */
export function parseUsdPrice(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,12})?$/.test(value)) throw new TypeError('Invalid USD price');
  const [whole, fraction='']=value.split('.');
  const micros=BigInt(whole)*1_000_000n+BigInt(fraction.slice(0,6).padEnd(6,'0'));
  if(micros<=0n||micros>10_000_000_000_000n)throw new RangeError('USD price out of range');
  return micros;
}

export function formatUsdEstimate(units, priceMicros) {
  assertU64(units);
  if(typeof priceMicros!=='bigint'||priceMicros<=0n||priceMicros>10_000_000_000_000n)throw new RangeError('Invalid USD quote');
  const product=units*priceMicros;
  const centScale=1_000_000_000_000n; // 1e8 token units × 1e6 USD micros / 100 cents
  if(product>0n&&product<centScale)return '(<$0.01)';
  const cents=(product+centScale/2n)/centScale;
  const dollars=(cents/100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g,',');
  return `(≈$${dollars}.${(cents%100n).toString().padStart(2,'0')})`;
}
