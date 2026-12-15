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
window.matchMedia('(min-width: 841px)').addEventListener('change', (event) => { if (event.matches) setNavigation(false); });

function bindMintCopy(button, address, token) {
  if (!button || !address) return;
  button.hidden = false;
  const toast = document.querySelector('#toast');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(address);
      toast.textContent = token + ' mint copied';
    } catch {
      toast.textContent = 'Select the ' + token + ' address and copy it manually.';
    }
    toast.classList.add('visible');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => toast.classList.remove('visible'), 3000);
  });
}
bindMintCopy(document.querySelector('#copy-mint'), WBTC_MINT, 'Portal WBTC');
bindMintCopy(document.querySelector('#copy-sat-mint'), document.querySelector('#sat-address')?.textContent, 'SatMiner');

function openLinkedAnswer() {
  const answer = document.getElementById(location.hash.slice(1));
  if (answer instanceof HTMLDetailsElement) answer.open = true;
}
window.addEventListener('hashchange', openLinkedAnswer);
openLinkedAnswer();
