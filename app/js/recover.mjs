import { assertU64, formatWbtc, parseWbtc } from '/lib/amounts.mjs';
import { assertPublicKey, WBTC_MINT } from '/lib/wbtc.mjs';
import { observeSolanaWallets } from './standard-wallets.mjs';
import { parseWalletTransaction, signWalletTransaction, swapSignature } from './wbtc-swap.mjs';

const el = (name) => document.getElementById('recovery-' + name);
const network = 'solana:mainnet';
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const tokenPattern = /^[A-Za-z0-9_-]{1,3800}\.[a-f0-9]{64}$/;
const storage = new Map();
let available = false;
let wallets = [];
let provider;
let account;
let removeWalletListener;
let state;
let draft;
let recovered;
let completed;
let busy = false;
let generation = 0;
let timer;
let reconciling;

function message(text = '', kind = '') {
  el('status').textContent = text;
  el('status').dataset.state = kind;
  el('status').hidden = !text;
}

function atomic(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value)) throw new Error('Invalid recovery amount.');
  return assertU64(BigInt(value));
}

function sol(value) {
  const digits = atomic(value).toString().padStart(10, '0');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return digits.slice(0, -9) + (fraction ? '.' + fraction : '') + ' SOL';
}

async function request(view, body) {
  const response = await fetch('/api/recovery/' + view, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12_000),
    ...(body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Object.assign(new Error(response.status < 500 && typeof data?.message === 'string'
    ? data.message : 'Wallet recovery is temporarily unavailable.'), { status: response.status });
  return data;
}

function remember(owner, value) {
  const key = 'satminer.recovery.v1.' + owner;
  if (value === undefined && storage.has(key)) return storage.get(key);
  if (value !== undefined) storage.set(key, value);
  try {
    if (value === undefined) return JSON.parse(sessionStorage.getItem(key));
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* Current-tab recovery works in memory. */ }
  return null;
}

function display() {
  el('wallets').hidden = !available || !!account;
  el('account').hidden = !account || !!draft;
  el('review').hidden = !draft;
  el('receipt').hidden = !recovered && !completed;
  el('withdraw-button').disabled = !account || !state?.withdrawable || !!recovered || busy;
  el('max').disabled = el('withdraw-button').disabled;
  el('refund-button').hidden = !state?.refundable;
  el('refund-button').disabled = !!recovered || busy;
  el('approve').disabled = busy || !draft;
  el('cancel').disabled = busy;
  el('disconnect').disabled = busy;
  el('restore').disabled = busy || !!reconciling;
  el('restore').hidden = !recovered?.planToken;
  if (recovered || completed) el('transaction').href = 'https://explorer.solana.com/tx/' + (recovered ?? completed).signature;
}

function showWallets() {
  const supported = wallets.filter((entry) => typeof entry.features?.['solana:signTransaction']?.signTransaction === 'function');
  el('wallet-list').replaceChildren(...supported.map((entry) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = entry.name;
    button.className = 'button button-outline';
    button.disabled = busy;
    button.addEventListener('click', () => connect(entry));
    return button;
  }));
  el('wallet-empty').hidden = supported.length > 0;
}

function clearConnection() {
  generation++;
  clearTimeout(timer);
  removeWalletListener?.();
  removeWalletListener = undefined;
  provider = undefined;
  account = undefined;
  state = undefined;
  draft = undefined;
  recovered = undefined;
  completed = undefined;
  reconciling = undefined;
  busy = false;
  message();
  showWallets();
  display();
}

async function refresh(expected = generation, silent = false) {
  const owner = account?.address;
  if (!owner) return;
  try {
    const result = await request('status', { owner });
    if (expected !== generation) return;
    if (result.owner !== owner || !Number.isSafeInteger(result.slot) || result.slot <= 0
      || typeof result.refundable !== 'boolean') throw new Error('The vault balance could not be verified.');
    state = { ...result, withdrawable: atomic(result.withdrawable), staked: atomic(result.staked) };
    el('available').textContent = formatWbtc(state.withdrawable) + ' WBTC';
    el('staked').textContent = formatWbtc(state.staked) + ' WBTC';
    el('expiry').hidden = !state.staked;
    if (state.staked) el('expiry').textContent = state.refundable
      ? 'Your original session stake is ready to refund.'
      : 'Your session can be refunded after Solana slot ' + atomic(state.expiry).toLocaleString('en-US') + '.';
    if (!silent && !recovered) message(state.withdrawable || state.staked ? '' : 'This wallet has no SatMiner balance.');
    el('retry').hidden = true;
  } catch (error) {
    if (expected !== generation) return;
    state = undefined;
    el('available').textContent = 'Unavailable';
    el('staked').textContent = 'Unavailable';
    if (!silent) message(error.message, 'error');
    el('retry').hidden = false;
  }
  display();
}

