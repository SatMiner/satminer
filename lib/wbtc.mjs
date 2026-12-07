export const WBTC_MINT = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh';
export const WBTC_DECIMALS = 8;
export const WBTC_SYMBOL = 'WBTC';
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Validate decoded key length rather than trusting a base58-looking name. */
export function assertPublicKey(value, label = 'public key') {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) throw new TypeError(`${label} must be a 32-byte base58 public key`);
  let number = 0n;
  for (const character of value) {
    const digit = ALPHABET.indexOf(character);
    if (digit < 0) throw new TypeError(`${label} contains invalid base58 characters`);
    number = number * 58n + BigInt(digit);
  }
  let bytes = 0;
  for (let n = number; n > 0n; n >>= 8n) bytes += 1;
  let leadingZeroes = 0;
  while (value[leadingZeroes] === '1') leadingZeroes += 1;
  if (bytes + leadingZeroes !== 32) throw new TypeError(`${label} must decode to exactly 32 bytes`);
  return value;
}

/** Supply finalized RPC mint-account observations, not token-list metadata. */
export function assertWbtcMint(observed) {
  if (!observed || observed.address !== WBTC_MINT) throw new Error('unsupported WBTC mint');
  if (observed.decimals !== WBTC_DECIMALS) throw new Error('WBTC mint decimals must be verified as 8');
  if (observed.owner !== SPL_TOKEN_PROGRAM_ID) throw new Error('WBTC mint has the wrong token-program owner');
  if (observed.initialized !== true) throw new Error('WBTC mint is not initialized');
  return Object.freeze({ address: WBTC_MINT, decimals: WBTC_DECIMALS, owner: SPL_TOKEN_PROGRAM_ID, initialized: true });
}
