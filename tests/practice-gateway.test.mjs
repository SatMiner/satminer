import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { loadPracticeGatewayConfig, servePracticeGateway } from '../server/practice-gateway.mjs';

const SITE = 'https://satminer.io';
const ORIGIN = 'https://ledger.example';
const COOKIE = `satminer_practice=${'b'.repeat(64)}`;
const TEST_KEY = 'a'.repeat(64);
const env = { SATMINER_PRACTICE_ORIGIN: ORIGIN, SATMINER_PRACTICE_KEY: TEST_KEY };
const config = loadPracticeGatewayConfig(env);
const success = () => new Response(JSON.stringify({ snapshot: { balance: '400' }, serverTime: 123 }), {
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

async function run({ view = 'practice-read', method = 'GET', headers = {}, body, parsedBody, upstream = success, gatewayConfig = config } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  request.method = method;
  request.headers = {
    host: 'satminer.io', 'x-forwarded-proto': 'https',
    cookie: COOKIE, ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/json' } : {}),
    ...headers,
  };
  if (parsedBody !== undefined) {
    Object.defineProperty(request, 'readableEnded', { value: true });
    request.body = parsedBody;
  }
  const responseHeaders = new Map();
  const response = {
    setHeader(name, value) { responseHeaders.set(name.toLowerCase(), value); },
    end(bytes) { this.data = JSON.parse(bytes); },
  };
  const calls = [];
  await servePracticeGateway(request, response, view, gatewayConfig, async (url, options) => {
    calls.push({ url, ...options });
    return upstream();
  });
  return { status: response.statusCode, data: response.data, calls, headers: responseHeaders };
}

test('gateway will only configure an explicit HTTPS origin and complete secret', () => {
  assert.equal(loadPracticeGatewayConfig({}), null);
  assert.deepEqual(loadPracticeGatewayConfig({ ...env, SATMINER_PRACTICE_ORIGIN: `${ORIGIN}/` }), config);
  for (const origin of [undefined, 'http://ledger.example', 'https://ledger.example/a', `${ORIGIN}?q=one`, 'https://x@ledger.example', SITE]) {
    assert.throws(() => loadPracticeGatewayConfig({ ...env, SATMINER_PRACTICE_ORIGIN: origin }), /HTTPS origin/);
  }
  assert.throws(() => loadPracticeGatewayConfig({ SATMINER_PRACTICE_ORIGIN: ORIGIN }), /64 lowercase/);
});

test('gateway preserves the exact action body, restricts forwarded headers and never caches', async () => {
  const body = '{"requestId":"1234567890123.c29968f5-ebdb-43bb-a370-6c7a36a961a3","action":"extract","id":"B"}';
  const result = await run({ view: 'practice-action', method: 'POST', body, headers: {
    'authorization': 'Bearer browser-token', 'x-satminer-practice-key': 'supplied-by-browser',
    'x-satminer-client': 'supplied-by-browser', cookie: `analytics=one; ${COOKIE}; prefs=two`,
  } });
  assert.equal(result.status, 200);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].url, `${ORIGIN}/api/practice/ledger/actions`);
  assert.deepEqual(result.calls[0].headers, { 'x-satminer-practice-key': TEST_KEY, Accept: 'application/json', Cookie: COOKIE, Origin: SITE, 'Content-Type': 'application/json' });
  assert.equal(result.calls[0].body.toString(), body);
  assert.equal(result.calls[0].redirect, 'error');
  assert.ok(result.calls[0].signal instanceof AbortSignal);
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.equal(result.headers.get('vary'), 'Cookie');
  assert.match(result.headers.get('server-timing'), /^practice-origin;dur=\d+\.\d$/);
});

test('session open only relays a generated scoped cookie and pseudonymous client identity', async () => {
  const ip = '203.0.113.14';
  const result = await run({ view: 'practice-session', method: 'POST', parsedBody: {}, headers: {
    cookie: 'analytics=one', 'x-vercel-forwarded-for': ip, 'x-forwarded-for': '203.0.113.12',
  }, upstream: () => {
    const reply = success();
    reply.headers.set('Set-Cookie', `${COOKIE}; HttpOnly; Path=/api/practice/ledger; SameSite=Strict; Max-Age=2592000; Secure`);
    return reply;
  } });
  assert.equal(result.status, 200);
  assert.equal(result.calls[0].headers.Cookie, undefined);
  assert.equal(result.calls[0].headers['x-satminer-client'], createHmac('sha256', Buffer.from(TEST_KEY, 'hex')).update(`satminer-client-v1\0${ip}`).digest('hex'));
  assert.equal(result.calls[0].body.toString(), '{}');
  assert.equal(result.headers.get('set-cookie'), `${COOKIE}; Path=/api/practice/ledger; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict`);
});

test('rejects unknown routes, cross-origin posts, unsupported methods and oversized bodies before forwarding', async () => {
  for (const [options, status] of [
    [{ view: 'practice-secret' }, 404],
    [{ gatewayConfig: null }, 503],
    [{ method: 'PUT' }, 405],
    [{ headers: { host: 'elsewhere.example' } }, 403],
    [{ headers: { 'sec-fetch-site': 'same-site' } }, 403],
    [{ view: 'practice-action', method: 'POST', headers: { origin: 'https://elsewhere.example' } }, 403],
    [{ view: 'practice-action', method: 'POST', headers: { origin: undefined } }, 403],
    [{ headers: { cookie: `${COOKIE}; ${COOKIE}` } }, 401],
    [{ view: 'practice-action', method: 'POST', headers: { 'content-type': 'text/plain' } }, 415],
    [{ view: 'practice-action', method: 'POST', headers: { 'content-length': '2049' } }, 413],
    [{ view: 'practice-action', method: 'POST', body: 'a'.repeat(2049) }, 413],
  ]) {
    const result = await run(options);
    assert.equal(result.status, status);
    assert.equal(result.calls.length, 0);
  }
});

test('relay bounded ledger errors and retry hints while transport, bad payloads and redirects fail closed', async () => {
  const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const rate = await run({ upstream: () => json({ message: 'Wait' }, 429, { 'Retry-After': '34' }) });
  assert.equal(rate.status, 429);
  assert.equal(rate.headers.get('retry-after'), '34');
  assert.deepEqual(rate.data, { message: 'Wait' });
  for (const upstream of [
    () => { throw new Error('upstream network detail'); },
    () => new Response('redirect', { status: 302 }),
    () => json({ message: 'origin denied' }, 403),
    () => json({ snapshot: {} }),
    () => json({ snapshot: { history: 'a'.repeat(65_536) }, serverTime: 123 }),
  ]) {
    const result = await run({ upstream });
    assert.equal(result.status, 503);
    assert.equal(result.calls.length, 1);
    assert.deepEqual(result.data, { message: 'Server practice is temporarily unavailable.' });
  }
});
