import { createHash } from 'node:crypto';
import { WBTC_DECIMALS, WBTC_MINT, assertPublicKey } from '../../lib/wbtc.mjs';

export const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const U64_MAX = 18_446_744_073_709_551_615n;
const USDC_DECIMALS = 6;

function atomics(value, label) {
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value)) value = BigInt(value);
  if (typeof value !== 'bigint' || value < 1n || value > U64_MAX) {
    throw new RangeError(`${label} must be a positive u64 amount in base units.`);
  }
  return value;
}

function fixtureAddress(key, label) {
  const address = assertPublicKey(key?.toBase58?.(), label);
  if (createHash('sha256').update(address).digest('hex') === EXCLUDED_ACCOUNT_DIGEST) {
    throw new Error(`Excluded account cannot be used as ${label}.`);
  }
  return address;
}

/** Calculate a test-only, fixed-rate quote in integer WBTC base units. */
export function quoteFixtureSwap(inputAsset, inputAmount) {
  const amount = atomics(inputAmount, 'Input');
  // 1 SOL = 100,000 atomics of test WBTC; 1 test USDC = 1,000 atomics.
  if (inputAsset !== 'SOL' && inputAsset !== 'USDC') throw new Error('Select SOL or test USDC.');
  const output = amount / (inputAsset === 'SOL' ? 10_000n : 1_000n);
  return atomics(output, 'Output');
}

/**
 * Compose a test liquidity trade and vault deposit for one user approval.
 * Provision the fixture mint accounts and treasury liquidity before calling.
 * This builder neither connects to RPC nor holds a signer. The caller must
 * verify cluster genesis, obtain a fresh devnet blockhash and submit the
 * complete transaction signed by the user and the test liquidity authority.
 * The quote deadline is validated at build time. The devnet blockhash governs
 * on-chain validity. Rates never depend on an external market or Jupiter.
 */
export function buildFixtureSwapDeposit({
  web3, splToken, genesisHash, user, liquidityAuthority, inputAsset, inputAmount,
  minimumOut, expiresAt, usdcMint, wbtcMint, makeDepositInstruction,
}) {
  if (genesisHash !== DEVNET_GENESIS_HASH) throw new Error('This fixture requires Solana devnet.');
  const now = Date.now();
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 120_000) {
    throw new Error('Refresh the expired or invalid fixture quote.');
  }
  const userAddress = fixtureAddress(user, 'user');
  const liquidityAddress = fixtureAddress(liquidityAuthority, 'fixture liquidity authority');
  const usdcAddress = fixtureAddress(usdcMint, 'test USDC mint');
  const wbtcAddress = fixtureAddress(wbtcMint, 'test WBTC mint');
  if (new Set([userAddress, liquidityAddress, usdcAddress, wbtcAddress]).size !== 4) {
    throw new Error('Use separate user, liquidity authority and test mint addresses.');
  }
  if ([usdcAddress, wbtcAddress].some((address) => address === WBTC_MINT || address === MAINNET_USDC_MINT)) {
    throw new Error('Use newly created devnet fixture mints.');
  }
  const amountIn = atomics(inputAmount, 'Input');
  const amountOut = quoteFixtureSwap(inputAsset, amountIn);
  if (amountOut < atomics(minimumOut, 'Minimum output')) throw new Error('The fixture output is below your minimum.');

  const {
    TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,
    createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
  } = splToken;
  const userWbtcAta = getAssociatedTokenAddressSync(wbtcMint, user, false, TOKEN_PROGRAM_ID);
  const liquidityWbtcAta = getAssociatedTokenAddressSync(wbtcMint, liquidityAuthority, false, TOKEN_PROGRAM_ID);
  const receiveAccount = createAssociatedTokenAccountIdempotentInstruction(
    user, userWbtcAta, user, wbtcMint, TOKEN_PROGRAM_ID,
  );
  const payment = inputAsset === 'SOL'
    ? web3.SystemProgram.transfer({ fromPubkey: user, toPubkey: liquidityAuthority, lamports: amountIn })
    : createTransferCheckedInstruction(
      getAssociatedTokenAddressSync(usdcMint, user, false, TOKEN_PROGRAM_ID), usdcMint,
      getAssociatedTokenAddressSync(usdcMint, liquidityAuthority, false, TOKEN_PROGRAM_ID), user,
      amountIn, USDC_DECIMALS, [], TOKEN_PROGRAM_ID,
    );
  const receive = createTransferCheckedInstruction(
    liquidityWbtcAta, wbtcMint, userWbtcAta, liquidityAuthority, amountOut, WBTC_DECIMALS, [], TOKEN_PROGRAM_ID,
  );
  const deposit = makeDepositInstruction({ amount: amountOut, sourceTokenAccount: userWbtcAta });
  if (!(deposit instanceof web3.TransactionInstruction)) throw new TypeError('Expected one SatMiner vault deposit instruction.');
  return { instructions: [receiveAccount, payment, receive, deposit], amountOut, userWbtcAta, requiredCoSigner: liquidityAuthority };
}
