import { WBTC_MINT } from '/lib/wbtc.mjs';

const api = 'https://api.jup.ag/swap/v2';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const maxUnits = 18446744073709551615n;
export const SWAP_ASSETS = Object.freeze({
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
});

function units(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value) || BigInt(value) > maxUnits) throw new Error('Invalid token amount');
  return BigInt(value);
}

export function parseSwapAmount(value, decimals) {
  const match = /^(\d*)(?:[.,](\d+))?$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || (match[2]?.length ?? 0) > decimals) {
    throw new Error(`Enter an amount with up to ${decimals} decimal places.`);
  }
  const raw = BigInt((match[1] || '0') + (match[2] || '').padEnd(decimals, '0'));
  if (raw === 0n || raw > maxUnits) throw new Error('Enter a positive amount within the supported range.');
  return raw.toString();
}

export function formatSwapUnits(value, decimals) {
  const digits = value.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : '');
}

function encodeAddress(bytes) {
  let number = 0n;
  for (const byte of bytes) number = (number << 8n) + BigInt(byte);
  let encoded = '';
  while (number) {
    encoded = alphabet[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte) break;
    encoded = '1' + encoded;
  }
  return encoded;
}

// Locate the owner among the static signers so the wallet response can be
// checked against the original legacy or v0 wire transaction.
export function parseWalletTransaction(bytes, address) {
  const count = bytes[0];
  const offset = 1 + count * 64;
  const message = bytes.subarray(offset);
  const versioned = message[0] === 0x80;
  const headerOffset = Number(versioned);
  if (!count || count > 12 || bytes.length > 1232 || message[headerOffset] !== count) {
    throw new Error('Unsupported transaction');
  }
  let keyOffset = headerOffset + 4;
  let keyCount = message[keyOffset - 1];
  if (keyCount >= 128 && message[keyOffset] < 128) {
    keyCount = (keyCount & 127) + (message[keyOffset] << 7);
    keyOffset++;
  }
  if (keyCount < count || keyCount > 256 || message.length < keyOffset + keyCount * 32 + 34) {
    throw new Error('Invalid transaction accounts');
  }
  for (let index = 0; index < count; index++) {
    const key = message.subarray(keyOffset + index * 32, keyOffset + (index + 1) * 32);
    if (encodeAddress(key) === address) return { message, key, signatureOffset: 1 + index * 64 };
  }
  throw new Error('The quote does not match your wallet.');
}

export async function requestSwapQuote({ asset, amount, address, signal }) {
  const url = new URL(api + '/order');
  url.search = new URLSearchParams({ inputMint: asset.mint, outputMint: WBTC_MINT, amount, taker: address });
  const response = await fetch(url, { credentials: 'omit', cache: 'no-store', signal });
  if (response.status === 429) throw new Error('Jupiter is busy. Wait a moment and refresh the quote.');
  if (!response.ok) throw new Error('No quote available. Try another amount or refresh the quote.');
  const order = await response.json();
  if (order.inputMint !== asset.mint || order.outputMint !== WBTC_MINT || order.inAmount !== amount
    || order.taker !== address || order.swapMode !== 'ExactIn') throw new Error('The returned quote does not match your swap.');
  if (!order.transaction) {
    if (order.errorCode === 1) throw new Error('Your wallet has insufficient funds for this swap.');
    if (order.errorCode === 2 && order.router !== 'jupiterz') throw new Error('Keep a little SOL in your wallet for network fees.');
    throw new Error('Jupiter couldn’t prepare this swap. Try a different amount.');
  }
  const received = units(order.outAmount);
  const minimum = units(order.otherAmountThreshold);
  const expires = order.expireAt ? Date.parse(order.expireAt) : Infinity;
  if (!received || !minimum || minimum > received || !(expires > Date.now())
    || typeof order.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(order.requestId)
    || typeof order.transaction !== 'string' || order.transaction.length > 1644) {
    throw new Error('The quote is unavailable or expired. Refresh the quote.');
  }
  const transaction = Uint8Array.from(atob(order.transaction), (char) => char.charCodeAt(0));
  if (transaction[1 + transaction[0] * 64] !== 0x80) throw new Error('Unsupported swap transaction.');
  const signer = parseWalletTransaction(transaction, address);
  const feeFields = [
    [order.signatureFeeLamports, order.signatureFeePayer],
    [order.prioritizationFeeLamports, order.prioritizationFeePayer],
    [order.rentFeeLamports, order.rentFeePayer],
  ];
  const fees = feeFields.every(([amount, payer]) => Number.isSafeInteger(amount) && amount >= 0 && (!amount || typeof payer === 'string'))
    ? feeFields.reduce((total, [amount, payer]) => total + (payer === address ? BigInt(amount) : 0n), 0n)
    : null;
  const feeBps = Number.isInteger(order.feeBps) && order.feeBps >= 0 && order.feeBps <= 10_000 ? order.feeBps : null;
  return { received, minimum, fees, feeBps, expires: Math.min(expires, Date.now() + 25_000), transaction, signer,
    requestId: order.requestId, lastValidBlockHeight: /^\d{1,20}$/.test(order.lastValidBlockHeight) ? String(order.lastValidBlockHeight) : undefined };
}

export async function signWalletTransaction(quote, feature, account) {
  const [{ signedTransaction }] = await feature.signTransaction({ account, chain: 'solana:mainnet', transaction: quote.transaction.slice() });
  if (!(signedTransaction instanceof Uint8Array) || signedTransaction.length !== quote.transaction.length) {
    throw new Error('Wallet returned a different transaction.');
  }
  const { message, key, signatureOffset } = quote.signer;
  const signedMessage = signedTransaction.subarray(signedTransaction.length - message.length);
  if (signedTransaction[0] !== quote.transaction[0] || !message.every((byte, index) => byte === signedMessage[index])) {
    throw new Error('Wallet changed the transaction.');
  }
  const publicKey = await crypto.subtle.importKey('raw', key, 'Ed25519', false, ['verify']);
  const signature = signedTransaction.subarray(signatureOffset, signatureOffset + 64);
  if (!await crypto.subtle.verify('Ed25519', publicKey, signature, message)) throw new Error('Invalid wallet signature.');
  return signedTransaction;
}

export const signSwap = signWalletTransaction;

export function swapSignature(bytes) {
  const signature = bytes.subarray(1, 65);
  return signature.some(Boolean) ? encodeAddress(signature) : '';
}

export async function executeSwap(quote, signedTransaction) {
  const response = await fetch(api + '/execute', {
    method: 'POST', credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(75_000),
    body: JSON.stringify({
      signedTransaction: btoa(String.fromCharCode(...signedTransaction)),
      requestId: quote.requestId,
      lastValidBlockHeight: quote.lastValidBlockHeight,
    }),
  });
  const result = await response.json();
  const signature = typeof result.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(result.signature) ? result.signature : swapSignature(signedTransaction);
  if (response.ok && result.status === 'Success' && result.code === 0 && signature) {
    return { signature, received: units(result.totalOutputAmount), status: 'confirmed' };
  }
  // These upstream codes indicate an invalid, expired, or rejected swap.
  if ([-2, -3, -1002, -1003, -1004, -1005, -2002, -2003, -2004].includes(result.code)) {
    return { signature, status: 'failed' };
  }
  return { signature, status: 'unknown' };
}
