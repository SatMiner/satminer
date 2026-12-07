import { createBitcoinReader, createBitcoinTransactionReader } from '../server/bitcoin-network.mjs';
import { loadLiveGatewayConfig, serveLiveGateway } from '../server/live-transport.mjs';
import { loadPracticeGatewayConfig, servePracticeGateway } from '../server/practice-gateway.mjs';
import { createWbtcPriceReader } from '../server/wbtc-price.mjs';
import { serveWalletStats } from '../server/wallet-route.mjs';
import { createWalletStatsReader } from '../server/wallet-stats.mjs';
import { createRecoveryService, serveRecovery } from '../server/recovery.mjs';
import { readFileSync } from 'node:fs';
import { assertPublicKey, assertWbtcMint, MAINNET_GENESIS_HASH } from '../lib/wbtc.mjs';

let liveGateway;
let recovery;
try {
  const release = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
  try { recovery = createRecoveryService({ release }); }
  catch { /* Recovery requires its own RPC and scoped plan key. */ }
  if (release.status === 'live' && release.network === 'mainnet-beta' && release.verification?.verified === true
      && release.verification.genesisHash === MAINNET_GENESIS_HASH
      && release.features?.betting === true && release.features?.settlement === true && release.features?.conversion === true
      && assertPublicKey(release.programs?.vault) && assertWbtcMint({ ...release.asset, address: release.asset.mint,
        owner: release.asset.tokenProgram, initialized: true })) {
    const config = loadLiveGatewayConfig();
    if (config) liveGateway = { ...config, program: release.programs.vault };
  }
} catch { /* The live backend is unavailable until the release matches a verified deployment. */ }

let practiceGateway;
try { practiceGateway = loadPracticeGatewayConfig(); }
catch { /* A misconfigured practice origin must not disable the public feeds. */ }
let readWalletStats;
try { readWalletStats = createWalletStatsReader(); }
catch { /* A bad wallet RPC configuration must not disable the console. */ }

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
  if (typeof view === 'string' && view.startsWith('recovery-')) {
    await serveRecovery(request, response, view.slice(9), recovery, { publicOrigin: 'https://satminer.io' });
    return;
  }
  if (typeof view === 'string' && view.startsWith('live-')) {
    await serveLiveGateway(request, response, view.slice(5), liveGateway);
    return;
  }
  if (view === 'wallet-stats') {
    await serveWalletStats(request, response, readWalletStats, { publicOrigin: 'https://satminer.io' });
    return;
  }
  if (typeof view === 'string' && view.startsWith('practice-')) {
    await servePracticeGateway(request, response, view, practiceGateway);
    return;
  }
  if (view === 'practice') {
    send(response, request.method, 503, { message: 'Practice activity is unavailable.' });
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    send(response, request.method, 405, { message: 'Method not allowed.' });
    return;
  }
  if (view === 'health') {
    let live = {};
    if (liveGateway) {
      try {
        const health = await fetch(`${liveGateway.origin}/api/live/health`, {
          headers: { 'x-satminer-live-key': liveGateway.key, 'x-satminer-vault-program': liveGateway.program },
          redirect: 'error', signal: AbortSignal.timeout(1700),
        });
        const data = health.ok && await health.json();
        if (data?.network === 'mainnet-beta' && data.liveEnabled === true && data.program === liveGateway.program) {
          live = { liveEnabled: true, acceptingDeposits: data.acceptingDeposits === true };
        }
      } catch { /* Practice remains available if the live origin is unavailable. */ }
    }
    send(response, request.method, 200, { ok: true, product: 'SatMiner', liveEnabled: false, practiceMode: practiceGateway ? 'server' : 'local', ...live });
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
