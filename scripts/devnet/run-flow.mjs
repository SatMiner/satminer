import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as web3 from '@solana/web3.js';
import * as token from '@solana/spl-token';
import { createDevnetRounds } from '../../server/devnet-rounds.mjs';
import { createMiningStore } from '../../server/mining-store.mjs';
import { openDevnetRoundApi } from './round-api.mjs';
import { buildFixtureSwapDeposit, DEVNET_GENESIS_HASH } from './swap-fixture.mjs';
import { createVaultClient, fixtureKey } from './vault-client.mjs';

const devnetUrl = 'https://api.devnet.solana.com';
const reserveUnits = 200_000n;
const readKeypair = async (file) => web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(file, 'utf8'))));
const owner = web3.Keypair.generate();
const other = web3.Keypair.generate();

async function connect() {
  const args = process.argv.slice(2);
  if (args[0] === '--in-process' && args.length === 2) {
    const payer = web3.Keypair.generate();
    const program = web3.Keypair.generate().publicKey;
    const { openLiteSvm } = await import('./litesvm-adapter.mjs');
    const environment = openLiteSvm({ program, artifact: args[1], payer, lamports: 2n * 1_000_000_000n });
    return { ...environment, payer, program, network: 'in-process SVM' };
  }
  if (args[0] !== '--devnet' || args.length !== 3) {
    throw new Error('Use --devnet <fixture-payer.json> <deployed-program-id> or --in-process <vault.so>.');
  }
  const connection = new web3.Connection(devnetUrl, { commitment: 'finalized' });
  assert.equal(await connection.getGenesisHash(), DEVNET_GENESIS_HASH, 'Wrong network');
  const payer = await readKeypair(args[1]);
  fixtureKey(payer.publicKey);
  const program = fixtureKey(args[2]);
  const programAccount = await connection.getAccountInfo(program, 'finalized');
  assert.ok(programAccount?.executable, 'The test vault must be deployed to public devnet first.');
  assert.ok(await connection.getBalance(payer.publicKey, 'finalized') >= 100_000_000, 'Fund the isolated devnet payer with at least 0.1 test SOL.');
  const directory = await mkdtemp(join(tmpdir(), 'satminer-funded-ledger-'));
  await writeFile(join(directory, 'player.json'), JSON.stringify([...owner.secretKey]), { mode: 0o600, flag: 'wx' });
  console.log(`Devnet test player and journal: ${directory}`);
  async function send(instructions, feePayer, signers) {
    const lifetime = await connection.getLatestBlockhash('finalized');
    const message = new web3.TransactionMessage({
      payerKey: feePayer.publicKey, recentBlockhash: lifetime.blockhash, instructions,
    }).compileToV0Message();
    const tx = new web3.VersionedTransaction(message);
    tx.sign(signers);
    const signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'finalized', maxRetries: 4 });
    const deadline = Date.now() + 110_000;
    while (Date.now() < deadline) {
      const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (status?.confirmationStatus === 'finalized') {
        if (status.err) throw new Error(`Devnet transaction failed: ${signature} ${JSON.stringify(status.err)}`);
        return signature;
      }
      if (!status && await connection.getBlockHeight('finalized') > lifetime.lastValidBlockHeight) break;
      await delay(800);
    }
    throw new Error(`Devnet finality not observed. Reconcile the original signature before retrying: ${signature}`);
  }
  return { connection, directory, payer, program, network: 'Solana public devnet', send, slot: () => connection.getSlot('finalized') };
}

const environment = await connect();
const { payer, program, connection, send } = environment;
const wbtcMint = web3.Keypair.generate();
const usdcMint = web3.Keypair.generate();
const vault = createVaultClient({ program, operator: payer.publicKey, mint: wbtcMint.publicKey });
const ata = (mint, key, offCurve = false) => token.getAssociatedTokenAddressSync(mint, key, offCurve);
const createAta = (mint, key, offCurve = false) => token.createAssociatedTokenAccountIdempotentInstruction(
  payer.publicKey, ata(mint, key, offCurve), key, mint,
);
const mintRent = await connection.getMinimumBalanceForRentExemption(token.MINT_SIZE);
function mintInstructions(mint, decimals) {
  return [
    web3.SystemProgram.createAccount({
      fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey,
      lamports: mintRent, space: token.MINT_SIZE, programId: token.TOKEN_PROGRAM_ID,
    }),
    token.createInitializeMint2Instruction(mint.publicKey, decimals, payer.publicKey, null),
  ];
}
async function tokenUnits(address) {
  return (await token.getAccount(connection, address, 'finalized')).amount;
}

