// Read-only Bitcoin mainnet context. Never represents SatMiner activity.
const $ = (id) => document.getElementById(id);
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const FRESH_FOR_MS = 60_000;
let loading = false, lastSuccess = 0, snapshot = null;

function text(id, value) { const element = $(id); if (element) element.textContent = value; }
function ageLabel(timestamp, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} hr ago`;
  return `${Math.floor(seconds / 86_400)} days ago`;
}
function utcTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString('en-GB', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
  }) + ' UTC';
}
function validate(data) {
  const observed = Date.parse(data?.observedAt);
  if (data?.available !== true || data.network !== 'bitcoin-mainnet' || data.source !== 'mempool.space'
    || !Number.isFinite(observed) || observed > Date.now() + 60_000) throw Error('Invalid network response');
  if (!Array.isArray(data.blocks) || !data.blocks.length || data.blocks.length > 5
    || !Array.isArray(data.transactions) || data.transactions.length > 5) throw Error('Invalid network lists');
  const seenBlocks = new Set(), seenTransactions = new Set();
  for (const [index, block] of data.blocks.entries()) {
    if (!hex(block.id) || !integer(block.height) || !integer(block.timestamp) || !integer(block.txCount)
      || block.timestamp * 1000 > Date.now() + 7_200_000 || seenBlocks.has(block.id)
      || (index > 0 && block.height !== data.blocks[index - 1].height - 1)) throw Error('Invalid block');
    seenBlocks.add(block.id);
  }
  if (!data.latestBlock || data.latestBlock.id !== data.blocks[0].id
    || data.latestBlock.height !== data.blocks[0].height
    || data.latestBlock.timestamp !== data.blocks[0].timestamp
    || data.latestBlock.txCount !== data.blocks[0].txCount) throw Error('Invalid latest block');
  for (const transaction of data.transactions) {
    if (!hex(transaction.id) || transaction.blockHeight !== data.blocks[0].height
      || seenTransactions.has(transaction.id)) throw Error('Invalid transaction');
    seenTransactions.add(transaction.id);
  }
  for (const field of ['fastestFee', 'halfHourFee', 'hourFee']) {
    if (!Number.isFinite(data.fees?.[field]) || data.fees[field] < 0) throw Error('Invalid fee estimate');
  }
  return data;
}
function link(url, label) {
  const anchor = document.createElement('a');
  anchor.href = url; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; anchor.textContent = label;
  return anchor;
}
function rowList(id, rows) { const host = $(id); if (host) host.replaceChildren(...rows); }
function panelVisible() {
  const panel = $('panel-network'), drawer = $('console-drawer');
  return !document.hidden && panel && !panel.hidden && (!drawer || !drawer.hidden);
}
function blockRow(block) {
  const row = document.createElement('li');
  row.append(link(`https://mempool.space/block/${block.id}`, `Block ${block.height.toLocaleString('en-GB')}`));
  const detail = document.createElement('span');
  detail.className = 'block-metadata';
  detail.append(`${block.txCount.toLocaleString('en-GB')} transactions`);
  const time = document.createElement('time');
  time.dateTime = new Date(block.timestamp * 1000).toISOString();
  time.dataset.blockTime = String(block.timestamp * 1000);
  time.title = time.dateTime;
  time.textContent = ageLabel(block.timestamp * 1000);
  detail.append(time); row.append(detail);
  return row;
}
function transactionRow(transaction) {
  const row = document.createElement('li');
  const anchor = link(`https://mempool.space/tx/${transaction.id}`, `${transaction.id.slice(0, 12)}…${transaction.id.slice(-10)}`);
  anchor.title = transaction.id;
  row.append(anchor);
  const detail = document.createElement('span');
  detail.textContent = `Confirmed in block ${transaction.blockHeight.toLocaleString('en-GB')}`;
  row.append(detail); return row;
}
function setState(state, label) {
  const panel = $('panel-network');
  if (panel) panel.dataset.state = state;
  const connection = panel?.querySelector('.network-connection');
  if (connection) connection.dataset.state = state;
  const mini = $('bitcoin-mini');
  if (mini) { mini.dataset.state = state; mini.title = label; }
  text('bitcoin-network-status', label);
}
function updateFreshness() {
  if (!snapshot) return;
  const observed = Date.parse(snapshot.observedAt), blockTime = snapshot.latestBlock.timestamp * 1000;
  const stale = Date.now() - observed > FRESH_FOR_MS;
  const latestTime = $('bitcoin-time');
  if (latestTime) {
    latestTime.dateTime = new Date(blockTime).toISOString(); latestTime.title = latestTime.dateTime;
    latestTime.textContent = `${ageLabel(blockTime)} · ${utcTime(blockTime)}`;
  }
  const updated = $('bitcoin-updated');
  if (updated) {
    updated.dateTime = snapshot.observedAt; updated.title = snapshot.observedAt;
    updated.textContent = utcTime(observed);
  }
  text('bitcoin-observed-age', ageLabel(observed));
  for (const time of document.querySelectorAll('[data-block-time]')) {
    time.textContent = ageLabel(Number(time.dataset.blockTime));
  }
  if (!loading) {
    setState(stale ? 'stale' : 'ready', stale ? 'Observation delayed. Refresh for current data.' : 'Latest observation available');
    text('bitcoin-mini', `Bitcoin #${snapshot.latestBlock.height.toLocaleString('en-GB')}${stale ? ' · delayed' : ''}`);
  }
}
function clearData() {
  snapshot = null;
  for (const id of ['bitcoin-height', 'bitcoin-time', 'bitcoin-count', 'bitcoin-fee']) text(id, 'N/A');
  for (const id of ['bitcoin-time', 'bitcoin-updated']) { $(id)?.removeAttribute('datetime'); $(id)?.removeAttribute('title'); }
  rowList('bitcoin-blocks', []); rowList('bitcoin-transactions', []);
  text('bitcoin-observed-age', 'Unavailable');
  text('bitcoin-mini', 'Bitcoin data unavailable');
}
async function load({ force = false } = {}) {
  if (loading || (!force && Date.now() - lastSuccess < 15_000)) return;
  loading = true;
  const button = $('bitcoin-refresh'), panel = $('panel-network');
  if (button) button.disabled = true;
  panel?.setAttribute('aria-busy', 'true');
  setState('loading', snapshot ? 'Refreshing Bitcoin mainnet…' : 'Reading Bitcoin mainnet…');
  const error = $('bitcoin-error');
  if (error) { error.hidden = true; error.textContent = ''; }
  try {
    const response = await fetch('/api/bitcoin/network', { cache: 'no-store', signal: AbortSignal.timeout(9000) });
    if (!response.ok) throw Error('Network data is currently unavailable.');
    const data = validate(await response.json()), block = data.latestBlock;
    snapshot = data;
    text('bitcoin-height', block.height.toLocaleString('en-GB'));
    text('bitcoin-count', block.txCount.toLocaleString('en-GB'));
    text('bitcoin-fee', String(data.fees.fastestFee));
    rowList('bitcoin-blocks', data.blocks.map(blockRow));
    rowList('bitcoin-transactions', data.transactions.map(transactionRow));
    lastSuccess = Date.now();
  } catch {
    clearData();
    setState('error', 'Bitcoin network data unavailable');
    text('bitcoin-updated', 'No current observation');
    if (error) {
      error.textContent = 'Bitcoin network data could not be verified. Retry to reconnect. Local practice remains available.';
      error.hidden = false;
    }
  } finally {
    loading = false;
    if (snapshot) updateFreshness();
    if (button) button.disabled = false;
    panel?.setAttribute('aria-busy', 'false');
  }
}
document.addEventListener('click', (event) => {
  const control = event.target.closest?.('[data-drawer="network"],[data-panel="network"],#bitcoin-refresh');
  if (control) load({ force: control.id === 'bitcoin-refresh' });
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    updateFreshness();
    if (panelVisible()) load();
  }
});
setInterval(() => { if (!document.hidden) updateFreshness(); }, 10_000);
setInterval(() => { if (panelVisible()) load(); }, 30_000);
load();
