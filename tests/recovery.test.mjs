import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AccountLayout, MintLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '../lib/wbtc.mjs';
import { createRecoveryService, serveRecovery } from '../server/recovery.mjs';

const owner = Keypair.fromSeed(new Uint8Array(32).fill(101));
const program = new PublicKey(new Uint8Array(32).fill(102));
const admin = Keypair.fromSeed(new Uint8Array(32).fill(103)).publicKey;
const oldSettlement = Keypair.fromSeed(new Uint8Array(32).fill(104)).publicKey;
const activeSettlement = Keypair.fromSeed(new Uint8Array(32).fill(105)).publicKey;
const blockhash = new PublicKey(new Uint8Array(32).fill(106)).toBase58();
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const mint = new PublicKey(WBTC_MINT);
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const config = PublicKey.findProgramAddressSync([Buffer.from('vault-mainnet'), mint.toBuffer()], program)[0];
const user = PublicKey.findProgramAddressSync([Buffer.from('user'), config.toBuffer(), owner.publicKey.toBuffer()], program)[0];
const vault = getAssociatedTokenAddressSync(mint, config, true);
const wallet = getAssociatedTokenAddressSync(mint, owner.publicKey);
const walletAddress = owner.publicKey.toBase58();
const artifact = Buffer.from('test-only SatMiner vault program');
const pins = {
  network: 'mainnet-beta',
  status: 'blocked',
  asset: { mint: WBTC_MINT, tokenProgram: SPL_TOKEN_PROGRAM_ID, decimals: 8 },
  recovery: { enabled: true, program: program.toBase58(), admin: admin.toBase58(), upgradeAuthority: admin.toBase58(),
    settlementAuthority: oldSettlement.toBase58(), programBytes: artifact.length, programSha256: sha(artifact) },
};
const env = { SATMINER_RECOVERY_PLAN_KEY: 'a'.repeat(64), SATMINER_RECOVERY_EXCLUSION_HASHES: JSON.stringify([protectedDigest]) };
const origin = 'https://satminer.io';

function info(owner, data, executable = false) { return { owner, data, executable, lamports: 1, rentEpoch: 0 }; }

function fixture(options = {}) {
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const header = Buffer.alloc(36);
  header.writeUInt32LE(2);
  programData.toBuffer().copy(header, 4);
  const deployed = Buffer.alloc(45 + artifact.length);
  deployed.writeUInt32LE(3);
  deployed[12] = 1;
  admin.toBuffer().copy(deployed, 13);
  artifact.copy(deployed, 45);
  const configBytes = Buffer.alloc(146);
  configBytes[0] = 2;
  admin.toBuffer().copy(configBytes, 1);
  mint.toBuffer().copy(configBytes, 33);
  vault.toBuffer().copy(configBytes, 65);
  configBytes.writeBigUInt64LE(500n, 105);
  activeSettlement.toBuffer().copy(configBytes, 113);
  configBytes[145] = 1;
  const userBytes = Buffer.alloc(137);
  userBytes[0] = 1;
  config.toBuffer().copy(userBytes, 1);
  owner.publicKey.toBuffer().copy(userBytes, 33);
  userBytes.writeBigUInt64LE(350n, 65);
  userBytes.writeBigUInt64LE(150n, 73);
  userBytes.writeBigUInt64LE(4n, 89);
  userBytes.writeBigUInt64LE(950n, 97);
  const mintBytes = Buffer.alloc(MintLayout.span);
  MintLayout.encode({
    mintAuthority: PublicKey.default, mintAuthorityOption: 0, supply: 500n, decimals: 8, isInitialized: true,
    freezeAuthority: PublicKey.default, freezeAuthorityOption: 0,
  }, mintBytes);
  const vaultBytes = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({
    mint, owner: config, amount: 500n, delegateOption: 0, delegate: PublicKey.default, state: 1,
    isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default,
  }, vaultBytes);
  const accounts = new Map([
    [program.toBase58(), info(loader, header, true)],
    [programData.toBase58(), info(loader, deployed)],
    [config.toBase58(), info(program, configBytes)],
    [user.toBase58(), info(program, userBytes)],
    [mint.toBase58(), info(TOKEN_PROGRAM_ID, mintBytes)],
    [vault.toBase58(), info(TOKEN_PROGRAM_ID, vaultBytes)],
  ]);
  const state = { now: 100_000, slot: 1000, height: 49, genesisReads: 0, submissions: [], status: null, final: null };
  const read = (addresses) => addresses.map((address) => accounts.get(address.toBase58()) ?? null);
  const connection = {
    async getGenesisHash() { state.genesisReads++; return MAINNET_GENESIS_HASH; },
    async getMultipleAccountsInfo(addresses, commitment) { assert.equal(commitment, 'finalized'); return read(addresses); },
    async getMultipleAccountsInfoAndContext(addresses) { return { context: { slot: state.slot }, value: read(addresses) }; },
    async getLatestBlockhashAndContext() { return { context: { slot: state.slot }, value: { blockhash, lastValidBlockHeight: 50 } }; },
    async getMinimumBalanceForRentExemption() { return 10; },
    async simulateTransaction(tx, settings) {
      assert.equal(settings.sigVerify, false);
      assert(tx.signatures[0].every((byte) => byte === 0));
      return { context: { slot: state.slot }, value: { err: null, unitsConsumed: 12345 } };
    },
    async getFeeForMessage() { return { value: 5000 }; },
    async getSignatureStatuses() { return { value: [state.status] }; },
    async getBlockHeight() { return state.height; },
    async getTransaction() { return state.final; },
    async sendRawTransaction(bytes) { state.submissions.push(bytes); throw Error('Connection interrupted after send'); },
  };
  function create(overrides = {}) {
    return createRecoveryService({ release: pins, env, connection, now: () => state.now, ...options, ...overrides });
  }
  return { create, state, deployed };
}

