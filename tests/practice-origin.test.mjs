import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createMiningLedger } from '../server/mining-ledger.mjs';
import { createPracticeOrigin } from '../server/practice-origin.mjs';

const key = 'e'.repeat(64);
const sameOrigin = 'https://satminer.io';
const client = 'a'.repeat(64);
const sessionPath = '/api/practice/ledger/session';

async function start(t, options = {}) {
  const ledger = createMiningLedger();
  const server = createPracticeOrigin({ key, ledger, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, options = {}) => fetch(base + path, {
    ...options,
    headers: { 'x-satminer-practice-key': key, ...options.headers },
  });
}

function post(headers = {}) {
  return {
    method: 'POST', body: '{}',
    headers: { Origin: sameOrigin, 'Content-Type': 'application/json', 'x-satminer-client': client, ...headers },
  };
}

test('practice origin requires the gateway key and exact routes before accessing the ledger', async (t) => {
  const request = await start(t);
  assert.equal((await request('/health', { headers: { 'x-satminer-practice-key': '' } })).status, 403);
  assert.equal((await request(sessionPath, post({ 'x-satminer-practice-key': 'b'.repeat(64) }))).status, 403);
  assert.equal((await request('/api/practice/activity')).status, 404);
  assert.equal((await request('/api/practice/ledger?view=health')).status, 404);
  assert.equal((await request('/health', { method: 'POST' })).status, 405);
  const response = await request('/health');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { ok, practiceMode, liveEnabled, serverTime } = await response.json();
  assert.equal(ok, true);
  assert.equal(practiceMode, 'server');
  assert.equal(liveEnabled, false);
  assert.ok(Number.isSafeInteger(serverTime));
});

test('practice sessions require a site POST and receive a scoped Secure cookie', async (t) => {
  const request = await start(t);
  assert.equal((await request(sessionPath, post({ Origin: '' }))).status, 403);
  assert.equal((await request(sessionPath, post({ Origin: 'https://example.net' }))).status, 403);
  assert.equal((await request(sessionPath, post({ 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
  const session = await request(sessionPath, post());
  assert.equal(session.status, 200);
  const setCookie = session.headers.get('set-cookie');
  assert.match(setCookie, /^satminer_practice=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/api\/practice\/ledger; Max-Age=\d+; Secure$/);
  const headers = { Cookie: setCookie.split(';')[0] };
  assert.equal((await request('/api/practice/ledger', { headers })).status, 200);
  assert.equal((await request('/api/practice/ledger', { headers: { ...headers, Origin: 'https://example.net' } })).status, 403);
  const resumed = await request(sessionPath, post(headers));
  assert.equal(resumed.status, 200);
  assert.equal(resumed.headers.get('set-cookie'), null);

  const paths = '/api/practice/ledger/actions';
  const expiresAt = Date.now() + 5000;
  const action = { action: 'reset', expiresAt, requestId: `${expiresAt}.${randomUUID()}` };
  const submit = (value) => request(paths, { ...post(headers), body: JSON.stringify(value) });
  assert.equal((await submit({ ...action, requestId: randomUUID() })).status, 400);
  assert.equal((await submit({ ...action, expiresAt: expiresAt - 1 })).status, 400);
  assert.equal((await submit(action)).status, 200);
});

test('creation limits preserve existing sessions and reset after a rate window', async (t) => {
  let now = 0;
  const request = await start(t, { clock: () => now });
  let cookie;
  for (let index = 0; index < 6; index++) {
    const response = await request(sessionPath, post());
    assert.equal(response.status, 200);
    cookie = response.headers.get('set-cookie').split(';')[0];
  }
  const limited = await request(sessionPath, post());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '3600');
  assert.equal((await request(sessionPath, post({ Cookie: cookie }))).status, 200);
  assert.equal((await request(sessionPath, post({ 'x-satminer-client': 'b'.repeat(64) }))).status, 200);
  now = 3_600_000;
  assert.equal((await request(sessionPath, post())).status, 200);
});
