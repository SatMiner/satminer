import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NATIVE_MINT, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { u64le } from '../lib/round-math.mjs';
import { canaryReadiness, simulateCanaryFunding, verifyCanaryReceipts } from '../scripts/mainnet-canary.mjs';

const publicKey = () => Keypair.generate().publicKey;
const jupiter = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
const usdcMint = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

test('private canary prerequisites are reported even while on-chain funding is paused', () => {
  const status = { deployed: true, initialized: true, paused: true, houseFreeWbtcAtoms: '1000000', requiredHouseFreeWbtcAtoms: '1000000',
    wallets: { settlementLamports: 200_000 }, requiredSettlementLamports: 200_000 };
  const paused = canaryReadiness(status, true);
  assert.equal(paused.readyForPrivateCanary, true);
  assert.equal(paused.readyToSimulate, false);
  const funded = canaryReadiness({ ...status, paused: false }, true);
  assert.equal(funded.readyToSimulate, true);
  const missingReserve = canaryReadiness({ ...status, houseFreeWbtcAtoms: '999999' }, false);
  assert.equal(missingReserve.readyForPrivateCanary, false);
  assert.equal(missingReserve.blockers.length, 3);
});

test('canary simulation uses the live controller and emits both single-approval summaries without signing or broadcast', async () => {
  const canaries = ['SOL', 'USDC'].map((asset) => ({ asset, owner: publicKey().toBase58(), amount: '1000000' }));
  let verified = 0;
  const composed = [];
  const result = await simulateCanaryFunding({ canaries, excluded: new Set(), verifyDeployment() { verified++; }, vault: {
    readConfig: () => ({ slot: 500, paused: false, settlementReady: true, houseFree: '1000000' }),
    readUser: () => null,
    buildDeposit(input) {
      composed.push(input);
      const message = new TransactionMessage({ payerKey: new PublicKey(input.owner), recentBlockhash: publicKey().toBase58(),
        instructions: [] }).compileToV0Message();
      return { transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'), outAmount: '510', minimumOutput: '500',
        feeLamports: '5000', rentLamports: '123', plan: { allocationStake: '500', lastValidBlockHeight: 100 } };
    },
    sendSigned: () => assert.fail('Simulation cannot send a transaction.'),
  } });
  assert.equal(verified, 1);
  assert.deepEqual(composed.map(({ asset }) => asset), ['SOL', 'USDC']);
  assert.ok(composed.every(({ allocation }) => /^[a-f0-9]{64}$/.test(allocation.digest)));
  assert.equal(result.mode, 'unsigned-composer-simulation');
  assert.ok(result.funding.every(({ walletApprovals, allocatedWbtcAtoms }) => walletApprovals === 1 && allocatedWbtcAtoms === '500'));
  assert.ok(result.funding.every((row) => !Object.hasOwn(row, 'transaction')));
});