test('requires independent pins, scoped plan key, and a complete exclusion configuration', () => {
  const { create } = fixture();
  assert.throws(() => create({ release: { ...pins, recovery: { enabled: false } } }), /not configured/);
  assert.throws(() => create({ exclusionHashes: [] }), /exclusions/);
  assert.throws(() => create({ exclusionHashes: [protectedDigest, 'invalid'] }), /exclusions/);
  assert.throws(() => create({ env: { ...env, SATMINER_RECOVERY_PLAN_KEY: '0'.repeat(64) } }), /plan key/);
  assert.throws(() => create({ release: { ...pins, programs: { vault: admin.toBase58() } } }), /pins/);
  assert.throws(() => create({ release: { ...pins, asset: { ...pins.asset, decimals: 6 } } }), /decimals/);
});

test('owner exits work with paused rounds and a rotated signer, even when live release is blocked', async () => {
  const { create, state, deployed } = fixture();
  const recovery = create();
  const available = await recovery.availability();
  assert.equal(available.available, true);
  assert.equal(available.program, program.toBase58());
  assert.deepEqual(await recovery.status({ owner: walletAddress }), {
    owner: walletAddress, slot: 1000, withdrawable: '350', staked: '150', expiry: '950', refundable: true,
  });
  const withdrawal = await recovery.prepare({ owner: walletAddress, kind: 'withdraw', amount: '250' });
  assert.equal(withdrawal.destination, wallet.toBase58());
  assert.equal(withdrawal.amount, '250');
  assert.equal(withdrawal.feeLamports, '5000');
  assert.equal(withdrawal.rentLamports, '10');
  assert.equal(withdrawal.expiresAt, state.now + 45_000);
  const withdrawalTx = VersionedTransaction.deserialize(Buffer.from(withdrawal.transaction, 'base64'));
  const withdrawnIx = TransactionMessage.decompile(withdrawalTx.message).instructions.at(-1);
  assert.equal(withdrawnIx.data[0], 2);
  assert.equal(withdrawnIx.keys[3].pubkey.toBase58(), wallet.toBase58());
  const refund = await recovery.prepare({ owner: walletAddress, kind: 'refund' });
  assert.equal(refund.amount, '150');
  assert.equal(refund.destination, null);
  const refundTx = VersionedTransaction.deserialize(Buffer.from(refund.transaction, 'base64'));
  const refundIx = TransactionMessage.decompile(refundTx.message).instructions.at(-1);
  assert.equal(refundIx.data[0], 6);
  assert.equal(refundIx.data.readBigUInt64LE(1), 4n);
  state.slot = 950;
  await assert.rejects(recovery.prepare({ owner: walletAddress, kind: 'refund' }), { status: 409 });
  deployed[45] ^= 1;
  await assert.rejects(recovery.status({ owner: walletAddress }), /Unverified SatMiner vault/);
  assert.notEqual(program.toBase58(), SystemProgram.programId.toBase58());
});

