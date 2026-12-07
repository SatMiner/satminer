import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  AccountLayout, ASSOCIATED_TOKEN_PROGRAM_ID, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID,
  createCloseAccountInstruction, getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import {
  AddressLookupTableProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import { MAINNET_GENESIS_HASH, WBTC_MINT } from '../lib/wbtc.mjs';
import { createLiveVault } from '../server/live-vault.mjs';

const owner = Keypair.fromSeed(new Uint8Array(32).fill(11));
const operator = Keypair.fromSeed(new Uint8Array(32).fill(12));
const settlement = Keypair.fromSeed(new Uint8Array(32).fill(13));
const program = new PublicKey(new Uint8Array(32).fill(41));
const blockhash = new PublicKey(new Uint8Array(32).fill(42)).toBase58();
const tableKey = new PublicKey(new Uint8Array(32).fill(44));
const tableAddress = new PublicKey(new Uint8Array(32).fill(45));
const wrongAddress = new PublicKey(new Uint8Array(32).fill(46));
const mint = new PublicKey(WBTC_MINT);
const config = PublicKey.findProgramAddressSync([Buffer.from('vault-mainnet'), mint.toBuffer()], program)[0];
const vaultAta = getAssociatedTokenAddressSync(mint, config, true);
const walletAta = getAssociatedTokenAddressSync(mint, owner.publicKey);
const user = PublicKey.findProgramAddressSync([Buffer.from('user'), config.toBuffer(), owner.publicKey.toBuffer()], program)[0];
const digest = '7'.repeat(64);
const wallet = owner.publicKey.toBase58();
const wrappedSolAta = getAssociatedTokenAddressSync(NATIVE_MINT, owner.publicKey);
const allocation = { stake: '1000', reserveRatio: 10, expiry: '1200', digest };

function account(data, programId, executable = false) {
  return { data, owner: programId, executable, lamports: 1, rentEpoch: 0 };
}

function tokenAccount(owner, amount, tokenMint = mint) {
  const native = tokenMint.equals(NATIVE_MINT);
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({
    mint: tokenMint, owner, amount: BigInt(amount), delegateOption: 0, delegate: PublicKey.default, state: 1,
    isNativeOption: Number(native), isNative: native ? 2_039_280n : 0n, delegatedAmount: 0n,
    closeAuthorityOption: 0, closeAuthority: PublicKey.default,
  }, data);
  return account(data, TOKEN_PROGRAM_ID);
}

function userAccount({ free = 3000n, stake = 0n, reserve = 0n, epoch = 0n, expiry = 0n, hash = '' } = {}) {
  const data = Buffer.alloc(137);
  data[0] = 1;
  config.toBuffer().copy(data, 1);
  owner.publicKey.toBuffer().copy(data, 33);
  for (const [offset, value] of [[65, free], [73, stake], [81, reserve], [89, epoch], [97, expiry]]) {
    data.writeBigUInt64LE(value, offset);
  }
  Buffer.from(hash, 'hex').copy(data, 105);
  return account(data, program);
}

function quote({ asset, amount, taker, stagingAccount, slippageBps }) {
  const inputMint = asset === 'SOL' ? 'So11111111111111111111111111111111111111112'
    : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  return {
    taker, stagingAccount, inputMint, outputMint: WBTC_MINT, inAmount: amount, slippageBps,
    outAmount: '510', minimumOutput: '500', priorityFeeMicroLamports: '1000',
    setupInstructions: [], cleanupInstruction: null,
    addressesByLookupTableAddress: { [tableKey.toBase58()]: [tableAddress.toBase58()] },
    swapInstruction: {
      programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', data: 'AQ==',
      accounts: [{ pubkey: tableAddress.toBase58(), isSigner: false, isWritable: true },
        { pubkey: stagingAccount, isSigner: false, isWritable: true }],
    },
  };
}

function setup({ paused = false, house = 100_000n, fresh = false, staleTable = false, overrides = {}, route = quote,
  options = {} } = {}) {
  const mintData = Buffer.alloc(MintLayout.span);
  MintLayout.encode({
    mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 9_000_000n, decimals: 8,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
  }, mintData);
  const configData = Buffer.alloc(146);
  configData[0] = 2;
  operator.publicKey.toBuffer().copy(configData, 1);
  mint.toBuffer().copy(configData, 33);
  vaultAta.toBuffer().copy(configData, 65);
  configData.writeBigUInt64LE(house, 97);
  configData.writeBigUInt64LE(100_000n, 105);
  settlement.publicKey.toBuffer().copy(configData, 113);
  configData[145] = Number(paused);
  const accounts = new Map([
    [program.toBase58(), account(Buffer.alloc(32), SystemProgram.programId, true)],
    [config.toBase58(), account(configData, program)],
    [mint.toBase58(), account(mintData, TOKEN_PROGRAM_ID)],
    [vaultAta.toBase58(), tokenAccount(config, 100_000n)],
    [walletAta.toBase58(), tokenAccount(owner.publicKey, 10_000n)],
  ]);
  if (!fresh) accounts.set(user.toBase58(), userAccount());
  const tableData = Buffer.alloc(88);
  tableData.writeUInt32LE(1);
  tableData.writeBigUInt64LE((1n << 64n) - 1n, 4);
  (staleTable ? wrongAddress : tableAddress).toBuffer().copy(tableData, 56);
  accounts.set(tableKey.toBase58(), account(tableData, AddressLookupTableProgram.programId));
  const state = { height: 50, slot: 1000, transactions: new Map(), statuses: new Map(), simulations: [], quoteRequests: [] };
  const get = (key) => accounts.get(key.toBase58()) ?? null;
  const connection = {
    async getGenesisHash() { return MAINNET_GENESIS_HASH; },
    async getSlot(commitment) { assert.equal(commitment, 'finalized'); return state.slot; },
    async getMultipleAccountsInfoAndContext(addresses, config) {
      assert.equal(typeof config === 'string' ? config : config.commitment, 'finalized');
      return { context: { slot: state.slot }, value: addresses.map(get) };
    },
    async getAccountInfoAndContext(address, config) {
      assert.equal(config.commitment, 'finalized');
      return { context: { slot: state.slot }, value: get(address) };
    },
    async getLatestBlockhashAndContext() {
      return { context: { slot: state.slot }, value: { blockhash, lastValidBlockHeight: 100 } };
    },
    async getMinimumBalanceForRentExemption() { return 10; },
    async simulateTransaction(tx, simulationOptions) {
      assert.equal(simulationOptions.sigVerify, false);
      assert.equal(simulationOptions.replaceRecentBlockhash, false);
      assert(tx.signatures[0].every((byte) => byte === 0));
      state.simulations.push(tx);
      return { context: { slot: state.slot }, value: { err: null, unitsConsumed: 100_000 } };
    },
    async getFeeForMessage() { return { value: 5000 }; },
    async getSignatureStatuses([sig]) { return { value: [state.statuses.get(sig) ?? null] }; },
    async getTransaction(sig) { return state.transactions.get(sig) ?? null; },
    async getBlockHeight(commitment) { assert.equal(commitment, 'finalized'); return state.height; },
    ...overrides,
  };
  const composer = createLiveVault({
    connection, program, operator: operator.publicKey, settlementAuthority: settlement.publicKey,
    buildFundingRoute: async (request) => { state.quoteRequests.push(request); return route(request); },
    ...options,
  });
  return { composer, state, accounts, connection };
}

function sign(composer, build, signer = owner) {
  const transaction = VersionedTransaction.deserialize(Buffer.from(build.transaction, 'base64'));
  transaction.sign([signer]);
  const signed = Buffer.from(transaction.serialize()).toString('base64');
  return { signature: composer.inspectSigned({ transaction: signed, plan: build.plan }).signature, transaction, signed };
}

function finalMovement(state, signed, { vaultBefore = 100_000n, vaultAfter, walletBefore = 10_000n, walletAfter, err = null }) {
  const { signature, transaction: { message } } = signed;
  const balance = (address, authority, amount) => ({
    accountIndex: message.staticAccountKeys.findIndex((pubkey) => pubkey.equals(address)),
    mint: WBTC_MINT, owner: authority.toBase58(), uiTokenAmount: { amount: amount.toString(), decimals: 8 },
  });
  const preTokenBalances = [balance(vaultAta, config, vaultBefore)];
  const postTokenBalances = [balance(vaultAta, config, vaultAfter)];
  if (walletAfter !== undefined) {
    preTokenBalances.push(balance(walletAta, owner.publicKey, walletBefore));
    postTokenBalances.push(balance(walletAta, owner.publicKey, walletAfter));
  }
  state.statuses.set(signature, { confirmationStatus: 'finalized', slot: 1000, err });
  state.transactions.set(signature, { slot: 1000, transaction: { message, signatures: [signature] },
    meta: { err, preTokenBalances, postTokenBalances,
      loadedAddresses: { writable: message.addressTableLookups.length ? [tableAddress] : [], readonly: [] } } });
}

test('builds separate owner-signed direct funding and withdrawal even while paused', async () => {
  const { composer, state } = setup();
  const draft = await composer.buildDeposit({ owner: wallet, asset: 'WBTC', amount: '375', allocation });
  const signed = sign(composer, draft);
  const instructions = TransactionMessage.decompile(signed.transaction.message).instructions;
  assert.deepEqual(instructions.filter((ix) => ix.programId.equals(program)).map((ix) => ix.data[0]), [1, 4]);
  assert.equal(draft.plan.allocationStake, '375');
  assert.equal(draft.plan.allocation.reserve, '3750');
  assert.equal(draft.minimumOutput, '375');
  assert.equal(draft.feeLamports, '5000');
  assert.equal(state.simulations.length, 2);
  const paused = setup({ paused: true, house: 0n }).composer;
  await assert.rejects(paused.buildDeposit({ owner: wallet, asset: 'WBTC', amount: '1' }), { code: 'paused' });
  const withdrawal = await paused.buildWithdrawal({ owner: wallet, amount: '20' });
  assert.equal(withdrawal.plan.feePayer, wallet);
  const withdrawIx = TransactionMessage.decompile(sign(paused, withdrawal).transaction.message).instructions.at(-1);
  assert.equal(withdrawIx.data[0], 2);
  assert(withdrawIx.keys[3].pubkey.equals(walletAta));
});

test('assembles and verifies a staged deposit from a finalized receipt and exact token delta', async () => {
  const { composer, state, accounts } = setup({ fresh: true });
  assert.equal(await composer.readUser(wallet), null);
  assert.deepEqual(await composer.readConfig(), {
    slot: 1000, paused: false, settlementReady: true, houseFree: '100000', accounted: '100000',
  });
  const draft = await composer.buildDeposit({ owner: wallet, asset: 'USDC', amount: '1000000', allocation, maximumOutput: '550' });
  const signed = sign(composer, draft);
  const message = signed.transaction.message;
  assert.equal(message.addressTableLookups.length, 1);
  const instructions = TransactionMessage.decompile(message, {
    accountKeysFromLookups: { writable: [tableAddress], readonly: [] },
  }).instructions;
  const protocol = instructions.filter((ix) => ix.programId.equals(program));
  assert.deepEqual(protocol.map((ix) => ix.data[0]), [7, 8, 4]);
  assert.equal(protocol[0].keys[3].pubkey.toBase58(), state.quoteRequests[0].stagingAccount);
  assert.equal(protocol[1].keys[8].pubkey.toBase58(), draft.plan.receipt);
  assert.equal(draft.plan.allocationStake, '500');
  assert.equal(draft.plan.allocation.reserve, '5000');
  const receipt = Buffer.alloc(41);
  receipt[0] = 1;
  owner.publicKey.toBuffer().copy(receipt, 1);
  receipt.writeBigUInt64LE(501n, 33);
  accounts.set(draft.plan.receipt, account(receipt, program));
  accounts.set(user.toBase58(), userAccount({ free: 1n, stake: 500n, reserve: 5000n, epoch: 1n, expiry: 1200n, hash: digest }));
  finalMovement(state, signed, { vaultAfter: 100_501n });
  const result = await composer.verifyTransaction({ signature: signed.signature, plan: draft.plan });
  assert.equal(result.status, 'finalized');
  assert.equal(result.amount, '501');
  receipt.writeBigUInt64LE(502n, 33);
  await assert.rejects(composer.verifyTransaction({ signature: signed.signature, plan: draft.plan }), { code: 'unavailable' });
});

test('wallet signatures reject changed message or unsigned bytes and use finalized expiry', async () => {
  const { composer, state } = setup();
  const draft = await composer.buildWithdrawal({ owner: wallet, amount: '1000' });
  const signed = sign(composer, draft);
  assert.throws(() => composer.inspectSigned({ transaction: draft.transaction, plan: draft.plan }), { code: 'signed' });
  assert.throws(() => composer.inspectSigned({
    transaction: signed.signed, plan: { ...draft.plan, messageHash: '0'.repeat(64) },
  }), { code: 'signed' });
  const input = { signature: signed.signature, plan: draft.plan };
  assert.equal((await composer.verifyTransaction(input)).status, 'pending');
  state.height = 101;
  assert.equal((await composer.verifyTransaction(input)).status, 'expired');
  state.statuses.set(signed.signature, { confirmationStatus: 'confirmed', slot: 1000, err: null });
  assert.equal((await composer.verifyTransaction(input)).status, 'pending');
  finalMovement(state, signed, { vaultAfter: 99_000n, walletAfter: 11_000n, err: { InstructionError: [2, 'error'] } });
  assert.equal((await composer.verifyTransaction(input)).status, 'failed');
  finalMovement(state, signed, { vaultAfter: 99_000n, walletAfter: 11_000n });
  assert.equal((await composer.verifyTransaction(input)).status, 'finalized');
});

test('browser wallet signing preserves the exact message and interoperates with the server verifier', async () => {
  // Browser routes /lib/ at runtime. Resolve that one import against the test checkout.
  const clientUrl = new URL('../app/js/wbtc-swap.mjs', import.meta.url);
  const mintUrl = new URL('../lib/wbtc.mjs', import.meta.url);
  const source = (await readFile(clientUrl, 'utf8')).replace("'/lib/wbtc.mjs'", JSON.stringify(mintUrl.href));
  const { parseWalletTransaction, signWalletTransaction, swapSignature } = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const { composer } = setup();
  const draft = await composer.buildWithdrawal({ owner: wallet, amount: '1000' });
  const transaction = Uint8Array.from(Buffer.from(draft.transaction, 'base64'));
  const quote = { transaction, signer: parseWalletTransaction(transaction, wallet) };
  const input = { address: wallet };
  const feature = {
    async signTransaction(request) {
      assert.equal(request.account, input);
      assert.equal(request.chain, 'solana:mainnet');
      const walletTransaction = VersionedTransaction.deserialize(request.transaction);
      assert.equal(walletTransaction.version, 0);
      walletTransaction.sign([owner]);
      return [{ signedTransaction: walletTransaction.serialize() }];
    },
  };
  const signed = await signWalletTransaction(quote, feature, input);
  const checked = composer.inspectSigned({ transaction: Buffer.from(signed).toString('base64'), plan: draft.plan });
  assert.equal(checked.signature, swapSignature(signed));
  await assert.rejects(signWalletTransaction(quote, {
    async signTransaction(request) {
      const [result] = await feature.signTransaction(request);
      result.signedTransaction[result.signedTransaction.length - 1] ^= 1;
      return [result];
    },
  }, input), /changed the transaction/);
});

test('only settlement signs active close, and only the owner signs expired refund', async () => {
  const { composer, accounts, state } = setup({ paused: true, house: 0n });
  accounts.set(user.toBase58(), userAccount({ stake: 100n, reserve: 500n, epoch: 1n, expiry: 1200n, hash: digest }));
  const args = { owner: wallet, epoch: '1' };
  const built = await composer.buildSettlement({ ...args, amount: '500' });
  assert.equal(built.plan.feePayer, settlement.publicKey.toBase58());
  sign(composer, built, settlement);
  await assert.rejects(composer.buildSettlement({ ...args, amount: '601' }), { code: 'invalid' });
  await assert.rejects(composer.buildRefund(args), { code: 'invalid' });
  state.slot = 1201;
  await assert.rejects(composer.buildSettlement({ ...args, amount: '0' }), { code: 'invalid' });
  const refund = await composer.buildRefund(args);
  assert.equal(refund.plan.amount, '100');
  assert.equal(refund.plan.feePayer, wallet);
  sign(composer, refund);
});

test('a rotated settlement signer pauses new funds without interrupting owner recovery', async () => {
  const { composer, accounts, state } = setup({ overrides: {
    async getBalanceAndContext() { assert.fail('must not read the former signer'); },
  } });
  const rotated = Keypair.fromSeed(new Uint8Array(32).fill(15)).publicKey;
  rotated.toBuffer().copy(accounts.get(config.toBase58()).data, 113);
  assert.deepEqual(await composer.readConfig(), {
    slot: 1000, paused: false, settlementReady: false, houseFree: '100000', accounted: '100000',
  });
  assert.equal(await composer.settlementFeeReady(), false);
  assert.equal((await composer.readUser(wallet)).free, '3000');
  await assert.rejects(composer.buildDeposit({ owner: wallet, asset: 'SOL', amount: '1000' }), { code: 'paused' });
  assert.equal(state.quoteRequests.length, 0);
  await assert.rejects(composer.buildAllocation({ owner: wallet, allocation }), { code: 'paused' });
  sign(composer, await composer.buildWithdrawal({ owner: wallet, amount: '25' }));
  accounts.set(user.toBase58(), userAccount({ stake: 100n, reserve: 500n, epoch: 1n, expiry: 1200n, hash: digest }));
  await assert.rejects(composer.buildSettlement({ owner: wallet, epoch: '1', amount: '100' }), { code: 'unavailable' });
  state.slot = 1201;
  sign(composer, await composer.buildRefund({ owner: wallet, epoch: '1' }));
});

test('checks the active settlement signer’s finalized SOL fee balance only', async () => {
  let available = 199_999;
  const { composer } = setup({ overrides: {
    async getBalanceAndContext(address, options) {
      assert(address.equals(settlement.publicKey));
      assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 1000 });
      return { context: { slot: 1000 }, value: available };
    },
  } });
  assert.equal(await composer.settlementFeeReady(), false);
  available = 200_000;
  assert.equal(await composer.settlementFeeReady(), true);
});

