import { assertU64 } from '/lib/amounts.mjs';
import { assertPublicKey, MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '/lib/wbtc.mjs';
import { parseWalletTransaction } from './wbtc-swap.mjs';

const network = 'mainnet-beta';
const hexToken = /^[a-f0-9]{64}$/;
const receiptId = /^(?:[a-f0-9-]{36}|settlement:[1-9A-HJ-NP-Za-km-z]{32,44}:[1-9][0-9]{0,19})$/;
const signature = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const transferStates = new Set(['prepared', 'queued', 'pending', 'finalized', 'failed', 'expired']);
const transferKinds = new Set(['deposit', 'withdraw', 'allocate', 'refund', 'settlement']);
const storagePrefix = 'satminer.live.v1';
let check;
let currentSession;
let acceptingDeposits = false;
const currentStorage = new Map();

export function depositsOpen() { return acceptingDeposits; }

export function setLiveSession(session) {
  currentSession = session;
  window.dispatchEvent(new Event('satminer:live-session'));
}

export function getLiveSession() { return currentSession; }

export function liveUnits(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new Error('Invalid live amount.');
  return assertU64(BigInt(value));
}

async function json(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    ...options,
    signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(options.signal ? [options.signal] : [])]),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = response.status < 500 && typeof data?.message === 'string'
      ? data.message.slice(0, 200) : 'SatMiner is temporarily unavailable. Try again shortly.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return data;
}

export function liveReady() {
  const mode = new URLSearchParams(location.search).get('mode');
  if (mode === 'server' || mode === 'local' || document.body.dataset.practiceMode === 'local') return Promise.resolve(false);
  check ??= Promise.all([json('/health', { signal: AbortSignal.timeout(2500) }), json('/api/release', { signal: AbortSignal.timeout(2500) })])
    .then(([health, release]) => {
      const verified = health.liveEnabled === true && release.status === 'live'
        && release.network === network && release.asset?.mint === WBTC_MINT
        && release.asset?.tokenProgram === SPL_TOKEN_PROGRAM_ID && release.asset?.decimals === 8
        && release.verification?.verified === true && release.verification.genesisHash === MAINNET_GENESIS_HASH
        && release.features?.betting === true && release.features.settlement === true && release.features.conversion === true
        && Boolean(assertPublicKey(release.programs?.vault));
      acceptingDeposits = verified && health.acceptingDeposits === true;
      return verified;
    })
    .catch(() => false);
  return check;
}

export function liveRequest(path, { body, token, signal } = {}) {
  return json(`/api/live/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body), signal,
  });
}

export async function liveStatus(owner, signal) {
  const data = await liveRequest(`status?owner=${encodeURIComponent(owner)}`, { signal });
  if (data.owner !== owner || data.network !== network) throw new Error('Wallet balance could not be verified.');
  return { ...data, free: liveUnits(data.free), stake: liveUnits(data.stake), reserve: liveUnits(data.reserve) };
}

function storage(kind, owner, value) {
  const key = `${storagePrefix}.${kind}.${owner}`;
  if (value === undefined && currentStorage.has(key)) return currentStorage.get(key);
  if (value !== undefined) currentStorage.set(key, value);
  try {
    if (value === undefined) return JSON.parse(sessionStorage.getItem(key));
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* Current page operations can continue with memory alone. */ }
  return null;
}

export function rememberedSession(owner) {
  const stored = storage('session', owner);
  return hexToken.test(stored?.token) && /^\d{1,20}$/.test(stored?.epoch) ? stored : null;
}

export function keepSession(owner, session) { storage('session', owner, session); }

export function rememberedTransfer(owner) {
  const stored = storage('transfer', owner);
  return stored?.owner === owner && receiptId.test(stored.id) && transferKinds.has(stored.kind) ? stored : null;
}

export function keepTransfer(owner, transfer) { storage('transfer', owner, transfer); }

export async function createSessionCapability() {
  const hex = (bytes) => Uint8Array.from(bytes).reduce((text, byte) => text + byte.toString(16).padStart(2, '0'), '');
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return { token, sessionDigest: hex(new Uint8Array(digest)) };
}

export async function prepareTransfer(request, signal) {
  const response = await liveRequest('prepare', { body: request, signal });
  const { id, kind, asset, amount, transaction } = response;
  if (typeof id !== 'string' || !receiptId.test(id) || response.owner !== request.owner || kind !== request.kind || asset !== request.asset || amount !== request.amount
      || typeof transaction !== 'string' || transaction.length > 1644
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) throw new Error('The transfer did not match your request.');
  const bytes = Uint8Array.from(atob(transaction), (character) => character.charCodeAt(0));
  const allocation = liveUnits(response.allocationStake ?? '0');
  const received = kind === 'allocate' ? allocation : liveUnits(response.outAmount ?? amount);
  const minimum = kind === 'allocate' ? allocation : liveUnits(response.minimumOutput ?? response.outAmount ?? amount);
  if (minimum > received || allocation > minimum || (allocation && !request.sessionDigest)
      || !Number.isSafeInteger(response.expiresAt) || response.expiresAt <= Date.now()) {
    throw new Error('The transfer quote expired or returned invalid amounts.');
  }
  return { id, kind, received, minimum, allocation, expires: response.expiresAt, transaction: bytes, signer: parseWalletTransaction(bytes, request.owner),
    fees: liveUnits(response.feeLamports ?? '0'), rent: liveUnits(response.rentLamports ?? '0') };
}

export function validateTransferReceipt(data, expected) {
  if (data?.id !== expected.id || data.owner !== expected.owner || data.kind !== expected.kind
      || !transferStates.has(data.state) || (data.signature !== undefined && data.signature !== null && !signature.test(data.signature))) {
    throw new Error('The transfer receipt could not be verified.');
  }
  if (data.credited !== undefined && data.credited !== null) liveUnits(data.credited);
  return data;
}

export async function submitTransfer(expected, signed) {
  const data = await liveRequest('submit', { body: { id: expected.id, transaction: signed } });
  return validateTransferReceipt(data, expected);
}

export async function readTransfer(expected) {
  const data = await liveRequest(`receipt?id=${encodeURIComponent(expected.id)}`);
  return validateTransferReceipt(data, expected);
}
