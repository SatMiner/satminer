const feed = document.getElementById('bitcoin-transaction-feed');
const list = document.getElementById('bitcoin-transaction-list');
const status = document.getElementById('bitcoin-transaction-status');
const toggle = document.getElementById('bitcoin-transaction-toggle');
const ruler = document.getElementById('bitcoin-transaction-ruler');
const observed = document.getElementById('bitcoin-transaction-observed');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const integerText = new Intl.NumberFormat('en-GB');
const compactText = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumSignificantDigits: 3 });
const rateText = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });
const timeText = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium', timeZone: 'UTC' });
const POLL_MS = 5000;
const DISPLAY_LIMIT = 6;
const FRESH_MS = 20_000;
const HASH = /^[a-f0-9]{64}$/;
const MAX_SATS = 2_100_000_000_000_000;
const seen = new Set();
const labels = {
  loading: 'Loading sample…',
  live: 'Unconfirmed sample',
  empty: 'No transactions in the latest sample',
  delayed: 'Last observed sample',
  unavailable: 'Transaction feed unavailable',
  paused: 'Sample paused',
};
let latest;
let displayed;
let request;
let timer;
let visible = !('IntersectionObserver' in window);
let failed = false;
let paused = false;

function validate(data) {
  const at = Date.parse(data?.observedAt);
  if (data?.available !== true || data.network !== 'bitcoin-mainnet' || data.source !== 'mempool.space'
    || typeof data.observedAt !== 'string' || !Number.isFinite(at) || at < 0 || at > Date.now() + FRESH_MS
    || !Array.isArray(data.transactions) || data.transactions.length > 10) throw new Error('Invalid transaction sample.');
  const ids = new Set();
  for (const row of data.transactions) {
    if (typeof row?.txid !== 'string' || !HASH.test(row.txid) || ids.has(row.txid)
      || !Number.isSafeInteger(row.feeSats) || row.feeSats < 0 || row.feeSats > MAX_SATS
      || !Number.isSafeInteger(row.valueSats) || row.valueSats < 0 || row.valueSats > MAX_SATS
      || !Number.isSafeInteger(row.vsize) || row.vsize < 1 || row.vsize > 4_000_000) throw new Error('Invalid Bitcoin transaction.');
    ids.add(row.txid);
  }
  return { at, rows: data.transactions.slice(0, DISPLAY_LIMIT) };
}

function transactionRow({ txid, feeSats, vsize, valueSats }) {
  const row = document.createElement('li');
  row.dataset.txid = txid;
  const link = document.createElement('a');
  link.href = `https://mempool.space/tx/${txid}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const hash = document.createElement('span');
  hash.className = 'bitcoin-transaction-hash';
  hash.textContent = `${txid.slice(0, 6)}…${txid.slice(-4)}`;
  const amount = document.createElement('span');
  const amountExact = integerText.format(valueSats);
  amount.textContent = valueSats >= 1_000_000 ? compactText.format(valueSats) : amountExact;
  amount.title = `${amountExact} output sats, including any change`;
  const fee = document.createElement('span');
  fee.className = 'bitcoin-transaction-fee';
  const rate = feeSats / vsize;
  const rateLabel = rate > 0 && rate < .01 ? '<0.01' : rateText.format(rate);
  fee.textContent = rate >= 100 ? compactText.format(rate) : rateLabel;
  const description = `${amountExact} output sats, including any change, at ${rateLabel} sat/vB. Observed unconfirmed.`;
  link.setAttribute('aria-label', `Bitcoin transaction ${txid}. ${description}`);
  link.title = `${txid}\n${description}`;
  link.append(hash, amount, fee);
  row.append(link);
  return row;
}

function updateStatus() {
  const state = paused ? 'paused' : !displayed ? failed ? 'unavailable' : 'loading'
    : failed || Date.now() - latest.at > FRESH_MS ? 'delayed'
      : latest !== displayed ? 'paused' : displayed.rows.length ? 'live' : 'empty';
  feed.dataset.state = state;
  const label = state === 'paused' ? paused ? labels.paused : 'Sample held while focused' : labels[state];
  if (status.textContent !== label) status.textContent = label;
}

function showLatest() {
  if (paused || !latest || latest === displayed) { updateStatus(); return; }
  const sameRows = displayed?.rows.length === latest.rows.length && latest.rows.every((row, index) => (
    row.txid === displayed.rows[index].txid && row.feeSats === displayed.rows[index].feeSats
    && row.vsize === displayed.rows[index].vsize && row.valueSats === displayed.rows[index].valueSats
  ));
  if (!sameRows && list.contains(document.activeElement)) { updateStatus(); return; }
  if (!sameRows) {
    const rows = latest.rows.map(transactionRow);
    list.replaceChildren(...rows);
    if (displayed && visible && !document.hidden && !motion.matches) {
      for (const [index, row] of rows.entries()) {
        if (!seen.has(row.dataset.txid)) row.animate([
          { backgroundColor: '#a4592e42', transform: 'translateX(-3px)' },
          { backgroundColor: 'transparent', transform: 'translateX(0)' },
        ], { delay: index * 34, duration: 720, easing: 'ease-out' });
      }
    }
  }
  for (const { txid } of latest.rows) seen.add(txid);
  while (seen.size > 128) seen.delete(seen.values().next().value);
  displayed = latest;
  ruler.hidden = displayed.rows.length === 0;
  observed.hidden = false;
  observed.dateTime = new Date(displayed.at).toISOString();
  observed.textContent = `Observed ${timeText.format(displayed.at)} UTC`;
  updateStatus();
}

async function refresh() {
  if (request || paused || !visible || document.hidden) return;
  const controller = new AbortController();
  request = controller;
  const timeout = setTimeout(() => controller.abort(new Error('Transaction feed timed out.')), 4200);
  try {
    const response = await fetch('/api/bitcoin/transactions', { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error('Transaction feed unavailable.');
    const sample = validate(await response.json());
    if (sample.at < (latest?.at ?? 0)) throw new Error('Bitcoin observation moved backwards.');
    // A cached repeat never moves focus or announces a new sample.
    if (sample.at !== latest?.at) latest = sample;
    failed = false;
  } catch {
    if (!paused && visible && !document.hidden) failed = true;
  } finally {
    clearTimeout(timeout);
    request = null;
    showLatest();
    if (!paused && visible && !document.hidden) timer = setTimeout(() => void refresh(), POLL_MS);
  }
}

function syncVisibility() {
  clearTimeout(timer);
  updateStatus();
  if (!paused && visible && !document.hidden) void refresh();
  else request?.abort();
}

toggle.hidden = false;
toggle.addEventListener('click', () => {
  paused = !paused;
  toggle.textContent = paused ? 'Resume' : 'Pause';
  syncVisibility();
  if (!paused) showLatest();
});
list.addEventListener('focusout', () => queueMicrotask(showLatest));
document.addEventListener('visibilitychange', syncVisibility);
if (visible) void refresh();
else new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncVisibility();
}, { rootMargin: '140px 0px' }).observe(feed);