const setup = [];
setup.push(await send([
  ...mintInstructions(wbtcMint, 8), ...mintInstructions(usdcMint, 6),
  web3.SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: owner.publicKey, lamports: 40_000_000 }),
], payer, [payer, wbtcMint, usdcMint]));
setup.push(await send([
  createAta(wbtcMint.publicKey, payer.publicKey), createAta(usdcMint.publicKey, payer.publicKey),
  createAta(usdcMint.publicKey, owner.publicKey), createAta(wbtcMint.publicKey, vault.config, true),
  createAta(wbtcMint.publicKey, owner.publicKey),
  token.createMintToCheckedInstruction(wbtcMint.publicKey, vault.userToken(payer.publicKey), payer.publicKey, 1_000_000n, 8),
  token.createMintToCheckedInstruction(usdcMint.publicKey, ata(usdcMint.publicKey, owner.publicKey), payer.publicKey, 100_000_000n, 6),
  vault.initialize(), vault.fund(500_000n),
], payer, [payer]));

async function verifyOwnerRecovery() {
  const initialReserve = await vault.readConfig(connection);
  const deposit = 500n;
  const allocation = 400n;
  const house = 1_000n;
  // A separate funded test owner verifies that idle WBTC remains withdrawable
  // throughout an allocation and that a timeout cannot transfer it to the house.
  await send([
    web3.SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: other.publicKey, lamports: 5_000_000 }),
    createAta(wbtcMint.publicKey, other.publicKey),
    token.createMintToCheckedInstruction(wbtcMint.publicKey, vault.userToken(other.publicKey), payer.publicKey, deposit, 8),
  ], payer, [payer]);
  const expiry = BigInt(await environment.slot()) + 5n;
  await send([
    vault.deposit(other.publicKey, deposit),
    vault.allocate(other.publicKey, allocation, house, expiry, randomBytes(32)),
  ], other, [other]);
  const allocated = await vault.readUser(connection, other.publicKey);
  await assert.rejects(send([vault.refund(other.publicKey, allocated.epoch)], other, [other]), /custom|program/i);
  await assert.rejects(send([vault.withdraw(other.publicKey, 101n)], other, [other]), /custom|program/i);
  await send([vault.withdraw(other.publicKey, 100n)], other, [other]);
  environment.warpToSlot(expiry + 1n);
  await assert.rejects(send([vault.settle(other.publicKey, allocated.epoch, 0n)], payer, [payer]), /custom|program/i);
  await send([vault.refund(other.publicKey, allocated.epoch)], other, [other]);
  assert.equal((await vault.readUser(connection, other.publicKey)).free, allocation);
  await send([vault.withdraw(other.publicKey, allocation)], other, [other]);
  assert.equal(await tokenUnits(vault.userToken(other.publicKey)), deposit);
  assert.deepEqual(await vault.readConfig(connection), initialReserve);
  console.log('Verified in-process owner recovery after expiry and idle WBTC withdrawal.');
}

const directory = environment.directory ?? await mkdtemp(join(tmpdir(), 'satminer-funded-ledger-'));
const store = createMiningStore(join(directory, 'rounds.json'));
const queueMs = 180, tickMs = 300;
let time = Date.now();
let admissionReads = 0;
const roundsOptions = {
  ...store,
  clock: () => time,
  // Fixed entropy makes both test rounds extract on the same first paid layer.
  random: () => Buffer.alloc(32, 7),
  queueMs, tickMs,
  async verifyAllocation(proof, { sessionDigest }) {
    const proofOwner = fixtureKey(proof.owner);
    assert.ok(proofOwner.equals(owner.publicKey), 'Unknown test player.');
    admissionReads++;
    const state = await vault.readUser(connection, proofOwner);
    const slotsLeft = state.expiry - BigInt(await environment.slot());
    assert.ok(state.stake > 0n && state.reserve > 0n && slotsLeft > 450n, 'Missing funded session or expiry too close.');
    assert.equal(state.digest, sessionDigest, 'The player did not authorize this session token.');
    assert.equal(state.epoch.toString(), proof.epoch, 'Wrong vault session epoch.');
    return {
      id: `${vault.userState(proofOwner).toBase58()}:${state.epoch}`,
      owner: proofOwner.toBase58(), sessionDigest, playerStake: state.stake.toString(),
      houseReserve: state.reserve.toString(), expiresAt: time + 120_000,
    };
  },
};