test('rejects excluded wallets, tampered plans and mismatched signed bytes before submission', async () => {
  const { create, state } = fixture();
  const exclusions = create({ exclusionHashes: [protectedDigest, sha(walletAddress)] });
  await assert.rejects(exclusions.status({ owner: walletAddress }), { status: 400 });
  assert.equal(state.genesisReads, 0);
  const recovery = create();
  const prepared = await recovery.prepare({ owner: walletAddress, kind: 'withdraw', amount: '250' });
  const tx = VersionedTransaction.deserialize(Buffer.from(prepared.transaction, 'base64'));
  tx.sign([owner]);
  const transaction = Buffer.from(tx.serialize()).toString('base64');
  const wrong = await recovery.prepare({ owner: walletAddress, kind: 'withdraw', amount: '255' });
  await assert.rejects(recovery.submit({ planToken: wrong.planToken, transaction }), { status: 400 });
  const [body, tag] = prepared.planToken.split('.');
  const edited = body + '.' + (tag.startsWith('f') ? 'a' : 'f') + tag.slice(1);
  await assert.rejects(recovery.submit({ planToken: edited, transaction }), { status: 400 });
  assert.equal(state.submissions.length, 0);
});

test('resends the original signed bytes after an ambiguous response and detects definitive expiry', async () => {
  const { create, state } = fixture();
  const recovery = create();
  const draft = await recovery.prepare({ owner: walletAddress, kind: 'withdraw', amount: '100' });
  const tx = VersionedTransaction.deserialize(Buffer.from(draft.transaction, 'base64'));
  tx.sign([owner]);
  const service = { planToken: draft.planToken, transaction: Buffer.from(tx.serialize()).toString('base64') };
  const sent = await recovery.submit(service);
  assert.equal(sent.status, 'pending');
  assert.equal(state.submissions.length, 1);
  state.now += 50_000;
  const retry = await recovery.submit(service);
  assert.equal(retry.signature, sent.signature);
  assert.deepEqual(state.submissions[0], state.submissions[1]);
  const status = { planToken: draft.planToken, signature: sent.signature };
  assert.equal((await recovery.receipt(status)).status, 'pending');
  state.height = 51;
  assert.equal((await recovery.submit(service)).status, 'expired');
  assert.equal(state.submissions.length, 2);
  state.now += 2 * 86_400_000;
  await assert.rejects(recovery.receipt(status), { status: 410 });
});

test('requires same-origin JSON for wallet operations and keeps all responses private and uncached', async () => {
  const { create } = fixture();
  const recovery = create();
  async function call(operation, { method = 'POST', headers = {}, body, service = recovery } = {}) {
    const sent = new Map();
    const response = { setHeader: (key, value) => sent.set(key, value), end: (raw) => { response.body = JSON.parse(raw); } };
    const request = { method, headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
      body, resume() {} };
    await serveRecovery(request, response, operation, service, { publicOrigin: origin });
    assert.equal(sent.get('Cache-Control'), 'private, no-store');
    return response;
  }
  assert.equal((await call('status', { headers: { origin: 'https://wrong.example' } })).statusCode, 403);
  assert.equal((await call('status', { headers: { 'content-type': 'text/plain' } })).statusCode, 415);
  assert.equal((await call('status', { body: 'x'.repeat(7001) })).statusCode, 413);
  assert.equal((await call('status', { method: 'GET' })).statusCode, 405);
  assert.equal((await call('deposit')).statusCode, 404);
  assert.equal((await call('availability', { method: 'GET', service: null })).statusCode, 503);
  assert.equal((await call('status', { body: { owner: walletAddress } })).body.withdrawable, '350');
});
