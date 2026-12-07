import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { createLiveHistory } from '../server/live-history.mjs';
import { createLiveMoney } from '../server/live-money.mjs';
import { openJournal } from '../server/live-origin.mjs';

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = new PublicKey(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toBase58();
  return { address, sign: (message) => sign(null, Buffer.from(message), privateKey).toString('base64') };
}

function authenticate(history, signer) {
  const { id, message } = history.challenge({ owner: signer.address });
  return history.authenticate({ id, owner: signer.address, signature: signer.sign(message) });
}

test('a fresh owner proof returns only wallet-visible durable records', async () => {
  const owner = wallet();
  const other = wallet();
  const id = 'a63cb8d6-019b-47ac-961c-e2a78c49885b';
  const signature = 'A'.repeat(88);
  const records = [
    { id, owner: owner.address, kind: 'withdraw', state: 'pending', signature, amount: '42', submittedAt: 1_800_000_000_100,
      transaction: 'sensitive bytes', plan: { secret: 'hidden' }, epoch: '3', unknown: 'hidden' },
    { id: `settlement:${owner.address}:4`, owner: owner.address, kind: 'settlement', state: 'queued', createdAt: 1_800_000_000_110 },
    { id, owner: owner.address, kind: 'deposit', state: 'prepared' },
    { id, owner: other.address, kind: 'withdraw', state: 'finalized', amount: '99' },
  ];
  const history = createLiveHistory({ list: async () => records });
  const { token: first } = authenticate(history, owner);
  const { token: second } = authenticate(history, owner);
  const result = JSON.parse(JSON.stringify(await history.list(first)));
  assert.deepEqual(result, { entries: [
    { id: `settlement:${owner.address}:4`, kind: 'settlement', state: 'queued', createdAt: 1_800_000_000_110 },
    { id, kind: 'withdraw', state: 'pending', signature, amount: '42', submittedAt: 1_800_000_000_100 },
  ], hasMore: false });
  assert.deepEqual(await history.list(first), await history.list(second));
});

test('wallet signatures are bound to the challenge, owner, domain and expiry', async () => {
  let clock = 1_800_000_000_000;
  const owner = wallet();
  const other = wallet();
  const history = createLiveHistory({ list: async () => [], now: () => clock, isExcluded: (address) => address === other.address });
  assert.throws(() => history.challenge({ owner: other.address }), { status: 400 });
  await assert.rejects(history.list('0'.repeat(64)), { status: 401 });
  const { id, message } = history.challenge({ owner: owner.address });
  const input = { id, owner: owner.address, signature: owner.sign(message) };
  assert.match(message, /^satminer\.io requests wallet authorization/);
  assert.throws(() => history.authenticate({ ...input, signature: other.sign(message) }), { status: 401 });
  assert.throws(() => history.authenticate({ ...input, signature: owner.sign(message.replace('satminer.io', 'other.example')) }), { status: 401 });
  const session = history.authenticate(input);
  assert.throws(() => history.authenticate(input), { status: 401 });
  const expired = history.challenge({ owner: owner.address });
  clock += 120_000;
  assert.throws(() => history.authenticate({ id: expired.id, owner: owner.address, signature: owner.sign(expired.message) }), { status: 401 });
  assert.deepEqual(await history.list(session.token), { entries: [], hasMore: false });
  clock = session.expiresAt;
  await assert.rejects(history.list(session.token), { status: 401 });
});

test('aged receipts survive a SQLite journal restart and retain only public history fields', async () => {
  const owner = wallet();
  const another = wallet();
  const folder = mkdtempSync(join(tmpdir(), 'satminer-history-'));
  const database = join(folder, 'archive.sqlite');
  const day = 86_400_000;
  const time = 1_800_000_000_000;
  const id = 'a63cb8d6-019b-47ac-961c-e2a78c49885b';
  const anotherId = 'b63cb8d6-019b-47ac-961c-e2a78c49885b';
  const signature = 'A'.repeat(88);
  let db;
  try {
    db = openJournal(database);
    const store = db.store('transfers');
    const original = { id, owner: owner.address, kind: 'deposit', state: 'finalized', signature, credited: '42',
      submittedAt: time - 9 * day, finalizedAt: time - 8 * day, plan: { digest: 'secret', transaction: 'secret' } };
    store.persist(JSON.stringify({ schema: 1, network: 'mainnet-beta', records: [original,
      { ...original, id: anotherId, owner: another.address, signature: 'B'.repeat(88) }] }));
    const open = () => createLiveMoney({ transfersStore: db.store('transfers'), roundsStore: db.store('rounds'), now: () => time,
      vault: {
        readUser: async () => ({ free: '100', slot: 200 }),
        buildWithdrawal: async () => ({ transaction: 'fixture', plan: { lastValidBlockHeight: 220, kind: 'withdrawal', amount: '1' } }),
      }, verifyDeployment: async () => {} });
    const service = open();
    await service.prepare({ owner: owner.address, kind: 'withdraw', asset: 'WBTC', amount: '1' });
    assert.ok(!store.load().includes(id));
    const [{ plan, transaction, ...archived }] = store.history(owner.address);
    assert.equal(plan, undefined);
    assert.equal(transaction, undefined);
    assert.equal(archived.signature, signature);
    db.close();
    db = openJournal(database);
    const { history } = open();
    const { token } = authenticate(history, owner);
    const result = JSON.parse(JSON.stringify(await history.list(token)));
    assert.deepEqual(result, { entries: [{ id, kind: 'deposit', state: 'finalized', signature, amount: '42',
      submittedAt: time - 9 * day, finalizedAt: time - 8 * day }], hasMore: false });
  } finally {
    db?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
