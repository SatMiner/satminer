import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createAppServer } from '../server.mjs';
import { createPracticeActivity } from '../server/practice-activity.mjs';

const first = '1af00000-0000-4000-8000-000000000001';
const second = '2ab00000-0000-4000-8000-000000000002';
const update = (overrides = {}) => ({ session: first, rig: 'A', round: '1', kind: 'drilling', multiplier: 1.12, ...overrides });

test('practice activity refreshes one anonymous rig, excludes the viewer and expires stale activity', () => {
  let at = 120_000;
  const activity = createPracticeActivity({ now: () => at });
  assert.equal(activity.record(update()), 'accepted');
  const [initial] = activity.snapshot().active;
  assert.match(initial.miner, /^Miner [0-9a-f]{4}$/);
  assert.equal(initial.updatedAt, at);
  assert.equal(initial.rig, 'A');

  at += 2_000;
  activity.record(update({ session: first.toUpperCase(), multiplier: 1.5 }));
  activity.record(update({ rig: 'B', multiplier: 1.4 }));
  activity.record(update({ session: second, rig: 'B' }));
  assert.deepEqual(activity.snapshot().active.find((row) => row.id === initial.id), { ...initial, multiplier: 1.5, updatedAt: at });
  assert.equal(activity.snapshot().active.length, 3);
  assert.equal(activity.snapshot(first).active.length, 1);
  assert.equal(activity.snapshot(first.toUpperCase()).active.length, 1);

  at += 7_999;
  assert.equal(activity.snapshot().active.length, 3);
  at++;
  assert.deepEqual(activity.snapshot(), { active: [], recent: [] });
});

test('terminal practice outcomes deduplicate and old rounds cannot replace current activity', () => {
  let at = 120_000;
  const activity = createPracticeActivity({ now: () => at });
  activity.record(update({ multiplier: 2 }));
  activity.record(update({ multiplier: 1.8 }));
  assert.equal(activity.snapshot().active[0].multiplier, 2);
  activity.record(update({ kind: 'extracted', multiplier: 2 }));
  const [extracted] = activity.snapshot().recent;
  assert.deepEqual(Object.keys(extracted).sort(), ['at', 'id', 'kind', 'miner', 'multiplier', 'rig']);
  assert.equal(extracted.kind, 'extracted');
  assert.equal(extracted.at, at);
  assert.equal(activity.snapshot().active.length, 0);

  activity.record(update({ kind: 'extracted' }));
  activity.record(update({ kind: 'stopped' }));
  activity.record(update());
  assert.deepEqual(activity.snapshot(), { active: [], recent: [extracted] });
  assert.deepEqual(activity.snapshot(first), { active: [], recent: [] });

  activity.record(update({ round: '2', multiplier: 1.3 }));
  activity.record(update({ kind: 'collapsed' }));
  assert.equal(activity.snapshot().active[0].multiplier, 1.3);
  activity.record(update({ round: '2', kind: 'collapsed', multiplier: 1.6 }));
  assert.deepEqual(activity.snapshot().recent.map((row) => row.kind), ['collapsed', 'extracted']);
  assert.notEqual(activity.snapshot().recent[0].id, extracted.id);
  assert.equal(activity.snapshot().active.length, 0);

  at += 90_000;
  assert.deepEqual(activity.snapshot(), { active: [], recent: [] });
  activity.record(update({ round: '2', kind: 'collapsed' }));
  assert.deepEqual(activity.snapshot(), { active: [], recent: [] });
});

test('practice activity caps its visible rows and limits repeated writes per session', () => {
  let at = 120_000;
  const activity = createPracticeActivity({ now: () => at });
  for (let index = 0; index < 15; index++) {
    const session = `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    activity.record(update({ session, kind: 'collapsed' }));
    activity.record(update({ session, round: '2' }));
    at++;
  }
  assert.equal(activity.snapshot().active.length, 12);
  assert.equal(activity.snapshot().recent.length, 12);
  assert.equal(activity.snapshot().active[0].updatedAt, at - 1);
  assert.equal(activity.snapshot().recent[0].at, at - 1);

  for (let index = 0; index < 32; index++) assert.equal(activity.record(update()), 'accepted');
  assert.equal(activity.record(update()), 'limited');
  assert.equal(activity.record(update({ session: second })), 'accepted');
  at += 10_000;
  assert.equal(activity.record(update()), 'accepted');
});

async function preview(t) {
  const server = createAppServer();
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise((done) => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/api/practice/activity`;
  const headers = { Origin: base, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' };
  const post = (payload, options = {}) => fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), ...options });
  return { base, url, headers, post };
}

test('practice HTTP route carries only anonymous activity between sessions', async (t) => {
  const { url, post } = await preview(t);
  assert.equal((await post(update())).status, 204);
  assert.equal((await post(update({ session: second, rig: 'B', kind: 'collapsed' }))).status, 204);

  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('vary'), 'X-Practice-Session');
  const result = await response.json();
  assert.deepEqual(Object.keys(result.active[0]).sort(), ['id', 'miner', 'multiplier', 'rig', 'updatedAt']);
  assert.equal(result.recent[0].kind, 'collapsed');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${first}|${second}`));
  assert.deepEqual(await (await fetch(url, { headers: { 'X-Practice-Session': first } })).json(), { active: [], recent: result.recent });
  assert.deepEqual(await (await fetch(url, { headers: { 'X-Practice-Session': second } })).json(), { active: result.active, recent: [] });

  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('practice HTTP route rejects other origins, wrong methods and invalid or oversized JSON', async (t) => {
  const { base, url, headers, post } = await preview(t);
  assert.equal((await post(update(), { headers: { ...headers, Origin: 'http://127.0.0.1:1' } })).status, 403);
  assert.equal((await post(update(), { headers: { 'Content-Type': 'application/json' } })).status, 403);
  assert.equal((await fetch(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const otherHost = await new Promise((resolve, reject) => {
    get(url, { headers: { Host: 'example.com' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(otherHost, 403);
  assert.equal((await fetch(url, { method: 'OPTIONS' })).headers.get('allow'), 'GET, HEAD, POST');
  assert.equal((await fetch(`${base}/api/release`, { method: 'POST' })).status, 405);
  assert.equal((await post(update(), { headers: { ...headers, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await post(update(), { body: '{' })).status, 400);
  const invalid = [
    [], null, update({ session: 'wallet' }), update({ rig: 'C' }), update({ round: 1 }), update({ round: '01' }),
    update({ kind: 'paid' }), update({ multiplier: 100.01 }), update({ multiplier: 0.99 }),
    update({ multiplier: '2' }), update({ nickname: 'Injected' }),
  ];
  for (const payload of invalid) {
    assert.equal((await post(payload)).status, 400);
  }
  assert.equal((await post(update(), { body: ' '.repeat(513) })).status, 413);

  async function* chunks() {
    yield ' '.repeat(400);
    yield ' '.repeat(113);
  }
  assert.equal((await post(update(), { body: chunks(), duplex: 'half' })).status, 413);
  assert.deepEqual(await (await fetch(url)).json(), { active: [], recent: [] });
});