test('protects existing wrapped SOL and uses a non-idempotent create before temporary cleanup', async () => {
  function solQuote(request) {
    const close = createCloseAccountInstruction(wrappedSolAta, owner.publicKey, owner.publicKey);
    return {
      ...quote(request),
      cleanupInstruction: {
        programId: close.programId.toBase58(),
        data: close.data.toString('base64'),
        accounts: close.keys.map(({ pubkey, ...meta }) => ({ pubkey: pubkey.toBase58(), ...meta })),
      },
    };
  }
  for (const existing of [true, false]) {
    const { composer, accounts } = setup({ route: solQuote });
    accounts.set(walletAta.toBase58(), account(Buffer.alloc(0), SystemProgram.programId));
    if (existing) accounts.set(wrappedSolAta.toBase58(), tokenAccount(owner.publicKey, 2_000_000n, NATIVE_MINT));
    const params = { owner: wallet, asset: 'SOL', amount: '10000000' };
    const draft = await composer.buildDeposit(params);
    const tx = VersionedTransaction.deserialize(Buffer.from(draft.transaction, 'base64'));
    const instructions = TransactionMessage.decompile(tx.message, {
      accountKeysFromLookups: { writable: [tableAddress], readonly: [] },
    }).instructions;
    const wrap = instructions.find((ix) => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
    assert(wrap.keys[1].pubkey.equals(wrappedSolAta));
    assert.deepEqual(Array.from(wrap.data), existing ? [1] : []);
    assert.equal(instructions.some((ix) => ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 9), !existing);
    const withdrawal = await composer.buildWithdrawal({ owner: wallet, amount: '1' });
    assert.equal(withdrawal.rentLamports, '10');
  }
});

test('fails closed on wrong chain, lookup substitution, quote cap, and excessive fees', async () => {
  const request = { owner: wallet, asset: 'SOL', amount: '10000' };
  const chain = setup({ overrides: { async getGenesisHash() { return blockhash; } } });
  await assert.rejects(chain.composer.buildDeposit(request), { code: 'unavailable' });
  assert.equal(chain.state.quoteRequests.length, 0);
  const { composer: badLookup } = setup({ staleTable: true });
  await assert.rejects(badLookup.buildDeposit(request), { code: 'simulation' });
  const { composer: capped } = setup();
  await assert.rejects(capped.buildDeposit({ ...request, maximumOutput: '500' }), { code: 'simulation' });
  const { composer: expensive } = setup({ options: { maxPriorityFeeLamports: 20 } });
  await assert.rejects(expensive.buildDeposit(request), { code: 'fee' });
  const { composer: total } = setup({ overrides: { async getFeeForMessage() { return { value: 200_000 }; } } });
  await assert.rejects(total.buildWithdrawal({ owner: wallet, amount: '25' }), { code: 'fee' });
});
