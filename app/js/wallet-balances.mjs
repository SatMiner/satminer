import { formatSwapUnits, SWAP_ASSETS } from './wbtc-swap.mjs';
import { refreshUsdValues } from './usd-values.mjs';

const fields = Object.entries({
  WBTC: { id: 'wallet-stat-wbtc', decimals: 8 },
  SOL: { id: 'wallet-stat-sol', decimals: SWAP_ASSETS.SOL.decimals },
  USDC: { id: 'wallet-stat-usdc', decimals: SWAP_ASSETS.USDC.decimals },
});
const element = (id) => document.getElementById(id);
const refreshButton = element('wallet-stats-refresh');
const status = element('wallet-stats-status');
const wbtcUsd = element('wallet-stat-wbtc-usd');
const payBalance = element('wallet-pay-balance');
let address;
let snapshot;
let inFlight;
let message = '';
let selectedAsset;
let lastAttempt = -Infinity;

function render() {
  for (const [symbol, { id, decimals }] of fields) {
    const value = snapshot?.balances[symbol];
    element(id).textContent = value === undefined ? '—' : formatSwapUnits(value, decimals);
  }
  if (snapshot) wbtcUsd.dataset.wbtcUnits = snapshot.balances.WBTC;
  else delete wbtcUsd.dataset.wbtcUnits;
  wbtcUsd.hidden = !snapshot;
  refreshUsdValues();
  refreshButton.disabled = Boolean(inFlight);
  element('wallet-stats').setAttribute('aria-busy', String(Boolean(inFlight)));
  status.textContent = message;
  status.hidden = !message;
  renderSwapBalance(selectedAsset);
}

export function renderSwapBalance(symbol) {
  selectedAsset = symbol;
  payBalance.hidden = !address || !symbol;
  if (payBalance.hidden) return;
  if (snapshot) {
    payBalance.textContent = `Balance: ${formatSwapUnits(snapshot.balances[symbol], SWAP_ASSETS[symbol]?.decimals ?? 8)} ${symbol}`;
  } else {
    payBalance.textContent = inFlight ? 'Reading balance…' : 'Balance unavailable';
  }
}

export function setBalanceAddress(value) {
  if (value === address) return;
  address = value;
  inFlight?.abort();
  inFlight = undefined;
  lastAttempt = -Infinity;
  snapshot = undefined;
  message = address ? 'Reading Solana balances…' : '';
  render();
}

export async function refreshWalletBalances({ force = false } = {}) {
  if (!address || (!force && (inFlight || performance.now() - lastAttempt < 30_000))) return;
  if (force) inFlight?.abort();
  const controller = new AbortController();
  inFlight = controller;
  lastAttempt = performance.now();
  message = snapshot ? 'Refreshing balances…' : 'Reading Solana balances…';
  render();
  try {
    const response = await fetch('/api/wallet/stats', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      credentials: 'omit',
      body: JSON.stringify(force ? { address, refresh: true } : { address }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]),
    });
    if (inFlight !== controller) return;
    if (!response.ok) throw new Error('Wallet stats unavailable');
    const data = await response.json();
    if (inFlight !== controller) return;
    const observed = Date.parse(data?.observedAt);
    if (!Number.isFinite(observed) || Math.abs(Date.now() - observed) > 60_000
      || fields.some(([symbol]) => typeof data?.balances?.[symbol] !== 'string'
        || !/^(?:0|[1-9]\d{0,19})$/.test(data.balances[symbol])
        || !Number.isSafeInteger(data?.slots?.[symbol]) || data.slots[symbol] < 0)) {
      throw new Error('Invalid wallet stats');
    }
    snapshot = data;
    message = `Solana mainnet · Updated ${new Date(observed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  } catch {
    if (inFlight !== controller) return;
    snapshot = undefined;
    message = 'Balances unavailable. Try refreshing.';
  } finally {
    if (inFlight === controller) {
      inFlight = undefined;
      render();
    }
  }
}

refreshButton.addEventListener('click', () => { void refreshWalletBalances({ force: true }); });