const results = [];
const minimumOut = 1_950n;
function isVaultRejection(code) {
  return (error) => [
    error.message,
    ...(error.logs ?? []),
    ...(error.transactionLogs ?? []),
  ].some((line) => line.includes(`custom program error: 0x${code.toString(16)}`)
    || line.includes(`"Custom":${code}`));
}

for (const [inputAsset, inputAmount] of [['SOL', 20_000_000n], ['USDC', 2_000_000n]]) {
  time = Math.max(time + 1, Date.now());
  const capability = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(capability).digest();
  const slot = BigInt(await environment.slot());
  const expiry = slot + 1_200n;
  const nonce = BigInt(results.length);
  const deposit = vault.swapDeposit(owner.publicKey, nonce, minimumOut, slot + 250n);
  const fixture = buildFixtureSwapDeposit({
    web3, splToken: token, genesisHash: DEVNET_GENESIS_HASH, user: owner.publicKey, liquidityAuthority: payer.publicKey,
    inputAsset, inputAmount, minimumOut, expiresAt: Date.now() + 30_000,
    usdcMint: usdcMint.publicKey, wbtcMint: wbtcMint.publicKey, deposit,
  });
  const liquidityInput = inputAsset === 'SOL'
    ? () => connection.getBalance(payer.publicKey, 'finalized').then(BigInt)
    : () => tokenUnits(ata(usdcMint.publicKey, payer.publicKey));
  const beforeSwap = await liquidityInput();
  if (inputAsset === 'SOL') {
    // Roll back both token movements when the last instruction rejects.
    const backing = await tokenUnits(vault.vault);
    const treasury = await connection.getBalance(payer.publicKey, 'finalized');
    await assert.rejects(send([deposit.begin], owner, [owner]), isVaultRejection(9));
    const aboveQuote = vault.swapDeposit(owner.publicKey, 0n, 2_001n, slot + 250n);
    await assert.rejects(send([deposit.begin, aboveQuote.finish], owner, [owner]), isVaultRejection(9));
    await assert.rejects(send([aboveQuote.begin, ...fixture.instructions.slice(1, -1), aboveQuote.finish], owner, [owner, payer]), isVaultRejection(10));
    await assert.rejects(send([...fixture.instructions, vault.allocate(owner.publicKey, 2_001n, reserveUnits, expiry, digest)], owner, [owner, payer]), isVaultRejection(1));
    assert.equal(await tokenUnits(vault.vault), backing);
    assert.equal(await connection.getBalance(payer.publicKey, 'finalized'), treasury);
    assert.equal(await connection.getAccountInfo(vault.userState(owner.publicKey), 'finalized'), null);
    assert.equal(await connection.getAccountInfo(deposit.stage, 'finalized'), null);
    assert.equal(await connection.getAccountInfo(deposit.receipt, 'finalized'), null);
  }
  const funding = await send([
    ...fixture.instructions, vault.allocate(owner.publicKey, minimumOut, reserveUnits, expiry, digest),
  ], owner, [owner, payer]);
  assert.equal(await liquidityInput() - beforeSwap, inputAmount);
  assert.equal(await vault.readDeposit(connection, owner.publicKey, nonce), fixture.amountOut);
  assert.equal(await connection.getAccountInfo(deposit.stage, 'finalized'), null);
  await assert.rejects(send(fixture.instructions, owner, [owner, payer]), /already initialized|already in use|AccountAlreadyInitialized/i);
  assert.equal(await liquidityInput() - beforeSwap, inputAmount);
  const funded = await vault.readUser(connection, owner.publicKey);
  assert.equal(funded.free, fixture.amountOut - minimumOut);
  assert.equal(funded.stake, minimumOut);
  assert.equal(funded.reserve, reserveUnits);
  assert.equal(await tokenUnits(fixture.userWbtcAta), inputAsset === 'SOL' ? 0n : 2_008n);
  const proof = { owner: owner.publicKey.toBase58(), epoch: funded.epoch.toString() };
  let api = await openDevnetRoundApi(createDevnetRounds(roundsOptions));
  async function request(route, body) {
    const response = await fetch(api.base + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${capability}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const value = await response.json();
    assert.equal(response.status, 200, value.message);
    return value;
  }
  try {
    const unauthenticated = await fetch(api.base + '/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: randomBytes(32).toString('hex'), proof }),
    });
    assert.equal(unauthenticated.status, 403);
    const opened = await request('/session', { token: capability, proof });
    assert.equal(opened.snapshot.balance, '1950');
    const readsAfterOpen = admissionReads;
    const commit = {
      requestId: randomUUID(), action: 'commit', roundId: opened.snapshot.nextRound,
      positions: ['A', 'B'].map((id) => ({ id, stake: '100', requestedCapFp: '2000000' })),
    };
    const startCommit = performance.now();
    const committed = await request('/actions', commit);
    const commitMs = performance.now() - startCommit;
    assert.equal(committed.snapshot.balance, '1750');
    assert.deepEqual((await request('/actions', commit)).receipt, committed.receipt);
    // Resume the same funded positions and accepted-request journal on restart.
    await api.close();
    api = await openDevnetRoundApi(createDevnetRounds(roundsOptions));
    assert.equal((await request('/snapshot')).snapshot.balance, '1750');
    time += queueMs + tickMs;
    const extractMs = [];
    for (const id of ['A', 'B']) {
      const start = performance.now();
      const extracted = await request('/actions', { requestId: randomUUID(), action: 'extract', roundId: commit.roundId, id });
      extractMs.push(performance.now() - start);
      assert.equal(extracted.receipt.paid, '104');
    }
    assert.equal(admissionReads, readsAfterOpen, 'Round actions went back to the chain.');
    const { checkpoint } = await request('/actions', { requestId: randomUUID(), action: 'close' });
    assert.equal(checkpoint.playerAmount, '1958');
    assert.equal(checkpoint.houseAmount, (reserveUnits - 8n).toString());
    await assert.rejects(send([vault.settle(owner.publicKey, funded.epoch, reserveUnits + 2_001n)], payer, [payer]), isVaultRejection(7));
    assert.deepEqual(await vault.readUser(connection, owner.publicKey), funded);
    const settlement = await send([vault.settle(owner.publicKey, funded.epoch, BigInt(checkpoint.playerAmount))], payer, [payer]);
    await assert.rejects(send([
      web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      vault.settle(owner.publicKey, funded.epoch, BigInt(checkpoint.playerAmount)),
    ], payer, [payer]), isVaultRejection(3));
    const settled = await vault.readUser(connection, owner.publicKey);
    assert.equal(settled.free, 2_008n);
    assert.equal(settled.stake, 0n);
    // The owner approves the withdrawal. The operator does not authorize it.
    await assert.rejects(send([vault.withdraw(owner.publicKey, settled.free + 1n)], owner, [owner]), isVaultRejection(1));
    const before = await tokenUnits(fixture.userWbtcAta);
    const withdrawal = await send([vault.withdraw(owner.publicKey, settled.free)], owner, [owner]);
    assert.equal(await tokenUnits(fixture.userWbtcAta), before + 2_008n);
    assert.equal((await vault.readUser(connection, owner.publicKey)).free, 0n);
    const config = await vault.readConfig(connection);
    assert.equal(config.houseFree, config.accounted);
    assert.equal(await tokenUnits(vault.vault), config.accounted);
    results.push({ inputAsset, funding, settlement, withdrawal, withdrawnTestWbtcBaseUnits: '2008',
      commitMs: Number(commitMs.toFixed(2)), extractMs: extractMs.map((ms) => Number(ms.toFixed(2))) });
  } finally {
    await api.close();
  }
}

assert.equal(await connection.getAccountInfo(vault.userState(other.publicKey), 'finalized'), null);
if (environment.warpToSlot) await verifyOwnerRecovery();
console.log(JSON.stringify({
  network: environment.network, routing: 'fixed-rate test liquidity', vaultProgram: program.toBase58(),
  testWbtcMint: wbtcMint.publicKey.toBase58(), testUsdcMint: usdcMint.publicKey.toBase58(),
  setup, results,
}, null, 2));
