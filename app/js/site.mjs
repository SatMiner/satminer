import { FP, yieldAt } from '/lib/round-math.mjs';
import { WBTC_MINT } from '/lib/wbtc.mjs';

const toggle = document.querySelector('#nav-toggle');
const navigation = document.querySelector('#site-navigation');
let toastTimeout;
function setNavigation(open) {
  if (!toggle || !navigation) return;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  navigation.dataset.open = String(open);
}
toggle?.addEventListener('click', () => setNavigation(toggle.getAttribute('aria-expanded') !== 'true'));
navigation?.addEventListener('click', (event) => { if (event.target.closest('a')) setNavigation(false); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && toggle?.getAttribute('aria-expanded') === 'true') { setNavigation(false); toggle.focus(); }
});
document.addEventListener('click', (event) => {
  if (toggle?.getAttribute('aria-expanded') === 'true' && !event.target.closest('.site-header')) setNavigation(false);
});
window.matchMedia('(min-width: 761px)').addEventListener('change', (event) => { if (event.matches) setNavigation(false); });
document.querySelector('#copy-mint')?.addEventListener('click', async () => {
  const toast = document.querySelector('#toast');
  try { await navigator.clipboard.writeText(WBTC_MINT); toast.textContent = 'Portal WBTC mint copied'; }
  catch { toast.textContent = 'Copy the mint address shown below the button.'; }
  toast.classList.add('visible'); clearTimeout(toastTimeout); toastTimeout = setTimeout(() => toast.classList.remove('visible'), 3000);
});

function openLinkedAnswer() {
  const answer = document.getElementById(location.hash.slice(1));
  if (answer instanceof HTMLDetailsElement) answer.open = true;
}
window.addEventListener('hashchange', openLinkedAnswer);
openLinkedAnswer();

const drill = document.getElementById('hero-drill');
const stage = drill.closest('.hero-stage');
const stageDepth = document.getElementById('hero-stage-depth');
const stageMultiplier = document.getElementById('hero-stage-multiplier');
const announcement = document.getElementById('replay-announcement');
const play = document.getElementById('replay-play');
const playLabel = document.getElementById('replay-play-label');
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const extractLayer = 12;
const collapseLayer = 27;
let preview;
let previewReady;
let playback = 0;
let layer = 0;

function renderDrill() {
  const collapsed = layer === collapseLayer;
  const multiplier = yieldAt(layer);
  const rounded = `${multiplier / FP}.${String((multiplier % FP) * 100n / FP).padStart(2, '0')}`;
  const status = collapsed ? 'Collapsed' : layer === extractLayer ? 'A extracts' : `Layer ${String(layer).padStart(2, '0')}`;
  stage.dataset.collapsed = String(collapsed);
  stageDepth.textContent = status;
  stageMultiplier.textContent = `${rounded}×`;
  play.dataset.playing = String(Boolean(playback));
  playLabel.textContent = playback ? 'Pause' : collapsed ? 'Watch again' : layer > 0 ? 'Resume' : 'Watch a round';
  preview?.setState({
    phase: collapsed ? 'collapsed' : layer > 0 ? 'active' : 'ready',
    multiplier: Number(multiplier) / Number(FP),
    depth: layer / collapseLayer,
    paused: !playback && !collapsed,
  });
}

function loadDrill() {
  previewReady ??= import('./mining-scene.mjs').then(({ MiningScene }) => {
    const canvas = document.createElement('canvas');
    canvas.className = 'hero-canvas';
    drill.append(canvas);
    const scene = new MiningScene({ canvas, host: drill, centered: true });
    if (drill.dataset.renderer === 'webgl') {
      preview = scene;
      renderDrill();
    } else {
      scene.dispose();
      canvas.remove();
    }
  }).catch(() => { drill.dataset.renderer = 'fallback'; });
}

function stopPlayback() {
  clearInterval(playback);
  playback = 0;
}

play.addEventListener('click', () => {
  if (playback) {
    stopPlayback();
  } else {
    if (layer === collapseLayer) layer = 0;
    stageDepth.hidden = stageMultiplier.hidden = false;
    announcement.textContent = 'Round replay started. Both positions have committed 10,000 sats.';
    playback = window.setInterval(() => {
      layer++;
      if (layer === extractLayer) announcement.textContent = 'A extracts 16,169 sats. B is still drilling.';
      if (layer === collapseLayer) {
        stopPlayback();
        announcement.textContent = 'The shaft collapsed. B lost its commitment. A kept the extracted amount.';
      }
      renderDrill();
    }, 210);
    if (!prefersReducedMotion.matches) loadDrill();
  }
  renderDrill();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && playback) {
    stopPlayback();
    renderDrill();
  }
});
window.addEventListener('pagehide', (event) => { if (!event.persisted) preview?.dispose(); });

function revealDrill() {
  if (prefersReducedMotion.matches) return;
  drill.dataset.revealed = 'true';
  loadDrill();
}
if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.intersectionRatio < .35) return;
    observer.disconnect();
    revealDrill();
  }, { threshold: .35 });
  observer.observe(drill);
} else {
  revealDrill();
}
play.hidden = false;
renderDrill();
