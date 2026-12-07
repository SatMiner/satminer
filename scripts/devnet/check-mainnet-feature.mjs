import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as web3 from '@solana/web3.js';
import * as token from '@solana/spl-token';
import { WBTC_MINT } from '../../lib/wbtc.mjs';
import { u64le } from '../../lib/round-math.mjs';
import { openLiteSvm } from './litesvm-adapter.mjs';

const [artifact] = process.argv.slice(2);
if (!artifact || process.argv.length !== 3) throw new Error('Pass the locally built mainnet-feature vault ELF.');

const admin = web3.Keypair.generate();
const owner = web3.Keypair.generate();
const originalSettlement = web3.Keypair.generate();
const replacementSettlement = web3.Keypair.generate();
const program = web3.Keypair.generate().publicKey;
const mint = new web3.PublicKey(WBTC_MINT);
const loader = new web3.PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const programData = web3.PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const config = web3.PublicKey.findProgramAddressSync([Buffer.from('vault-mainnet'), mint.toBuffer()], program)[0];
const user = web3.PublicKey.findProgramAddressSync([Buffer.from('user'), config.toBuffer(), owner.publicKey.toBuffer()], program)[0];
const ata = (authority, offCurve = false) => token.getAssociatedTokenAddressSync(mint, authority, offCurve);
const vault = ata(config, true);
const { connection, send, slot, warpToSlot, setFixtureAccount } = openLiteSvm({
  program, artifact, payer: admin, lamports: 1_000_000_000n,
});

const programDataAccount = await connection.getAccountInfo(programData);
assert.ok(programDataAccount?.owner.equals(loader), 'LiteSVM must create the Loader v3 ProgramData account');
const metadata = Buffer.from(programDataAccount.data);
assert.equal(metadata.readUInt32LE(0), 3);
metadata[12] = 1;
admin.publicKey.toBuffer().copy(metadata, 13);
setFixtureAccount(programData, { owner: loader, lamports: programDataAccount.lamports, data: metadata });
// This synthetic mint exists only in the offline VM. No mainnet state or RPCs
// are involved. Its ABI matches the finalized legacy SPL mint observed on-chain.
const mintData = Buffer.alloc(token.MINT_SIZE);
mintData.writeUInt32LE(1);
admin.publicKey.toBuffer().copy(mintData, 4);
mintData[44] = 8;
mintData[45] = 1;
setFixtureAccount(mint, { owner: token.TOKEN_PROGRAM_ID,
  lamports: await connection.getMinimumBalanceForRentExemption(token.MINT_SIZE), data: mintData });

const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const ix = (opcode, keys, ...data) => new web3.TransactionInstruction({
  programId: program, keys, data: Buffer.concat([Buffer.from([opcode]), ...data.map((part) => Buffer.from(part))]),
});
const submit = (instructions, ...signers) => send(instructions, admin, [admin, ...signers]);
const initialize = (signer = admin.publicKey) => ix(0, [meta(signer, true, true), meta(config, false, true),
  meta(mint), meta(vault), meta(web3.SystemProgram.programId), meta(programData), meta(originalSettlement.publicKey, true)]);
const governance = (...extra) => [meta(admin.publicKey, true), meta(config, false, true), ...extra];
const pause = (paused) => ix(9, governance(), [Number(paused)]);
const rotate = ix(10, governance(meta(replacementSettlement.publicKey, true)));
const vaultTransfer = (opcode, principal, amount) => ix(opcode, [
  meta(principal, true), meta(config, false, true), meta(ata(principal), false, true), meta(vault, false, true),
  meta(mint), meta(token.TOKEN_PROGRAM_ID),
], u64le(amount));
const userTransfer = (opcode, amount) => ix(opcode, [
  meta(owner.publicKey, true, opcode === 1), meta(config, false, true), meta(user, false, true),
  meta(ata(owner.publicKey), false, true), meta(vault, false, true), meta(mint), meta(token.TOKEN_PROGRAM_ID),
  meta(web3.SystemProgram.programId),
], u64le(amount));
const session = (opcode, signer, ...data) => ix(opcode, [
  meta(signer, true), meta(config, false, true), meta(user, false, true),
], ...data);
const bytes = async (address) => (await connection.getAccountInfo(address)).data;
const userState = async () => {
  const data = await bytes(user);
  return { free: data.readBigUInt64LE(65), stake: data.readBigUInt64LE(73),
    reserve: data.readBigUInt64LE(81), epoch: data.readBigUInt64LE(89) };
};
const configState = async () => {
  const data = await bytes(config);
  assert.equal(data.length, 146);
  assert.equal(data[0], 2);
  return { house: data.readBigUInt64LE(97), accounted: data.readBigUInt64LE(105),
    settlement: new web3.PublicKey(data.subarray(113, 145)).toBase58(), paused: data[145] === 1 };
};
const amountAt = async (address) => (await token.getAccount(connection, address)).amount;
const expectCustom = (code) => (error) => error.message.includes(`custom program error: 0x${code.toString(16)}`)
  || error.message.includes(`"Custom":${code}`);

