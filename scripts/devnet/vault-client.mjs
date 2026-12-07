import { createHash } from 'node:crypto';
import { PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { u64le } from '../../lib/round-math.mjs';
import { assertPublicKey, WBTC_MINT } from '../../lib/wbtc.mjs';

const EXCLUDED = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';

export function fixtureKey(value) {
  const address = assertPublicKey(value instanceof PublicKey ? value.toBase58() : value);
  if (createHash('sha256').update(address).digest('hex') === EXCLUDED) throw new Error('Unsupported fixture address.');
  return new PublicKey(address);
}

export function createVaultClient({ program, operator, mint }) {
  program = fixtureKey(program);
  operator = fixtureKey(operator);
  mint = fixtureKey(mint);
  if (mint.toBase58() === WBTC_MINT) throw new Error('Create a separate eight-decimal devnet test mint.');
  const config = PublicKey.findProgramAddressSync([Buffer.from('vault'), operator.toBuffer(), mint.toBuffer()], program)[0];
  const vault = getAssociatedTokenAddressSync(mint, config, true);
  const userState = (owner) => PublicKey.findProgramAddressSync([Buffer.from('user'), config.toBuffer(), fixtureKey(owner).toBuffer()], program)[0];
  const receiptAddress = (owner, nonce) => PublicKey.findProgramAddressSync([
    Buffer.from('receipt'), userState(owner).toBuffer(), u64le(nonce),
  ], program)[0];
  const userToken = (owner) => getAssociatedTokenAddressSync(mint, fixtureKey(owner));
  const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  const ro = (key) => meta(key);
  const rw = (key) => meta(key, false, true);
  const ix = (code, keys, ...data) => new TransactionInstruction({
    programId: program, keys, data: Buffer.concat([Buffer.from([code]), ...data.map((part) => Buffer.from(part))]),
  });
  const userMove = (code, owner, amount, account = userToken(owner)) => ix(code, [
    meta(fixtureKey(owner), true, code === 1), rw(config), rw(userState(owner)), rw(fixtureKey(account)),
    rw(vault), ro(mint), ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId),
  ], u64le(amount));
  const session = (code, owner, signer, ...data) => ix(code, [
    meta(fixtureKey(signer), true), rw(config), rw(userState(owner)),
  ], ...data);
  return {
    program, config, vault, userState, userToken,
    initialize: () => ix(0, [meta(operator, true, true), rw(config), ro(mint), ro(vault), ro(SystemProgram.programId)]),
    deposit: (owner, amount, account) => userMove(1, owner, amount, account),
    swapDeposit(owner, nonce, minimum, deadline) {
      owner = fixtureKey(owner);
      const user = userState(owner);
      const receipt = receiptAddress(owner, nonce);
      const stage = PublicKey.findProgramAddressSync([Buffer.from('swap-stage'), receipt.toBuffer(), owner.toBuffer()], program)[0];
      const accounts = [meta(owner, true, true), rw(config), rw(user), rw(stage), rw(vault), ro(mint),
        ro(TOKEN_PROGRAM_ID), ro(SystemProgram.programId), rw(receipt), ro(SYSVAR_INSTRUCTIONS_PUBKEY)];
      const data = [u64le(nonce), u64le(minimum), u64le(deadline)];
      return { stage, receipt, begin: ix(7, accounts, ...data), finish: ix(8, accounts, ...data) };
    },
    async readDeposit(connection, owner, nonce) {
      const account = await connection.getAccountInfo(receiptAddress(owner, nonce), 'finalized');
      const data = account?.data;
      if (!account?.owner.equals(program) || data.length !== 41 || data[0] !== 1
        || !new PublicKey(data.subarray(1, 33)).equals(owner)) throw new Error('Missing or invalid finalized deposit receipt.');
      return data.readBigUInt64LE(33);
    },
    withdraw: (owner, amount) => userMove(2, owner, amount),
    fund: (amount) => ix(3, [
      meta(operator, true), rw(config), rw(userToken(operator)), rw(vault), ro(mint), ro(TOKEN_PROGRAM_ID),
    ], u64le(amount)),
    allocate: (owner, stake, reserve, expiry, digest) => session(4, owner, owner, u64le(stake), u64le(reserve), u64le(expiry), digest),
    settle: (owner, epoch, result) => session(5, owner, operator, u64le(epoch), u64le(result)),
    refund: (owner, epoch) => session(6, owner, owner, u64le(epoch)),
    async readUser(connection, owner) {
      const result = await connection.getAccountInfo(userState(owner), 'finalized');
      const data = result?.data;
      if (!result?.owner.equals(program) || data.length !== 137 || data[0] !== 1
        || !new PublicKey(data.subarray(1, 33)).equals(config)
        || !new PublicKey(data.subarray(33, 65)).equals(owner)) throw new Error('Missing or invalid finalized vault user account.');
      return {
        free: data.readBigUInt64LE(65), stake: data.readBigUInt64LE(73), reserve: data.readBigUInt64LE(81),
        epoch: data.readBigUInt64LE(89), expiry: data.readBigUInt64LE(97), digest: data.subarray(105, 137).toString('hex'),
      };
    },
    async readConfig(connection) {
      const result = await connection.getAccountInfo(config, 'finalized');
      const data = result?.data;
      if (!result?.owner.equals(program) || data.length !== 113 || data[0] !== 1
        || !new PublicKey(data.subarray(1, 33)).equals(operator)
        || !new PublicKey(data.subarray(33, 65)).equals(mint)
        || !new PublicKey(data.subarray(65, 97)).equals(vault)) throw new Error('Missing or invalid finalized vault config.');
      return { houseFree: data.readBigUInt64LE(97), accounted: data.readBigUInt64LE(105) };
    },
  };
}
