const $ = (id) => document.getElementById(`bitcoin-field-${id}`);
const field = document.getElementById('bitcoin-field');
const grid = $('grid');
const scan = $('scan');
const blockList = $('blocks');
const cubeHost = document.getElementById('bitcoin-cube');
const canvas = document.getElementById('bitcoin-cube-canvas');
const motionToggle = document.getElementById('bitcoin-cube-motion');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const blockHash = /^[a-f0-9]{64}$/;
const formatter = new Intl.NumberFormat('en-GB');
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
const FRESH_MS = 60_000;
const POLL_MS = 20_000;
let blocks = [], selected = null, observedAt = 0, loading = false, failed = false;
let cube, cubeLoading = false, cubeInView = !('IntersectionObserver' in window);
let motionOverride;
let hashSweep;

function syncCubeMotion() {
  const enabled = motionOverride ?? !reducedMotion.matches;
  const active = cubeInView && !document.hidden;
  motionToggle.setAttribute('aria-pressed', String(enabled));
  cubeHost.dataset.motion = cube && active && enabled ? 'playing' : 'paused';
  if (!enabled || !active) hashSweep?.cancel();
  cube?.setMotion(enabled);
  cube?.setActive(active);
}

function useFlatHash() {
  if (document.activeElement === motionToggle) $('refresh').focus({ preventScroll: true });
  cubeHost.dataset.renderer = 'fallback';
  cube?.dispose();
  cube = null;
  motionToggle.hidden = true;
  syncCubeMotion();
}

async function loadCube() {
  if (!selected || !cubeInView || document.hidden || cubeLoading || cube || cubeHost.dataset.renderer === 'fallback') return;
  cubeLoading = true;
  try {
    const { BitcoinCube } = await import('./bitcoin-cube.mjs');
    const renderer = new BitcoinCube(canvas);
    if (cubeHost.dataset.renderer === 'fallback') { renderer.dispose(); return; }
    cube = renderer;
    syncCubeMotion();
    renderer.setBlock(selected, { newTip: cubeHost.dataset.state === 'tip' });
    if (cube !== renderer) return;
    cubeHost.dataset.renderer = 'webgl';
    motionToggle.hidden = false;
  } catch { useFlatHash(); }
  finally { cubeLoading = false; }
}

motionToggle.addEventListener('click', () => {
  motionOverride = motionToggle.getAttribute('aria-pressed') !== 'true';
  syncCubeMotion();
});
reducedMotion.addEventListener('change', () => { motionOverride = undefined; syncCubeMotion(); });
canvas.addEventListener('cube-unavailable', useFlatHash);
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    cubeInView = entry.isIntersecting;
    if (cubeInView) void loadCube();
    syncCubeMotion();
  }).observe(cubeHost);
}
window.addEventListener('pagehide', (event) => {
  if (!event.persisted) cube?.dispose();
});

const cells = Array.from({ length: 256 }, () => {
  const cell = document.createElement('span');
  cell.className = 'hash-bit';
  return cell;
});
grid.append(...cells);

function readBlocks(data) {
  const observed = Date.parse(data?.observedAt);
  if (data?.available !== true || data.network !== 'bitcoin-mainnet' || data.source !== 'mempool.space'
    || !Number.isFinite(observed) || observed < 0 || observed > Date.now() + 60_000
    || !Array.isArray(data.blocks) || data.blocks.length === 0 || data.blocks.length > 5
    || data.latestBlock?.id !== data.blocks[0]?.id) throw new Error('Invalid Bitcoin observation.');
  const seen = new Set();
  for (const [index, block] of data.blocks.entries()) {
    if (typeof block?.id !== 'string' || !blockHash.test(block.id) || seen.has(block.id)
      || !Number.isSafeInteger(block.height) || block.height < 0 || block.height > 10_000_000
      || !Number.isSafeInteger(block.txCount) || block.txCount < 1 || block.txCount > 50_000
      || !Number.isSafeInteger(block.timestamp) || block.timestamp < 0 || block.timestamp > 0xffff_ffff
      || (index > 0 && block.height >= data.blocks[index - 1].height)) throw new Error('Invalid Bitcoin block.');
    seen.add(block.id);
  }
  return { blocks: data.blocks, observed };
}

