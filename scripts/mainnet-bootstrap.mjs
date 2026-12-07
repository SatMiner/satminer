import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ACCOUNT_SIZE, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync, unpackAccount, unpackMint,
} from '@solana/spl-token';
import {
  Connection, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import { assertU64 } from '../lib/amounts.mjs';
import { u64le } from '../lib/round-math.mjs';
import { MAINNET_GENESIS_HASH, WBTC_MINT, assertPublicKey, assertWbtcMint } from '../lib/wbtc.mjs';
import { createDeploymentVerifier } from '../server/live-origin.mjs';

const network = 'mainnet-beta';
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const mint = new PublicKey(WBTC_MINT);
const configBytes = 146;
const houseFloor = 1_000_000n;
const settlementFeeFloor = 200_000;
const artifactBytes = 183_000;
const artifactSha256 = 'd9e9b725fbaea13a5a83f3c215c7eeba11c85d6c8ae96a6172af3d0b4224a35c';
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const commands = ['status', 'init', 'fund', 'unpause'];

const help = `Usage: node scripts/mainnet-bootstrap.mjs [status|init|fund|unpause]
  --program PUBKEY --payer PUBKEY --admin PUBKEY --settlement PUBKEY
  [--upgrade-authority PUBKEY] [--exclusions /absolute/path] [--amount WBTC_ATOMS]

Defaults to read-only status. Init, fund and unpause print unsigned instructions
and, for a regular admin key, an unsigned transaction with a recent blockhash.
No command signs or broadcasts. Keep signer files in the offline signing workflow.
Use --amount only for fund. One WBTC equals 100,000,000 atoms.
The upgrade authority defaults to the admin before a governance handoff.
Set SATMINER_EXCLUSIONS_FILE or pass --exclusions. SATMINER_LIVE_RPC overrides
the public mainnet HTTPS RPC. Use only explicitly designated SatMiner accounts.`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function signerAccount(info) {
  return info === null || (!info.executable && info.owner.equals(SystemProgram.programId) && info.data.length === 0);
}

function tokenAccount(address, info, authority) {
  const account = unpackAccount(address, info, TOKEN_PROGRAM_ID);
  check(account.isInitialized && !account.isFrozen && !account.isNative && account.mint.equals(mint)
    && account.owner.equals(authority), 'An associated WBTC account has unexpected mint or authority.');
  return account;
}

function bootstrapAmount(value) {
  check(typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value), 'Pass a positive integer WBTC amount in atoms.');
  return assertU64(BigInt(value));
}

