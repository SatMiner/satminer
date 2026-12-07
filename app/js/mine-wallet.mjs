import { assertPublicKey, WBTC_MINT } from '/lib/wbtc.mjs';
import { observeSolanaWallets } from './standard-wallets.mjs';
import { SWAP_ASSETS, executeSwap, formatSwapUnits, parseSwapAmount, requestSwapQuote, signSwap, signWalletTransaction, swapSignature } from './wbtc-swap.mjs';
import { refreshWalletBalances, renderSwapBalance, setBalanceAddress } from './wallet-balances.mjs';
import { createSessionCapability, depositsOpen, getLiveSession, keepSession, keepTransfer, liveReady, liveStatus, liveUnits, prepareTransfer, readTransfer, rememberedSession, rememberedTransfer, setLiveSession, submitTransfer } from './live-client.mjs';
import { createWalletHistory } from './wallet-history.mjs';
import { consoleMode } from './console-mode.mjs';

const MAINNET = 'solana:mainnet';
const EXCLUDED_ACCOUNT_DIGEST = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const mainnetMode = consoleMode === 'mainnet';
const appUrl = `https://satminer.io/mine?mode=${consoleMode}`;
const element = (id) => document.getElementById(id);
const trigger = element('wallet-open');
const depositTrigger = element('wallet-swap-launch');
const toolbarLabel = element('wallet-toolbar-label');
const depositStatus = element('deposit-launch-status');
const depositStatusAction = element('deposit-continue-practice');
const depositDetails = depositStatus.querySelector('a');
const viewSwitch = element('wallet-view-wallet').parentElement;
const walletSwitch = element('wallet-view-wallet');
const swapSwitch = element('wallet-swap-open');
const historySwitch = element('wallet-view-history');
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
const history = createWalletHistory({ section: element('wallet-history'), access: element('wallet-history-access'),
  rows: element('wallet-history-list'), status: element('wallet-history-status'), refresh: element('wallet-history-refresh'),
  scope: element('wallet-history-scope') });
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
let live = false;
let checkingMainnet = mainnetMode;
let transferKind = 'deposit';
let accountFunds;
let fundsReading;
let transfer;
let transferReading;
let transferTimer;
let waitingSettlement;
const transferLabels = { deposit: 'Deposit', withdraw: 'Withdraw', allocate: 'Enable rounds', refund: 'Recover WBTC' };
const assetDecimals = () => SWAP_ASSETS[assetInput.value]?.decimals ?? 8;
const canUseTransferForm = () => !mainnetMode || live;

function clearLiveAccount() {
  accountFunds = undefined;
  history.setAccount(undefined);
  if (view === 'history') view = 'wallet';
  if (live) {
    element('wallet-funds-free').textContent = 'Unavailable';
    element('wallet-funds-stake').textContent = 'Unavailable';
    element('wallet-funds-note').hidden = true;
  }
  fundsReading?.abort();
  fundsReading = undefined;
  transfer = undefined;
  transferReading = undefined;
  waitingSettlement = undefined;
  clearTimeout(transferTimer);
  if (live && ['signing', 'submitting'].includes(swapStage)) clearQuote();
  if (getLiveSession()) setLiveSession(null);
}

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
  status.hidden = view !== 'wallet' || !message;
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
  clearLiveAccount();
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
  clearLiveAccount();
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
    history.setAccount(account, provider.features['solana:signMessage']);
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
    if (live) {
      transfer = rememberedTransfer(address);
      if (transfer) void reconcileTransfer();
      else void refreshFunds();
    }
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
      if (live) {
        view = 'swap';
        showTransfer();
      } else openSwap();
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

function renderDepositStatus() {
  const [heading, description, action] = !mainnetMode ? [
    'Deposits on Mainnet', 'Practice uses simulated WBTC. Switch to Mainnet to check live deposit availability.', 'Open Mainnet',
  ] : checkingMainnet ? [
    'Checking deposit availability', 'Waiting for SatMiner’s Mainnet release check.', 'Back to console',
  ] : live ? [
    'Deposits are paused', 'Wallet access and withdrawals are available.', 'Open Wallet',
  ] : [
    'Mainnet deposits unavailable', 'SatMiner needs a verified Mainnet release before it can accept deposits.', 'Open Practice',
  ];
  element('deposit-launch-title').textContent = heading;
  depositStatus.querySelector('p').textContent = description;
  depositStatusAction.textContent = action;
  const showRecovery = mainnetMode && !checkingMainnet && !live;
  depositDetails.href = showRecovery ? '/recover' : '/#release';
  depositDetails.textContent = showRecovery ? 'Recover funds' : 'Launch details';
}

