import { assertPublicKey, WBTC_MINT } from '/lib/wbtc.mjs';
import { observeSolanaWallets } from './standard-wallets.mjs';

const MAINNET = 'solana:mainnet';
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const appUrl = 'https://satminer.io/mine';
const element = (id) => document.getElementById(id);
const trigger = element('wallet-open');
const dialog = element('wallet-dialog');
const closeButton = element('wallet-close');
const walletList = element('wallet-list');
const status = element('wallet-status');
const walletAddress = element('wallet-address');
let wallets = [];
let wallet;
let unsubscribe;
let pending = false;
let version = 0;

function showStatus(message = '') {
  status.textContent = message;
  status.hidden = !message;
}

function renderWallets() {
  const selected = walletList.contains(document.activeElement) ? document.activeElement.dataset.wallet : null;
  walletList.replaceChildren(...wallets.map((provider) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = provider.name;
    button.dataset.wallet = provider.name;
    button.disabled = pending;
    button.addEventListener('click', () => connect(provider));
    return button;
  }));
  element('wallet-empty').hidden = wallets.length > 0;
  element('wallet-mobile').hidden = wallets.length > 0 || !matchMedia('(pointer: coarse)').matches;
  if (selected && dialog.open && !pending) {
    [...walletList.children].find((button) => button.dataset.wallet === selected)?.focus();
  }
}

function clearAccount() {
  version++;
  unsubscribe?.();
  unsubscribe = undefined;
  wallet = undefined;
  walletAddress.textContent = '';
  element('wallet-name').textContent = '';
  element('wallet-connected').hidden = true;
  element('wallet-connect').hidden = false;
  trigger.removeAttribute('data-connected');
  trigger.setAttribute('aria-label', 'Wallet');
}

async function showAccount(provider, accounts) {
  const update = ++version;
  // Clear the previous account while checking a wallet account change.
  walletAddress.textContent = '';
  try {
    const account = accounts?.find((item) => item.chains?.includes(MAINNET));
    const address = assertPublicKey(account?.address);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
    const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (wallet !== provider || version !== update) return;
    if (digest === EXCLUDED_ACCOUNT_DIGEST) throw new Error('Excluded account');
    element('wallet-name').textContent = provider.name;
    walletAddress.textContent = address;
    element('wallet-connect').hidden = true;
    element('wallet-connected').hidden = false;
    trigger.setAttribute('data-connected', '');
    trigger.setAttribute('aria-label', 'Connected wallet');
    showStatus();
  } catch {
    if (wallet !== provider || version !== update) return;
    clearAccount();
    showStatus(accounts?.length ? 'Select an available Solana account and connect again.' : 'Wallet disconnected.');
  }
}

async function connect(provider) {
  if (pending) return;
  pending = true;
  closeButton.focus();
  renderWallets();
  showStatus('Approve the connection in your wallet.');
  try {
    const { accounts } = await provider.features['standard:connect'].connect();
    if (!wallets.includes(provider)) throw new Error('Wallet unavailable');
    wallet = provider;
    unsubscribe = provider.features['standard:events'].on('change', (change) => {
      if (wallet === provider && change.accounts) void showAccount(provider, change.accounts);
    });
    await showAccount(provider, accounts);
  } catch {
    clearAccount();
    showStatus('Couldn’t connect. Unlock your wallet and try again.');
  } finally {
    pending = false;
    renderWallets();
    if (dialog.open && document.activeElement === closeButton) {
      (wallet ? element('wallet-disconnect') : walletList.querySelector('button'))?.focus();
    }
  }
}

for (const [id, sell] of [['wallet-swap-sol', SOL], ['wallet-swap-usdc', USDC]]) {
  const swap = new URL('https://jup.ag/');
  swap.search = new URLSearchParams({ buy: WBTC_MINT, sell });
  element(id).href = swap.href;
}
const ref = encodeURIComponent('https://satminer.io');
const destination = encodeURIComponent(appUrl);
element('wallet-phantom').href = `https://phantom.com/ul/browse/${destination}?ref=${ref}`;
element('wallet-solflare').href = `https://solflare.com/ul/v1/browse/${destination}?ref=${ref}`;

observeSolanaWallets((providers) => {
  wallets = providers;
  if (wallet && !wallets.includes(wallet)) clearAccount();
  renderWallets();
});
trigger.hidden = false;
trigger.addEventListener('click', () => {
  renderWallets();
  dialog.showModal();
});
closeButton.addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (event) => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
dialog.addEventListener('close', () => trigger.focus());
element('wallet-disconnect').addEventListener('click', async () => {
  const disconnect = wallet?.features['standard:disconnect'];
  clearAccount();
  showStatus('Wallet disconnected.');
  walletList.querySelector('button')?.focus();
  try { await disconnect?.disconnect(); } catch { /* The local connection is already cleared. */ }
});
