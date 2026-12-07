import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsdPrice, formatUsdEstimate } from '../lib/usd.mjs';
import { parseWbtc, U64_MAX } from '../lib/amounts.mjs';
import { WBTC_MINT } from '../lib/wbtc.mjs';
import { createWbtcPriceReader } from '../server/wbtc-price.mjs';

const address='B5EwJVDuAauzUEEdwvbuXzbFFgEYnUqqS37TUM1c4PQA';
const market=(extra={})=>({chainId:'solana',baseToken:{address:WBTC_MINT},pairAddress:address,priceUsd:'47038.94',liquidity:{usd:1_200_000},...extra});
const response=(markets)=>new Response(JSON.stringify(markets),{headers:{'content-type':'application/json'}});

test('USD estimates preserve integer precision, cent rounding and tiny values',()=>{
  const price=parseUsdPrice('47038.94');
  assert.equal(formatUsdEstimate(parseWbtc('0.001'),price),'(≈$47.04)');
  assert.equal(formatUsdEstimate(parseWbtc('0.00001'),price),'(≈$0.47)');
  assert.equal(formatUsdEstimate(1n,price),'(<$0.01)');
  assert.equal(formatUsdEstimate(0n,price),'(≈$0.00)');
  assert.equal(formatUsdEstimate(parseWbtc('1'),parseUsdPrice('1234.125')),'(≈$1,234.13)');
  assert.match(formatUsdEstimate(U64_MAX,price),/^\(≈\$[\d,]+\.\d{2}\)$/);
  assert.throws(()=>formatUsdEstimate(-1n,price));
});

test('USD prices reject ambiguous, nonpositive or unbounded quotes',()=>{
  for(const value of ['0','-1','1e5','NaN','Infinity',' 12','12.','01','10000001',123])assert.throws(()=>parseUsdPrice(value));
  assert.equal(parseUsdPrice('123.123456789'),123123456n);
});

test('price reader accepts only exact-mint Solana markets and uses largest eligible liquidity',async()=>{
  let calls=0;
  const read=createWbtcPriceReader({now:()=>1000,fetchImpl:async(url,options)=>{
    calls++;assert.equal(url,`https://api.dexscreener.com/tokens/v1/solana/${WBTC_MINT}`);assert.equal(options.method,'GET');
    return response([market({chainId:'ethereum',priceUsd:'1'}),market({baseToken:{address:'wrong'},priceUsd:'2'}),market({liquidity:{usd:500},priceUsd:'3'}),market({priceUsd:'48000',liquidity:{usd:100_000}}),market()]);
  }});
  const quote=await read();assert.equal(quote.usdMicros,'47038940000');assert.equal(quote.mint,WBTC_MINT);assert.equal(quote.estimateOnly,true);assert.equal(calls,1);assert.ok(Object.isFrozen(quote));
});

test('price requests deduplicate and expired observations are never substituted after errors',async()=>{
  let clock=1000,calls=0,fail=false;
  const read=createWbtcPriceReader({now:()=>clock,ttlMs:30,fetchImpl:async()=>{calls++;if(fail)throw Error('offline');return response([market()]);}});
  const [a,b]=await Promise.all([read(),read()]);assert.equal(a,b);assert.equal(calls,1);
  clock=1020;assert.equal(await read(),a);assert.equal(calls,1);
  clock=1040;fail=true;await assert.rejects(read(),/offline/);assert.equal(calls,2);
  clock=1041;await assert.rejects(read(),/offline/);assert.equal(calls,3);
});

test('price reader fails closed on malformed, empty and oversized responses',async()=>{
  for(const fetchImpl of [async()=>response([]),async()=>response([market({priceUsd:'-1'})]),async()=>response([market({pairAddress:'invalid'})]),async()=>new Response('oops',{headers:{'content-type':'text/html'}}),async()=>new Response('[]',{status:503,headers:{'content-type':'application/json'}}),async()=>new Response('[]',{headers:{'content-type':'application/json','content-length':'2000000'}})]){
    await assert.rejects(createWbtcPriceReader({fetchImpl})());
  }
});

test('timed-out price responses cannot publish a late observation',async()=>{
  let complete,calls=0;
  const read=createWbtcPriceReader({timeoutMs:5,fetchImpl:async()=>{calls++;return calls===1?await new Promise(resolve=>{complete=resolve;}):response([market({priceUsd:'48000'})]);}});
  await assert.rejects(read(),/timed out/);
  complete(response([market({priceUsd:'1'})]));
  const quote=await read();assert.equal(quote.usdMicros,'48000000000');assert.equal(calls,2);
});