function renderView() {
  const swapping = view === 'swap';
  const opening = view === 'deposit';
  const viewingHistory = view === 'history';
  title.textContent = opening ? 'Deposit status' : swapping ? (live ? transferLabels[transferKind] : 'Buy WBTC') : viewingHistory ? 'Transaction activity' : account ? 'Your wallet' : 'Connect wallet';
  viewSwitch.hidden = opening;
  depositStatus.hidden = !opening;
  if (opening) renderDepositStatus();
  walletSwitch.setAttribute('aria-pressed', String(view === 'wallet'));
  swapSwitch.setAttribute('aria-pressed', String(swapping));
  historySwitch.setAttribute('aria-pressed', String(viewingHistory));
  historySwitch.hidden = !live || !account;
  historySwitch.disabled = swapStage === 'signing';
  history.show(viewingHistory && dialog.open);
  element('wallet-connect').hidden = view !== 'wallet' || Boolean(account);
  element('wallet-connected').hidden = view !== 'wallet' || !account;
  element('wallet-stats').hidden = view !== 'wallet' || !account;
  element('wallet-funds').hidden = view !== 'wallet' || !account || !live;
  element('wallet-footnote').hidden = view !== 'wallet';
  status.hidden = view !== 'wallet' || !status.textContent;
  form.hidden = !swapping;
  const addressNote = element('wallet-swap-account');
  addressNote.hidden = !account;
  addressNote.textContent = account ? `${wallet.name} · ${shortAddress(account.address)}` : '';
  if (!live || transferKind === 'deposit') renderSwapBalance(assetInput.value);
  else {
    renderSwapBalance(undefined);
    const payBalance = element('wallet-pay-balance');
    payBalance.hidden = !accountFunds;
    payBalance.textContent = accountFunds ? `${formatSwapUnits(transferKind === 'refund' ? accountFunds.stake : accountFunds.free, 8)} WBTC available` : '';
  }
  const editable = (swapStage === 'entry' || swapStage === 'review') && !transfer;
  amountInput.disabled = !editable || (live && transferKind === 'refund');
  assetInput.disabled = !editable || (live && transferKind !== 'deposit');
  const waitingForQuote = Boolean(quoting || quoteDebounce);
  submit.disabled = (swapStage === 'entry' && (!amountInput.value.trim() || waitingForQuote || pending))
    || swapStage === 'signing' || swapStage === 'submitting';
  receive.setAttribute('aria-busy', String(waitingForQuote));
  submit.textContent = {
    entry: pending ? 'Connecting…' : waitingForQuote ? 'Getting quote…' : live && !account ? 'Connect wallet' : !amountInput.value.trim() ? 'Enter amount' : account ? 'Get quote' : 'Connect wallet',
    review: live ? transferLabels[transferKind] : 'Buy WBTC',
    signing: 'Approve in your wallet…',
    submitting: live ? 'Confirming on Solana…' : 'Confirming swap…',
    done: 'Done',
    unknown: 'Done',
  }[swapStage];
  if (!live) swapSwitch.hidden = mainnetMode;
  if (live) {
    if (!account && swapStage === 'entry') submit.disabled = pending;
    const locked = Boolean(transfer) || ['signing', 'submitting'].includes(swapStage);
    swapSwitch.hidden = !depositsOpen() && !transfer;
    swapSwitch.disabled = swapStage === 'signing' || swapStage === 'submitting' && !transfer;
    swapSwitch.textContent = transfer ? 'Transfer status' : 'Deposit';
    depositTrigger.textContent = transfer ? 'Transfer status' : 'Deposit';
    element('wallet-withdraw').disabled = locked || !accountFunds?.free;
    element('wallet-allocate').hidden = !depositsOpen() || !accountFunds?.free || Boolean(accountFunds?.stake);
    element('wallet-allocate').disabled = locked;
    element('wallet-refund').hidden = !accountFunds?.stake || !fundsExpired(accountFunds);
    element('wallet-refund').disabled = locked;
  }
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
  element('wallet-swap-receive-label').textContent = live ? (transferKind === 'withdraw' ? 'To your wallet' : transferKind === 'allocate' ? 'Round balance' : 'SatMiner receives') : 'You receive';
  receive.textContent = amountInput.value.trim() ? '—' : '0.00';
  element('wallet-quote-details').hidden = true;
  element('wallet-swap-allocation-row').hidden = true;
  transactionLink.hidden = true;
  transactionLink.removeAttribute('href');
  showSwapStatus(message);
  renderView();
}

