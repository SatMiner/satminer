import { WBTC_MINT } from '/lib/wbtc.mjs';
import { formatUsdEstimate } from '/lib/usd.mjs';

let quote=null,loading=false,lastAttempt=0;
function currentQuote(){return quote&&Date.now()-quote.observed<=90_000&&Date.now()>=quote.observed-30_000?quote:null;}
export function refreshUsdValues(){
  const fresh=currentQuote();
  for(const element of document.querySelectorAll('.usd-value[data-wbtc-units]')){
    try{
      if(!/^(?:0|[1-9][0-9]*)$/.test(element.dataset.wbtcUnits))throw Error('No amount');
      element.textContent=fresh?formatUsdEstimate(BigInt(element.dataset.wbtcUnits),fresh.micros):loading?'($…)':'(USD N/A)';
      element.title=fresh?'Approximate USD value; not an executable conversion quote.':'USD estimate unavailable.';
    }catch{element.textContent='(N/A)';element.title='Enter a valid WBTC amount.';}
  }
  const status=document.getElementById('usd-price-status');
  if(status){
    status.dataset.state=fresh?'ready':loading?'loading':'unavailable';
    status.replaceChildren();
    if(fresh){
      const link=document.createElement('a');link.href=fresh.sourceUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='DEX Screener';
      status.append('USD estimates · ',link,` · observed ${new Date(fresh.observed).toLocaleTimeString('en-GB',{timeZone:'UTC'})} UTC. Indicative market price; excludes fees and price impact.`);
    }else status.textContent=loading?'Fetching WBTC/USD market price…':'USD estimates unavailable. WBTC amounts are unaffected.';
  }
}
async function load(){
  if(loading)return;loading=true;lastAttempt=Date.now();refreshUsdValues();
  try{
    const response=await fetch('/api/wbtc/price',{cache:'no-store',signal:AbortSignal.timeout(7_000)});
    if(!response.ok)throw Error('Price unavailable');
    const data=await response.json(),observed=Date.parse(data.observedAt);
    if(data.available!==true||data.mint!==WBTC_MINT||data.network!=='solana'||data.source!=='DEX Screener'||data.estimateOnly!==true||!Number.isFinite(observed)||Math.abs(Date.now()-observed)>90_000||!/^[1-9][0-9]{0,13}$/.test(data.usdMicros))throw Error('Invalid price');
    const source=new URL(data.sourceUrl);
    if(source.origin!=='https://dexscreener.com'||!/^\/solana\/[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(source.pathname))throw Error('Invalid price source');
    const micros=BigInt(data.usdMicros);
    if(micros>10_000_000_000_000n)throw Error('Price out of range');
    quote={micros,observed,sourceUrl:source.href};
  }catch{quote=null;}finally{loading=false;refreshUsdValues();}
}
setInterval(()=>{refreshUsdValues();if(!document.hidden&&Date.now()-lastAttempt>=30_000)void load();},15_000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshUsdValues();void load();}});
void load();
