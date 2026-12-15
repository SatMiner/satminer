import { yieldAt } from '/lib/round-math.mjs';
import { payoutFor, formatWbtc } from '/lib/amounts.mjs';
import { WBTC_MINT } from '/lib/wbtc.mjs';

const $ = (id) => document.getElementById(id);
const integer = new Intl.NumberFormat('en-US');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// The example has a fixed collapse. It shares only the console's arithmetic.
const collapse = 27;
const stake = 10_000n;
const layers = Array.from({ length: collapse + 1 }, (_, index) => yieldAt(index));
const y = (index) => 122 - 106 * Number(layers[index] - layers[0]) / Number(layers[collapse] - layers[0]);
const line = layers.map((_, index) => (index ? 'L' : 'M') + (20 * index) + ' ' + y(index)).join(' ');
$('curve').setAttribute('d', line);
$('curve-fill').setAttribute('d', line + 'V138H0Z');

function updateChart() {
  let net = -2n * stake;
  for (const id of ['a', 'b']) {
    const input = $('exit-' + id);
    const layer = input.valueAsNumber;
    const lost = layer === collapse;
    const amount = lost ? 0n : payoutFor(stake, layers[layer]);
    const name = lost ? 'Collapse' : 'Layer ' + layer;
    const value = integer.format(amount) + ' sats';
    $(id + '-layer').textContent = name;
    $(id + '-value').textContent = value;
    input.setAttribute('aria-valuetext', name + ', ' + value + ' returned');
    const pin = $('pin-' + id);
    pin.style.left = (layer / collapse * 100) + '%';
    input.style.setProperty('--fill', pin.style.left);
    pin.style.top = (y(layer) / 138 * 100) + '%';
    net += amount;
  }
  $('pin-b').classList.toggle('close', Math.abs($('exit-a').valueAsNumber - $('exit-b').valueAsNumber) < 4);
  $('round-delta').textContent = (net < 0n ? '−' : net > 0n ? '+' : '') + integer.format(net < 0n ? -net : net) + ' sats';
  $('round-delta').dataset.net = net > 0n ? 'gain' : net < 0n ? 'loss' : 'flat';
}
for (const id of ['a', 'b']) {
  const input = $('exit-' + id);
  const pin = $('pin-' + id);
  input.addEventListener('input', updateChart);
  pin.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    pin.setPointerCapture(event.pointerId);
  });
  pin.addEventListener('pointermove', (event) => {
    if (!pin.hasPointerCapture(event.pointerId)) return;
    const bounds = pin.parentElement.getBoundingClientRect();
    input.valueAsNumber = Math.round((event.clientX - bounds.left) / bounds.width * collapse);
    updateChart();
  });
}
updateChart();

// Reuse the validated tip even if a visitor selects a different block in the explorer.
document.addEventListener('bitcoin-tip', ({ detail: tip }) => {
  $('tip-height').textContent = tip ? '#' + integer.format(tip.height) : 'View blocks';
  $('tip-txs').textContent = tip ? integer.format(tip.txCount) : 'View activity';
});

function marketPrice(data) {
  if (data.network !== 'solana' || data.mint !== WBTC_MINT || data.source !== 'DEX Screener'
      || data.estimateOnly !== true || !/^[1-9][0-9]{0,13}$/.test(data.usdMicros)
      || Number(data.usdMicros) > 10_000_000_000_000) return null;
  return usd.format(Number(data.usdMicros) / 1_000_000);
}

function progress(data) {
  const values = [data.unclaimedFeeAtoms, data.feeReceiverAtoms, data.reserveAtoms, data.progressAtoms];
  if (data.targetAtoms !== '1000000' || !values.every((item) => typeof item === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(item))) return null;
  const [unclaimed, wallet, vault, total] = values.map(BigInt);
  if ((data.venue === 'meteora-dbc' && unclaimed !== 0n) || unclaimed + wallet + vault !== total) return null;
  return formatWbtc(total) + ' / 0.01 WBTC';
}

const sources = [
  ['market', '/api/wbtc/price', marketPrice],
  ['funding', '/api/launch/funding', progress],
];
for (const [id, url, format] of sources) {
  const node = $(id);
  const fallback = node.textContent;
  let busy = false;
  async function read() {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(7000) });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (id === 'funding' && data?.available === false && data.reason === 'mint-unconfigured') {
        node.textContent = 'Tracking pending';
        node.classList.remove('long');
        node.removeAttribute('title');
        return;
      }
      const age = Date.now() - Date.parse(data.observedAt);
      const text = data.available === true && age >= -30_000 && age < 90_000 && format(data);
      if (!text) throw Error();
      node.textContent = text;
      node.classList.toggle('long', text.length > 16);
      node.title = (id === 'market' ? 'Indicative WBTC price from DEX Screener' : 'Treasury wallet and vault reserve') + ' at ' + new Date(data.observedAt).toLocaleTimeString();
    } catch {
      node.textContent = fallback;
      node.classList.remove('long');
      node.removeAttribute('title');
    } finally { busy = false; }
  }
  setInterval(read, 30_000);
  document.addEventListener('visibilitychange', read);
  void read();
}