async function connect(selected) {
  if (busy || !available) return;
  busy = true;
  const expected = ++generation;
  showWallets();
  try {
    const result = await selected.features['standard:connect'].connect();
    const choice = result.accounts?.find((entry) => entry.chains?.includes(network)
      && entry.features?.includes('solana:signTransaction'));
    if (!choice) throw new Error('Choose a Solana mainnet account that can sign transactions.');
    assertPublicKey(choice.address);
    const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(choice.address));
    if (Array.from(new Uint8Array(fingerprint), (byte) => byte.toString(16).padStart(2, '0')).join('') === protectedDigest) {
      throw new Error('This wallet address is unavailable for recovery.');
    }
    if (expected !== generation) return;
    provider = selected;
    account = choice;
    removeWalletListener = provider.features['standard:events'].on('change', (change) => {
      if (change.accounts && !change.accounts.some((entry) => entry.address === account?.address)) clearConnection();
    });
    el('owner').textContent = account.address;
    el('wallet-name').textContent = provider.name;
    el('amount').value = '';
    const previous = remember(account.address);
    if (previous?.owner === account.address && signaturePattern.test(previous.signature)
      && tokenPattern.test(previous.planToken) && ['withdraw', 'refund'].includes(previous.kind)) recovered = previous;
    await refresh(expected);
    if (expected === generation && recovered) void reconcile();
  } catch (error) {
    if (expected === generation) message(error.message || 'This wallet could not connect.', 'error');
  } finally {
    if (expected === generation) {
      busy = false;
      showWallets();
      display();
    }
  }
}

async function prepare(kind) {
  if (busy || !account || !state || recovered) return;
  const owner = account.address;
  const expected = generation;
  busy = true;
  display();
  try {
    const amount = kind === 'withdraw' ? parseWbtc(el('amount').value.trim()) : state.staked;
    if (amount <= 0n || (kind === 'withdraw' && amount > state.withdrawable)) {
      throw new Error('Enter an amount within your withdrawable balance.');
    }
    const result = await request('prepare', { owner, kind, ...(kind === 'withdraw' ? { amount: amount.toString() } : {}) });
    if (expected !== generation) return;
    if (result.owner !== owner || result.kind !== kind || atomic(result.amount) !== amount
      || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()
      || !tokenPattern.test(result.planToken) || typeof result.transaction !== 'string'
      || result.transaction.length > 1644 || (kind === 'refund' && result.destination !== null)) {
      throw new Error('The prepared transaction did not match your request.');
    }
    if (kind === 'withdraw') assertPublicKey(result.destination);
    const transaction = Uint8Array.from(atob(result.transaction), (character) => character.charCodeAt(0));
    const signer = parseWalletTransaction(transaction, owner);
    if (transaction[0] !== 1 || signer.message[0] !== 0x80 || signer.signatureOffset !== 1
      || transaction.subarray(1, 65).some(Boolean)) throw new Error('The prepared transaction did not match your wallet.');
    const fee = sol(result.feeLamports);
    const rent = sol(result.rentLamports);
    draft = { ...result, transaction, signer };
    completed = undefined;
    message();
    el('review-title').textContent = kind === 'withdraw' ? 'Review withdrawal' : 'Review expired session refund';
    el('review-amount').textContent = formatWbtc(amount) + ' WBTC';
    el('review-destination').textContent = result.destination ?? 'Your SatMiner withdrawable balance';
    el('review-fee').textContent = fee;
    el('review-rent-row').hidden = !atomic(result.rentLamports);
    el('review-rent').textContent = rent;
  } catch (error) {
    if (expected === generation) message(error.message || 'The transaction could not be prepared.', 'error');
  } finally {
    if (expected === generation) {
      busy = false;
      display();
      if (draft) el('approve').focus();
    }
  }
}