/** Accepts public keys only and uses finalized read calls. No transaction is signed. */
export async function planMainnetBootstrap({ connection, command = 'status', program: programId,
  payer: payerId, admin: adminId, settlement: settlementId, upgradeAuthority = adminId, amount, excluded,
} = {}) {
  check(commands.includes(command) && (command === 'fund' || amount === undefined), 'Invalid bootstrap command or amount.');
  const funding = command === 'fund' ? bootstrapAmount(amount) : 0n;
  check(excluded instanceof Set, 'Load the permanent wallet exclusion registry before querying.');
  const publicKey = (address, label) => {
    const value = assertPublicKey(address, label);
    check(!excluded.has(value) && hash(value) !== protectedDigest, 'An excluded account cannot be used.');
    return new PublicKey(value);
  };
  const program = publicKey(programId, 'program');
  const payer = publicKey(payerId, 'payer');
  const admin = publicKey(adminId, 'admin');
  const settlement = publicKey(settlementId, 'settlement');
  const upgrade = publicKey(upgradeAuthority, 'upgrade authority');
  check(new Set([programId, payerId, adminId, settlementId]).size === 4
    && upgradeAuthority !== programId && upgradeAuthority !== payerId && upgradeAuthority !== settlementId,
  'Use distinct program, fee payer, vault admin and settlement identities.');
  check([payer, settlement].every((key) => PublicKey.isOnCurve(key.toBytes())), 'Fee payer and settlement must be transaction signers.');
  const multisigAdmin = !PublicKey.isOnCurve(admin.toBytes());
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const [config] = PublicKey.findProgramAddressSync([Buffer.from('vault-mainnet'), mint.toBuffer()], program);
  const vault = getAssociatedTokenAddressSync(mint, config, true);
  const adminAta = getAssociatedTokenAddressSync(mint, admin, true);
  check(await connection.getGenesisHash() === MAINNET_GENESIS_HASH, 'Expected Solana mainnet.');
  const { context, value } = await connection.getMultipleAccountsInfoAndContext([
    program, programData, mint, config, vault, payer, admin, settlement, adminAta,
  ], 'finalized');
  const [programInfo, programDataInfo, mintInfo, configInfo, vaultInfo, payerInfo, adminInfo, settlementInfo, adminAtaInfo] = value;
  check(Number.isSafeInteger(context?.slot) && context.slot > 0 && value.length === 9, 'Invalid finalized account observation.');
  const mintState = unpackMint(mint, mintInfo, TOKEN_PROGRAM_ID);
  assertWbtcMint({ address: WBTC_MINT, owner: mintInfo.owner.toBase58(), initialized: mintState.isInitialized, decimals: mintState.decimals });
  check(!mintState.freezeAuthority, 'Portal WBTC has an unexpected freeze authority.');
  check([payerInfo, adminInfo, settlementInfo].every(signerAccount), 'Expected ordinary system funding accounts.');

  const deployed = !signerAccount(programInfo) || !signerAccount(programDataInfo);
  if (deployed) await createDeploymentVerifier({ connection, program: programId, upgradeAuthority, artifactBytes, artifactSha256 })();
  const initialized = !signerAccount(configInfo);
  check(deployed || !initialized, 'The vault config exists without its verified program.');
  const backing = signerAccount(vaultInfo) ? null : tokenAccount(vault, vaultInfo, config);
  check(!backing || (!backing.delegate && !backing.closeAuthority), 'The vault ATA has an unexpected token delegate or close authority.');
  const source = signerAccount(adminAtaInfo) ? null : tokenAccount(adminAta, adminAtaInfo, admin);
  const data = configInfo?.data;
  const matches = (offset, key) => data.subarray(offset, offset + 32).equals(key.toBuffer());
  if (initialized) check(configInfo.owner.equals(program) && !configInfo.executable && data.length === configBytes
    && data[0] === 2 && matches(1, admin) && matches(33, mint) && matches(65, vault) && matches(113, settlement)
    && [0, 1].includes(data[145]), 'Vault configuration does not match the supplied authorities.');
  const houseFree = initialized ? data.readBigUInt64LE(97) : 0n;
  const accounted = initialized ? data.readBigUInt64LE(105) : 0n;
  check(!initialized || (backing && backing.amount >= accounted && accounted >= houseFree), 'Vault backing does not match recorded balances.');
  const paused = initialized ? Boolean(data[145]) : null;
  const settlementLamports = settlementInfo?.lamports ?? 0;
  check([payerInfo, adminInfo, settlementInfo, configInfo, vaultInfo].every((info) =>
    !info || (Number.isSafeInteger(info.lamports) && info.lamports >= 0)), 'Invalid finalized SOL balance.');
  const [minimumConfigRent, minimumAtaRent, programRent, programDataRent, systemRent] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(configBytes, 'finalized'),
    connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE, 'finalized'),
    connection.getMinimumBalanceForRentExemption(36, 'finalized'),
    connection.getMinimumBalanceForRentExemption(artifactBytes + 45, 'finalized'),
    connection.getMinimumBalanceForRentExemption(0, 'finalized'),
  ]);
  check([minimumConfigRent, minimumAtaRent, programRent, programDataRent, systemRent].every((value) => Number.isSafeInteger(value) && value > 0),
    'Invalid finalized rent quote.');
  const configRent = initialized ? 0 : Math.max(0, minimumConfigRent - (configInfo?.lamports ?? 0));
  const ataRent = backing ? 0 : Math.max(0, minimumAtaRent - (vaultInfo?.lamports ?? 0));
  const status = {
    command, network, slot: context.slot, program: programId, programData: programData.toBase58(),
    artifactSha256, artifactBytes, deployed, initialized, paused, config: config.toBase58(), vault: vault.toBase58(),
    payer: payerId, admin: adminId, settlement: settlementId, upgradeAuthority, multisigAdmin,
    mint: WBTC_MINT, adminWbtcAta: adminAta.toBase58(), wallets: {
      payerLamports: payerInfo?.lamports ?? 0, adminLamports: adminInfo?.lamports ?? 0, settlementLamports,
      adminWbtcAtoms: (source?.amount ?? 0n).toString(),
    },
    vaultWbtcAtoms: (backing?.amount ?? 0n).toString(), accountedWbtcAtoms: accounted.toString(),
    houseFreeWbtcAtoms: houseFree.toString(), requiredHouseFreeWbtcAtoms: houseFloor.toString(),
    requiredSettlementLamports: settlementFeeFloor, initialSettlementFundingLamports: Math.max(systemRent, settlementFeeFloor),
    configRentLamports: configRent, vaultAtaRentLamports: ataRent,
    exactSizeDeploymentRentLamports: programRent + programDataRent,
  };
  if (command === 'status') return status;
  check(deployed, 'The pinned production program must be deployed and verified before preparing instructions.');
  const canSpend = (balance, debit) => balance === debit || balance - debit >= systemRent;
  const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const instruction = (data, keys) => new TransactionInstruction({ programId: program, data: Buffer.from(data), keys });
  let instructions;
  if (command === 'init') {
    check(!initialized, 'The vault is already initialized. Use status to review its state.');
    check(upgrade.equals(admin), 'Initialization must use the current program upgrade authority as vault admin.');
    check(!configRent || canSpend(status.wallets.adminLamports, configRent), 'The vault admin needs enough SOL to fund config rent.');
    instructions = [createAssociatedTokenAccountIdempotentInstruction(payer, vault, config, mint),
      instruction([0], [meta(admin, true, true), meta(config, true), meta(mint), meta(vault),
        meta(SystemProgram.programId), meta(programData), meta(settlement, false, true)])];
  } else {
    check(initialized, 'Initialize the vault and wait for finality first.');
    if (command === 'fund') {
      check(source?.amount >= funding, 'The vault admin needs that amount of Portal WBTC in its associated token account.');
      assertU64(accounted + funding);
      instructions = [instruction([3, ...u64le(funding)], [meta(admin, false, true), meta(config, true),
        meta(adminAta, true), meta(vault, true), meta(mint), meta(TOKEN_PROGRAM_ID)])];
    } else {
      check(paused, 'The vault already accepts deposits.');
      check(houseFree >= houseFloor, 'Fund at least 0.01 WBTC of free house reserve before unpausing.');
      check(settlementLamports >= settlementFeeFloor, 'The settlement signer needs at least 0.0002 SOL for fees.');
      instructions = [instruction([9, 0], [meta(admin, false, true), meta(config, true)])];
    }
  }
  const unsigned = {
    ...status, ...(command === 'fund' ? { fundWbtcAtoms: funding.toString() } : {}),
    instructions: instructions.map((ix) => ({
      program: ix.programId.toBase58(), dataBase64: ix.data.toString('base64'),
      accounts: ix.keys.map(({ pubkey, isSigner, isWritable }) => ({ address: pubkey.toBase58(), isSigner, isWritable })),
    })),
  };
  if (multisigAdmin) return { ...unsigned, execution: 'multisig-instructions' };
  const commitment = { commitment: 'finalized', minContextSlot: context.slot };
  const lifetime = await connection.getLatestBlockhash(commitment);
  assertPublicKey(lifetime.blockhash, 'recent blockhash');
  check(Number.isSafeInteger(lifetime.lastValidBlockHeight) && lifetime.lastValidBlockHeight > 0, 'Invalid finalized blockhash lifetime.');
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: lifetime.blockhash, instructions }).compileToV0Message();
  const { value: feeLamports } = await connection.getFeeForMessage(message, 'finalized');
  check(Number.isSafeInteger(feeLamports) && feeLamports > 0, 'Unable to estimate the fee for the finalized blockhash.');
  check(canSpend(status.wallets.payerLamports, feeLamports + (command === 'init' ? ataRent : 0)),
    'The fee payer needs enough SOL for fees and any ATA rent. Its remaining balance must be zero or rent-exempt.');
  return { ...unsigned, execution: 'unsigned-transaction', transactionBase64: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
    recentBlockhash: lifetime.blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight, feeLamports,
    requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map((key) => key.toBase58()) };
}

