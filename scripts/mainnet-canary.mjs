import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NATIVE_MINT, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Connection, PublicKey, SystemInstruction, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { assertU64 } from '../lib/amounts.mjs';
import { assertPublicKey } from '../lib/wbtc.mjs';
import { createFundingRouteBuilder } from '../server/funding-route.mjs';
import { createLiveMoney } from '../server/live-money.mjs';
import { createLiveVault } from '../server/live-vault.mjs';
import { planMainnetBootstrap } from './mainnet-bootstrap.mjs';

const assets = ['SOL', 'USDC'];
const inputMints = {
  SOL: NATIVE_MINT,
  USDC: new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
};
const jupiter = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const help = `Usage: node scripts/mainnet-canary.mjs [status|simulate|verify]
  --program PUBKEY --payer PUBKEY --admin PUBKEY --settlement PUBKEY
  [--upgrade-authority PUBKEY] [--exclusions /absolute/path]
  [--sol-owner CANARY_PUBKEY --usdc-owner CANARY_PUBKEY]
  [--sol-amount LAMPORTS --usdc-amount USDC_ATOMS] [--evidence /absolute/path]

Defaults to read-only status. Uses the same permanent exclusion registry as
bootstrap. Set SATMINER_LIVE_RPC for your HTTPS Solana endpoint and
SATMINER_JUPITER_API_KEY for the compose-and-simulate command.
Use two fresh, separately designated canary wallets that you control.
This tool accepts public keys and finalized receipts only. It never signs,
broadcasts, adjusts the vault, or changes the public release manifest.
See docs/mainnet-canary.md for the private staging procedure and receipt format.`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function atoms(value, label, allowZero = false) {
  check(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value), `${label} must use integer atoms.`);
  const amount = assertU64(BigInt(value));
  check(allowZero || amount > 0n, `${label} must be positive.`);
  return amount;
}

function memoryStore() {
  let state;
  return { load: () => state, persist: (value) => { state = value; } };
}

export function canaryReadiness(status, keyConfigured) {
  const blockers = [];
  if (!status.deployed) blockers.push('The pinned program is not deployed.');
  if (!status.initialized) blockers.push('The vault config is not initialized.');
  if (status.initialized && BigInt(status.houseFreeWbtcAtoms) < BigInt(status.requiredHouseFreeWbtcAtoms)) {
    blockers.push('The free house reserve is below the live service floor.');
  }
  if (status.wallets.settlementLamports < status.requiredSettlementLamports) blockers.push('The settlement signer fee balance is below the live service floor.');
  if (!keyConfigured) blockers.push('The Jupiter funding route API key is not configured.');
  const readyForPrivateCanary = blockers.length === 0;
  if (status.initialized && status.paused) blockers.push('Deposits are paused on chain.');
  return { readyForPrivateCanary, readyToSimulate: blockers.length === 0, blockers };
}

export async function simulateCanaryFunding({ vault, verifyDeployment, canaries, excluded }) {
  check(canaries.length === assets.length && new Set(canaries.map(({ asset }) => asset)).size === assets.length
    && canaries.every(({ asset }) => assets.includes(asset)), 'Prepare both SOL and USDC canaries.');
  const money = createLiveMoney({ vault, verifyDeployment, transfersStore: memoryStore(), roundsStore: memoryStore(),
    signSettlement() { throw new Error('The canary simulator does not sign.'); }, isExcluded: (address) => excluded.has(address) });
  await money.ready();
  check((await money.health()).acceptingDeposits, 'The existing live controller is not accepting funding.');
  const output = [];
  for (const { asset, owner, amount } of canaries) {
    const start = performance.now();
    const quoted = await money.prepare({ owner, kind: 'deposit', asset, amount, sessionDigest: hash(randomBytes(32)) });
    const bytes = Buffer.from(quoted.transaction, 'base64');
    const transaction = VersionedTransaction.deserialize(bytes);
    check(bytes.length <= 1_232 && transaction.version === 0 && transaction.signatures.length === 1
      && transaction.signatures[0].every((value) => value === 0)
      && transaction.message.staticAccountKeys[0].toBase58() === owner, 'Unexpected funding transaction signer or size.');
    const minimum = atoms(quoted.minimumOutput, 'Minimum WBTC');
    const expected = atoms(quoted.outAmount, 'Quoted WBTC');
    const allocated = atoms(quoted.allocationStake, 'Allocated WBTC');
    check(allocated <= minimum && minimum <= expected, 'Funding amounts do not reconcile.');
    output.push({ asset, owner, inputAtoms: amount, estimatedWbtcAtoms: expected.toString(), minimumWbtcAtoms: minimum.toString(),
      allocatedWbtcAtoms: allocated.toString(), unsignedBytes: bytes.length, walletApprovals: 1, feeLamports: quoted.feeLamports,
      rentLamports: quoted.rentLamports, elapsedMs: Math.round(performance.now() - start) });
  }
  return { mode: 'unsigned-composer-simulation', funding: output };
}