async function startRig() {
  const host = document.querySelector('.hero-scene');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const { MiningScene } = await import('./mining-scene.mjs');
  const scene = new MiningScene({ canvas: $('rig'), host, centered: true, travel: 3.25 });
  if (host.dataset.renderer !== 'webgl') { scene.dispose(); return; }
  const tools = document.querySelector('.scene-tools');
  const toggle = $('rig-motion');
  const view = $('rig-view');
  const original = new Map();
  scene.scene.traverse((part) => {
    if (part.isMesh && part.material && !original.has(part.material)) {
      original.set(part.material, part.material.wireframe);
    }
  });
  const hero = host.closest('.hero');
  let paused = false;
  let scrollFrame = 0;
  function updateDepth() {
    scrollFrame = 0;
    if (paused || motion.matches || document.hidden || scene.disposed) return;
    // Finish the stroke while the contact point is still on screen. On a short
    // phone, wait until the rock surface has come into view before drilling.
    const bounds = hero.getBoundingClientRect();
    const start = Math.max(0, bounds.bottom + window.scrollY - window.innerHeight);
    const distance = Math.max(host.clientHeight * .45, bounds.height * .55 - start);
    const progress = Math.min(1, Math.max(0, (window.scrollY - start) / distance));
    scene.carriage.position.y = -scene.travel * progress;
  }
  function trackDepth() {
    if (!scrollFrame && !paused && !motion.matches && scene.intersecting) {
      scrollFrame = requestAnimationFrame(updateDepth);
    }
  }
  window.addEventListener('scroll', trackDepth, { passive: true });
  window.addEventListener('resize', trackDepth);
  window.addEventListener('pageshow', trackDepth);
  document.addEventListener('visibilitychange', trackDepth);
  const observer = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) updateDepth();
  });
  observer?.observe(host);
  function sync() {
    if (motion.matches) scene.carriage.position.y = 0;
    else if (!paused) trackDepth();
    scene.setState({ phase: 'active', multiplier: 3, depth: .18, paused: paused || motion.matches });
    toggle.hidden = motion.matches;
    toggle.classList.toggle('stopped', paused);
    toggle.title = paused ? 'Resume animation' : 'Pause animation';
    toggle.setAttribute('aria-label', toggle.title);
  }
  view.addEventListener('click', () => {
    const wire = view.getAttribute('aria-pressed') !== 'true';
    view.setAttribute('aria-pressed', String(wire));
    for (const [material, initial] of original) material.wireframe = wire || initial;
    scene.renderOnce();
  });
  toggle.addEventListener('click', () => { paused = !paused; sync(); });
  motion.addEventListener('change', sync);
  $('rig').addEventListener('webglcontextlost', () => { tools.hidden = true; }, { once: true });
  // Follow the pointer with a small camera orbit. Keep vertical scrolling native.
  let yaw = 0, target = 0, frame = 0;
  function orbit() {
    frame = 0;
    if (paused || motion.matches || document.hidden || scene.disposed) return;
    yaw += (target - yaw) * .09;
    scene.camera.position.x = 1.95 + yaw;
    scene.camera.lookAt(0, .21, 0);
    if (Math.abs(target - yaw) > .002) frame = requestAnimationFrame(orbit);
  }
  function aim(value) {
    target = value;
    if (!frame) frame = requestAnimationFrame(orbit);
  }
  host.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || motion.matches || paused) return;
    const bounds = host.getBoundingClientRect();
    aim(((event.clientX - bounds.left) / bounds.width - .5) * 2.8);
  });
  host.addEventListener('pointerleave', () => aim(0));
  tools.hidden = false;
  sync();
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    observer?.disconnect();
    window.removeEventListener('scroll', trackDepth);
    window.removeEventListener('resize', trackDepth);
    window.removeEventListener('pageshow', trackDepth);
    document.removeEventListener('visibilitychange', trackDepth);
    cancelAnimationFrame(scrollFrame);
    cancelAnimationFrame(frame);
    scene.dispose();
  });
}
// Keep the console poster if GPU acceleration is unavailable.
if (!navigator.connection?.saveData) void startRig().catch(() => {});
