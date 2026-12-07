import { WBTC_MINT, assertPublicKey } from '../lib/wbtc.mjs';
import { parseUsdPrice } from '../lib/usd.mjs';

const URL=`https://api.dexscreener.com/tokens/v1/solana/${WBTC_MINT}`;
const MAX_BYTES=1_048_576;

/** Fixed, read-only exact-mint market observation. No executable quote is implied. */
export function createWbtcPriceReader({fetchImpl=fetch,now=Date.now,ttlMs=30_000,timeoutMs=5_000}={}) {
  if(typeof fetchImpl!=='function'||typeof now!=='function')throw new TypeError('Invalid reader functions');
  if(!Number.isSafeInteger(ttlMs)||ttlMs<0||ttlMs>60_000||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10_000)throw new RangeError('Invalid reader time limits');
  let cached=null,cachedAt=0,inflight=null;
  return async function readPrice(){
    const instant=now();
    if(!Number.isSafeInteger(instant)||instant<0)throw new Error('Invalid observation time');
    if(cached&&instant>=cachedAt&&instant-cachedAt<ttlMs)return cached;
    if(inflight)return inflight;
    const controller=new AbortController();
    let timer;
    const work=(async()=>{
      const response=await fetchImpl(URL,{method:'GET',headers:{accept:'application/json'},signal:controller.signal});
      if(!response.ok)throw new Error('USD price source unavailable');
      if(!response.headers.get('content-type')?.includes('application/json'))throw new Error('Invalid price response type');
      if(Number(response.headers.get('content-length'))>MAX_BYTES)throw new Error('Price response too large');
      const reader=response.body.getReader();let total=0,body='';const decoder=new TextDecoder();
      try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BYTES){await reader.cancel();throw new Error('Price response too large');}body+=decoder.decode(value,{stream:true});}body+=decoder.decode();}finally{reader.releaseLock();}
      const pairs=JSON.parse(body);
      if(!Array.isArray(pairs)||pairs.length>500)throw new Error('Invalid price markets');
      const eligible=[];
      for(const pair of pairs){
        if(pair?.chainId!=='solana'||pair.baseToken?.address!==WBTC_MINT)continue;
        if(!Number.isFinite(pair.liquidity?.usd)||pair.liquidity.usd<100_000)continue;
        try{assertPublicKey(pair.pairAddress,'market address');const usdMicros=parseUsdPrice(pair.priceUsd);eligible.push({pair,usdMicros});}catch{/* Ignore malformed or dust markets. */}
      }
      eligible.sort((a,b)=>b.pair.liquidity.usd-a.pair.liquidity.usd);
      if(!eligible.length)throw new Error('No supported WBTC market price');
      if(controller.signal.aborted)throw new Error('USD price request expired');
      const {pair,usdMicros}=eligible[0];const observed=now();
      if(!Number.isSafeInteger(observed)||observed<instant)throw new Error('Observation clock changed');
      cached=Object.freeze({available:true,asset:'WBTC',mint:WBTC_MINT,network:'solana',usdMicros:usdMicros.toString(),source:'DEX Screener',sourceUrl:`https://dexscreener.com/solana/${pair.pairAddress}`,observedAt:new Date(observed).toISOString(),estimateOnly:true});
      cachedAt=observed;return cached;
    })();
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('USD price request timed out'));},timeoutMs);});
    inflight=Promise.race([work,deadline]);
    try{return await inflight;}catch(error){cached=null;throw error;}finally{clearTimeout(timer);inflight=null;}
  };
}