function roundEvidence(flow, stake) {
  const { commit, extracts, close } = flow;
  check(commit?.action === 'commit' && commit.roundId === '1' && close?.action === 'close'
    && Array.isArray(extracts) && extracts.length >= 1 && extracts.length <= 2, 'Expected a first round with a commit, extraction and session close.');
  const actions = [commit, ...extracts, close];
  const ids = new Set();
  let time = 0;
  for (const { requestId, acceptedAt, elapsedMs } of actions) {
    check(typeof requestId === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(requestId) && !ids.has(requestId)
      && Number.isSafeInteger(acceptedAt) && acceptedAt > 0 && acceptedAt >= time
      && Number.isFinite(elapsedMs) && elapsedMs >= 0, 'Invalid action ID, time or latency.');
    ids.add(requestId);
    time = acceptedAt;
  }
  let balance = atoms(commit.balanceAfter, 'Post-commit balance', true);
  check(balance < stake, 'Commit must debit the allocation.');
  const positions = new Set();
  for (const extract of extracts) {
    check(extract.action === 'extract' && extract.roundId === commit.roundId && ['A', 'B'].includes(extract.position)
      && !positions.has(extract.position), 'Extraction is not from an unused position in the committed round.');
    positions.add(extract.position);
    balance += atoms(extract.paid, 'Recorded extraction payout');
    check(balance === atoms(extract.balanceAfter, 'Post-extraction balance', true), 'Recorded extraction did not credit its stated payout.');
  }
  check(balance === atoms(close.balanceAfter, 'Closed balance'), 'Closed ledger balance does not match the action receipts.');
  return { balance, timingMs: { commit: commit.elapsedMs, extracts: extracts.map((item) => item.elapsedMs), close: close.elapsedMs } };
}

async function finalizedInstructionSet(connection, signature, feePayer) {
  check(typeof signature === 'string' && signaturePattern.test(signature), 'A valid finalized Solana signature is required.');
  const result = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  check(result?.meta?.err === null && result.transaction.signatures[0] === signature
    && result.transaction.message.version === 0, 'Canary transaction is missing, failed, or is not version 0.');
  const { message } = result.transaction;
  check(message.staticAccountKeys[0]?.equals(feePayer) && message.header.numRequiredSignatures === 1,
    'Unexpected canary fee payer or number of signers.');
  check(Number.isSafeInteger(result.slot) && result.slot > 0, 'Canary transaction is missing its finalized slot.');
  const { instructions } = TransactionMessage.decompile(message, { accountKeysFromLookups: result.meta.loadedAddresses });
  return { signature, instructions, slot: result.slot,
    // Finality was already observed above, so there is no expiry decision to make.
    plan: { feePayer: feePayer.toBase58(), blockhash: message.recentBlockhash, messageHash: hash(message.serialize()), lastValidBlockHeight: 1 } };
}

