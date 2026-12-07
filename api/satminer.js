import { createBitcoinReader, createBitcoinTransactionReader } from '../server/bitcoin-network.mjs';
import { createWbtcPriceReader } from '../server/wbtc-price.mjs';

const feeds = new Map([
  ['bitcoin', {
    read: createBitcoinReader(),
    cacheSeconds: 15,
    unavailable: { available: false, network: 'bitcoin-mainnet', message: 'Bitcoin network data unavailable.' },
  }],
  ['transactions', {
    read: createBitcoinTransactionReader(),
    cacheSeconds: 4,
    unavailable: { available: false, network: 'bitcoin-mainnet', message: 'Bitcoin transaction feed unavailable.' },
  }],
  ['price', {
    read: createWbtcPriceReader(),
    cacheSeconds: 15,
    unavailable: { available: false, asset: 'WBTC', message: 'USD estimate unavailable.' },
  }],
]);

function send(response, method, status, data) {
  response.statusCode = status;
  response.end(method === 'HEAD' ? undefined : JSON.stringify(data));
}

export default async function handler(request, response) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  const view = request.query?.view ?? new URL(request.url, 'http://localhost').searchParams.get('view');
  if (view === 'practice') {
    send(response, request.method, 503, { message: 'Hosted practice uses a browser balance. The shared server ledger is unavailable.' });
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    send(response, request.method, 405, { message: 'Method not allowed.' });
    return;
  }
  if (view === 'health') {
    send(response, request.method, 200, { ok: true, product: 'SatMiner', liveEnabled: false, practiceMode: 'local' });
    return;
  }
  const feed = feeds.get(view);
  if (!feed) { send(response, request.method, 404, { message: 'Not found.' }); return; }
  if (request.method === 'HEAD') { send(response, request.method, 200); return; }

  try {
    const data = await feed.read();
    response.setHeader('Vercel-CDN-Cache-Control', `public, s-maxage=${feed.cacheSeconds}`);
    send(response, request.method, 200, data);
  } catch { send(response, request.method, 503, feed.unavailable); }
}
