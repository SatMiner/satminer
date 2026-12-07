import { assertPublicKey, WBTC_MINT } from '/lib/wbtc.mjs';
import { observeSolanaWallets } from './standard-wallets.mjs';
import { SWAP_ASSETS, executeSwap, formatSwapUnits, parseSwapAmount, requestSwapQuote, signSwap, swapSignature } from './wbtc-swap.mjs';
import { refreshWalletBalances, renderSwapBalance, setBalanceAddress } from './wallet-balances.mjs';

const MAINNET = 'solana:mainnet';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const appUrl = 'https://satminer.io/mine';
const element = (id) => document.getElementById(id);
const trigger = element('wallet-open');
const depositTrigger = element('wallet-swap-launch');
const toolbarLabel = element('wallet-toolbar-label');
const depositStatus = element('deposit-launch-status');
const viewSwitch = element('wallet-view-wallet').parentElement;
const walletSwitch = element('wallet-view-wallet');
const swapSwitch = element('wallet-swap-open');
const dialog = element('wallet-dialog');
const closeButton = element('wallet-close');
const walletList = element('wallet-list');
const status = element('wallet-status');
const walletAddress = element('wallet-address');
const title = element('wallet-title');
const form = element('wallet-swap-form');
const amountInput = element('wallet-swap-amount');
const assetInput = element('wallet-swap-asset');
const receive = element('wallet-swap-receive');
const submit = element('wallet-swap-submit');
const swapStatus = element('wallet-swap-status');
const transactionLink = element('wallet-swap-transaction');
let wallets = [];
let wallet;
let account;
let unsubscribe;
let pending = false;
let version = 0;
let view = 'wallet';
let resumeSwap = false;
let quote;
let quoteTimer;
let quoting;
let quoteDebounce;
let lastQuoteStarted = -Infinity;
let swapStage = 'entry';
let dialogOpen = 0;
let dialogTrigger = trigger;

