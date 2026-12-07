import { timingSafeEqual } from 'node:crypto';

const origin = 'https://satminer.io';
const originHost = new URL(origin).host;
const tokenPattern = /^[a-f0-9]{64}$/;
const routes = {
  status: 'GET', prepare: 'POST', submit: 'POST', receipt: 'GET',
  session: 'POST', snapshot: 'GET', actions: 'POST', health: 'GET',
  'history-challenge': 'POST', 'history-auth': 'POST', history: 'GET',
};
const relayedStatuses = new Set([200, 400, 401, 403, 404, 405, 409, 413, 415, 429, 503]);
const jsonType = /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });
const wire = (value) => JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field);

function send(response, status, value, head = false) {
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = status;
  response.end(head ? undefined : wire(value));
}

function headers(response) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
}

async function requestBody(request) {
  const max = 4_096;
  if (Number(request.headers['content-length']) > max) throw fail(413, 'The request is too large.');
  if (!jsonType.test(request.headers['content-type'] ?? '')) throw fail(415, 'Expected a JSON request.');
  // Vercel may already have parsed its incoming body.
  if (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body)) {
    if (Buffer.byteLength(wire(request.body)) > max) throw fail(413, 'The request is too large.');
    if (Array.isArray(request.body)) throw fail(400, 'Expected a JSON object.');
    return request.body;
  }
  const chunks = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > max) throw fail(413, 'The request is too large.');
    chunks.push(part);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
    return value;
  } catch { throw fail(400, 'Expected a JSON object.'); }
}

function relayError(request, response, error) {
  const status = relayedStatuses.has(error?.status) ? error.status : 503;
  request.resume();
  send(response, status, { message: status === 503 ? 'Live wallet service is temporarily unavailable.' : error.message });
}

function queryFor(view, url) {
  const params = new URLSearchParams();
  const name = view === 'status' ? 'owner' : view === 'receipt' ? 'id' : null;
  if (name && url.searchParams.has(name)) {
    const values = url.searchParams.getAll(name);
    if (values.length !== 1 || values[0].length > 120) throw fail(400, 'Invalid transfer query.');
    params.set(name, values[0]);
  }
  return params;
}

function accessToken(request, view) {
  if (!['snapshot', 'actions', 'history'].includes(view)) return '';
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
  if (!token) throw fail(401, view === 'history' ? 'Wallet history authorization is required.' : 'An active funded session is required.');
  return token;
}

export function loadLiveGatewayConfig(env = process.env) {
  const { SATMINER_LIVE_ORIGIN: value, SATMINER_LIVE_PROXY_KEY: key } = env;
  if (!value && !key) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || ![url.origin, `${url.origin}/`].includes(value)
      || url.origin === origin || !tokenPattern.test(key ?? '')) throw new Error('Invalid live gateway configuration.');
  return { origin: url.origin, key };
}

export async function serveLiveGateway(request, response, view, config, fetchImpl = fetch) {
  headers(response);
  const method = Object.hasOwn(routes, view) ? routes[view] : null;
  const { host, origin: offered, 'sec-fetch-site': fetchSite, 'x-forwarded-proto': protocol } = request.headers;
  if (!method || !config) { send(response, 503, { message: 'Live wallet service is unavailable.' }); return; }
  if (host !== originHost || (protocol && protocol !== 'https') || (offered ? offered !== origin : method === 'POST')
      || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
    relayError(request, response, fail(403, 'Open the console on satminer.io.')); return;
  }
  if (request.method !== method) { response.setHeader('Allow', method); send(response, 405, { message: 'Method not allowed.' }); return; }
  try {
    const url = new URL(request.url, 'http://localhost');
    const target = new URL(`/api/live/${view}`, config.origin);
    target.search = queryFor(view, url);
    const token = accessToken(request, view);
    const body = method === 'POST' ? wire(await requestBody(request)) : undefined;
    const outgoing = { 'x-satminer-live-key': config.key, 'x-satminer-vault-program': config.program, accept: 'application/json' };
    if (body) outgoing['content-type'] = 'application/json';
    if (token) outgoing.authorization = `Bearer ${token}`;
    const upstream = await fetchImpl(target, { method, headers: outgoing, body, signal: AbortSignal.timeout(8_000), redirect: 'error' });
    if (!relayedStatuses.has(upstream.status) || !jsonType.test(upstream.headers.get('content-type') ?? '')) {
      await upstream.body?.cancel();
      throw new Error('Invalid live origin response.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of upstream.body) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error('Live response exceeded the configured limit.');
      chunks.push(chunk);
    }
    response.statusCode = upstream.status;
    response.end(Buffer.concat(chunks, size));
  } catch (error) { relayError(request, response, error); }
}

export function createLiveHandler({ money, key, program, maxInFlight = 32 } = {}) {
  if (!tokenPattern.test(key ?? '')) throw new Error('A dedicated live gateway key is required.');
  const expected = Buffer.from(key, 'hex');
  let inFlight = 0;
  return async (request, response) => {
    headers(response);
    const supplied = request.headers['x-satminer-live-key'];
    if (!tokenPattern.test(supplied ?? '') || !timingSafeEqual(expected, Buffer.from(supplied, 'hex'))
        || (program && request.headers['x-satminer-vault-program'] !== program)) {
      relayError(request, response, fail(403, 'Live origin access denied.')); return;
    }
    const url = new URL(request.url, 'http://localhost');
    const view = url.pathname.match(/^\/api\/live\/([a-z-]+)$/)?.[1];
    if (!Object.hasOwn(routes, view)) { send(response, 404, { message: 'Unknown live route.' }); return; }
    const method = routes[view];
    if (request.method !== method) { response.setHeader('Allow', method); send(response, 405, { message: 'Method not allowed.' }); return; }
    if (inFlight >= maxInFlight) { send(response, 429, { message: 'Live wallet service is busy.' }); return; }
    inFlight++;
    try {
      const token = accessToken(request, view);
      const query = queryFor(view, url);
      const body = method === 'POST' ? await requestBody(request) : undefined;
      let result;
      switch (view) {
        case 'health': result = { ...await money.health(), program }; break;
        case 'status': result = await money.status(query.get('owner')); break;
        case 'prepare': result = await money.prepare(body); break;
        case 'submit': result = await money.submit(body); break;
        case 'receipt': result = await money.receipt(query.get('id')); break;
        case 'session': result = await money.open(body); break;
        case 'snapshot': result = await money.snapshot(token); break;
        case 'actions': result = await money.act(token, body); break;
        case 'history-challenge': result = await money.history.challenge(body); break;
        case 'history-auth': result = await money.history.authenticate(body); break;
        case 'history': result = await money.history.list(token); break;
      }
      send(response, 200, result);
    } catch (error) { relayError(request, response, error); }
    finally { inFlight--; }
  };
}
