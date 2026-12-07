import { getBase58Decoder, getTransactionDecoder } from '@solana/kit';
import { PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { fixtureKey } from './vault-client.mjs';

/** Run the compiled program in-process, without an RPC node or validator. */
export function openLiteSvm({ program, artifact, payer, lamports }) {
  const vm = new LiteSVM();
  const decodeTransaction = getTransactionDecoder();
  const decodeSignature = getBase58Decoder();
  vm.addProgramFromFile(fixtureKey(program).toBase58(), artifact);
  const funded = vm.airdrop(fixtureKey(payer.publicKey ?? payer).toBase58(), BigInt(lamports));
  if (!funded || funded instanceof FailedTransactionMetadata) throw new Error('Could not fund the offline fixture fee payer.');

  const slot = () => Number(vm.getClock().slot);
  const connection = {
    async getAccountInfo(key) {
      const account = vm.getAccount(fixtureKey(key).toBase58());
      return account.exists ? {
        owner: new PublicKey(account.programAddress),
        data: Buffer.from(account.data),
        executable: account.executable,
        lamports: Number(account.lamports),
      } : null;
    },
    async getSlot() { return slot(); },
    async getBalance(key) { return Number(vm.getBalance(fixtureKey(key).toBase58()) ?? 0n); },
    async getMinimumBalanceForRentExemption(size) { return Number(vm.minimumBalanceForRentExemption(BigInt(size))); },
  };

  async function send(instructions, feePayer, signers) {
    const message = new TransactionMessage({
      payerKey: fixtureKey(feePayer.publicKey ?? feePayer),
      recentBlockhash: vm.latestBlockhash(),
      instructions,
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    transaction.sign(signers);
    const result = vm.sendTransaction(decodeTransaction.decode(transaction.serialize()));
    // Each invocation composes a fresh transaction, as it would after fetching
    // a new blockhash. LiteSVM otherwise keeps an identical hash after failure.
    vm.expireBlockhash();
    if (result instanceof FailedTransactionMetadata) {
      const logs = result.meta().logs();
      const description = result.err().toString();
      throw Object.assign(new Error([description, ...logs].join('\n')), { logs });
    }
    return decodeSignature.decode(result.signature());
  }

  return {
    connection, send, slot,
    warpToSlot(next) { vm.warpToSlot(BigInt(next)); },
    setFixtureAccount(address, { owner, data, lamports, executable = false }) {
      vm.setAccount({
        address: fixtureKey(address).toBase58(),
        programAddress: fixtureKey(owner).toBase58(),
        data: Uint8Array.from(data),
        lamports: BigInt(lamports),
        executable,
        space: BigInt(data.length),
      });
    },
  };
}