function evidenceFixture() {
  const program = publicKey();
  const config = publicKey();
  const settlement = publicKey();
  const status = { program: program.toBase58(), config: config.toBase58(), settlement: settlement.toBase58() };
  const transactions = new Map();
  const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const instruction = (programId, keys, data) => new TransactionInstruction({ programId, keys, data: Buffer.from(data) });
  const log = (feePayer, slot, instructions) => {
    const message = new TransactionMessage({ payerKey: feePayer, recentBlockhash: publicKey().toBase58(), instructions }).compileToV0Message();
    const signature = publicKey().toBase58() + publicKey().toBase58();
    transactions.set(signature, { transaction: { message, signatures: [signature] }, meta: { err: null }, slot });
    return signature;
  };
  const flows = ['SOL', 'USDC'].map((asset) => {
    const owner = publicKey();
    const inputMint = asset === 'SOL' ? NATIVE_MINT : usdcMint;
    const inputAta = getAssociatedTokenAddressSync(inputMint, owner);
    const user = publicKey();
    const stage = publicKey();
    const receipt = publicKey();
    const moveAccounts = [meta(owner, true, true), meta(config, true), meta(user, true)];
    const stageAccounts = [...moveAccounts, meta(stage, true), ...Array.from({ length: 4 }, () => meta(publicKey())), meta(receipt, true)];
    const data = [...u64le(42n), ...u64le(500n), ...u64le(700n)];
    const swap = instruction(jupiter, [meta(inputMint), meta(inputAta, true), meta(stage, true)],
      [...Buffer.from('bb64facc31c4af14', 'hex'), ...u64le(100_000n)]);
    const depositSignature = log(owner, 200, [instruction(program, stageAccounts, [7, ...data]),
      ...(asset === 'SOL' ? [SystemProgram.transfer({ fromPubkey: owner, toPubkey: inputAta, lamports: 100_000 })] : []), swap,
      instruction(program, stageAccounts, [8, ...data]),
      instruction(program, moveAccounts, [4, ...u64le(500n), ...u64le(5_000n), ...u64le(1_200n), ...Buffer.alloc(32, 8)])]);
    const settlementSignature = log(settlement, 225, [instruction(program, [meta(settlement, false, true), ...moveAccounts.slice(1)],
      [5, ...u64le(1n), ...u64le(505n)])]);
    const withdrawalSignature = log(owner, 240, [instruction(program, moveAccounts, [2, ...u64le(515n)])]);
    return { asset, owner: owner.toBase58(), inputAtoms: '100000', depositSignature, settlementSignature, withdrawalSignature,
      commit: { action: 'commit', requestId: 'commit-1', roundId: '1', acceptedAt: 1_000, balanceAfter: '400', elapsedMs: 35 },
      extracts: [{ action: 'extract', requestId: 'extract-1', position: 'A', roundId: '1', acceptedAt: 4_300,
        paid: '105', balanceAfter: '505', elapsedMs: 22 }],
      close: { action: 'close', requestId: 'close-1', acceptedAt: 4_800, balanceAfter: '505', elapsedMs: 25 } };
  });
  const checkedPlans = [];
  return { status, canaries: flows.map(({ asset, owner }) => ({ asset, owner })), evidence: { schema: 1, program: status.program, flows },
    connection: { getTransaction: async (signature, options) => {
      assert.deepEqual(options, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
      return transactions.get(signature);
    } },
    vault: { verifyTransaction: async ({ plan }) => {
      checkedPlans.push(plan);
      return { status: 'finalized', amount: plan.kind === 'deposit' ? '510' : plan.amount,
        user: { free: '0', stake: '0', epoch: '1' } };
    } }, checkedPlans };
}

test('canary evidence binds both one-approval fundings, Commit and Extract, checkpoint and full withdrawal', async () => {
  const input = evidenceFixture();
  const report = await verifyCanaryReceipts(input);
  assert.deepEqual(report.flows.map(({ withdrawnWbtcAtoms }) => withdrawnWbtcAtoms), ['515', '515']);
  assert.deepEqual(report.flows.map(({ observedActionMs }) => observedActionMs.extracts[0]), [22, 22]);
  assert.deepEqual(input.checkedPlans.map(({ kind }) => kind), ['deposit', 'settlement', 'withdrawal', 'deposit', 'settlement', 'withdrawal']);
  assert.equal(input.checkedPlans[0].nonce, '42');
});

test('canary evidence fails when its purported round credit or asset input disagrees with the evidence', async () => {
  const evidence = evidenceFixture();
  evidence.evidence.flows[1].extracts[0].paid = '104';
  await assert.rejects(verifyCanaryReceipts(evidence), /did not credit/);
  evidence.evidence.flows[1].extracts[0].paid = '105';
  evidence.evidence.flows[1].inputAtoms = '999';
  await assert.rejects(verifyCanaryReceipts(evidence), /input amount/);
});