async function main() {
  const options = Object.fromEntries(['program', 'payer', 'admin', 'settlement', 'upgrade-authority', 'exclusions', 'amount']
    .map((name) => [name, { type: 'string' }]));
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...options, help: { type: 'boolean' } } });
  if (values.help || process.argv.length === 2) { console.log(help); return; }
  const [command = 'status'] = positionals;
  check(positionals.length <= 1 && commands.includes(command), 'Unknown bootstrap command. Use --help.');
  const registry = values.exclusions ?? process.env.SATMINER_EXCLUSIONS_FILE;
  check(registry && isAbsolute(registry), 'An absolute permanent wallet exclusion registry path is required.');
  let excluded;
  try {
    const { wallets } = JSON.parse(await readFile(registry, 'utf8'));
    excluded = new Set(wallets.map((item) => assertPublicKey(item.address)));
  } catch { throw new Error('Unable to read the permanent wallet exclusion registry.'); }
  const rpc = new URL(process.env.SATMINER_LIVE_RPC ?? 'https://api.mainnet-beta.solana.com');
  check(rpc.protocol === 'https:' && !rpc.username && !rpc.password, 'An HTTPS Solana RPC is required.');
  const connection = new Connection(rpc.href, { commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(6_000) }) });
  const result = await planMainnetBootstrap({ connection, command, ...values, upgradeAuthority: values['upgrade-authority'], excluded });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    console.error(String(error.message).replaceAll(/https?:\/\/\S+/g, '[RPC URL]'));
    process.exitCode = 1;
  }
}