function openSwap() {
  if (!canUseTransferForm()) return;
  if (live) {
    if (transfer || swapStage === 'signing' || swapStage === 'submitting') { view = 'swap'; renderView(); return; }
    if (!depositsOpen()) return;
    if (view !== 'swap' || transferKind !== 'deposit') configureTransfer('deposit');
  }
  view = 'swap';
  renderView();
  scheduleQuote();
}

function showWallet() {
  if (!transfer && (swapStage === 'entry' || swapStage === 'review')) clearQuote();
  view = 'wallet';
  resumeSwap = false;
  renderView();
}

function scheduleQuote(delay = 350) {
  if (!canUseTransferForm() || !dialog.open || view !== 'swap' || !account || swapStage !== 'entry' || quoting || transfer || !amountInput.value.trim()) return;
  try {
    parseSwapAmount(amountInput.value, assetDecimals());
  } catch {
    return;
  }
  clearTimeout(quoteDebounce);
  // Keyless order requests are limited to 0.5 per second per IP.
  quoteDebounce = setTimeout(() => {
    quoteDebounce = undefined;
    void reviewSwap();
  }, Math.max(delay, lastQuoteStarted + (live ? 1000 : 2050) - performance.now()));
  renderView();
}

async function reviewSwap() {
  if (!canUseTransferForm() || !dialog.open || view !== 'swap' || !account || swapStage !== 'entry') return;
  const signer = wallet?.features['solana:signTransaction'];
  if (typeof signer?.signTransaction !== 'function' || !account.features?.includes('solana:signTransaction')) {
    showSwapStatus('Choose a wallet that supports Solana transaction approval.');
    renderView();
    return;
  }
  try {
    const asset = SWAP_ASSETS[assetInput.value];
    const amount = parseSwapAmount(amountInput.value, assetDecimals());
    const owner = account.address;
    const kind = transferKind;
    const assetName = assetInput.value;
    const controller = new AbortController();
    quoting = controller;
    lastQuoteStarted = performance.now();
    const timeout = setTimeout(() => controller.abort('timeout'), 12_000);
    renderView();
    showSwapStatus();
    try {
      let next;
      if (live) {
        const capability = ['deposit', 'allocate'].includes(kind) && !accountFunds?.stake ? await createSessionCapability() : null;
        const request = { owner, kind, asset: assetName, amount,
          ...(capability ? { sessionDigest: capability.sessionDigest } : {}),
          ...(kind === 'refund' ? { epoch: String(accountFunds?.epoch) } : {}) };
        const prepared = await prepareTransfer(request, controller.signal);
        next = { ...prepared, capability: prepared.allocation ? capability : null, owner, feeBps: null };
      } else next = await requestSwapQuote({ asset, amount, address: owner, signal: controller.signal });
      if (quoting !== controller) return;
      quote = next;
      swapStage = 'review';
      receive.textContent = formatSwapUnits(next.received, 8);
      element('wallet-swap-minimum').textContent = formatSwapUnits(next.minimum, 8) + ' WBTC';
      element('wallet-swap-fees-row').hidden = next.fees === null;
      element('wallet-swap-fees-label').textContent = live ? 'Estimated network fee' : 'Network fees and account rent';
      if (next.fees !== null) element('wallet-swap-fees').textContent = formatSwapUnits(next.fees, 9) + ' SOL';
      element('wallet-swap-rent-row').hidden = !live || !next.rent;
      if (next.rent) element('wallet-swap-rent').textContent = formatSwapUnits(next.rent, 9) + ' SOL';
      element('wallet-swap-rate-row').hidden = next.feeBps === null;
      if (next.feeBps !== null) element('wallet-swap-rate').textContent = formatSwapUnits(next.feeBps, 2) + '%';
      element('wallet-swap-allocation-row').hidden = !live || kind === 'allocate' || !next.allocation;
      if (live && next.allocation) element('wallet-swap-allocation').textContent = `${formatSwapUnits(next.allocation, 8)} WBTC`;
      element('wallet-quote-details').hidden = false;
      quoteTimer = setTimeout(() => {
        if (swapStage === 'review') clearQuote('Quote expired. Get a fresh price.');
      }, next.expires - Date.now());
    } catch (error) {
      if (quoting !== controller) return;
      showSwapStatus(controller.signal.aborted ? 'Quote timed out. Try again.' : (error instanceof TypeError ? 'Unable to get a quote. Try again.' : error.message));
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

function fundsExpired(funds) {
  return /^\d{1,20}$/.test(funds?.expiry) && /^\d{1,20}$/.test(funds?.slot) && BigInt(funds.slot) > BigInt(funds.expiry);
}

async function refreshFunds(sessionToken, sessionEpoch) {
  const owner = account?.address;
  if (!live || !owner) return false;
  fundsReading?.abort();
  const controller = new AbortController();
  fundsReading = controller;
  const note = element('wallet-funds-note');
  try {
    const funds = await liveStatus(owner, controller.signal);
    if (controller.signal.aborted || account?.address !== owner) return false;
    accountFunds = funds;
    element('wallet-funds-free').textContent = formatSwapUnits(funds.free, 8);
    element('wallet-funds-stake').textContent = formatSwapUnits(funds.stake, 8);
    const epoch = String(funds.epoch);
    if (sessionToken && funds.stake > 0n && /^\d{1,20}$/.test(epoch) && (sessionEpoch == null || epoch === String(sessionEpoch))) {
      keepSession(owner, { token: sessionToken, epoch });
    }
    const saved = rememberedSession(owner);
    const active = getLiveSession();
    if (saved && saved.epoch === epoch && funds.stake > 0n && (active?.token !== saved.token || active.epoch !== epoch)) {
      setLiveSession({ ...saved, owner });
    } else if (active?.owner === owner && (active.epoch !== epoch || !funds.stake)) {
      setLiveSession(null);
    }
    note.textContent = transfer ? 'A transfer is awaiting confirmation.' : funds.stake && !saved
      ? 'Open the browser that enabled this allocation, or recover it after expiry.' : '';
    return !sessionToken || saved?.token === sessionToken;
  } catch {
    if (controller.signal.aborted || account?.address !== owner) return false;
    accountFunds = undefined;
    element('wallet-funds-free').textContent = 'Unavailable';
    element('wallet-funds-stake').textContent = 'Unavailable';
    note.textContent = 'Couldn’t read your SatMiner balance. Refresh to try again.';
    return false;
  } finally {
    if (fundsReading === controller) {
      fundsReading = undefined;
      note.hidden = !note.textContent;
      renderView();
    }
  }
}

function configureTransfer(kind) {
  transferKind = kind;
  const labels = { deposit: 'You pay', withdraw: 'You withdraw', allocate: 'Allocate from SatMiner', refund: 'Expired allocation' };
  const details = {
    deposit: 'SOL and USDC convert in the same Solana transaction. Temporary account funding returns after the deposit.',
    withdraw: `Destination ${account ? shortAddress(account.address) : 'your connected wallet'}.`,
    allocate: 'Sets aside WBTC for rounds until you finish the session or it expires.',
    refund: 'Returns the expired allocation to your withdrawable SatMiner balance.',
  };
  element('wallet-swap-pay-label').textContent = labels[kind];
  element('wallet-swap-asset').setAttribute('aria-label', kind === 'deposit' ? 'Asset to deposit' : 'Asset');
  element('wallet-swap-minimum-label').textContent = kind === 'deposit' ? 'Minimum credited' : 'Minimum received';
  element('wallet-swap-footnote').textContent = details[kind];
  assetInput.value = kind === 'deposit' ? 'SOL' : 'WBTC';
  amountInput.value = kind === 'refund' && accountFunds?.stake ? formatSwapUnits(accountFunds.stake, 8) : '';
  form.querySelector('.wallet-pair').dataset.asset = assetInput.value;
  clearQuote();
}

function showTransfer(kind = transferKind) {
  if (!live) return;
  if (!transfer && !['signing', 'submitting'].includes(swapStage) && (view !== 'swap' || transferKind !== kind)) configureTransfer(kind);
  view = 'swap';
  if (transfer) setTransferPending(transfer);
  renderView();
  scheduleQuote();
}

function setTransferPending(item) {
  if (transferLabels[item.kind] && transferKind !== item.kind) configureTransfer(item.kind);
  if (item.asset && item.amount) {
    assetInput.value = item.asset;
    amountInput.value = formatSwapUnits(item.amount, assetDecimals());
    form.querySelector('.wallet-pair').dataset.asset = item.asset;
  }
  swapStage = 'submitting';
  showTransaction(item.signature);
  showSwapStatus('Waiting for Solana finality. You can close this panel and return to it later.', 'info');
  renderView();
}

async function reconcileTransfer(initial, submitted = false) {
  const item = transfer;
  if (!item || transferReading) return;
  transferReading = item;
  clearTimeout(transferTimer);
  try {
    let result = initial ?? await readTransfer(item);
    if (!submitted && result.state === 'prepared' && item.signed && Date.now() < item.expires) result = await submitTransfer(item, item.signed);
    if (transfer !== item) return;
    if (result.signature) item.signature = result.signature;
    if (result.state !== 'prepared') delete item.signed;
    if ((['pending', 'prepared', 'queued'].includes(result.state) && !(result.state === 'prepared' && Date.now() >= item.expires))
        || (item.kind === 'settlement' && result.state === 'failed')) {
      keepTransfer(item.owner, item);
      setTransferPending(item);
      return;
    }
    const credited = result.credited === null || result.credited === undefined ? null : liveUnits(result.credited);
    const completed = result.state === 'finalized';
    if (completed && item.token && !await refreshFunds(item.token, result.epoch)) return;
    if (transfer !== item) return;
    keepTransfer(item.owner, null);
    transfer = undefined;
    if (completed) {
      swapStage = 'done';
      if (credited !== null) receive.textContent = formatSwapUnits(credited, 8);
      const message = { deposit: 'Deposit finalized.', withdraw: 'WBTC sent to your wallet.', allocate: 'Round allocation ready.', refund: 'WBTC returned to your withdrawable balance.', settlement: 'Round balance settled.' }[item.kind];
      showSwapStatus(message, 'success');
      if (view === 'wallet') showStatus(message);
      if (item.kind === 'settlement') window.dispatchEvent(new Event('satminer:settlement-complete'));
      void refreshFunds();
      void refreshWalletBalances({ force: true });
    } else {
      clearQuote(['prepared', 'expired'].includes(result.state) ? 'Transfer expired. Get a fresh quote.' : 'The transfer failed on Solana. Get a fresh quote to retry.');
      if (view === 'wallet') showStatus(swapStatus.textContent);
    }
    showTransaction(item.signature);
  } catch (error) {
    if (transfer === item && error.status === 404 && item.expires && Date.now() >= item.expires) {
      keepTransfer(item.owner, null);
      transfer = undefined;
      clearQuote('Quote expired. Check the displayed transaction before trying again.');
      showTransaction(item.signature);
    } else if (transfer === item) setTransferPending(item);
  } finally {
    if (transferReading === item) transferReading = undefined;
    if (transfer === item) transferTimer = setTimeout(() => void reconcileTransfer(), 2200);
    if (!transfer && waitingSettlement && waitingSettlement.owner === account?.address) {
      const queued = waitingSettlement;
      waitingSettlement = undefined;
      trackSettlement(queued);
    }
    renderView();
  }
}

async function approveTransfer() {
  const reviewed = quote;
  const signer = account;
  const signerVersion = version;
  const dialogVersion = dialogOpen;
  if (!reviewed || !signer || reviewed.owner !== signer.address || Date.now() >= reviewed.expires) {
    clearQuote('Quote expired. Get a fresh quote.');
    return;
  }
  swapStage = 'signing';
  renderView();
  showSwapStatus('Check the amounts in your wallet before approving.', 'info');
  let signed;
  try {
    signed = await signWalletTransaction(reviewed, wallet.features['solana:signTransaction'], signer);
  } catch (error) {
    if (version === signerVersion) clearQuote(error?.code === 4001 || /reject|denied|cancel/i.test(error?.message)
      ? 'Approval cancelled.' : 'Your wallet couldn’t sign the transfer. Get a fresh quote.');
    return;
  }
  if (version !== signerVersion || account !== signer || dialogOpen !== dialogVersion || view !== 'swap' || !dialog.open
      || Date.now() >= reviewed.expires) {
    if (version === signerVersion) clearQuote('Approval expired. Get a fresh quote.');
    return;
  }
  const item = { id: reviewed.id, owner: signer.address, kind: reviewed.kind, asset: assetInput.value, expires: reviewed.expires,
    amount: parseSwapAmount(amountInput.value, assetDecimals()), token: reviewed.capability?.token,
    signed: btoa(String.fromCharCode(...signed)), signature: swapSignature(signed) || undefined };
  transfer = item;
  keepTransfer(item.owner, item);
  setTransferPending(item);
  transferReading = item;
  let initial;
  try { initial = await submitTransfer(item, item.signed); } catch { /* The first submit may have succeeded. Reconcile by ID. */ }
  if (transferReading === item) transferReading = undefined;
  if (transfer === item) void reconcileTransfer(initial, true);
}

async function approveSwap() {
  if (mainnetMode) return;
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
historySwitch.addEventListener('click', () => {
  if (!live || !account || swapStage === 'signing') return;
  if (!transfer && (swapStage === 'entry' || swapStage === 'review')) clearQuote();
  view = 'history';
  renderView();
});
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
  if (!canUseTransferForm() || view !== 'swap' || submit.disabled) return;
  if (swapStage === 'done' || swapStage === 'unknown') { dialog.close(); return; }
  if (swapStage === 'review') { void (live ? approveTransfer() : approveSwap()); return; }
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
    parseSwapAmount(amountInput.value, assetDecimals());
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
  if (dialog.open) return;
  if (initialView === 'deposit' && live && (depositsOpen() || transfer)) initialView = 'swap';
  dialogOpen++;
  dialogTrigger = source;
  if (live && initialView === 'swap' && !transfer && !['signing', 'submitting'].includes(swapStage)) configureTransfer('deposit');
  view = initialView;
  renderWallets();
  renderView();
  dialog.showModal();
  void refreshWalletBalances();
  if (live && !transferReading) void refreshFunds();
  if (initialView === 'swap') { if (live) showTransfer(); else openSwap(); }
}
trigger.addEventListener('click', () => openDialog('wallet', trigger));
depositTrigger.addEventListener('click', () => openDialog('deposit', depositTrigger));
depositStatusAction.addEventListener('click', () => {
  if (!mainnetMode) location.assign('/mine?mode=mainnet');
  else if (checkingMainnet) dialog.close();
  else if (live) { showWallet(); walletSwitch.focus(); }
  else location.assign('/mine?mode=practice');
});
closeButton.addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (event) => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
dialog.addEventListener('close', () => {
  dialogOpen++;
  history.show(false);
  if (swapStage !== 'signing' && swapStage !== 'submitting') {
    if (swapStage !== 'unknown') clearQuote();
    showWallet();
  }
  dialogTrigger.focus();
});
for (const kind of ['withdraw', 'allocate', 'refund']) {
  element(`wallet-${kind}`).addEventListener('click', () => showTransfer(kind));
}
element('wallet-stats-refresh').addEventListener('click', () => { if (!transferReading) void refreshFunds(); });
window.addEventListener('satminer:open-wallet', (event) => openDialog(event.detail === 'deposit' ? 'deposit' : 'wallet', event.detail === 'deposit' ? depositTrigger : trigger));
function trackSettlement(item) {
  if (transfer?.id === item.id) return;
  if (transfer) { waitingSettlement = item; return; }
  transfer = item;
  keepTransfer(item.owner, transfer);
  void reconcileTransfer();
}
window.addEventListener('satminer:settlement', (event) => {
  const item = event.detail;
  if (!live || !account || !item?.id) return;
  trackSettlement({ owner: account.address, kind: 'settlement', id: item.id, signature: item.signature });
});
setInterval(() => {
  if (!document.hidden && dialog.open) {
    void refreshWalletBalances();
    if (!transferReading) void refreshFunds();
  }
}, 15_000);

renderView();
if (mainnetMode) void liveReady().then((ready) => {
  checkingMainnet = false;
  if (!ready) {
    element('wallet-footnote').textContent = 'Mainnet funding is unavailable.';
    renderView();
    return;
  }
  live = true;
  const option = document.createElement('option');
  option.value = option.textContent = 'WBTC';
  assetInput.append(option);
  element('wallet-footnote').textContent = 'SatMiner funds are held in the verified Solana vault.';
  configureTransfer('deposit');
  if (account) {
    transfer = rememberedTransfer(account.address);
    if (transfer) void reconcileTransfer();
    else void refreshFunds();
  }
  if (dialog.open && view === 'deposit' && (depositsOpen() || transfer)) showTransfer();
  else renderView();
  scheduleQuote();
});
element('wallet-disconnect').addEventListener('click', async () => {
  const disconnect = wallet?.features['standard:disconnect'];
  clearAccount();
  showStatus('Wallet disconnected.');
  walletList.querySelector('button')?.focus();
  try { await disconnect?.disconnect(); } catch { /* The local connection is already cleared. */ }
});
