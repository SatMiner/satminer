import { assertU64, formatWbtc } from '/lib/amounts.mjs';
import { mainnetState, readConsoleMode } from './console-mode.mjs';
import { MiningScene } from './mining-scene.mjs';

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const mainnetPanel = $('mainnet-unavailable');
const practiceLink = $('practice-mode-link');
const mainnetLink = $('mainnet-mode-link');
const scene = new MiningScene();
const mintCopy = $('copy-mainnet-mint');
const mintAddress = $('mainnet-mint');
const copyResult = $('mainnet-copy-result');
let copyReset;
if (mintCopy && mintAddress && copyResult) {
  mintCopy.hidden = false;
  mintCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(mintAddress.textContent);
      copyResult.textContent = 'SATMINER address copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(mintAddress);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      copyResult.textContent = 'Copy the selected SATMINER address manually.';
    }
    clearTimeout(copyReset);
    copyReset = setTimeout(() => { copyResult.textContent = ''; }, 3000);
  });
}
const copy = {
  checking: ['Checking Mainnet', 'Reading the Solana launch status.'],
  blocked: ['Deposits closed', 'SATMINER trades on Meteora generate creator fees in WBTC. Public mining opens after deposits, settlement and withdrawals pass verification.'],
  offline: ['Mainnet unavailable', 'Launch status couldn’t be verified. We’ll check again automatically.'],
  paused: ['Deposits paused', 'New mainnet deposits are paused.'],
  ready: ['Mainnet ready', 'Check the launch details for access to funded rounds.'],
};
const refreshMs = 30_000;
let currentMode;
let practice;
let practiceLoading;
let practiceUrl = readConsoleMode(location.search) === 'practice' && location.search
  ? location.pathname + location.search : practiceLink.getAttribute('href');
let mainnetRequest;
let timer;