function renderIcon(node, provider) {
  node.textContent = provider.name.trim().charAt(0).toUpperCase();
  const icon = provider.icon;
  if (typeof icon !== 'string' || icon.length > 150_000 || !/^data:image\/(?:svg\+xml|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(icon)) return;
  const image = new Image(32, 32);
  image.alt = '';
  image.onload = () => node.replaceChildren(image);
  image.src = icon;
}

function showStatus(message = '') {
  status.textContent = message;
  status.hidden = view === 'swap' || !message;
}

function renderWallets() {
  const selected = walletList.contains(document.activeElement) ? document.activeElement.dataset.wallet : null;
  walletList.replaceChildren(...wallets.map((provider) => {
    const button = document.createElement('button');
    const icon = document.createElement('span');
    icon.className = 'wallet-icon';
    icon.setAttribute('aria-hidden', 'true');
    renderIcon(icon, provider);
    const name = document.createElement('span');
    name.className = 'wallet-option-name';
    name.textContent = provider.name;
    name.title = provider.name;
    const arrow = document.createElement('span');
    arrow.className = 'wallet-option-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    button.append(icon, name, arrow);
    button.type = 'button';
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
  account = undefined;
  setBalanceAddress(undefined);
  walletAddress.textContent = '';
  walletAddress.removeAttribute('title');
  element('wallet-name').textContent = '';
  trigger.removeAttribute('data-connected');
  trigger.setAttribute('aria-label', 'Wallet');
  toolbarLabel.textContent = 'Wallet';
  if (swapStage === 'entry' || swapStage === 'review') clearQuote();
  renderView();
}

async function showAccount(provider, accounts) {
  const update = ++version;
  // Discard an order as soon as its signer may have changed.
  account = undefined;
  setBalanceAddress(undefined);
  if (swapStage === 'entry' || swapStage === 'review') clearQuote();
  walletAddress.textContent = '';
  renderView();
  try {
    const selected = accounts?.find((item) => item.chains?.includes(MAINNET));
    const address = assertPublicKey(selected?.address);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
    const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (wallet !== provider || version !== update) return;
    if (digest === EXCLUDED_ACCOUNT_DIGEST) throw new Error('Excluded account');
    account = selected;
    setBalanceAddress(address);
    element('wallet-name').textContent = provider.name;
    renderIcon(element('wallet-account-icon'), provider);
    walletAddress.textContent = shortAddress(address);
    walletAddress.title = address;
    trigger.setAttribute('data-connected', '');
    trigger.setAttribute('aria-label', 'Connected wallet');
    toolbarLabel.textContent = address.slice(0, 4) + '…' + address.slice(-4);
    showStatus();
    renderView();
    if (dialog.open) void refreshWalletBalances();
    scheduleQuote();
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
  renderView();
  if (view === 'swap') showSwapStatus('Approve the connection in your wallet.', 'info');
  else showStatus('Approve the connection in your wallet.');
  try {
    const { accounts } = await provider.features['standard:connect'].connect();
    if (!wallets.includes(provider)) throw new Error('Wallet unavailable');
    wallet = provider;
    unsubscribe = provider.features['standard:events'].on('change', (change) => {
      if (wallet === provider && change.accounts) void showAccount(provider, change.accounts);
    });
    await showAccount(provider, accounts);
    if (account && resumeSwap) {
      resumeSwap = false;
      openSwap();
    }
  } catch {
    clearAccount();
    const message = 'Couldn’t connect. Unlock your wallet and try again.';
    if (view === 'swap') showSwapStatus(message);
    else showStatus(message);
  } finally {
    pending = false;
    renderWallets();
    renderView();
    if (dialog.open && view === 'wallet' && document.activeElement === closeButton) {
      (account ? element('wallet-disconnect') : walletList.querySelector('button'))?.focus();
    }
  }
}

const shortAddress = (address) => address.slice(0, 6) + '…' + address.slice(-5);

function renderView() {
  const swapping = view === 'swap';
  const opening = view === 'deposit';
  title.textContent = opening ? 'Deposit status' : swapping ? 'Buy WBTC' : account ? 'Your wallet' : 'Connect wallet';
  viewSwitch.hidden = opening;
  depositStatus.hidden = !opening;
  walletSwitch.setAttribute('aria-pressed', String(!swapping));
  swapSwitch.setAttribute('aria-pressed', String(swapping));
  element('wallet-connect').hidden = view !== 'wallet' || Boolean(account);
  element('wallet-connected').hidden = view !== 'wallet' || !account;
  element('wallet-stats').hidden = view !== 'wallet' || !account;
  element('wallet-footnote').hidden = view !== 'wallet';
  status.hidden = view !== 'wallet' || !status.textContent;
  form.hidden = !swapping;
  const addressNote = element('wallet-swap-account');
  addressNote.hidden = !account;
  addressNote.textContent = account ? `${wallet.name} · ${shortAddress(account.address)}` : '';
  renderSwapBalance(assetInput.value);
  const editable = swapStage === 'entry' || swapStage === 'review';
  amountInput.disabled = assetInput.disabled = !editable;
  const waitingForQuote = Boolean(quoting || quoteDebounce);
  submit.disabled = (swapStage === 'entry' && (!amountInput.value.trim() || waitingForQuote || pending))
    || swapStage === 'signing' || swapStage === 'submitting';
  receive.setAttribute('aria-busy', String(waitingForQuote));
  submit.textContent = {
    entry: pending ? 'Connecting…' : waitingForQuote ? 'Getting quote…' : !amountInput.value.trim() ? 'Enter amount' : account ? 'Get quote' : 'Connect wallet',
    review: 'Buy WBTC',
    signing: 'Approve in your wallet…',
    submitting: 'Confirming swap…',
    done: 'Done',
    unknown: 'Done',
  }[swapStage];
}

function showSwapStatus(message = '', tone = '') {
  swapStatus.textContent = message;
  swapStatus.hidden = !message;
  swapStatus.dataset.tone = tone;
}

function clearQuote(message) {
  clearTimeout(quoteDebounce);
  quoteDebounce = undefined;
  quoting?.abort();
  quoting = undefined;
  clearTimeout(quoteTimer);
  quote = undefined;
  swapStage = 'entry';
  element('wallet-swap-receive-label').textContent = 'You receive';
  receive.textContent = amountInput.value.trim() ? '—' : '0.00';
  element('wallet-quote-details').hidden = true;
  transactionLink.hidden = true;
  transactionLink.removeAttribute('href');
  showSwapStatus(message);
  renderView();
}

function openSwap() {
  view = 'swap';
  renderView();
  scheduleQuote();
}

function showWallet() {
  if (swapStage === 'entry' || swapStage === 'review') clearQuote();
  view = 'wallet';
  resumeSwap = false;
  renderView();
}

function scheduleQuote(delay = 350) {
  if (!dialog.open || view !== 'swap' || !account || swapStage !== 'entry' || quoting || !amountInput.value.trim()) return;
  try {
    parseSwapAmount(amountInput.value, SWAP_ASSETS[assetInput.value].decimals);
  } catch {
    return;
  }
  clearTimeout(quoteDebounce);
  // Keyless order requests are limited to 0.5 per second per IP.
  quoteDebounce = setTimeout(() => {
    quoteDebounce = undefined;
    void reviewSwap();
  }, Math.max(delay, lastQuoteStarted + 2050 - performance.now()));
  renderView();
}

async function reviewSwap() {
  if (!dialog.open || view !== 'swap' || !account || swapStage !== 'entry') return;
  const signer = wallet?.features['solana:signTransaction'];
  if (typeof signer?.signTransaction !== 'function' || !account.features?.includes('solana:signTransaction')) {
    showSwapStatus('This wallet can connect. Choose a wallet that supports Solana swap approval to continue.');
    renderView();
    return;
  }
  try {
    const asset = SWAP_ASSETS[assetInput.value];
    const amount = parseSwapAmount(amountInput.value, asset.decimals);
    const controller = new AbortController();
    quoting = controller;
    lastQuoteStarted = performance.now();
    const timeout = setTimeout(() => controller.abort('timeout'), 12_000);
    renderView();
    showSwapStatus();
    try {
      const next = await requestSwapQuote({ asset, amount, address: account.address, signal: controller.signal });
      if (quoting !== controller) return;
      quote = next;
      swapStage = 'review';
      receive.textContent = formatSwapUnits(next.received, 8);
      element('wallet-swap-minimum').textContent = formatSwapUnits(next.minimum, 8) + ' WBTC';
      element('wallet-swap-fees-row').hidden = next.fees === null;
      if (next.fees !== null) element('wallet-swap-fees').textContent = formatSwapUnits(next.fees, 9) + ' SOL';
      element('wallet-swap-rate-row').hidden = next.feeBps === null;
      if (next.feeBps !== null) element('wallet-swap-rate').textContent = formatSwapUnits(next.feeBps, 2) + '%';
      element('wallet-quote-details').hidden = false;
      quoteTimer = setTimeout(() => {
        if (swapStage === 'review') clearQuote('Quote expired. Get a fresh price.');
      }, next.expires - Date.now());
    } catch (error) {
      if (quoting !== controller) return;
      showSwapStatus(controller.signal.aborted ? 'Quote timed out. Try again.' : (error instanceof TypeError ? 'Unable to reach Jupiter. Try again.' : error.message));
    } finally {
      clearTimeout(timeout);
      if (quoting === controller) quoting = undefined;
      renderView();
    }
  } catch (error) {
    showSwapStatus(error.message);
    renderView();
    amountInput.focus();
  }
}

function showTransaction(signature) {
  if (!signature) return;
  transactionLink.href = `https://explorer.solana.com/tx/${signature}`;
  transactionLink.hidden = false;
}

async function approveSwap() {
  const reviewed = quote;
  const signer = account;
  const signerVersion = version;
  const dialogVersion = dialogOpen;
  if (!reviewed || !signer || Date.now() >= reviewed.expires) {
    clearQuote('Quote expired. Review a fresh quote.');
    return;
  }
  swapStage = 'signing';
  renderView();
  showSwapStatus('Check the amounts in your wallet before approving.', 'info');
  let signed;
  try {
    signed = await signSwap(reviewed, wallet.features['solana:signTransaction'], signer);
  } catch (error) {
    const rejected = error?.code === 4001 || /reject|denied|cancel/i.test(error?.message);
    clearQuote(rejected ? 'Swap cancelled in your wallet.' : 'The wallet couldn’t sign this swap. Review a fresh quote.');
    return;
  }
  if (version !== signerVersion || account !== signer || dialogOpen !== dialogVersion
    || view !== 'swap' || !dialog.open || Date.now() >= reviewed.expires) {
    clearQuote('Swap cancelled. Review a fresh quote to continue.');
    return;
  }
  swapStage = 'submitting';
  showTransaction(swapSignature(signed));
  renderView();
  showSwapStatus('Confirming on Solana.', 'info');
  try {
    const result = await executeSwap(reviewed, signed);
    showTransaction(result.signature);
    if (result.status === 'confirmed') {
      swapStage = 'done';
      element('wallet-swap-receive-label').textContent = 'Received';
      receive.textContent = formatSwapUnits(result.received, 8);
      showSwapStatus(`Swap confirmed. ${formatSwapUnits(result.received, 8)} WBTC was credited to your wallet.`, 'success');
      void refreshWalletBalances({ force: true });
      renderView();
      return;
    }
    if (result.status === 'failed') {
      clearQuote('This swap didn’t complete. Review a fresh quote to try again.');
      showTransaction(result.signature);
      return;
    }
  } catch {
    // The network may have accepted the submission before the response was lost.
  }
  swapStage = 'unknown';
  renderView();
  showSwapStatus('Confirmation is unavailable. Check this swap in your wallet before trying another.');
}

swapSwitch.addEventListener('click', openSwap);
walletSwitch.addEventListener('click', showWallet);
function updateSwapInput() {
  form.querySelector('.wallet-pair').dataset.asset = assetInput.value;
  clearQuote();
  scheduleQuote();
}
amountInput.addEventListener('input', updateSwapInput);
amountInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && swapStage === 'review') {
    event.preventDefault();
    submit.focus();
  }
});
assetInput.addEventListener('change', updateSwapInput);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  if (swapStage === 'done' || swapStage === 'unknown') { dialog.close(); return; }
  if (swapStage === 'review') { void approveSwap(); return; }
  if (!account) {
    resumeSwap = true;
    if (wallets.length === 1) {
      void connect(wallets[0]);
      return;
    }
    view = 'wallet';
    renderView();
    (walletList.querySelector('button') || closeButton).focus();
    return;
  }
  try {
    parseSwapAmount(amountInput.value, SWAP_ASSETS[assetInput.value].decimals);
    scheduleQuote(0);
  } catch (error) {
    showSwapStatus(error.message);
    amountInput.focus();
  }
});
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
depositTrigger.hidden = false;
element('funding-actions').hidden = false;
function openDialog(initialView, source) {
  dialogOpen++;
  dialogTrigger = source;
  view = initialView;
  renderWallets();
  renderView();
  dialog.showModal();
  void refreshWalletBalances();
  if (initialView === 'swap') openSwap();
}
trigger.addEventListener('click', () => openDialog('wallet', trigger));
depositTrigger.addEventListener('click', () => openDialog('deposit', depositTrigger));
element('deposit-continue-practice').addEventListener('click', () => dialog.close());
closeButton.addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (event) => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
dialog.addEventListener('close', () => {
  dialogOpen++;
  if (swapStage !== 'signing' && swapStage !== 'submitting') {
    if (swapStage !== 'unknown') clearQuote();
    showWallet();
  }
  dialogTrigger.focus();
});
setInterval(() => { if (dialog.open && !document.hidden) void refreshWalletBalances(); }, 15_000);
element('wallet-disconnect').addEventListener('click', async () => {
  const disconnect = wallet?.features['standard:disconnect'];
  clearAccount();
  showStatus('Wallet disconnected.');
  walletList.querySelector('button')?.focus();
  try { await disconnect?.disconnect(); } catch { /* The local connection is already cleared. */ }
});