function exactIx(instructions, program, opcode, size) {
  const matches = instructions.filter((instruction) => instruction.programId.equals(program) && instruction.data[0] === opcode);
  check(matches.length === 1 && matches[0].data.length === size, `Unexpected vault instruction ${opcode} in finalized transaction.`);
  return matches[0];
}

async function verifyFlow({ connection, vault, status, flow }) {
  const owner = new PublicKey(flow.owner);
  const program = new PublicKey(status.program);
  const config = new PublicKey(status.config);
  const inputAta = getAssociatedTokenAddressSync(inputMints[flow.asset], owner);
  const input = atoms(flow.inputAtoms, 'Canary funding amount');
  const deposit = await finalizedInstructionSet(connection, flow.depositSignature, owner);
  const begin = exactIx(deposit.instructions, program, 7, 25);
  const finish = exactIx(deposit.instructions, program, 8, 25);
  const allocation = exactIx(deposit.instructions, program, 4, 57);
  const route = deposit.instructions.filter((instruction) => instruction.programId.equals(jupiter));
  const configured = (instruction) => instruction.keys[1]?.pubkey.equals(config);
  check(configured(begin) && configured(finish) && configured(allocation) && route.length === 1
    && begin.keys[0]?.pubkey.equals(owner) && finish.keys[0]?.pubkey.equals(owner) && allocation.keys[0]?.pubkey.equals(owner)
    && begin.data.subarray(1).equals(finish.data.subarray(1)) && begin.keys[3]?.pubkey.equals(finish.keys[3]?.pubkey)
    && route[0].keys.some(({ pubkey }) => pubkey.equals(inputMints[flow.asset]))
    && route[0].keys.some(({ pubkey, isWritable }) => isWritable && pubkey.equals(inputAta))
    && route[0].keys.some(({ pubkey, isWritable }) => isWritable && pubkey.equals(finish.keys[3].pubkey))
    && deposit.instructions.indexOf(begin) < deposit.instructions.indexOf(route[0])
    && deposit.instructions.indexOf(route[0]) < deposit.instructions.indexOf(finish)
    && deposit.instructions.indexOf(finish) < deposit.instructions.indexOf(allocation), 'Deposit does not contain an ordered swap and allocation for the expected asset.');
  const routeDiscriminator = route[0].data.subarray(0, 8).toString('hex');
  const amountOffset = routeDiscriminator === 'd19853937cfed8e9' ? 9 : 8;
  check(['bb64facc31c4af14', 'd19853937cfed8e9'].includes(routeDiscriminator)
    && route[0].data.length >= amountOffset + 8 && route[0].data.readBigUInt64LE(amountOffset) === input, 'Jupiter input amount does not match the canary evidence.');
  if (flow.asset === 'SOL') {
    const wrapped = deposit.instructions.filter((operation) => operation.programId.equals(SystemProgram.programId)
      && SystemInstruction.decodeInstructionType(operation) === 'Transfer').map((operation) => SystemInstruction.decodeTransfer(operation));
    check(wrapped.some(({ fromPubkey, toPubkey, lamports }) => fromPubkey.equals(owner) && toPubkey.equals(inputAta)
      && BigInt(lamports) === input), 'Missing the canary SOL wrap amount.');
  }
  const stake = allocation.data.readBigUInt64LE(1);
  const reserve = allocation.data.readBigUInt64LE(9);
  const ledger = roundEvidence(flow, stake);
  check(ledger.balance <= stake + reserve, 'Canary payout exceeds the reserved funds.');
  const depositRecord = await vault.verifyTransaction({ signature: deposit.signature, plan: {
    ...deposit.plan, kind: 'deposit', asset: flow.asset, owner: flow.owner, amount: flow.inputAtoms,
    nonce: finish.data.readBigUInt64LE(1).toString(), minimumOutput: finish.data.readBigUInt64LE(9).toString(),
    receipt: finish.keys[8].pubkey.toBase58(), allocation: { epoch: '1', stake: stake.toString(), reserve: reserve.toString(),
      expiry: allocation.data.readBigUInt64LE(17).toString(), digest: allocation.data.subarray(25).toString('hex') },
  } });
  check(depositRecord.status === 'finalized' && BigInt(depositRecord.amount) >= stake, 'On-chain deposit amount could not be verified.');

  const settlement = await finalizedInstructionSet(connection, flow.settlementSignature, new PublicKey(status.settlement));
  const checkpoint = exactIx(settlement.instructions, program, 5, 17);
  check(configured(checkpoint) && checkpoint.keys[2]?.pubkey.equals(allocation.keys[2]?.pubkey)
    && checkpoint.data.readBigUInt64LE(1) === 1n && checkpoint.data.readBigUInt64LE(9) === ledger.balance,
  'Finalized checkpoint does not match the closed canary balance.');
  const settlementRecord = await vault.verifyTransaction({ signature: settlement.signature, plan: {
    ...settlement.plan, kind: 'settlement', owner: flow.owner, epoch: '1', amount: ledger.balance.toString(),
  } });
  check(settlementRecord.status === 'finalized' && settlement.slot > deposit.slot
    && BigInt(settlementRecord.amount) === ledger.balance, 'Canary settlement did not finalize after its deposit.');

  const withdrawal = await finalizedInstructionSet(connection, flow.withdrawalSignature, owner);
  const exit = exactIx(withdrawal.instructions, program, 2, 9);
  const total = atoms(depositRecord.amount, 'Credited WBTC') - stake + ledger.balance;
  check(configured(exit) && exit.keys[0]?.pubkey.equals(owner) && exit.keys[2]?.pubkey.equals(allocation.keys[2]?.pubkey)
    && exit.data.readBigUInt64LE(1) === total, 'Withdrawal does not return the full canary balance.');
  const withdrawalRecord = await vault.verifyTransaction({ signature: withdrawal.signature, plan: {
    ...withdrawal.plan, kind: 'withdrawal', owner: flow.owner, amount: total.toString(),
  } });
  check(withdrawalRecord.status === 'finalized' && withdrawal.slot > settlement.slot
    && BigInt(withdrawalRecord.amount) === total
    && withdrawalRecord.user.free === '0' && withdrawalRecord.user.stake === '0' && withdrawalRecord.user.epoch === '1',
  'Canary withdrawal did not finalize after settlement or left an open balance.');
  return { asset: flow.asset, owner: flow.owner, inputAtoms: flow.inputAtoms, creditedWbtcAtoms: depositRecord.amount,
    settlementWbtcAtoms: settlementRecord.amount, withdrawnWbtcAtoms: withdrawalRecord.amount, observedActionMs: ledger.timingMs,
    signatures: { deposit: deposit.signature, settlement: settlement.signature, withdrawal: withdrawal.signature } };
}