function select(block, { newTip = false } = {}) {
  if (!block || selected === block.id) return;
  selected = block.id;
  cubeHost.dataset.hash = block.id;
  cubeHost.dataset.state = newTip ? 'tip' : 'selected';
  cube?.setBlock(block.id, { newTip });
  void loadCube();
  const bits = [...block.id].map((digit) => parseInt(digit, 16).toString(2).padStart(4, '0')).join('');
  const firstOne = bits.indexOf('1');
  const zeroes = firstOne < 0 ? bits.length : firstOne;
  for (const [index, cell] of cells.entries()) {
    cell.classList.toggle('is-on', bits[index] === '1');
    cell.classList.toggle('is-leading', index < zeroes);
  }
  grid.dataset.block = block.id;
  if ((motionOverride ?? !reducedMotion.matches) && !document.hidden) {
    hashSweep?.cancel();
    scan.hidden = false;
    hashSweep = scan.animate([
      { transform: 'translateX(-66%)', opacity: 0 },
      { opacity: newTip ? 1 : .7, offset: .28 },
      { transform: 'translateX(66%)', opacity: 0 },
    ], { duration: newTip ? 1050 : 620, easing: 'cubic-bezier(.16,.56,.32,1)' });
  }
  $('height').textContent = formatter.format(block.height);
  $('zeroes').textContent = String(zeroes);
  $('count').textContent = formatter.format(block.txCount);
  $('hash').textContent = block.id;
  $('selection').textContent = `${newTip ? 'New Bitcoin block' : 'Block'} ${formatter.format(block.height)}. ${zeroes} leading zero bits.`;
  $('readout').hidden = false;
  $('explorer').href = `https://mempool.space/block/${block.id}`;
  $('explorer').firstChild.textContent = 'View selected block ';
  markSelection();
}

function markSelection() {
  for (const button of blockList.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.block === selected));
}

function renderBlocks() {
  const focused = blockList.contains(document.activeElement) ? document.activeElement.dataset.block : null;
  blockList.replaceChildren(...blocks.map((block, index) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.block = block.id;
    const height = document.createElement('strong');
    height.textContent = `#${formatter.format(block.height)}`;
    const detail = document.createElement('span');
    detail.textContent = index === 0 ? 'Latest' : `${formatter.format(block.txCount)} txs`;
    button.append(height, detail);
    button.addEventListener('click', () => select(block));
    row.append(button);
    return row;
  }));
  markSelection();
  if (focused) (blockList.querySelector(`button[data-block="${focused}"]`) ?? blockList.querySelector('button'))?.focus({ preventScroll: true });
}

function status() {
  const tooOld = observedAt && Date.now() - observedAt > FRESH_MS;
  const state = !observedAt ? (failed && !loading ? 'unavailable' : 'loading') : failed || tooOld ? 'delayed' : 'live';
  const label = { loading: 'Reading Bitcoin mainnet…', unavailable: 'Bitcoin data unavailable', delayed: 'Last observed Bitcoin blocks', live: 'Bitcoin mainnet' }[state];
  field.dataset.state = state;
  document.dispatchEvent(new CustomEvent('bitcoin-tip', { detail: state === 'live' ? blocks[0] : null }));
  if ($('status').textContent !== label) $('status').textContent = label;
}

async function refresh() {
  if (loading) return;
  loading = true;
  $('refresh').disabled = true;
  status();
  try {
    const response = await fetch('/api/bitcoin/network', { cache: 'no-store', signal: AbortSignal.timeout(9000) });
    if (!response.ok) throw new Error('Bitcoin data unavailable.');
    const data = readBlocks(await response.json());
    if (observedAt && data.observed < observedAt) throw new Error('Bitcoin observation moved backwards.');
    const previousTip = blocks[0]?.id;
    const wasLatest = selected === previousTip;
    const listChanged = data.blocks.map((block) => block.id).join('') !== blocks.map((block) => block.id).join('');
    blocks = data.blocks;
    observedAt = data.observed;
    const time = $('observed');
    time.dateTime = new Date(observedAt).toISOString();
    time.title = time.dateTime;
    time.textContent = `Read ${date.format(observedAt)} UTC`;
    time.hidden = false;
    if (listChanged) renderBlocks();
    const next = wasLatest ? blocks[0] : blocks.find((block) => block.id === selected) ?? blocks[0];
    select(next, { newTip: Boolean(wasLatest && previousTip && previousTip !== next.id) });
    failed = false;
  } catch { failed = true; }
  finally {
    loading = false;
    $('refresh').disabled = false;
    status();
  }
}

$('refresh').hidden = false;
$('refresh').addEventListener('click', () => void refresh());
let visible = !('IntersectionObserver' in window);
let tipVisible = false;
const tipHeight = document.getElementById('tip-height');
if (tipHeight && 'IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    tipVisible = entry.isIntersecting;
    if (tipVisible && (!observedAt || Date.now() - observedAt >= POLL_MS)) void refresh();
  }, { rootMargin: '500px 0px' }).observe(tipHeight);
}
if (visible) void refresh();
else new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  if (visible && (!observedAt || Date.now() - observedAt >= POLL_MS)) void refresh();
}, { rootMargin: '280px 0px' }).observe(field);
setInterval(() => {
  status();
  if ((visible || tipVisible) && !document.hidden) void refresh();
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  syncCubeMotion();
  if (!document.hidden) void loadCube();
  if ((visible || tipVisible) && !document.hidden) void refresh();
});
