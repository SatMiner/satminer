import { CAP_INDEX, bytesToHex, hexToBytes32, slotCollapses, slotDigest, yieldAt } from '/lib/round-math.mjs';
import { FP, assertU64, formatWbtc, parseMultiplier, parseWbtc, payoutFor } from '/lib/amounts.mjs';

const form = document.getElementById('verify-form');
const button = document.getElementById('check-receipt');
const field = (name) => form.elements.namedItem(name);
const result = document.getElementById('verify-result');
const details = document.getElementById('verify-result-values');
const write = (id, value) => { document.getElementById(id).textContent = value; };
const params = new URLSearchParams(location.hash.slice(1));
const fields = ['round', 'layer', 'input', 'stake', 'returned', 'outcome', 'multiplier'];
const example = { round: '1', layer: '12', input: '00'.repeat(32), stake: '0.0001', returned: '0.00016169', outcome: 'extracted', multiplier: '1.616950' };

function fill(values) {
  for (const name of fields) if (typeof values[name] === 'string') field(name).value = values[name].slice(0, 66);
}

function show(state, status, note, evidence) {
  result.dataset.state = state;
  write('verify-status', status);
  write('verify-detail', note);
  details.hidden = !evidence;
  if (evidence) {
    write('verified-layer', evidence.layer);
    write('verified-return', `${formatWbtc(evidence.paid)} WBTC`);
    write('verified-digest', evidence.digest);
  }
  if (state !== 'ready' && matchMedia('(max-width: 820px)').matches) {
    result.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
}

function getInput() {
  const round = field('round').value.trim();
  const layer = Number(field('layer').value);
  const outcome = field('outcome').value;
  const input = field('input').value.trim();
  const multiplier = field('multiplier').value.trim();
  if (!/^[1-9]\d{0,19}$/.test(round)) throw new Error('Enter a positive whole-number round ID.');
  if (!Number.isInteger(layer) || layer < -1 || layer > CAP_INDEX) throw new Error(`Enter a layer from −1 to ${CAP_INDEX}.`);
  if (layer === -1 && (input || outcome !== 'void')) throw new Error('Layer −1 is only for a pre-round refund with no input.');
  if (!['extracted', 'capped', 'collapsed', 'void'].includes(outcome)) throw new Error('Select the outcome recorded in your receipt.');
  const stake = parseWbtc(field('stake').value.trim());
  if (!stake) throw new Error('Enter a stake greater than zero.');
  return { round: assertU64(BigInt(round), 'Round ID'), layer, outcome, stake, returned: parseWbtc(field('returned').value.trim()),
    input: layer === -1 ? null : hexToBytes32(input), claimedMultiplier: multiplier ? parseMultiplier(multiplier) : null };
}

async function verify(event) {
  event.preventDefault();
  button.disabled = true;
  const snapshot = new FormData(form);
  try {
    const { round, layer, outcome, stake, returned, input, claimedMultiplier } = getInput();
    const collapsed = input && await slotCollapses(input, round, layer);
    const digest = input ? bytesToHex(await slotDigest(input, round, layer)) : 'No input before the round';
    const multiplier = layer < 0 ? FP : yieldAt(layer);
    const exact = `${multiplier / FP}.${(multiplier % FP).toString().padStart(6, '0').replace(/0+$/, '') || '00'}×`;
    const paid = collapsed ? 0n : outcome === 'void' ? stake : payoutFor(stake, multiplier);
    const matchesOutcome = Boolean(collapsed) === (outcome === 'collapsed');
    const matchesMultiplier = claimedMultiplier === null || claimedMultiplier === (outcome === 'void' ? FP : multiplier);
    const evidence = { layer: input ? `${collapsed ? 'Collapsed' : 'Survived'} at ${exact}` : 'Refunded before start', paid, digest };
    if ([...snapshot].some(([name, value]) => field(name).value !== value)) return;
    if (!matchesOutcome || !matchesMultiplier || paid !== returned) {
      const note = !matchesOutcome ? 'The recorded outcome disagrees with the layer calculation.'
        : !matchesMultiplier ? 'The recorded multiplier differs from the computed multiplier.' : 'The recorded return differs from the computed amount.';
      show('mismatch', 'Receipt mismatch', note, evidence);
      return;
    }
    const note = outcome === 'void' ? 'The return matches the stake shown in the refund receipt.'
      : 'The recorded outcome and return agree with the supplied layer input.';
    show('match', 'Calculation matches', note, evidence);
  } catch (error) {
    show('mismatch', 'Could not check receipt', error.message);
  } finally { button.disabled = false; }
}

fill(Object.fromEntries(fields.map((name) => [name, params.get(name)])));
form.addEventListener('input', () => show('ready', 'Ready to verify', 'Check the updated inputs to recompute the outcome.'));
form.addEventListener('submit', verify);
const exampleButton = document.getElementById('load-example');
exampleButton.addEventListener('click', () => { fill(example); form.requestSubmit(); });
exampleButton.disabled = false;