export async function verifyCanaryReceipts({ connection, vault, status, canaries, evidence }) {
  check(evidence?.schema === 1 && evidence.program === status.program && Array.isArray(evidence.flows) && evidence.flows.length === 2,
    'Canary evidence must name this program and contain both asset flows.');
  const matched = canaries.map(({ asset, owner }) => {
    const flows = evidence.flows.filter((flow) => flow?.asset === asset && flow.owner === owner);
    check(flows.length === 1, 'Canary evidence must match each designated wallet and funding asset.');
    return flows[0];
  });
  check(canaries.length === 2 && new Set(matched.map(({ owner }) => owner)).size === 2
    && assets.every((asset) => matched.some((flow) => flow.asset === asset)), 'Verify both SOL and USDC canaries using distinct wallets.');
  check(new Set(matched.flatMap((flow) => [flow.depositSignature, flow.settlementSignature, flow.withdrawalSignature])).size === 6,
    'Canary evidence requires six distinct transaction signatures.');
  const flows = [];
  for (const flow of matched) flows.push(await verifyFlow({ connection, vault, status, flow }));
  return { mode: 'finalized-chain-and-recorded-round-receipts', flows };
}

async function main() {
  const names = ['program', 'payer', 'admin', 'settlement', 'upgrade-authority', 'exclusions', 'sol-owner', 'usdc-owner', 'sol-amount', 'usdc-amount', 'evidence'];
  const options = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...options, help: { type: 'boolean' } } });
  if (values.help || process.argv.length === 2) { console.log(help); return; }
  const [command = 'status'] = positionals;
  check(positionals.length <= 1 && ['status', 'simulate', 'verify'].includes(command), 'Unknown canary command. Use --help.');
  const registry = values.exclusions ?? process.env.SATMINER_EXCLUSIONS_FILE;
  check(registry && isAbsolute(registry), 'An absolute permanent wallet exclusion registry path is required.');
  const { wallets } = JSON.parse(await readFile(registry, 'utf8'));
  check(Array.isArray(wallets), 'Invalid wallet exclusion registry.');
  const excluded = new Set(wallets.map(({ address }) => assertPublicKey(address)));
  const upgradeAuthority = values['upgrade-authority'] ?? values.admin;
  const canaries = command === 'status' ? [] : assets.map((asset) => {
    const owner = assertPublicKey(values[`${asset.toLowerCase()}-owner`], `${asset} canary wallet`);
    check(!excluded.has(owner) && hash(owner) !== protectedDigest
      && ![values.program, values.admin, values.payer, values.settlement, upgradeAuthority].includes(owner)
      && PublicKey.isOnCurve(new PublicKey(owner).toBytes()), 'Use a separately designated, eligible canary signer.');
    const amount = command === 'simulate' ? atoms(values[`${asset.toLowerCase()}-amount`], `${asset} canary amount`).toString() : undefined;
    return { asset, owner, amount };
  });
  check(new Set(canaries.map(({ owner }) => owner)).size === canaries.length, 'Use a distinct wallet for each funding asset.');
  const rpc = new URL(process.env.SATMINER_LIVE_RPC ?? 'https://api.mainnet-beta.solana.com');
  check(rpc.protocol === 'https:' && !rpc.username && !rpc.password, 'An HTTPS Solana RPC is required.');
  const connection = new Connection(rpc.href, { commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (url, request) => fetch(url, { ...request, signal: AbortSignal.timeout(6_000) }) });
  const verifyDeployment = () => planMainnetBootstrap({ connection, program: values.program, payer: values.payer,
    admin: values.admin, settlement: values.settlement, upgradeAuthority, excluded });
  const status = await verifyDeployment();
  const apiKey = process.env.SATMINER_JUPITER_API_KEY;
  const readiness = canaryReadiness(status, /^[A-Za-z0-9_-]{1,200}$/.test(apiKey ?? ''));
  if (command === 'status') { console.log(JSON.stringify({ status, readiness }, null, 2)); return; }
  check(status.deployed && status.initialized, 'Verify the deployed vault and finalized initialization first.');
  if (command === 'simulate') check(readiness.readyToSimulate, readiness.blockers.join(' '));
  const buildFundingRoute = command === 'simulate' ? createFundingRouteBuilder({ apiKey }) : undefined;
  const vault = createLiveVault({ connection, program: status.program, operator: status.admin, settlementAuthority: status.settlement, buildFundingRoute });
  let result;
  if (command === 'simulate') {
    result = await simulateCanaryFunding({ vault, verifyDeployment, canaries, excluded });
  } else {
    check(values.evidence && isAbsolute(values.evidence), 'An absolute canary evidence path is required.');
    const evidence = await readFile(values.evidence, 'utf8');
    check(Buffer.byteLength(evidence) <= 32_768, 'Canary evidence is too large.');
    result = await verifyCanaryReceipts({ connection, vault, status, canaries, evidence: JSON.parse(evidence) });
  }
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    console.error(String(error.message).replaceAll(/https?:\/\/\S+/g, '[RPC URL]'));
    process.exitCode = 1;
  }
}