await submit([
  web3.SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: owner.publicKey, lamports: 20_000_000 }),
  web3.SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: originalSettlement.publicKey, lamports: 1_000_000 }),
  web3.SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: replacementSettlement.publicKey, lamports: 1_000_000 }),
  ...[[admin.publicKey, false], [owner.publicKey, false], [config, true]].map(([authority, offCurve]) =>
    token.createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(authority, offCurve), authority, mint)),
  token.createMintToCheckedInstruction(mint, ata(admin.publicKey), admin.publicKey, 2_000_000n, 8),
  token.createMintToCheckedInstruction(mint, ata(owner.publicKey), admin.publicKey, 250_000n, 8),
]);
await assert.rejects(submit([initialize(owner.publicKey)], owner, originalSettlement), /incorrect authority/i);
await submit([initialize()], originalSettlement);
assert.deepEqual(await configState(), {
  house: 0n, accounted: 0n, settlement: originalSettlement.publicKey.toBase58(), paused: true,
});
await assert.rejects(submit([userTransfer(1, 1n)], owner), expectCustom(11));
await submit([vaultTransfer(3, admin.publicKey, 1_000_000n), pause(false)]);
await assert.rejects(submit([userTransfer(1, 200_001n)], owner), expectCustom(13));
await submit([userTransfer(1, 100_000n)], owner);

const nonce = 51n;
const receipt = web3.PublicKey.findProgramAddressSync([Buffer.from('receipt'), user.toBuffer(), u64le(nonce)], program)[0];
const stage = web3.PublicKey.findProgramAddressSync([Buffer.from('swap-stage'), receipt.toBuffer(), owner.publicKey.toBuffer()], program)[0];
const stageKeys = [meta(owner.publicKey, true, true), meta(config, false, true), meta(user, false, true),
  meta(stage, false, true), meta(vault, false, true), meta(mint), meta(token.TOKEN_PROGRAM_ID),
  meta(web3.SystemProgram.programId), meta(receipt, false, true), meta(web3.SYSVAR_INSTRUCTIONS_PUBKEY)];
const stageArgs = [u64le(nonce), u64le(49_000n), u64le(BigInt(slot()) + 250n)];
await submit([
  ix(7, stageKeys, ...stageArgs),
  token.createTransferCheckedInstruction(ata(admin.publicKey), mint, stage, admin.publicKey, 50_000n, 8),
  ix(8, stageKeys, ...stageArgs),
], owner);
assert.equal((await bytes(receipt)).readBigUInt64LE(33), 50_000n);
assert.equal(await connection.getAccountInfo(stage), null);
assert.equal((await userState()).free, 150_000n);
await assert.rejects(submit([userTransfer(1, 50_001n)], owner), expectCustom(13));

const digest = createHash('sha256').update('offline-fixture').digest();
const expiry = BigInt(slot()) + 1_000n;
const allocate = (stake, reserve, until) => session(4, owner.publicKey, u64le(stake), u64le(reserve), u64le(until), digest);
await assert.rejects(submit([allocate(100_001n, 300_000n, expiry)], owner), expectCustom(12));
await assert.rejects(submit([allocate(1n, 21n, expiry)], owner), expectCustom(12));
await submit([allocate(100_000n, 300_000n, expiry)], owner);
await submit([pause(true), rotate], replacementSettlement);
assert.equal((await configState()).settlement, replacementSettlement.publicKey.toBase58());
await assert.rejects(submit([userTransfer(1, 1n)], owner), expectCustom(11));
await assert.rejects(submit([vaultTransfer(11, admin.publicKey, 700_001n)]), expectCustom(1));
await submit([vaultTransfer(11, admin.publicKey, 100_000n), userTransfer(2, 50_000n)], owner);
const checkpoint = (authority) => session(5, authority, u64le(1n), u64le(105_000n));
await assert.rejects(submit([checkpoint(originalSettlement.publicKey)], originalSettlement), /signature/i);
await submit([checkpoint(replacementSettlement.publicKey)], replacementSettlement);
assert.deepEqual(await userState(), {free: 105_000n, stake: 0n, reserve: 0n, epoch: 1n});

await assert.rejects(submit([allocate(100_000n, 300_000n, expiry)], owner), expectCustom(11));
await submit([pause(false), allocate(100_000n, 300_000n, expiry)], owner);
await submit([pause(true)]);
const refund = session(6, owner.publicKey, u64le(2n));
await assert.rejects(submit([refund], owner), expectCustom(5));
warpToSlot(expiry + 1n);
await submit([refund, userTransfer(2, 105_000n)], owner);
assert.deepEqual(await userState(), {free: 0n, stake: 0n, reserve: 0n, epoch: 2n});
const final = await configState();
assert.equal(final.paused, true);
assert.equal(final.house, 895_000n);
assert.equal(final.accounted, final.house);
assert.equal(await amountAt(vault), final.accounted);
console.log('Mainnet-feature SBF passed offline: loader-authorized init, default pause, direct and staged deposits, pilot bounds, settlement rotation, house-only withdrawal, paused owner exits, and expired refund.');
