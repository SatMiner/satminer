import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBitcoinReader, createBitcoinTransactionReader } from './server/bitcoin-network.mjs';
import { createMiningLedger } from './server/mining-ledger.mjs';
import { serveMiningLedger } from './server/mining-route.mjs';
import { createMiningStore } from './server/mining-store.mjs';
import { createPracticeActivity, servePracticeActivity } from './server/practice-activity.mjs';
import { createWbtcPriceReader } from './server/wbtc-price.mjs';
import { serveWalletStats } from './server/wallet-route.mjs';
import { createWalletStatsReader } from './server/wallet-stats.mjs';
import { createLaunchFundingReader } from './server/launch-funding.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png', '.webp':'image/webp', '.woff2':'font/woff2' };
const ledgerPaths = new Set(['/api/practice/ledger', '/api/practice/ledger/session', '/api/practice/ledger/actions']);
const pagePaths = new Set(['/mine', '/brand', '/verify']);
export function createAppServer({
  bitcoinReader = createBitcoinReader(),
  bitcoinTransactionReader = createBitcoinTransactionReader(),
  priceReader = createWbtcPriceReader(),
  walletStatsReader = createWalletStatsReader(),
  launchFundingReader = createLaunchFundingReader(),
  practiceActivity = createPracticeActivity(),
  miningLedger = createMiningLedger(),
} = {}) {
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' https://api.jup.ag; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control', 'no-store');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/wallet/stats') { await serveWalletStats(req, res, walletStatsReader); return; }
      if (url.pathname === '/api/practice/activity') { await servePracticeActivity(req, res, practiceActivity); return; }
      if (ledgerPaths.has(url.pathname)) { await serveMiningLedger(req, res, url.pathname, miningLedger); return; }
      if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405, {Allow:'GET, HEAD'}); res.end('Method not allowed'); return; }
      let path = decodeURIComponent(url.pathname);
      const cleanPage = path.replace(/(?:\.html|\/)$/, '');
      if ((pagePaths.has(cleanPage) || path === '/index.html') && path !== cleanPage) {
        res.writeHead(308, { Location: `${path === '/index.html' ? '/' : cleanPage}${url.search}` });
        res.end();
        return;
      }
      if(path==='/api/wbtc/price'){
        res.setHeader('Content-Type',types['.json']);
        if(req.method==='HEAD'){res.writeHead(200);res.end();return;}
        try{const data=await priceReader();res.writeHead(200);res.end(JSON.stringify(data));}
        catch{res.writeHead(503);res.end(JSON.stringify({available:false,asset:'WBTC',message:'USD estimate unavailable.'}));}
        return;
      }
      if (path === '/api/launch/funding') {
        res.setHeader('Content-Type', types['.json']);
        if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
        try {
          const data = await launchFundingReader();
          res.writeHead(200);
          res.end(JSON.stringify(data));
        } catch {
          res.writeHead(503);
          res.end(JSON.stringify({ available: false }));
        }
        return;
      }
      if(path==='/api/bitcoin/network'){
        res.setHeader('Content-Type',types['.json']);
        if(req.method==='HEAD'){res.writeHead(200);res.end();return;}
        try{const data=await bitcoinReader();res.writeHead(200);res.end(JSON.stringify(data));}
        catch{res.writeHead(503);res.end(JSON.stringify({available:false,network:'bitcoin-mainnet',message:'Bitcoin network data unavailable.'}));}
        return;
      }
      if (path === '/health') { res.setHeader('Content-Type', types['.json']); res.end(req.method === 'HEAD' ? '' : JSON.stringify({ok:true, product:'SatMiner', liveEnabled:false})); return; }
      if (path === '/api/bitcoin/transactions') {
        res.setHeader('Content-Type', types['.json']);
        if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
        try {
          const data = await bitcoinTransactionReader();
          res.writeHead(200);
          res.end(JSON.stringify(data));
        } catch {
          res.writeHead(503);
          res.end(JSON.stringify({ available: false, network: 'bitcoin-mainnet', message: 'Bitcoin transaction feed unavailable.' }));
        }
        return;
      }
      if (path === '/api/release') path = '/deployment.json';
      if (pagePaths.has(path)) path += '.html';
      let base = resolve(root, 'app'), relative = path === '/' ? 'index.html' : path.slice(1);
      if (path.startsWith('/lib/')) { base = resolve(root, 'lib'); relative = path.slice(5); }
      if (path === '/deployment.json') { base = root; relative = 'deployment.json'; }
      const file = resolve(base, relative);
      if (!file.startsWith(base + sep) || path.includes('\\') || path.includes('\0')) throw new Error('Invalid path');
      const info = await stat(file);
      if (!info.isFile()) throw new Error('Not a file');
      const mime = types[extname(file)];
      if (!mime) throw new Error('Unsupported type');
      res.writeHead(200, {'Content-Type': mime, 'Content-Length': info.size});
      res.end(req.method === 'HEAD' ? undefined : await readFile(file));
    } catch { res.writeHead(404, {'Content-Type':'text/plain; charset=utf-8'}); res.end(req.method === 'HEAD' ? '' : 'Not found'); }
  });
  server.once('close', () => miningLedger.close());
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  const host = process.env.HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '0.0.0.0') throw new Error('Invalid HOST');
  const miningStore = createMiningStore(resolve(process.env.SATMINER_LEDGER_FILE || resolve(root, '.practice-ledger', 'ledger.json')));
  const server = createAppServer({ miningLedger: createMiningLedger(miningStore) });
  server.listen(port, host, () => console.log(`SatMiner preview: http://${host}:${server.address().port}`));
  const stop = () => {
    server.close();
    server.closeIdleConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