async function reconcile(send = false) {
  const pending = recovered;
  const expected = generation;
  if (!pending || reconciling === pending) return;
  reconciling = pending;
  clearTimeout(timer);
  display();
  try {
    const { planToken, signature } = pending;
    const result = await request(send ? 'submit' : 'receipt', send
      ? { planToken, transaction: pending.transaction } : { planToken, signature });
    if (pending !== recovered || expected !== generation) return;
    if (result.signature !== signature || !['pending', 'finalized', 'failed', 'expired'].includes(result.status)) {
      throw new Error('The recovery receipt does not match your transaction.');
    }
    if (result.status === 'pending') {
      message('Waiting for the transaction to finalize on Solana.');
      timer = setTimeout(() => void reconcile(), 2_500);
    } else {
      const finalized = result.status === 'finalized';
      const amount = finalized ? formatWbtc(atomic(result.amount)) + ' WBTC' : undefined;
      remember(pending.owner, null);
      completed = { signature };
      recovered = undefined;
      if (finalized) {
        message(pending.kind === 'withdraw' ? 'Withdrawal finalized for ' + amount + '.'
          : amount + ' returned to your withdrawable balance.', 'success');
      }
      else message(result.status === 'expired' ? 'The transaction expired. You can prepare another.' : 'Solana rejected the transaction. You can prepare another.', 'error');
      await refresh(expected, true);
      if (expected === generation) display();
      return;
    }
  } catch (error) {
    if (expected !== generation || pending !== recovered) return;
    if (error.status === 410) {
      remember(pending.owner, null);
      completed = { signature: pending.signature };
      recovered = undefined;
      display();
      message(error.message, 'error');
      return;
    }
    message('Confirmation is unavailable. Check the transaction or resend the same signed bytes.', 'error');
    timer = setTimeout(() => void reconcile(), 5_000);
  } finally {
    if (reconciling === pending) reconciling = undefined;
    if (expected === generation) display();
  }
}

async function approve() {
  const reviewed = draft;
  const selected = account;
  const expected = generation;
  if (busy || !reviewed || !selected) return;
  if (Date.now() >= reviewed.expiresAt) {
    draft = undefined;
    message('The quote expired. Review a new transaction.', 'error');
    return display();
  }
  busy = true;
  display();
  try {
    const signed = await signWalletTransaction(reviewed, provider.features['solana:signTransaction'], selected);
    if (expected !== generation) return;
    const signature = swapSignature(signed);
    if (!signaturePattern.test(signature)) throw new Error('Your wallet did not return a valid signature.');
    recovered = {
      owner: selected.address, kind: reviewed.kind, signature, planToken: reviewed.planToken,
      transaction: btoa(String.fromCharCode(...signed)),
    };
    remember(selected.address, recovered);
    draft = undefined;
    message('Submitting the signed transaction…');
    display();
    await reconcile(true);
  } catch (error) {
    if (expected === generation) message(error?.code === 4001 || /reject|declin|cancel/i.test(error?.message)
      ? 'Wallet approval cancelled.' : 'Your wallet could not sign the transaction. Review it and try again.', 'error');
  } finally {
    if (expected === generation) { busy = false; display(); }
  }
}

async function checkAvailability() {
  el('retry').hidden = true;
  message('Checking the Solana vault…');
  try {
    const release = await request('availability');
    if (release.available !== true || release.network !== 'mainnet-beta' || release.mint !== WBTC_MINT) throw new Error();
    const program = assertPublicKey(release.program);
    el('program').href = 'https://explorer.solana.com/address/' + program;
    el('program').hidden = false;
    available = true;
    message();
  } catch {
    available = false;
    el('program').hidden = true;
    message('Wallet recovery is not available right now.', 'error');
    el('retry').hidden = false;
  }
  display();
}

observeSolanaWallets((providers) => { wallets = providers; showWallets(); });
el('withdraw').addEventListener('submit', (event) => { event.preventDefault(); void prepare('withdraw'); });
el('max').addEventListener('click', () => { if (state) el('amount').value = formatWbtc(state.withdrawable); });
el('refund-button').addEventListener('click', () => void prepare('refund'));
el('approve').addEventListener('click', () => void approve());
el('restore').addEventListener('click', () => void reconcile(true));
el('cancel').addEventListener('click', () => { draft = undefined; message(); display(); el('amount').focus(); });
el('disconnect').addEventListener('click', clearConnection);
el('retry').addEventListener('click', () => { if (account) void refresh(); else void checkAvailability(); });
void checkAvailability();