async function read(path, signal) {
  try {
    const response = await fetch(path, {
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
    });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

function setMainnetStatus(state) {
  const [heading, detail] = copy[state];
  root.dataset.mainnetState = state;
  $('mainnet-status-title').textContent = heading;
  $('mainnet-status-detail').textContent = detail;
  $('mode-status').textContent = 'Solana Mainnet';
  $('mode-status').title = heading;
  delete $('mode-status').dataset.connection;
}

function atoms(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error('Invalid WBTC amount');
  return assertU64(BigInt(value));
}

function setFunding(data) {
  const pending = data?.available === false && data.reason === 'mint-unconfigured';
  $('mainnet-funding').hidden = pending;
  if (pending) return;
  const progress = $('mainnet-funding-progress');
  const observed = $('mainnet-observed');
  const note = $('mainnet-funding-note');
  const percentLabel = $('mainnet-funding-percent');
  try {
    if (data?.available !== true) throw new Error('Funding unavailable');
    const meteora = data.venue === 'meteora-dbc';
    const unclaimed = atoms(data.unclaimedFeeAtoms);
    if (meteora && unclaimed !== 0n) throw new Error('Pool fees cannot count as treasury funds');
    const pendingPool = meteora && data.poolCreatorFeeAtoms != null ? atoms(data.poolCreatorFeeAtoms) : null;
    const fees = atoms(data.feeReceiverAtoms);
    const reserve = atoms(data.reserveAtoms);
    const total = assertU64(unclaimed + fees + reserve);
    const target = atoms(data.targetAtoms);
    const date = new Date(data.observedAt);
    if (target !== 1_000_000n || typeof data.observedAt !== 'string'
      || !Number.isFinite(date.getTime()) || total !== atoms(data.progressAtoms)) {
      throw new Error('Invalid funding state');
    }
    const bounded = total > target ? target : total;
    progress.value = Number(bounded * 100n) / Number(target);
    progress.toggleAttribute('data-has-progress', bounded > 0n);
    if (percentLabel) {
      percentLabel.hidden = false;
      percentLabel.textContent = `${progress.value.toLocaleString('en-GB', { maximumFractionDigits: 4 })}%`;
    }
    $('mainnet-funded').textContent = `${formatWbtc(bounded)} WBTC`;
    $('mainnet-target').textContent = `${formatWbtc(target)} WBTC`;
    $('mainnet-verified').textContent = `${formatWbtc(reserve)} WBTC`;
    $('mainnet-pending').textContent = `${formatWbtc(fees)} WBTC`;
    const poolValue = $('mainnet-unclaimed');
    poolValue.previousElementSibling.textContent = meteora ? 'Pending on Meteora' : 'Unclaimed creator fees';
    poolValue.textContent = meteora && pendingPool === null
      ? 'Unavailable' : `${formatWbtc(pendingPool ?? unclaimed)} WBTC`;
    observed.dateTime = date.toISOString();
    observed.textContent = `Checked ${date.toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' })} UTC`;
    note.textContent = reserve >= target
      ? 'The initial reserve is funded. Remaining WBTC stays in the treasury wallet.'
      : total >= target
      ? 'The vault still needs its 0.01 WBTC credit before launch.'
      : meteora ? 'Etchy collects fees from the pool. They count toward the target once they reach the treasury.' : '';
    note.hidden = !note.textContent;
  } catch {
    progress.removeAttribute('value');
    progress.removeAttribute('data-has-progress');
    if (percentLabel) percentLabel.hidden = true;
    for (const id of ['mainnet-funded', 'mainnet-verified', 'mainnet-pending', 'mainnet-unclaimed']) {
      $(id).textContent = 'Unavailable';
    }
    observed.removeAttribute('datetime');
    observed.textContent = '';
    note.textContent = 'Waiting for a verified Solana balance.';
    note.hidden = false;
  }
}

async function refreshMainnet() {
  if (currentMode !== 'mainnet' || mainnetRequest || document.hidden) return;
  clearTimeout(timer);
  const controller = new AbortController();
  mainnetRequest = controller;
  const signal = controller.signal;
  const updateStatus = async () => {
    const release = await read('/api/release', signal);
    const health = release?.status === 'live' && !signal.aborted ? await read('/health', signal) : null;
    if (!signal.aborted) setMainnetStatus(mainnetState(health, release));
  };
  await Promise.all([
    updateStatus(),
    read('/api/launch/funding', signal).then((data) => { if (!signal.aborted) setFunding(data); }),
  ]);
  if (!signal.aborted) {
    mainnetRequest = undefined;
    timer = setTimeout(refreshMainnet, refreshMs);
  }
}

async function selectMode(next) {
  if (currentMode === next) return;
  currentMode = next;
  const mainnet = next === 'mainnet';
  root.dataset.consoleMode = next;
  (mainnet ? practiceLink : mainnetLink).removeAttribute('aria-current');
  (mainnet ? mainnetLink : practiceLink).setAttribute('aria-current', 'page');
  const skip = $('console-skip');
  skip.href = mainnet ? '#mainnet-unavailable' : '#stake-a';
  skip.textContent = mainnet ? 'Skip to Mainnet status' : 'Skip to position controls';
  mainnetPanel.hidden = !mainnet;

  if (mainnet) {
    practice?.hidePractice();
    scene.setState({ phase: 'ready', multiplier: 1, depth: 0 });
    $('drill-panel').dataset.phase = 'ready';
    delete $('drill-panel').dataset.roundPhase;
    setMainnetStatus('checking');
    void refreshMainnet();
    return;
  }

  mainnetRequest?.abort();
  mainnetRequest = undefined;
  clearTimeout(timer);
  delete root.dataset.mainnetState;
  $('mode-status').textContent = document.body.dataset.practiceMode === 'local' ? 'Local practice' : 'Server practice';
  $('mode-status').title = 'Simulated WBTC';
  practiceLoading ??= Promise.all([
    import('./mine.mjs'),
    import('./bitcoin-network.mjs'),
    import('./mine-wallet.mjs'),
  ]).then(([module]) => { practice = module; });
  await practiceLoading;
  if (currentMode === 'practice') practice.showPractice(scene);
}

for (const link of document.querySelectorAll('[data-console-mode-choice]')) {
  link.addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.altKey || event.shiftKey || event.ctrlKey || event.defaultPrevented) return;
    event.preventDefault();
    const mode = readConsoleMode(new URL(link.href).search);
    if (mode === currentMode) return;
    const href = mode === 'practice' ? practiceUrl : link.href;
    history.pushState(null, '', href);
    const focusWasInPanel = mainnetPanel.contains(document.activeElement);
    void selectMode(mode);
    if (focusWasInPanel) practiceLink.focus();
  });
}

window.addEventListener('popstate', () => {
  const mode = readConsoleMode(location.search);
  if (mode === 'practice') practiceUrl = location.pathname + location.search;
  void selectMode(mode);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshMainnet();
});
window.addEventListener('online', refreshMainnet);
void selectMode(readConsoleMode(location.search));
