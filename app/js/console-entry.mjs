import { consoleMode, mainnetState } from './console-mode.mjs';

const element = (id) => document.getElementById(id);
const mainnet = consoleMode === 'mainnet';
element(mainnet ? 'mainnet-mode-link' : 'practice-mode-link').setAttribute('aria-current', 'page');

if (mainnet) {
  const copy = {
    blocked: ['Mainnet deposits are closed', 'Creator fees from initial token trading will fund the payout reserve. Mainnet mining opens once the reserve holds 0.01 Portal WBTC and deposits, settlement and withdrawals are verified.'],
    offline: ['Mainnet status is unavailable', 'The release status could not be verified. Reload to check again or open Practice.'],
    paused: ['Mainnet deposits are paused', 'Check the launch details for the current deposit status.'],
    ready: ['Mainnet service is available', 'This console release supports Practice. Check the launch details for access to Mainnet mining.'],
  };
  document.title = 'SatMiner: Mainnet status';
  const skip = element('console-skip');
  skip.href = '#mainnet-unavailable';
  skip.textContent = 'Skip to Mainnet status';
  element('mainnet-unavailable').hidden = false;
  const status = element('mode-status');
  status.textContent = 'Mainnet status';
  status.title = 'Solana Mainnet release status';

  async function read(path) {
    try {
      const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(2500) });
      if (response.ok) return await response.json();
    } catch { /* The status panel allows the user to retry after an outage. */ }
    return null;
  }

  const release = await read('/api/release');
  const health = release?.status === 'live' ? await read('/health') : null;
  const state = mainnetState(health, release);
  document.documentElement.dataset.mainnetState = state;
  const [headline, detail] = copy[state];
  element('mainnet-status-title').textContent = headline;
  element('mainnet-status-detail').textContent = detail;
} else {
  await Promise.all([
    import('./mine.mjs'),
    import('./bitcoin-network.mjs'),
    import('./mine-wallet.mjs'),
  ]);
}
