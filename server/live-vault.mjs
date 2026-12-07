import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';
import {
  AccountLayout, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync, unpackAccount, unpackMint,
} from '@solana/spl-token';
import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import { U64_MAX } from '../lib/amounts.mjs';
import { u64le } from '../lib/round-math.mjs';
import { MAINNET_GENESIS_HASH, WBTC_MINT, assertPublicKey } from '../lib/wbtc.mjs';
import { createFundingRouteBuilder } from './funding-route.mjs';

const mint = new PublicKey(WBTC_MINT);
const inputs = {
  SOL: new PublicKey('So11111111111111111111111111111111111111112'),
  USDC: new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
};
const excluded = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const MAX_PACKET_BYTES = 1_232;
const MAX_COMPUTE_UNITS = 1_400_000;
const CONFIG_BYTES = 146;
const USER_BYTES = 137;
const RECEIPT_BYTES = 41;
const MAX_STAKE = 100_000n;
const MAX_DEPOSIT = 200_000n;
const MAX_RESERVE = 2_000_000n;
const SETTLEMENT_FEE_FLOOR = 200_000n;
const MAX_SESSION_SLOTS = 1_200n;
const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export class LiveVaultError extends Error {
  constructor(code) {
    super({
      invalid: 'Invalid vault transaction request.',
      unavailable: 'The vault is temporarily unavailable.',
      paused: 'Deposits and new round sessions are paused.',
      funds: 'The vault or wallet balance is insufficient for this transaction.',
      simulation: 'The transaction could not be simulated safely. Refresh and try again.',
      unsupported: 'The selected wallet account cannot receive this transaction.',
      fee: 'The network fee exceeds the supported limit.',
      signed: 'The signed transaction does not match this request.',
    }[code]);
    this.name = 'LiveVaultError';
    this.code = code;
    this.status = { invalid: 400, unavailable: 503, paused: 503, funds: 409, simulation: 409,
      unsupported: 409, fee: 409, signed: 400 }[code];
  }
}

function check(condition, code = 'unavailable') {
  if (!condition) throw new LiveVaultError(code);
}

function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function key(value, code = 'invalid') {
  try {
    const address = assertPublicKey(value instanceof PublicKey ? value.toBase58() : value);
    check(hash(address) !== excluded, code);
    return new PublicKey(address);
  } catch {
    throw new LiveVaultError(code);
  }
}

function units(value, { zero = false } = {}) {
  check(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value), 'invalid');
  const amount = BigInt(value);
  check(amount <= U64_MAX && (zero || amount > 0n), 'invalid');
  return amount;
}

function base58(bytes) {
  let result = '';
  let number = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  while (number) {
    result = alphabet[Number(number % 58n)] + result;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte) break;
    result = '1' + result;
  }
  return result;
}

function txFromBase64(value) {
  check(typeof value === 'string' && value.length <= 1_644 && value.length > 0, 'signed');
  const bytes = Buffer.from(value, 'base64');
  check(bytes.length <= MAX_PACKET_BYTES && bytes.toString('base64') === value, 'signed');
  try {
    const tx = VersionedTransaction.deserialize(bytes);
    check(tx.version === 0 && tx.signatures.length === 1 && Buffer.from(tx.serialize()).equals(bytes), 'signed');
    return tx;
  } catch {
    throw new LiveVaultError('signed');
  }
}

function verifyWireSignature(tx) {
  const payer = tx.message.staticAccountKeys[0];
  check(payer, 'signed');
  key(payer, 'signed');
  const publicKey = createPublicKey({ key: Buffer.concat([ed25519Prefix, payer.toBuffer()]), format: 'der', type: 'spki' });
  const signature = Buffer.from(tx.signatures[0]);
  check(verifySignature(null, tx.message.serialize(), publicKey, signature), 'signed');
  return base58(signature);
}

function readU64(data, offset) { return data.readBigUInt64LE(offset).toString(); }
function pubkeyAt(data, offset) { return new PublicKey(data.subarray(offset, offset + 32)); }
function meta(pubkey, isWritable = false, isSigner = false) { return { pubkey, isWritable, isSigner }; }
function absent(account) {
  return account === null || (account && !account.executable && account.owner.equals(SystemProgram.programId) && account.data.length === 0);
}

