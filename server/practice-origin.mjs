import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMiningLedger } from './mining-ledger.mjs';
import { serveMiningLedger } from './mining-route.mjs';
import { createMiningStore } from './mining-store.mjs';

const KEY = /^[a-f0-9]{64}$/;
const LEDGER_PATHS = new Set([
  '/api/practice/ledger',
  '/api/practice/ledger/session',
  '/api/practice/ledger/actions',
]);
const PUBLIC_ORIGIN = 'https://satminer.io';

function sessionLimiter(clock) {
  const byClient = new Map();
  let minute = -1;
  let hour = -1;
  let opened = 0;
  return (request) => {
    const now = clock();
    const nextMinute = Math.floor(now / 60_000);
    const nextHour = Math.floor(now / 3_600_000);
    if (minute !== nextMinute) { minute = nextMinute; opened = 0; }
    if (hour !== nextHour) { hour = nextHour; byClient.clear(); }
    const identity = request.headers['x-satminer-client'];
    const client = typeof identity === 'string' && KEY.test(identity) ? identity : null;
    const count = byClient.get(client) ?? 0;
    if (opened >= 24) return Math.ceil(((minute + 1) * 60_000 - now) / 1000);
    if (count >= (client ? 6 : 3)) return Math.ceil(((hour + 1) * 3_600_000 - now) / 1000);
    opened++;
    byClient.set(client, count + 1);
    return 0;
  };
}

function send(request, response, status, json) {
  request.resume();
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = status;
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(json));
}

export function createPracticeOrigin({ key, ledger, publicOrigin = PUBLIC_ORIGIN, clock = Date.now, maxInFlight = 64 } = {}) {
  if (typeof key !== 'string' || !KEY.test(key)) throw new Error('SATMINER_PRACTICE_KEY must contain 64 lowercase hexadecimal characters.');
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin) throw new Error('Public origin must be a bare HTTPS origin.');
  if (!ledger || typeof ledger.ready !== 'function') throw new Error('An initialized practice ledger is required.');
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) throw new Error('Invalid practice concurrency limit.');
  const secret = Buffer.from(key, 'hex');
  const authorizeSessionOpen = sessionLimiter(clock);
  let inFlight = 0;

  const server = createServer({
    maxHeaderSize: 4096,
    requestTimeout: 8000,
    headersTimeout: 5000,
    keepAliveTimeout: 15000,
    connectionsCheckingInterval: 1000,
  }, async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    const offered = request.headers['x-satminer-practice-key'];
    if (typeof offered !== 'string' || !KEY.test(offered) || !timingSafeEqual(secret, Buffer.from(offered, 'hex'))) {
      send(request, response, 403, { message: 'Practice origin access denied.' });
      return;
    }
    if (request.url !== '/health' && !LEDGER_PATHS.has(request.url)) {
      send(request, response, 404, { message: 'Not found.' });
      return;
    }
    if (inFlight >= maxInFlight) {
      response.setHeader('Retry-After', '1');
      send(request, response, 503, { message: 'The practice server is busy. Try again shortly.' });
      return;
    }

    inFlight++;
    try {
      if (request.url === '/health') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.setHeader('Allow', 'GET, HEAD');
          send(request, response, 405, { message: 'Method not allowed.' });
          return;
        }
        const { serverTime } = await ledger.ready();
        send(request, response, 200, { ok: true, product: 'SatMiner', practiceMode: 'server', liveEnabled: false, serverTime });
        return;
      }
      await serveMiningLedger(request, response, request.url, ledger, { publicOrigin, authorizeSessionOpen });
    } catch {
      send(request, response, 503, { message: 'Server practice is temporarily unavailable.' });
    } finally { inFlight--; }
  });
  server.maxConnections = maxInFlight * 4;
  server.once('close', () => ledger.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.env.SATMINER_LEDGER_FILE;
  if (!file || !isAbsolute(file)) throw new Error('SATMINER_LEDGER_FILE must point to a persistent absolute path.');
  const port = Number(process.env.PORT || 4174);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid practice origin port.');
  const ledger = createMiningLedger({ ...createMiningStore(file), maxAccounts: 256, idleAccountMs: 86_400_000 });
  const server = createPracticeOrigin({ key: process.env.SATMINER_PRACTICE_KEY, ledger, publicOrigin: process.env.SATMINER_PUBLIC_ORIGIN });
  await ledger.ready();
  server.listen(port, '127.0.0.1', () => console.log(`SatMiner practice origin listening on 127.0.0.1:${port}`));
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
