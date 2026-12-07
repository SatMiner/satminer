import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

const PUBLIC_ORIGIN = 'https://satminer.io';
const PUBLIC_HOST = new URL(PUBLIC_ORIGIN).host;
const COOKIE_NAME = 'satminer_practice';
const COOKIE_PATH = '/api/practice/ledger';
const MAX_REQUEST_BYTES = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

const routes = new Map([
  ['practice-read', { path: COOKIE_PATH, method: 'GET' }],
  ['practice-session', { path: `${COOKIE_PATH}/session`, method: 'POST' }],
  ['practice-action', { path: `${COOKIE_PATH}/actions`, method: 'POST' }],
]);
const relayedStatuses = new Set([200, 400, 401, 409, 413, 415, 429]);

export function loadPracticeGatewayConfig(env = process.env) {
  const { SATMINER_PRACTICE_ORIGIN: value, SATMINER_PRACTICE_KEY: key } = env;
  if (!value && !key) return null;
  let url;
  try { url = new URL(value); } catch { /* Report a configuration error without its contents. */ }
  if (!url || url.protocol !== 'https:' || (value !== url.origin && value !== `${url.origin}/`) || url.origin === PUBLIC_ORIGIN) {
    throw new Error('SATMINER_PRACTICE_ORIGIN must be a distinct, bare HTTPS origin.');
  }
  if (!/^[a-f0-9]{64}$/.test(key ?? '')) throw new Error('SATMINER_PRACTICE_KEY must be 64 lowercase hexadecimal characters.');
  return { origin: url.origin, key };
}

function requestError(status, message) {
  return Object.assign(new Error(message), { status });
}

function sameSite(request) {
  const { host, origin, 'sec-fetch-site': fetchSite, 'x-forwarded-proto': protocol } = request.headers;
  if (host !== PUBLIC_HOST || (protocol && protocol !== 'https')) return false;
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  return origin === PUBLIC_ORIGIN || (!origin && request.method === 'GET');
}

function readCookie(header) {
  const prefix = `${COOKIE_NAME}=`;
  const values = (header ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix));
  if (values.length !== 1 || !/^[a-f0-9]{64}$/.test(values[0].slice(prefix.length))) return undefined;
  return values[0];
}

function clientIdentity(headers, key) {
  const ip = headers['x-vercel-forwarded-for'] ?? headers['x-forwarded-for'];
  if (typeof ip !== 'string' || !isIP(ip)) return undefined;
  // Hash at the gateway so the ledger never receives the visitor's IP address.
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`satminer-client-v1\0${ip}`).digest('hex');
}

async function readBody(request) {
  if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) {
    throw requestError(413, 'Practice request is too large.');
  }
  if (!JSON_TYPE.test(request.headers['content-type'] ?? '')) throw requestError(415, 'Expected an application/json request.');

  let body;
  try {
    if (request.readableEnded) {
      // Vercel's Node helpers may consume the stream and expose the parsed body.
      const parsed = request.body;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Missing JSON object');
      body = Buffer.from(JSON.stringify(parsed));
    } else {
      const chunks = [];
      let length = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > MAX_REQUEST_BYTES) throw requestError(413, 'Practice request is too large.');
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks, length);
    }
  } catch (error) {
    if (error.status === 413) throw error;
    throw requestError(400, 'Invalid practice request.');
  }
  if (body.length > MAX_REQUEST_BYTES) throw requestError(413, 'Practice request is too large.');
  return body;
}

async function readReply(upstream) {
  if (!JSON_TYPE.test(upstream.headers.get('content-type') ?? '') || !upstream.body
      || Number(upstream.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await upstream.body?.cancel();
    throw new Error('Invalid practice response.');
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Practice response is too large.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = Buffer.concat(chunks, length);
  // Parse successful replies as well, preventing a bad origin response from
  // turning a transport failure into an accepted empty action in the browser.
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid practice response.');
  if (upstream.status === 200 && (!data.snapshot || !Number.isSafeInteger(data.serverTime))) throw new Error('Missing practice snapshot.');
  if (upstream.status !== 200 && typeof data.message !== 'string') throw new Error('Missing practice rejection.');
  return body;
}

function relayCookie(upstream, response) {
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length === 0) return;
  const parts = cookies[0].split(';').map((part) => part.trim());
  const [cookie, ...attributes] = parts;
  const maxAge = attributes.find((part) => /^max-age=\d{1,7}$/i.test(part))?.split('=')[1];
  if (cookies.length !== 1 || readCookie(cookie) !== cookie || !maxAge || Number(maxAge) > 2_592_000) {
    throw new Error('Invalid practice session cookie.');
  }
  response.setHeader('Set-Cookie', `${cookie}; Path=${COOKIE_PATH}; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`);
}

function reply(request, response, status, message) {
  request.resume();
  response.statusCode = status;
  response.end(JSON.stringify({ message }));
}

/** Relay one same-origin browser request, preserving its original action ID. */
export async function servePracticeGateway(request, response, view, config, fetchImpl = globalThis.fetch) {
  const route = routes.get(view);
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Vary', 'Cookie');
  if (!route) { reply(request, response, 404, 'Not found.'); return; }
  if (!config) { reply(request, response, 503, 'The shared practice ledger is unavailable.'); return; }
  if (request.method !== route.method) {
    response.setHeader('Allow', route.method);
    reply(request, response, 405, 'Method not allowed.');
    return;
  }
  if (!sameSite(request)) { reply(request, response, 403, 'Same-origin practice requests only.'); return; }
  const cookie = readCookie(request.headers.cookie);
  if (view !== 'practice-session' && !cookie) { reply(request, response, 401, 'Open a server practice session first.'); return; }

  let body;
  try { if (route.method === 'POST') body = await readBody(request); }
  catch (error) { reply(request, response, error.status, error.message); return; }

  const headers = { 'x-satminer-practice-key': config.key, Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (body) {
    headers.Origin = PUBLIC_ORIGIN;
    headers['Content-Type'] = 'application/json';
  }
  if (view === 'practice-session') {
    const identity = clientIdentity(request.headers, config.key);
    if (identity) headers['x-satminer-client'] = identity;
  }

  try {
    const started = performance.now();
    const upstream = await fetchImpl(`${config.origin}${route.path}`, {
      method: route.method, headers, body, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
    });
    const retryAfter = upstream.headers.get('retry-after') ?? '';
    if ([429, 503].includes(upstream.status) && /^\d{1,4}$/.test(retryAfter)) response.setHeader('Retry-After', retryAfter);
    if (!relayedStatuses.has(upstream.status)) {
      await upstream.body?.cancel();
      throw new Error('Invalid practice response status.');
    }
    const bytes = await readReply(upstream);
    if (view === 'practice-session' && upstream.status === 200) relayCookie(upstream, response);
    response.setHeader('Server-Timing', `practice-origin;dur=${(performance.now() - started).toFixed(1)}`);
    response.statusCode = upstream.status;
    response.end(bytes);
  } catch {
    reply(request, response, 503, 'Server practice is temporarily unavailable.');
  }
}