function toInstruction(value) {
  return new TransactionInstruction({
    programId: key(value.programId),
    keys: value.accounts.map(({ pubkey, isWritable, isSigner }) => meta(key(pubkey), isWritable, isSigner)),
    data: Buffer.from(value.data, 'base64'),
  });
}

/** The caller journals a server-owned plan and the exact signed bytes before submission. */
export function createLiveVault({
  connection, program: programAddress, operator: operatorAddress, settlementAuthority: settlementAddress,
  buildFundingRoute = createFundingRouteBuilder(), expectedGenesisHash = MAINNET_GENESIS_HASH, maxPriorityFeeLamports = 100_000,
  maxFeeLamports = 150_000, maxRentLamports = 10_000_000, slippageBps = 50,
} = {}) {
  const program = key(programAddress);
  const operator = key(operatorAddress);
  const settlement = key(settlementAddress);
  check(connection && typeof buildFundingRoute === 'function' && expectedGenesisHash === MAINNET_GENESIS_HASH
    && !operator.equals(settlement) && !program.equals(operator) && !program.equals(settlement)
    && Number.isSafeInteger(maxPriorityFeeLamports) && maxPriorityFeeLamports >= 0
    && Number.isSafeInteger(maxFeeLamports) && maxFeeLamports > 0 && maxFeeLamports >= maxPriorityFeeLamports
    && Number.isSafeInteger(maxRentLamports) && maxRentLamports >= 0
    && Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps <= 100, 'invalid');
  const config = PublicKey.findProgramAddressSync([Buffer.from('vault-mainnet'), mint.toBuffer()], program)[0];
  const vault = getAssociatedTokenAddressSync(mint, config, true);
  const userKey = (owner) => PublicKey.findProgramAddressSync([Buffer.from('user'), config.toBuffer(), owner.toBuffer()], program)[0];
  const userAta = (owner) => getAssociatedTokenAddressSync(mint, owner);
  const depositReceipt = (owner, nonce) => PublicKey.findProgramAddressSync([
    Buffer.from('receipt'), userKey(owner).toBuffer(), Buffer.from(u64le(nonce)),
  ], program)[0];
  let genesis;

  async function assertChain() {
    genesis ??= Promise.resolve().then(() => connection.getGenesisHash()).then((observed) => {
      check(observed === expectedGenesisHash);
    }).catch((error) => { genesis = undefined; throw error; });
    await genesis;
  }

  function readState(account, owner, slot) {
    if (absent(account)) return null;
    const data = Buffer.from(account.data);
    check(account.owner.equals(program) && !account.executable && data.length === USER_BYTES && data[0] === 1
      && pubkeyAt(data, 1).equals(config) && pubkeyAt(data, 33).equals(owner));
    return {
      slot, free: readU64(data, 65), stake: readU64(data, 73), reserve: readU64(data, 81),
      epoch: readU64(data, 89), expiry: readU64(data, 97), digest: data.subarray(105, 137).toString('hex'),
    };
  }

  async function observe(owner) {
    await assertChain();
    const addresses = [program, config, mint, vault];
    if (owner) addresses.push(userKey(owner), userAta(owner));
    const { context, value } = await connection.getMultipleAccountsInfoAndContext(addresses, 'finalized');
    const [programInfo, configInfo, mintInfo, vaultInfo, userInfo, walletInfo] = value;
    const slot = context.slot;
    check(Number.isSafeInteger(slot) && slot > 0 && programInfo?.executable === true
      && configInfo?.owner.equals(program) && !configInfo.executable && configInfo.data.length === CONFIG_BYTES);
    const data = Buffer.from(configInfo.data);
    const configuredSettlement = key(pubkeyAt(data, 113), 'unavailable');
    check(data[0] === 2 && pubkeyAt(data, 1).equals(operator) && pubkeyAt(data, 33).equals(mint)
      && pubkeyAt(data, 65).equals(vault) && !configuredSettlement.equals(PublicKey.default)
      && !configuredSettlement.equals(operator) && [0, 1].includes(data[145]));
    const mintData = unpackMint(mint, mintInfo, TOKEN_PROGRAM_ID);
    const backing = unpackAccount(vault, vaultInfo, TOKEN_PROGRAM_ID);
    check(mintData.isInitialized && mintData.decimals === 8 && !mintData.freezeAuthority && !backing.isFrozen && backing.isInitialized
      && backing.owner.equals(config) && backing.mint.equals(mint) && !backing.delegate && !backing.closeAuthority
      && backing.amount >= data.readBigUInt64LE(105));
    const wallet = absent(walletInfo) || !owner ? null : unpackAccount(userAta(owner), walletInfo, TOKEN_PROGRAM_ID);
    check(!wallet || (wallet.isInitialized && wallet.mint.equals(mint) && wallet.owner.equals(owner)));
    return {
      slot, paused: data[145] === 1, settlementReady: configuredSettlement.equals(settlement),
      user: owner ? readState(userInfo, owner, slot) : null, wallet,
      house: data.readBigUInt64LE(97), accounted: data.readBigUInt64LE(105),
    };
  }

  const ix = (code, keys, ...args) => new TransactionInstruction({
    programId: program, keys, data: Buffer.concat([Buffer.from([code]), ...args.map((arg) => Buffer.from(arg))]),
  });
  const move = (code, owner, amount) => ix(code, [
    meta(owner, code === 1, true), meta(config, true), meta(userKey(owner), true), meta(userAta(owner), true),
    meta(vault, true), meta(mint), meta(TOKEN_PROGRAM_ID), meta(SystemProgram.programId),
  ], u64le(amount));
  const session = (code, owner, signer, ...args) => ix(code, [
    meta(signer, false, true), meta(config, true), meta(userKey(owner), true),
  ], ...args);

  function allocate(owner, observed, request, maximum, cap) {
    if (!request) return null;
    const wanted = units(request.stake);
    const stake = cap && maximum < wanted ? maximum : wanted;
    const reserveLimit = request.reserve === undefined ? null : units(request.reserve);
    check(request.reserveRatio === undefined || (Number.isInteger(request.reserveRatio)
      && request.reserveRatio >= 1 && request.reserveRatio <= 20), 'invalid');
    const ratio = BigInt(request.reserveRatio ?? 10);
    const proportional = stake * ratio;
    const reserve = reserveLimit === null || (request.reserveRatio !== undefined && proportional < reserveLimit)
      ? proportional : reserveLimit;
    const expiry = units(request.expiry);
    const epoch = BigInt(observed.user?.epoch ?? 0) + 1n;
    check(stake > 0n && stake <= MAX_STAKE && reserve > 0n && reserve <= MAX_RESERVE && reserve <= stake * 20n
      && expiry > BigInt(observed.slot) && expiry <= BigInt(observed.slot) + MAX_SESSION_SLOTS
      && epoch <= U64_MAX && typeof request.digest === 'string' && /^[a-f0-9]{64}$/.test(request.digest)
      && !/^0+$/.test(request.digest), 'invalid');
    check(stake <= maximum && reserve <= observed.house && BigInt(observed.user?.stake ?? 0) === 0n, 'funds');
    return {
      instruction: session(4, owner, owner, u64le(stake), u64le(reserve), u64le(expiry), Buffer.from(request.digest, 'hex')),
      plan: { stake: stake.toString(), reserve: reserve.toString(), expiry: expiry.toString(), epoch: epoch.toString(), digest: request.digest },
    };
  }

  async function lookupTables(mappings, slot) {
    return Promise.all(Object.entries(mappings).map(async ([address, expected]) => {
      const pubkey = key(address, 'simulation');
      const { context, value: account } = await connection.getAccountInfoAndContext(pubkey, {
        commitment: 'finalized', minContextSlot: slot,
      });
      check(context.slot >= slot && account?.owner.equals(AddressLookupTableProgram.programId) && !account.executable, 'simulation');
      const value = new AddressLookupTableAccount({ key: pubkey, state: AddressLookupTableAccount.deserialize(account.data) });
      check(value.isActive() && value.state.lastExtendedSlot < context.slot
        && value.state.addresses.length === expected.length
        && value.state.addresses.every((entry, index) => entry.equals(key(expected[index], 'simulation'))), 'simulation');
      return value;
    }));
  }

  async function rentFor(sizes) {
    const values = await Promise.all(sizes.map((size) => connection.getMinimumBalanceForRentExemption(size, 'finalized')));
    check(values.every((rent) => Number.isSafeInteger(rent) && rent >= 0));
    const total = values.reduce((sum, rent) => sum + rent, 0);
    check(Number.isSafeInteger(total) && total <= maxRentLamports, 'fee');
    return total.toString();
  }

  async function compose({ owner, payer = owner, observed, instructions, mappings = {}, feePrice = '0', rents = [], ...plan }) {
    const [tables, head, rentLamports] = await Promise.all([
      lookupTables(mappings, observed.slot), connection.getLatestBlockhashAndContext({ commitment: 'confirmed', minContextSlot: observed.slot }),
      rentFor(rents),
    ]);
    const { blockhash, lastValidBlockHeight } = head.value;
    check(head.context.slot >= observed.slot && Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight > 0);
    key(blockhash, 'unavailable');
    const price = units(feePrice, { zero: true });
    function compile(limit, simulate = false) {
      const compute = [ComputeBudgetProgram.setComputeUnitLimit({ units: limit })];
      if (!simulate && price !== 0n) compute.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }));
      const message = new TransactionMessage({
        payerKey: payer, recentBlockhash: blockhash, instructions: [...compute, ...instructions],
      }).compileToV0Message(tables);
      check(message.header.numRequiredSignatures === 1, 'simulation');
      const tx = new VersionedTransaction(message);
      let wire;
      try { wire = Buffer.from(tx.serialize()); } catch { throw new LiveVaultError('simulation'); }
      check(wire.length <= MAX_PACKET_BYTES, 'simulation');
      return { tx, wire };
    }
    const draft = compile(MAX_COMPUTE_UNITS, true);
    const opts = { commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false, minContextSlot: head.context.slot };
    const first = await connection.simulateTransaction(draft.tx, opts);
    const consumed = first.value.unitsConsumed;
    check(first.context.slot >= head.context.slot && first.value.err === null && Number.isSafeInteger(consumed)
      && consumed > 0 && consumed <= MAX_COMPUTE_UNITS, 'simulation');
    const limit = Math.min(MAX_COMPUTE_UNITS, Math.ceil(consumed * 1.2));
    check((price * BigInt(limit) + 999_999n) / 1_000_000n <= BigInt(maxPriorityFeeLamports), 'fee');
    const { tx, wire } = compile(limit);
    const [second, fee] = await Promise.all([
      connection.simulateTransaction(tx, opts), connection.getFeeForMessage(tx.message, 'confirmed'),
    ]);
    check(second.context.slot >= head.context.slot && second.value.err === null, 'simulation');
    check(Number.isSafeInteger(fee.value) && fee.value > 0 && fee.value <= maxFeeLamports, 'fee');
    return {
      transaction: wire.toString('base64'), outAmount: plan.outAmount ?? null, quotedOutput: plan.outAmount ?? null,
      minimumOutput: plan.minimumOutput ?? null, feeLamports: String(fee.value), estimatedFeeLamports: String(fee.value), rentLamports,
      plan: {
        ...plan, owner: owner.toBase58(), feePayer: payer.toBase58(), messageHash: hash(tx.message.serialize()),
        blockhash, lastValidBlockHeight,
      },
    };
  }

  async function buildDeposit({ owner: ownerAddress, asset, amount, allocation, minimumOutput, maximumOutput } = {}) {
    const owner = key(ownerAddress);
    const paid = units(amount);
    const maximum = maximumOutput === undefined ? MAX_STAKE : units(maximumOutput);
    check(['WBTC', 'SOL', 'USDC'].includes(asset), 'invalid');
    check(maximum <= MAX_STAKE && (minimumOutput === undefined || units(minimumOutput) <= maximum), 'invalid');
    // Skip obviously oversized requests before routing. The quoted WBTC limit is also verified.
    check(asset === 'WBTC' || (asset === 'SOL' ? paid <= 100_000_000_000n : paid <= 10_000_000_000n), 'invalid');
    const observed = await observe(owner);
    check(!observed.paused && observed.settlementReady, 'paused');
    const rents = observed.user ? [] : [USER_BYTES];
    if (asset === 'WBTC') {
      check(paid <= maximum && (minimumOutput === undefined || units(minimumOutput) <= paid), 'invalid');
      check(observed.wallet && !observed.wallet.isFrozen && observed.wallet.amount >= paid, 'funds');
      const lock = allocate(owner, observed, allocation, paid, true);
      return compose({
        owner, observed, instructions: [move(1, owner, paid), ...(lock ? [lock.instruction] : [])], rents,
        kind: 'deposit', asset, amount, outAmount: amount, minimumOutput: amount,
        allocation: lock?.plan ?? null, allocationStake: lock?.plan.stake ?? null,
      });
    }
    const nonce = randomBytes(8).readBigUInt64LE();
    const receipt = depositReceipt(owner, nonce);
    const stage = PublicKey.findProgramAddressSync([Buffer.from('swap-stage'), receipt.toBuffer(), owner.toBuffer()], program)[0];
    const inputAta = getAssociatedTokenAddressSync(inputs[asset], owner);
    let liveWrappedSol = false;
    if (asset === 'SOL') {
      const { context, value } = await connection.getAccountInfoAndContext(inputAta, {
        commitment: 'finalized', minContextSlot: observed.slot,
      });
      check(context.slot >= observed.slot, 'simulation');
      if (!absent(value)) {
        const wrapped = unpackAccount(inputAta, value, TOKEN_PROGRAM_ID);
        check(wrapped.isInitialized && !wrapped.isFrozen && wrapped.isNative && wrapped.mint.equals(inputs.SOL)
          && wrapped.owner.equals(owner), 'unsupported');
        liveWrappedSol = true;
      }
    }
    const route = await buildFundingRoute({
      asset, amount, taker: owner.toBase58(), stagingAccount: stage.toBase58(), inputTokenAccount: inputAta.toBase58(),
      walletWbtcAccount: userAta(owner).toBase58(), minimumOutput, slippageBps,
    });
    check(route.taker === owner.toBase58() && route.stagingAccount === stage.toBase58()
      && route.inputMint === inputs[asset].toBase58() && route.outputMint === WBTC_MINT && route.inAmount === amount
      && route.slippageBps === slippageBps, 'simulation');
    const minimum = units(route.minimumOutput);
    const quote = units(route.outAmount);
    check(minimum <= quote && quote <= maximum && (minimumOutput === undefined || minimum >= units(minimumOutput)), 'simulation');
    const lock = allocate(owner, observed, allocation, minimum, true);
    const args = [u64le(nonce), u64le(minimum), u64le(BigInt(observed.slot) + 300n)];
    const accounts = [meta(owner, true, true), meta(config, true), meta(userKey(owner), true), meta(stage, true),
      meta(vault, true), meta(mint), meta(TOKEN_PROGRAM_ID), meta(SystemProgram.programId), meta(receipt, true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY)];
    let setup = route.setupInstructions.map(toInstruction);
    let cleanup = route.cleanupInstruction ? toInstruction(route.cleanupInstruction) : null;
    if (asset === 'SOL') {
      // Use non-idempotent creation before a CloseAccount. A concurrent wallet
      // transaction creating this ATA then causes this entire deposit to fail.
      const create = liveWrappedSol ? createAssociatedTokenAccountIdempotentInstruction : createAssociatedTokenAccountInstruction;
      setup = [create(owner, inputAta, owner, inputs.SOL), ...setup.filter((instruction) =>
        !instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)
        || !instruction.keys[1]?.pubkey.equals(inputAta))];
      if (liveWrappedSol) cleanup = null;
    }
    if (!observed.wallet && route.setupInstructions.some((setup) =>
      setup.accounts.some((account) => account.pubkey === userAta(owner).toBase58() && account.isWritable))) rents.push(AccountLayout.span);
    // Stage and wrapped SOL rent must be available up front even though both accounts close in this transaction.
    rents.push(RECEIPT_BYTES, AccountLayout.span);
    if (asset === 'SOL') rents.push(AccountLayout.span);
    return compose({
      owner, observed, instructions: [ix(7, accounts, ...args), ...setup,
        toInstruction(route.swapInstruction), ...(cleanup ? [cleanup] : []),
        ix(8, accounts, ...args), ...(lock ? [lock.instruction] : [])],
      mappings: route.addressesByLookupTableAddress, feePrice: route.priorityFeeMicroLamports, rents,
      kind: 'deposit', asset, amount, outAmount: route.outAmount, minimumOutput: route.minimumOutput,
      nonce: nonce.toString(), receipt: receipt.toBase58(), allocation: lock?.plan ?? null, allocationStake: lock?.plan.stake ?? null,
    });
  }

  async function buildWithdrawal({ owner: ownerAddress, amount } = {}) {
    const owner = key(ownerAddress);
    const withdrawn = units(amount);
    const observed = await observe(owner);
    check(observed.user && BigInt(observed.user.free) >= withdrawn && !observed.wallet?.isFrozen, 'funds');
    const ata = createAssociatedTokenAccountIdempotentInstruction(owner, userAta(owner), owner, mint);
    return compose({
      owner, observed, instructions: [ata, move(2, owner, withdrawn)], rents: observed.wallet ? [] : [AccountLayout.span],
      kind: 'withdrawal', asset: 'WBTC', amount,
    });
  }

  async function buildAllocation({ owner: ownerAddress, allocation } = {}) {
    const owner = key(ownerAddress);
    const observed = await observe(owner);
    check(!observed.paused && observed.settlementReady, 'paused');
    check(observed.user && allocation, 'invalid');
    const lock = allocate(owner, observed, allocation, BigInt(observed.user.free), false);
    return compose({
      owner, observed, instructions: [lock.instruction], kind: 'allocation', allocation: lock.plan,
      amount: lock.plan.stake, allocationStake: lock.plan.stake,
    });
  }

  async function buildSessionClose({ owner: ownerAddress, epoch, amount }, refund) {
    const owner = key(ownerAddress);
    const number = units(epoch);
    const observed = await observe(owner);
    check(refund || observed.settlementReady, 'unavailable');
    const user = observed.user;
    check(user && BigInt(user.stake) > 0n && BigInt(user.epoch) === number, 'funds');
    const expiry = BigInt(user.expiry);
    check(refund ? BigInt(observed.slot) > expiry : BigInt(observed.slot) <= expiry, 'invalid');
    const result = refund ? BigInt(user.stake) : units(amount, { zero: true });
    check(result <= BigInt(user.stake) + BigInt(user.reserve), 'invalid');
    const payer = refund ? owner : settlement;
    const instruction = refund
      ? session(6, owner, payer, u64le(number))
      : session(5, owner, payer, u64le(number), u64le(result));
    return compose({
      owner, payer, observed, instructions: [instruction], kind: refund ? 'refund' : 'settlement',
      amount: result.toString(), epoch,
    });
  }

  function inspectSigned({ transaction, plan }) {
    const tx = txFromBase64(transaction);
    const payer = tx.message.staticAccountKeys[0];
    const serialized = tx.message.serialize();
    check(payer?.equals(key(plan?.feePayer, 'signed')) && tx.message.recentBlockhash === plan.blockhash
      && hash(serialized) === plan.messageHash, 'signed');
    return { signature: verifyWireSignature(tx) };
  }

  async function sendSigned(transaction) {
    const tx = txFromBase64(transaction);
    const expected = verifyWireSignature(tx);
    await assertChain();
    const signature = await connection.sendRawTransaction(Buffer.from(transaction, 'base64'), {
      skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0,
    });
    check(signature === expected);
    return signature;
  }

  function verifyVaultMovement(result, owner, plan, received) {
    const meta = result.meta;
    const keys = result.transaction.message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
    const accounts = keys.keySegments().flat();
    const amountFor = (list, index, authority, allowMissing) => {
      const entries = list.filter((row) => row.accountIndex === index);
      if (!entries.length && allowMissing) return 0n;
      const [entry] = entries;
      check(entries.length === 1 && entry.mint === WBTC_MINT && entry.owner === authority.toBase58()
        && entry.uiTokenAmount.decimals === 8 && typeof entry.uiTokenAmount.amount === 'string');
      return units(entry.uiTokenAmount.amount, { zero: true });
    };
    const delta = (address, authority, allowPreMissing = false) => {
      const index = accounts.findIndex((entry) => entry.equals(address));
      check(index >= 0 && Array.isArray(meta.preTokenBalances) && Array.isArray(meta.postTokenBalances));
      return amountFor(meta.postTokenBalances, index, authority, false)
        - amountFor(meta.preTokenBalances, index, authority, allowPreMissing);
    };
    check(delta(vault, config) === (plan.kind === 'withdrawal' ? -received : received));
    if (plan.kind === 'withdrawal' || plan.asset === 'WBTC') {
      check(delta(userAta(owner), owner, plan.kind === 'withdrawal') === (plan.kind === 'withdrawal' ? received : -received));
    }
  }

  async function verifyTransaction({ signature, plan }) {
    check(typeof signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)
      && typeof plan?.messageHash === 'string' && /^[a-f0-9]{64}$/.test(plan.messageHash)
      && Number.isSafeInteger(plan.lastValidBlockHeight), 'invalid');
    const owner = key(plan.owner);
    await assertChain();
    const transactionConfig = { commitment: 'finalized', maxSupportedTransactionVersion: 0 };
    const { value: [status] } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    let result;
    if (status?.confirmationStatus !== 'finalized') {
      if (status) return { status: 'pending', signature };
      const height = await connection.getBlockHeight('finalized');
      check(Number.isSafeInteger(height));
      if (height <= plan.lastValidBlockHeight) return { status: 'pending', signature };
      result = await connection.getTransaction(signature, transactionConfig);
      if (!result) {
        const { value: [lastStatus] } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
        return { status: lastStatus ? 'pending' : 'expired', signature };
      }
    } else {
      result = await connection.getTransaction(signature, transactionConfig);
    }
    // A lagging RPC node can know the status before its transaction history is available.
    if (!result) return { status: 'pending', signature };
    const message = result.transaction.message;
    check(Number.isSafeInteger(result.slot) && (!status || result.slot === status.slot)
      && message.version === 0 && result.transaction.signatures[0] === signature
      && message.recentBlockhash === plan.blockhash && message.staticAccountKeys[0]?.equals(key(plan.feePayer))
      && hash(message.serialize()) === plan.messageHash && result.meta, 'signed');
    if (result.meta.err !== null) return { status: 'failed', signature, slot: result.slot };
    const addresses = [userKey(owner), ...(plan.nonce ? [depositReceipt(owner, units(plan.nonce, { zero: true }))] : [])];
    const { context, value } = await connection.getMultipleAccountsInfoAndContext(addresses, {
      commitment: 'finalized', minContextSlot: result.slot,
    });
    const user = readState(value[0], owner, context.slot);
    check(context.slot >= result.slot && user);
    let received = units(plan.amount, { zero: plan.kind === 'settlement' });
    if (plan.nonce) {
      const account = value[1];
      check(addresses[1].toBase58() === plan.receipt && account?.owner.equals(program) && !account.executable
        && account.data.length === RECEIPT_BYTES && account.data[0] === 1 && pubkeyAt(account.data, 1).equals(owner));
      received = Buffer.from(account.data).readBigUInt64LE(33);
      check(received >= units(plan.minimumOutput) && received <= MAX_DEPOSIT);
    }
    if (plan.kind === 'deposit' || plan.kind === 'withdrawal') verifyVaultMovement(result, owner, plan, received);
    if (plan.allocation && user.epoch === plan.allocation.epoch && user.stake !== '0') {
      check(user.stake === plan.allocation.stake && user.reserve === plan.allocation.reserve
        && user.expiry === plan.allocation.expiry && user.digest === plan.allocation.digest);
    }
    if (plan.allocation) check(BigInt(user.epoch) >= BigInt(plan.allocation.epoch));
    if (plan.kind === 'settlement' || plan.kind === 'refund') {
      check(BigInt(user.epoch) > BigInt(plan.epoch) || (user.epoch === plan.epoch && user.stake === '0'));
    }
    return { status: 'finalized', signature, slot: result.slot, amount: received.toString(), user };
  }

  return {
    address: vault.toBase58(), config: config.toBase58(), buildDeposit, buildWithdrawal, buildAllocation,
    buildRefund: (input) => buildSessionClose(input, true), buildSettlement: (input) => buildSessionClose(input, false),
    readUser: async (owner) => (await observe(key(owner))).user,
    async readConfig() {
      const { slot, paused, settlementReady, house, accounted } = await observe();
      return { slot, paused, settlementReady, houseFree: house.toString(), accounted: accounted.toString() };
    },
    async settlementFeeReady() {
      const { slot, settlementReady } = await observe();
      if (!settlementReady) return false;
      const { context, value } = await connection.getBalanceAndContext(settlement, {
        commitment: 'finalized', minContextSlot: slot,
      });
      check(context.slot >= slot && Number.isSafeInteger(value) && value >= 0);
      return BigInt(value) >= SETTLEMENT_FEE_FLOOR;
    },
    async getSlot() {
      await assertChain();
      const slot = await connection.getSlot('finalized');
      check(Number.isSafeInteger(slot) && slot > 0);
      return slot;
    },
    inspectSigned, sendSigned, verifyTransaction,
  };
}
