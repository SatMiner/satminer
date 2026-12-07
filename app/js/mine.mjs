import { PracticeSession } from '/lib/practice.mjs';
import { FP, parseWbtc, formatWbtc, parseMultiplier, payoutFor } from '/lib/amounts.mjs';
import { canonicalCapFp, CAP_INDEX, RESOLVE_DOMAIN_TEXT, slotDigest, slotCollapses, yieldAt, hexToBytes32, bytesToHex, u64le } from '/lib/round-math.mjs';
import { WBTC_MINT } from '/lib/wbtc.mjs';
import { MiningAudio } from './mining-audio.mjs';
import { MiningScene } from './mining-scene.mjs';
import { PracticeActivity } from './practice-activity.mjs';
import { ServerPractice } from './server-practice.mjs';
import { refreshUsdValues } from './usd-values.mjs';
import { getLiveSession, mainnetAvailability } from './live-client.mjs';
import { consoleMode } from './console-mode.mjs';

const STORAGE_KEY = 'satminer.practice.v2';
const QUEUE_MS = 2500;
const TICK_MS = 440;
const $ = (id) => document.getElementById(id);
const allowedCaps = new Set(['2', '5', '10', '25', '100']);
const ids = ['A', 'B'];
const drawerPanels = ['miners', 'network', 'receipts', 'treasury', 'verify', 'settings'];
const phaseNames = { ready: 'Ready', queued: 'Queued', active: 'Active', extractionsealed: 'Sealed', paymentpending: 'Settlement pending', paid: 'Settled', collapsed: 'Collapsed' };
const drawerTitles = { miners: 'Live miners', receipts: 'Receipts', treasury: 'Treasury', verify: 'Verification', network: 'Bitcoin network', settings: 'Settings' };
const mode = new URLSearchParams(location.search).get('mode');
const mainnetSelected = consoleMode === 'mainnet';
const browserPracticeDefault = document.body.dataset.practiceMode === 'local';
const localMode = !mainnetSelected && (mode === 'local' || (browserPracticeDefault && mode !== 'server'));
const activityEnabled = !mainnetSelected && !browserPracticeDefault && document.body.dataset.practiceActivity !== 'off';
const unfundedSession = { snapshot: null, status: 'unfunded', available: false, canQueue: false };
const connectingState = { balance: 0n, reserve: 0n, liability: 0n, availableCapacity: 0n, round: null, history: [] };
const inputName = localMode ? 'local input' : 'server input';
let selected = 'A';
let session = mainnetSelected ? unfundedSession : localMode
  ? new PracticeSession() : new ServerPractice(serverStateChanged, serverActionResult);
let liveMode = false;
let liveSession;
let reportedSettlement;
let generation = 0;
let tickTimer = null;
let queueTimer = null;
let queueDeadline = 0;
let queueClosed = false;
let drawerTrigger = null;
let lastReceiptKey = '';
let roundActivityKey = '';
let milestoneKey = '';
const settling = new Set();
const modalInert = new Map();
let scene;
const miningAudio = new MiningAudio();
const activity = activityEnabled ? new PracticeActivity() : null;
const soundToggle = $('sound-toggle');

function text(id, value) { if ($(id)) $(id).textContent = value; }
function startScene() {
  scene = new MiningScene({ canvas: $('mining-canvas'), host: $('scene-host'), fallback: $('scene-fallback') });
}
function usd(id, amount) {
  const node = $(id); if (!node) return;
  node.hidden = amount === null;
  if (amount === null) { delete node.dataset.wbtcUnits; node.textContent = '(USD unavailable)'; }
  else node.dataset.wbtcUnits = amount.toString();
}
function usdSpan(amount) { const node = document.createElement('span'); node.className = 'usd-value'; node.dataset.wbtcUnits = amount.toString(); node.textContent = '(USD unavailable)'; return node; }
function announce(message) { text('announcer', message); }

function updateSoundToggle() {
  const enabled = String(miningAudio.enabled);
  const label = !miningAudio.available ? 'Sound unavailable' : miningAudio.enabled ? 'Sound on' : 'Sound off';
  soundToggle.disabled = !miningAudio.available;
  if (soundToggle.getAttribute('aria-pressed') !== enabled) soundToggle.setAttribute('aria-pressed', enabled);
  soundToggle.title = !miningAudio.available ? 'Mining sound unavailable' : miningAudio.enabled ? 'Turn mining sound off' : 'Turn mining sound on';
  if ($('sound-state').textContent !== label) text('sound-state', label);
}

soundToggle.addEventListener('click', async () => {
  await miningAudio.toggle();
  updateSoundToggle();
});
updateSoundToggle();

const field = (prefix, id) => $(`${prefix}-${id.toLowerCase()}`);
function positionError(id, message = '', invalidField = 'stake') {
  const target = field('position-error', id); if (target) { target.textContent = message; target.hidden = !message; }
  for (const name of ['stake', 'cap']) field(name, id)?.setAttribute('aria-invalid', message && name === invalidField ? 'true' : 'false');
}
function batchError(message = '') { const target = $('batch-error') ?? $('form-error'); if (target) { target.textContent = message; target.hidden = !message; } if (message) announce(message); }
function resetError(message = '') {
  text('reset-error', message);
  $('reset-error').hidden = !message;
}
function multiplierText(fp) { return `${fp / FP}.${((fp % FP) * 100n / FP).toString().padStart(2, '0')}`; }
function exactMultiplierText(fp) { const fraction = (fp % FP).toString().padStart(6, '0').replace(/0+$/, ''); return `${fp / FP}.${fraction || '00'}×`; }
function capFor(id) { const value = field('cap', id).value; if (!allowedCaps.has(value)) throw new Error('Select an available extraction cap.'); return parseMultiplier(value); }
function validCapFor(id) { try { return capFor(id); } catch { return null; } }
function persist() {
  if (!localMode) return;
  try { localStorage.setItem(STORAGE_KEY, session.serialize()); } catch { /* Practice remains usable without browser storage. */ }
}
function rig(state, id = selected) { return state.round?.rigs[id] ?? { id, phase: 'ready', stake: 0n, capFp: canonicalCapFp(validCapFor(id) ?? 10n * FP), amountDue: null, multiplierFp: FP, kind: null }; }
function cancelTimers() { clearTimeout(tickTimer); clearTimeout(queueTimer); tickTimer = queueTimer = null; queueDeadline = 0; queueClosed = false; settling.clear(); }

if (localMode) {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) session = PracticeSession.restore(saved);
  } catch { announce('Saved practice data could not be verified. A fresh local practice session is ready.'); }
  persist();
}

function history(state) {
  const key = state.history.map((row) => row.receiptId).join('|');
  if (key === lastReceiptKey && $('history-body').querySelectorAll('tr[data-receipt]').length === state.history.length) return;
  lastReceiptKey = key;
  $('history-body').replaceChildren(); $('history-empty').hidden = state.history.length > 0;
  const labels = { extracted: 'Settled', capped: 'Cap settled', collapsed: 'Lost', void: 'Refunded' };
  const columns = [...$('panel-receipts').querySelectorAll('th')].map((heading) => heading.textContent);
  for (const row of state.history) {
    const tr = document.createElement('tr'); tr.dataset.receipt = row.receiptId;
    tr.setAttribute('role', 'row');
    const values = [`${row.roundId.toString().padStart(3, '0')} / ${row.rigId}`, `${formatWbtc(row.stake)} WBTC`, row.kind === 'void' ? 'N/A' : `${multiplierText(row.multiplierFp)}×`, `${formatWbtc(row.paid)} WBTC`, labels[row.kind]];
    for (const [index, value] of values.entries()) {
      const td = document.createElement('td'); td.setAttribute('role', 'cell');
      const label = document.createElement('span'); label.className = 'receipt-label'; label.setAttribute('aria-hidden', 'true'); label.textContent = columns[index];
      const amount = document.createElement('span'); amount.className = 'receipt-value'; amount.textContent = value;
      if (index === 1 || index === 3) amount.append(' ', usdSpan(index === 1 ? row.stake : row.paid));
      td.append(label, amount);
      if (index >= 3) td.className = row.kind === 'collapsed' ? 'row-negative' : 'row-positive'; tr.append(td);
    }
    const proofRow = document.createElement('tr'); proofRow.className = 'receipt-proof-row'; proofRow.hidden = true;
    proofRow.setAttribute('role', 'row');
    const proofCell = document.createElement('td'); proofCell.colSpan = 5;
    proofCell.setAttribute('role', 'cell'); proofCell.setAttribute('aria-colspan', '5');
    const proof = createPracticeProof(row); proof.id = `proof-${row.roundId}-${row.rigId}`;
    proofCell.append(proof); proofRow.append(proofCell);
    const toggle = document.createElement('button'); toggle.type = 'button'; toggle.textContent = 'View proof'; toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', proof.id);
    toggle.addEventListener('click', () => { proofRow.hidden = !proofRow.hidden; toggle.setAttribute('aria-expanded', String(!proofRow.hidden)); toggle.textContent = proofRow.hidden ? 'View proof' : 'Hide proof'; refreshUsdValues(); });
    tr.lastElementChild.append(toggle);
    $('history-body').append(tr, proofRow);
  }
}

function roundActivity(state) {
  const region = $('round-activity');
  const list = $('round-activity-list');
  const round = localMode ? null : state.round;
  const roundChanged = region.dataset.roundId !== round?.id.toString();
  if (roundChanged && list.contains(document.activeElement)) $('tab-receipts').focus({ preventScroll: true });
  region.hidden = !round;
  if (!round) {
    delete region.dataset.roundId;
    roundActivityKey = '';
    list.replaceChildren();
    return null;
  }

  const committed = ids.filter((id) => round.rigs[id].stake > 0n);
  const commitLabel = committed.length === 2 ? 'A and B committed' : `Position ${committed[0]} committed`;
  const events = [{ key: `commit:${committed.join('')}`, kind: 'commit', label: commitLabel, detail: 'Maximum returns reserved' }];
  const roundReceipts = state.history.filter((receipt) => receipt.roundId === round.id).reverse();
  if (round.index >= 0) events.push({ key: 'start', kind: 'start', label: 'First layer resolved', detail: 'Layer 0' });
  for (const receipt of roundReceipts) {
    const outcome = { extracted: 'extracted', capped: 'auto-extracted', collapsed: 'collapsed', void: 'refunded' }[receipt.kind];
    const detail = receipt.kind === 'collapsed' ? `Lost ${formatWbtc(receipt.stake)} WBTC`
      : `Returned ${formatWbtc(receipt.paid)} WBTC`;
    events.push({ key: receipt.receiptId, kind: receipt.kind, label: `${receipt.rigId} ${outcome}`, detail, receipt });
  }

  const key = `${round.id}|${events.map((event) => event.key).join('|')}`;
  if (roundActivityKey !== key) {
    roundActivityKey = key;
    const previousRows = region.dataset.roundId === String(round.id)
      ? new Map([...list.children].map((row) => [row.dataset.eventKey, row])) : new Map();
    region.dataset.roundId = String(round.id);
    text('round-activity-title', `Round ${String(round.id).padStart(3, '0')} activity`);
    for (const [index, event] of events.entries()) {
      const row = previousRows.get(event.key) ?? createRoundEvent(event);
      if (row !== list.children[index]) list.insertBefore(row, list.children[index] ?? null);
    }
    while (list.children.length > events.length) list.lastElementChild.remove();
  }
  return events.at(-1);
}

function createRoundEvent(event) {
  const row = document.createElement('li');
  row.dataset.event = event.kind;
  row.dataset.eventKey = event.key;
  const label = document.createElement('strong');
  label.textContent = event.label;
  const detail = document.createElement('span');
  detail.textContent = event.detail;
  row.append(label, detail);
  if (event.receipt) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Proof';
    button.setAttribute('aria-label', `View proof for position ${event.receipt.rigId}`);
    button.dataset.receipt = event.receipt.receiptId;
    button.addEventListener('click', () => revealReceipt(button.dataset.receipt));
    row.append(button);
  }
  return row;
}

function createPracticeProof(row) {
  const box = document.createElement('div'); box.className = 'receipt-proof';
  const heading = document.createElement('h4'); heading.className = 'proof-heading'; heading.textContent = `Position ${row.rigId} · Round ${row.roundId}`;
  const summary = document.createElement('dl'); summary.className = 'proof-summary';
  const fact = (container, name, value) => { const group = document.createElement('div'), label = document.createElement('dt'), detail = document.createElement('dd'); label.textContent = name; detail.textContent = value; group.append(label, detail); container.append(group); return detail; };
  const outcomes = { extracted: 'Extracted and credited', capped: 'Auto-extracted and credited', collapsed: 'Collapsed with zero returned', void: 'Refunded' };
  fact(summary, 'Outcome', outcomes[row.kind]);
  fact(summary, 'Committed', `${formatWbtc(row.stake)} WBTC`).append(' ', usdSpan(row.stake));
  fact(summary, 'Returned', `${formatWbtc(row.paid)} WBTC`).append(' ', usdSpan(row.paid));
  fact(summary, 'Multiplier', row.kind === 'void' ? 'Refund' : exactMultiplierText(row.multiplierFp));
  const evidence = document.createElement('span'); evidence.className = 'evidence-badge'; evidence.dataset.evidence = liveMode ? 'bitcoin' : 'practice'; evidence.textContent = liveMode ? 'Live server receipt' : localMode ? 'Local practice receipt' : 'Server practice receipt';
  const note = document.createElement('p'); note.className = 'proof-note'; note.textContent = liveMode ? 'The server recorded this outcome. Finish the session to settle its balance on Solana.' : localMode ? 'Local practice proof. This is not an on-chain transaction. No real assets moved.' : 'Server receipt for a simulated balance. No real assets moved.';
  const technical = document.createElement('details'); technical.className = 'proof-technical';
  const toggle = document.createElement('summary'); toggle.textContent = 'Technical inputs & verification';
  const limits = document.createElement('p'); limits.className = 'proof-note'; limits.textContent = `Checks cover the recorded final ${inputName} and payout arithmetic.`;
  const facts = document.createElement('dl'); facts.className = 'proof-facts';
  const addFact = (name, value) => fact(facts, name, value);
  addFact('Receipt', row.receiptId);
  addFact('Recorded layer', row.index < 0 ? 'Queued commitment refunded before the round started.' : row.index.toString());
  addFact(`${localMode ? 'Local' : 'Server'} input hash`, row.hash ?? 'No input was generated before refund.');
  const digestValue = addFact('SHA-256 digest', `Select “Verify ${inputName}” to compute.`);
  const formula = document.createElement('pre'); formula.className = 'proof-code';
  formula.textContent = `SHA-256(\n  UTF-8("${RESOLVE_DOMAIN_TEXT}")\n  || input_32_bytes\n  || u64_le(round_id)\n  || u64_le(layer_index)\n)\n\nPayout = floor(stake_base_units × multiplier_fp / 1,000,000)\n1 WBTC = 100,000,000 base units`;
  const actions = document.createElement('div'); actions.className = 'proof-actions';
  const verify = document.createElement('button'); verify.type = 'button'; verify.className = 'proof-verify'; verify.textContent = `Verify ${inputName}`;
  const source = document.createElement('a'); source.href = '/lib/round-math.mjs'; source.target = '_blank'; source.rel = 'noopener'; source.textContent = 'Open verifier source';
  const independent = document.createElement('a');
  const values = new URLSearchParams({
    round: String(row.roundId), layer: String(row.index), input: row.hash ?? '',
    stake: formatWbtc(row.stake), outcome: row.kind, returned: formatWbtc(row.paid),
    multiplier: exactMultiplierText(row.multiplierFp).slice(0, -1),
  });
  independent.href = `/verify#${values}`;
  independent.textContent = 'Open in Verify';
  const status = document.createElement('p'); status.className = 'proof-status'; status.setAttribute('role', 'status'); status.textContent = 'Not yet checked.';
  verify.addEventListener('click', async () => {
    verify.disabled = true; status.textContent = `Checking ${inputName} and integer payout…`;
    try {
      const expected = row.kind === 'collapsed' ? 0n : row.kind === 'void' ? row.stake : payoutFor(row.stake, row.multiplierFp);
      if (expected !== row.paid) throw new Error('Recorded payout does not match integer arithmetic.');
      if (row.hash === null) {
        if (row.kind !== 'void' || row.index !== -1) throw new Error(`Missing final ${inputName}.`);
        digestValue.textContent = 'No digest: the queued position was refunded before the round started.';
        status.textContent = `Verified that the full ${liveMode ? '' : 'practice '}stake was refunded before the round started.`;
      } else {
        const bytes = hexToBytes32(row.hash), digest = await slotDigest(bytes, row.roundId, BigInt(row.index));
        const collapses = await slotCollapses(bytes, row.roundId, BigInt(row.index));
        if (row.kind === 'collapsed' && !collapses || row.kind !== 'collapsed' && collapses) throw new Error('Recorded result does not match this layer’s collapse calculation.');
        if (row.kind !== 'void' && row.multiplierFp !== yieldAt(BigInt(row.index))) throw new Error('Recorded multiplier does not match the layer.');
        digestValue.textContent = bytesToHex(digest);
        addFact('Encoded round ID', bytesToHex(u64le(row.roundId))); addFact('Encoded layer index', bytesToHex(u64le(BigInt(row.index))));
        status.textContent = row.kind === 'void'
          ? 'Verified: the final layer survived and the original stake was refunded.'
          : `Verified: final ${inputName}, layer result, multiplier and integer payout agree.`;
      }
      verify.textContent = localMode ? 'Local input verified' : 'Server input verified';
    } catch (cause) { status.textContent = `Could not verify: ${cause.message}`; verify.disabled = false; }
  });
  actions.append(verify, independent, source); technical.append(toggle, limits, facts, formula, actions, status);
  box.append(heading, summary, evidence, note, technical); return box;
}

function render() {
  const currentState = session.snapshot;
  const state = currentState ?? connectingState, current = rig(state), round = state.round;
  const available = localMode || session.available;
  const disconnected = !localMode && ['offline', 'busy', 'reconciling', 'expired'].includes(session.status);
  const activeIds = ids.filter((id) => round?.rigs[id].phase === 'active');
  const globalActive = activeIds.length > 0;
  const displayPhase = globalActive ? 'active' : current.phase;
  const pending = ['extractionsealed', 'paymentpending'].includes(current.phase);
  const closed = ['paid', 'collapsed'].includes(current.phase);
  const mult = closed || pending ? current.multiplierFp : globalActive ? round.multiplierFp : FP;
  const amountFor = (position) => position.phase === 'active' ? payoutFor(position.stake, round.multiplierFp) : position.phase === 'queued' ? position.maximumPayout : position.amountDue ?? 0n;
  const amount = amountFor(current);
  const editable = (position) => session.canQueue && ['ready', 'paid', 'collapsed'].includes(position.phase) && !(round?.phase === 'queued' && queueClosed);
  const seconds = Math.max(0, Math.ceil((localMode ? queueDeadline - Date.now() : state.queueDeadline - session.now) / 1000)) || 0;
  renderDrawerRound(round, activeIds.length);
  $('drill-panel').dataset.phase = displayPhase; $('drill-panel').dataset.selectedPhase = current.phase; $('drill-panel').dataset.kind = current.kind ?? '';
  $('drill-panel').dataset.roundId = round?.id.toString() ?? ''; $('drill-panel').dataset.roundPhase = round?.phase ?? 'ready';
  for (const [id, amount] of [['balance', state.balance], ['reserve', state.reserve], ['liability', state.liability], ['available-capacity', state.availableCapacity]]) text(id, currentState ? formatWbtc(amount) : 'N/A');
  text('committed', formatWbtc(current.stake)); text('payout', formatWbtc(amount));
  usd('usd-balance', currentState && state.balance); usd('usd-reserve', currentState && state.reserve); usd('usd-liability', currentState && state.liability); usd('usd-capacity', currentState && state.availableCapacity); usd('usd-committed', current.stake); usd('usd-payout', amount);
  const readout = $('multiplier');
  const formattedMultiplier = multiplierText(mult);
  readout.dataset.integerDigits = String(formattedMultiplier.indexOf('.'));
  readout.firstChild.textContent = formattedMultiplier;
  const inspectRecordedCap = current.phase !== 'ready';
  const cap = inspectRecordedCap ? current.capFp : canonicalCapFp(validCapFor(selected) ?? current.capFp);
  text('readout-cap-label', inspectRecordedCap ? 'Locked cap' : 'Auto extract at');
  text('active-cap', exactMultiplierText(cap));
  text('depth-label', round && round.index >= 0 ? `Layer ${String(round.index).padStart(3, '0')}` : round?.phase === 'queued' ? 'Starting soon' : '');
  text('round-label', round ? `Round ${round.id.toString().padStart(3, '0')}` : 'Round');
  const collapsedRound = round?.phase === 'closed' && ids.some(id => round.rigs[id].phase === 'collapsed');
  const roundStatus = {
    queued: 'Starting',
    active: activeIds.length === 2 ? 'Both positions open' : `Position ${activeIds[0]} open`,
    settling: 'Settling',
    closed: collapsedRound ? 'Collapsed' : 'Complete',
  }[round?.phase] ?? 'Ready';
  text('round-state', roundStatus);
  text('round-countdown', round?.phase === 'queued' ? `${seconds}s` : '');
  $('reset-practice').disabled = !available || Boolean(state.pending);
  $('reset-practice').title = state.pending ? 'Both positions must finish before resetting.' : '';
  const liveWalletButton = $('live-fund-wallet');
  liveWalletButton.hidden = !liveMode || Boolean(liveSession);
  const liveCloseButton = $('live-close-session');
  liveCloseButton.hidden = !liveMode || !liveSession || Boolean(session.settlement);
  liveCloseButton.disabled = !session.available || ['queued', 'active', 'settling'].includes(round?.phase);
  text('payout-label', current.phase === 'queued' ? 'Maximum reserved payout' : pending ? 'Sealed entitlement' : closed ? 'Returned to balance' : 'Extraction value');
  const copy = {
    ready: ['Round multiplier', session.canQueue ? 'Choose an amount and cap below.' : 'Commitments reopen after this round.'],
    queued: ['Round multiplier', 'Commitments lock when the round starts.'],
    active: ['Round multiplier', 'Extract while your position is open.'],
    extractionsealed: ['Extraction multiplier', 'Extraction confirmed. Settlement pending.'],
    paymentpending: ['Extraction multiplier', 'Waiting for settlement.'],
    paid: [current.kind === 'void' ? 'Position refunded' : 'Extraction multiplier', `Position ${selected} ${current.kind === 'void' ? 'refunded' : 'settled'}.`],
    collapsed: ['Collapse multiplier', `Position ${selected} collapsed.`],
  }[current.phase];
  text('multiplier-kicker', copy[0]);
  let status = state.recovery && current.phase === 'ready' ? state.recovery : copy[1];
  if (globalActive && (closed || pending)) status = `${copy[1]} Position ${activeIds[0]} remains active.`;
  const serverMessage = localMode ? '' : ({
    unfunded: 'Open your wallet to fund or resume a session.',
    connecting: liveMode ? 'Connecting to the live session…' : 'Connecting to practice server…',
    offline: liveMode ? 'Round server unavailable. Reconnecting…' : 'Practice server unavailable. Reconnecting…',
    busy: liveMode ? 'Round server is busy. Retrying…' : 'Practice server is busy. Retrying when space opens…',
    syncing: 'Checking current round…',
    reconciling: 'Checking whether your last action went through…',
    expired: liveMode ? 'Session unavailable. Reconnect or check your wallet.' : 'Practice session expired. Reconnect to continue.',
    connected: session.pendingAction ? 'Submitting your action…' : session.settlement ? 'Settling your balance on Solana.' : '',
  }[session.status]);
  const milestone = roundActivity(state);
  const stageStatus = $('scene-status');
  const latestLabel = milestone && globalActive && milestone.receipt
    ? `${milestone.label}. ${activeIds[0]} still drilling.` : milestone?.label;
  const statusLabel = serverMessage || latestLabel || status;
  if (stageStatus.textContent !== statusLabel) stageStatus.textContent = statusLabel;
  if (milestone && !serverMessage) {
    stageStatus.dataset.milestone = milestone.kind;
    const key = `${round.id}:${milestone.key}`;
    if (key !== milestoneKey && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stageStatus.animate([{ opacity: .56 }, { opacity: 1 }], { duration: 320, easing: 'ease-out' });
    }
    milestoneKey = key;
  } else delete stageStatus.dataset.milestone;
  $('ledger-retry').hidden = !disconnected || session.status === 'busy';
  $('mode-status').dataset.connection = localMode ? 'local' : session.status;
  const receipt = $('readout-receipt');
  receipt.hidden = !current.receiptId;
  receipt.dataset.result = current.phase === 'collapsed' ? 'collapsed' : 'returned';
  $('outcome-receipt').hidden = receipt.hidden;
  $('outcome-receipt').dataset.receipt = current.receiptId ?? '';
  if (current.receiptId) {
    const value = current.phase === 'collapsed' ? current.stake : amount;
    const label = current.phase === 'collapsed' ? 'Lost' : 'Returned';
    $('outcome-text').replaceChildren(document.createTextNode(`${label} ${formatWbtc(value)} WBTC `), usdSpan(value));
  }
  for (const id of ids) {
    const position = rig(state, id), key = id.toLowerCase(), canEdit = editable(position);
    const selectedTarget = validCapFor(id);
    const executableCap = canEdit ? (selectedTarget === null ? null : canonicalCapFp(selectedTarget)) : position.capFp;
    text(`cap-executable-${key}`, executableCap === null ? 'N/A' : exactMultiplierText(executableCap));
    text(`cap-display-label-${key}`, canEdit ? 'Executes at' : 'Locked at');
    if (field('cap-executable', id)) field('cap-executable', id).dataset.multiplierFp = executableCap?.toString() ?? '';
    $(`rig-${key}`).setAttribute('aria-pressed', String(id === selected)); $(`rig-${key}`).dataset.phase = position.phase;
    text(`rig-${key}-status`, phaseNames[position.phase]);
    text(`position-state-${key}`, position.phase === 'paid' && position.kind !== 'void' ? `Settled at ${multiplierText(position.multiplierFp)}×` : position.phase === 'queued' ? 'Max return' : position.phase === 'active' ? 'Open' : phaseNames[position.phase]);
    const value = position.phase === 'collapsed' ? position.stake : amountFor(position);
    text(`position-value-${key}`, `${position.phase === 'collapsed' ? 'Lost ' : ''}${formatWbtc(value)}`);
    usd(`usd-position-${key}`, value);
    try { usd(`usd-stake-${key}`, parseWbtc(field('stake', id).value)); } catch { usd(`usd-stake-${key}`, null); }
    field('commit-form', id).dataset.phase = position.phase;
    const card = field('commit-form', id).closest('[data-position-card]');
    if (card) card.dataset.phase = position.phase;
    field('commit', id).hidden = position.phase === 'active';
    field('commit', id).disabled = !canEdit || (round?.phase === 'queued' && seconds === 0);
    const label = position.phase === 'queued' ? `Queued · ${seconds}s` : ['extractionsealed', 'paymentpending'].includes(position.phase) ? 'Settlement pending' : !canEdit && available ? 'Next round' : `Commit ${id}`;
    field('commit', id).firstElementChild.textContent = label;
    field('extract', id).hidden = position.phase !== 'active'; field('extract', id).disabled = !available || position.phase !== 'active';
    for (const input of [field('stake', id), field('cap', id), field('maximum', id), ...document.querySelectorAll(`[data-amount][data-position="${id}"]`)]) input.disabled = !canEdit;
  }
  let batchTotal = 'N/A', batchLiability = 'N/A', totalUnits = null, liabilityUnits = null;
  try {
    const a = parseWbtc(field('stake', 'A').value), b = parseWbtc(field('stake', 'B').value);
    batchTotal = formatWbtc(a + b);
    totalUnits = a + b;
    const combinedLiability = payoutFor(a, canonicalCapFp(capFor('A'))) + payoutFor(b, canonicalCapFp(capFor('B')));
    batchLiability = formatWbtc(combinedLiability);
    liabilityUnits = combinedLiability;
  } catch { /* Show invalid input without rounding. */ }
  if (globalActive || round?.phase === 'settling') {
    const phases = globalActive ? ['active'] : ['extractionsealed', 'paymentpending'];
    const open = ids.map(id => round.rigs[id]).filter(position => phases.includes(position.phase));
    totalUnits = open.reduce((sum, position) => sum + position.stake, 0n);
    liabilityUnits = open.reduce((sum, position) => sum + amountFor(position), 0n);
    batchTotal = formatWbtc(totalUnits);
    batchLiability = formatWbtc(liabilityUnits);
  }
  text('batch-total-label', globalActive ? 'At risk' : round?.phase === 'settling' ? 'Settling' : 'Total stake');
  text('batch-return-label', globalActive ? 'Extractable' : round?.phase === 'settling' ? 'Return due' : 'Max return');
  text('batch-total', batchTotal);
  text('batch-liability', batchLiability);
  usd('usd-batch-total', totalUnits); usd('usd-batch-liability', liabilityUnits);
  $('commit-both').disabled = !ids.every((id) => editable(rig(state, id))) || (round?.phase === 'queued' && seconds === 0);
  const depth = round ? Math.max(0, round.index) / CAP_INDEX : 0;
  $('depth-marker').style.top = `${depth * 100}%`;
  const multiplier = Number(mult) / Number(FP);
  let scenePhase = round?.phase ?? 'ready';
  if (scenePhase === 'closed') {
    const positions = Object.values(round.rigs);
    if (positions.some(position => position.phase === 'collapsed')) scenePhase = 'collapsed';
    else if (positions.some(position => position.kind === 'extracted' || position.kind === 'capped')) scenePhase = 'paid';
    else scenePhase = 'ready';
  }
  const roundMultiplier = globalActive ? Number(round.multiplierFp) / Number(FP) : multiplier;
  scene?.setState({ phase: scenePhase, multiplier: roundMultiplier, depth, paused: disconnected });
  miningAudio.setState({ phase: globalActive && !disconnected ? 'active' : 'idle', multiplier: roundMultiplier });
  if (!liveMode && (localMode || session.status === 'connected')) activity?.update(round);
  updateSoundToggle();
  history(state);
  refreshUsdValues();
}

function serverStateChanged(previous) {
  render();
  if (liveMode && session.settlement && reportedSettlement !== session.settlement.id) {
    reportedSettlement = session.settlement.id;
    window.dispatchEvent(new CustomEvent('satminer:settlement', { detail: session.settlement }));
  }
  const round = session.snapshot?.round, before = previous?.round;
  if (!round || before?.id !== round.id) return;
  if (ids.some(id => round.rigs[id].phase === 'collapsed' && before.rigs[id].phase !== 'collapsed')) {
    miningAudio.cue('collapse');
    announce('The round collapsed. Check the position receipts for the outcome.');
  } else if (ids.some(id => round.rigs[id].kind === 'capped' && before.rigs[id].kind !== 'capped')) {
    miningAudio.cue('extract');
    announce(`An auto-extraction reached its cap. The ${liveMode ? 'session' : 'practice'} balance was credited.`);
  }
}

function serverActionResult(command, error) {
  if (error) {
    if (command.action === 'reset') resetError(error.message);
    else if (command.id) positionError(command.id, error.message, null);
    else batchError(error.message);
    return;
  }
  if (command.action === 'commit') {
    const { positions } = command;
    if (positions.length === 1) selected = positions[0].id;
    render();
    announce(positions.length === 2 ? 'Both positions committed to one round.' : `Position ${selected} committed.`);
    $('drill-panel').tabIndex = -1;
    $('drill-panel').focus({ preventScroll: true });
  } else if (command.action === 'extract') {
    selected = command.id;
    render();
    miningAudio.cue('extract');
    announce(`Position ${selected} extracted. ${liveMode ? 'Session' : 'Practice'} balance credited.`);
  } else if (command.action === 'close') {
    announce('Session finished. Checking settlement on Solana.');
  } else {
    resetError();
    ids.forEach(id => positionError(id));
    batchError();
    announce('Server practice session reset.');
  }
}

function afterChange() { persist(); render(); }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settleRig(id, roundId, token) {
  const key = `${roundId}:${id}`;
  if (settling.has(key)) return;
  settling.add(key);
  try {
    await pause(180);
    if (token !== generation || session.snapshot.round?.id !== roundId) return;
    if (session.snapshot.round.rigs[id].phase === 'extractionsealed') { session.paymentPending(id); afterChange(); }
    await pause(260);
    if (token !== generation || session.snapshot.round?.id !== roundId) return;
    if (session.snapshot.round.rigs[id].phase === 'paymentpending') {
      session.pay(id); afterChange(); announce(`Position ${id} settled: ${formatWbtc(session.snapshot.round.rigs[id].amountDue)} WBTC. Receipt saved.`);
    }
  } catch (cause) { positionError(id, `Settlement paused: ${cause.message}`, null); }
  finally { settling.delete(key); }
}
function settleSealed() {
  const state = session.snapshot;
  if (!state.round) return;
  for (const id of ids) if (['extractionsealed', 'paymentpending'].includes(state.round.rigs[id].phase)) void settleRig(id, state.round.id, generation);
}

async function tick(token) {
  tickTimer = null;
  const previous = session.snapshot.round;
  if (token !== generation || !['queued', 'active'].includes(previous?.phase)) return;
  try {
    const hash = crypto.getRandomValues(new Uint8Array(32));
    const advanced = await session.advance(hash);
    if (!advanced || token !== generation) return;
    const next = session.snapshot.round;
    afterChange(); settleSealed();
    if (ids.some(id => next.rigs[id].phase === 'collapsed' && previous.rigs[id].phase !== 'collapsed')) {
      miningAudio.cue('collapse');
    } else if (ids.some(id => next.rigs[id].kind === 'capped' && previous.rigs[id].kind !== 'capped')) {
      miningAudio.cue('extract');
    }
    if (session.snapshot.round?.phase === 'active') tickTimer = setTimeout(() => tick(token), TICK_MS);
  } catch (cause) {
    if (token !== generation) return;
    generation++; cancelTimers(); session.recoverInterrupted('Practice interrupted. Open commitments refunded; sealed outcomes preserved.'); afterChange();
    batchError(`Practice interrupted: ${cause.message}`); announce('Open practice positions were refunded. Sealed outcomes were preserved.');
  }
}

function readCommitment(id) {
  let stake, requestedCapFp;
  try { stake = parseWbtc(field('stake', id).value); if (!stake) throw new Error('Commit at least 0.00000001 WBTC.'); }
  catch (cause) { cause.position = id; cause.field = 'stake'; throw cause; }
  try { requestedCapFp = capFor(id); }
  catch (cause) { cause.position = id; cause.field = 'cap'; throw cause; }
  return { id, stake, requestedCapFp };
}
function commitPositions(positionIds) {
  if (!localMode && !session.available) return;
  for (const id of positionIds) positionError(id);
  batchError();
  try {
    if (localMode && session.snapshot.round?.phase === 'queued' && (queueClosed || Date.now() >= queueDeadline)) throw new Error('Commit window closed. Wait for the next round.');
    const commitments = positionIds.map(readCommitment);
    if (!localMode) {
      const { round, nextRound } = session.snapshot;
      session.send({ action: 'commit', roundId: (round?.phase === 'queued' ? round.id : nextRound).toString(), positions: commitments.map(({ id, stake, requestedCapFp }) => ({ id, stake: stake.toString(), requestedCapFp: requestedCapFp.toString() })) });
      return;
    }
    const before = session.snapshot.round?.id;
    session.queueMany(commitments);
    if (session.snapshot.round.id !== before) {
      generation++; cancelTimers(); queueDeadline = Date.now() + QUEUE_MS;
      const token = generation;
      queueTimer = setTimeout(() => { queueClosed = true; queueDeadline = 0; void tick(token); }, QUEUE_MS);
    }
    if (positionIds.length === 1) selected = positionIds[0];
    afterChange(); announce(positionIds.length === 2 ? 'Both positions committed to one round.' : `Position ${selected} queued.`);
    $('drill-panel').tabIndex = -1; $('drill-panel').focus({ preventScroll: true });
  } catch (cause) {
    if (cause.position) { positionError(cause.position, cause.message, cause.field); field(cause.field, cause.position).focus({ preventScroll: true }); }
    if (positionIds.length === 1 && !cause.position) positionError(positionIds[0], cause.message); else if (positionIds.length > 1) batchError(cause.message);
  }
}
function extractPosition(id) {
  if (session.snapshot?.round?.rigs[id].phase !== 'active') return;
  if (!localMode) {
    positionError(id);
    batchError();
    session.send({ action: 'extract', id, roundId: session.snapshot.round.id.toString() });
    return;
  }
  try {
    session.extract(id);
    selected = id;
    afterChange();
    settleSealed();
    miningAudio.cue('extract');
    announce(`Position ${id} sealed. Settlement pending.`);
  }
  catch (cause) { positionError(id, cause.message, null); }
}
for (const id of ids) {
  field('commit-form', id).addEventListener('submit', (event) => { event.preventDefault(); commitPositions([id]); });
  field('extract', id).addEventListener('click', () => extractPosition(id));
  field('maximum', id).addEventListener('click', () => { try { field('stake', id).value = formatWbtc(session.maximumStake(capFor(id))); positionError(id); batchError(); render(); } catch (cause) { positionError(id, cause.message); } });
  field('stake', id).addEventListener('input', () => { positionError(id); batchError(); render(); });
  field('cap', id).addEventListener('change', () => { positionError(id); batchError(); render(); });
}
$('commit-both').addEventListener('click', () => commitPositions(ids));
for (const button of document.querySelectorAll('[data-rig]')) button.addEventListener('click', () => { const id = button.dataset.rig; if (ids.includes(id)) { selected = id; render(); } });
for (const button of document.querySelectorAll('[data-amount][data-position]')) button.addEventListener('click', () => {
  const id = button.dataset.position;
  if (ids.includes(id) && !button.disabled) { field('stake', id).value = button.dataset.amount; positionError(id); batchError(); render(); }
});
$('reset-practice').addEventListener('click', () => {
  resetError();
  if (!localMode) { if (!mainnetSelected) session.send({ action: 'reset' }); return; }
  try { session.reset(); generation++; cancelTimers(); lastReceiptKey = ''; ids.forEach((id) => positionError(id)); batchError(); afterChange(); announce('Practice reset. No real assets were affected.'); }
  catch (cause) { resetError(cause.message); }
});

$('live-fund-wallet').addEventListener('click', () => window.dispatchEvent(new CustomEvent('satminer:open-wallet')));
$('live-close-session').addEventListener('click', () => { batchError(); session.send?.({ action: 'close' }); });

function renderDrawerRound(round, activeCount) {
  const queued = round?.phase === 'queued';
  const showReturn = queued || activeCount > 0;
  if (!showReturn && document.activeElement === $('drawer-return')) $('drawer-close').focus();
  $('drawer-round').hidden = !showReturn;
  text('drawer-active-note', queued ? 'Round starting soon' : activeCount === 2 ? 'Both positions open' : 'One position open');
}

function closeDrawer() { $('console-drawer').hidden = true; for (const [node, prior] of modalInert) node.inert = prior; modalInert.clear(); drawerTrigger?.focus({ preventScroll: true }); }
function revealReceipt(receiptId) {
  const receipt = [...$('history-body').querySelectorAll('tr[data-receipt]')].find((row) => row.dataset.receipt === receiptId);
  const proofToggle = receipt?.querySelector('button');
  if (proofToggle?.getAttribute('aria-expanded') === 'false') proofToggle.click();
  receipt?.scrollIntoView({ block: 'start' });
  proofToggle?.focus({ preventScroll: true });
}
function openDrawer(panel, trigger = null) {
  if (!drawerPanels.includes(panel)) return;
  if (trigger) drawerTrigger = trigger;
  if ($('console-drawer').hidden) for (const node of document.body.children) { if (node !== $('console-drawer') && node !== $('announcer') && node.tagName !== 'SCRIPT') { modalInert.set(node, node.inert); node.inert = true; } }
  $('console-drawer').hidden = false;
  text('drawer-title', drawerTitles[panel]);
  for (const tab of document.querySelectorAll('[data-panel]')) { const chosen = tab.dataset.panel === panel; tab.setAttribute('aria-selected', String(chosen)); tab.tabIndex = chosen ? 0 : -1; }
  for (const section of document.querySelectorAll('[data-panel-content]')) section.hidden = section.dataset.panelContent !== panel;
  document.querySelector(`[data-panel="${panel}"]`)?.focus({ preventScroll: true });
  if (panel === 'receipts' && trigger?.dataset.receipt) revealReceipt(trigger.dataset.receipt);
  if (panel === 'miners') void activity?.refresh();
}
for (const trigger of document.querySelectorAll('[data-drawer]')) trigger.addEventListener('click', () => openDrawer(trigger.dataset.drawer, trigger));
for (const tab of document.querySelectorAll('[data-panel]')) {
  tab.addEventListener('click', () => openDrawer(tab.dataset.panel));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const panels = [...document.querySelectorAll('[data-panel]:not([hidden])')].map((node) => node.dataset.panel);
    const index = panels.indexOf(tab.dataset.panel);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? panels.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + panels.length) % panels.length;
    openDrawer(panels[next]);
  });
}
$('drawer-close').addEventListener('click', closeDrawer);
$('drawer-return').addEventListener('click', closeDrawer);
document.querySelector('.drawer-shade').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (event) => {
  if (!$('console-drawer').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
    if (event.key === 'Tab') {
      const focusable = [...$('console-drawer').querySelectorAll('button:not([disabled]), a[href], summary, [tabindex="0"]')]
        .filter((node) => node.tabIndex >= 0 && node.getClientRects().length > 0);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    return;
  }
  if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
  if (event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target instanceof Element && event.target.closest('button,a,input,select,textarea,[contenteditable="true"]')) return;
  if (session.snapshot?.round?.rigs[selected].phase === 'active') { event.preventDefault(); extractPosition(selected); }
});

setInterval(() => { if (session.snapshot?.round?.phase === 'queued') render(); }, 200);
$('copy-wbtc-mint')?.addEventListener('click', async () => {
  const button = $('copy-wbtc-mint'); button.disabled = true;
  try { await navigator.clipboard.writeText(WBTC_MINT); text('asset-copy-status', 'Mint address copied.'); }
  catch { text('asset-copy-status', 'Clipboard unavailable. Select the public mint address above to copy it.'); }
  finally { button.disabled = false; }
});
window.addEventListener('pagehide', persist);
if (!activityEnabled) {
  $('stage-miners').hidden = true;
  for (const button of document.querySelectorAll('[data-drawer="miners"], [data-panel="miners"]')) button.hidden = true;
  drawerPanels.splice(drawerPanels.indexOf('miners'), 1);
}
if (localMode) {
  text('mode-status', 'Local practice');
  text('receipts-mode', 'Local practice');
  text('receipts-intro', 'Completed practice positions are saved in this browser.');
  text('treasury-mode', 'Local practice');
  text('treasury-intro', 'This browser has its own simulated practice reserve.');
  text('mechanics-input', 'Practice uses round calculations with randomly generated inputs from this browser.');
  text('settings-mode', 'Local storage');
  text('settings-intro', 'This browser stores your practice balance and receipts. Resetting starts a fresh local session.');
  $('local-reserve').hidden = false;
  const modeLink = $('practice-fallback-link');
  if (browserPracticeDefault) modeLink.hidden = true;
  else {
    modeLink.textContent = 'Open server practice';
    modeLink.href = '/mine';
  }
} else {
  $('ledger-retry').addEventListener('click', () => session.reconnect?.());
}
if (!mainnetSelected) {
  startScene();
  render();
  if (session.snapshot?.recovery) announce(session.snapshot.recovery);
  if (!localMode) session.start();
}

function syncLiveSession() {
  if (!liveMode) return;
  const next = getLiveSession();
  if ((!next && session.status === 'unfunded') || (next && liveSession?.token === next.token && liveSession?.epoch === next.epoch)) return;
  session.stop?.();
  liveSession = next;
  lastReceiptKey = roundActivityKey = milestoneKey = '';
  reportedSettlement = undefined;
  session = next ? new ServerPractice(serverStateChanged, serverActionResult, next)
    : unfundedSession;
  if (next) session.start();
  render();
}

const mainnetCopy = {
  blocked: ['Mainnet deposits are closed', 'Mainnet mining opens after creator fees fund the 0.01 WBTC reserve and we verify deposits, settlement, and withdrawals.'],
  offline: ['Mainnet is unavailable', 'SatMiner couldn’t verify the Mainnet connection. Reload to try again or use wallet recovery if you have funds in the vault.'],
  paused: ['Deposits paused', 'You can check your wallet, withdraw available WBTC, or finish an existing session.'],
};

function setMainnetState(state) {
  document.documentElement.dataset.mainnetState = state;
  const blocked = state === 'blocked' || state === 'offline';
  const heading = mainnetCopy[state]?.[0];
  $('mainnet-unavailable').hidden = !heading;
  $('console-skip').href = blocked ? '#mainnet-unavailable' : '#stake-a';
  text('console-skip', blocked ? 'Skip to Mainnet status' : 'Skip to position controls');
  if (heading) {
    text('mainnet-status-title', heading);
    text('mainnet-status-detail', mainnetCopy[state][1]);
  }
  text('mode-status', ({ blocked: 'Deposits closed', offline: 'Unavailable', paused: 'Deposits paused' })[state] ?? 'WBTC on Solana');
  $('mode-status').title = 'Mainnet WBTC on Solana';
}

if (mainnetSelected) {
  $('mainnet-mode-link').setAttribute('aria-current', 'page');
  $('practice-mode-link').removeAttribute('aria-current');
  $('console-skip').href = '#mainnet-unavailable';
  text('console-skip', 'Skip to Mainnet status');
  document.title = 'SatMiner: Mainnet console';
  window.addEventListener('satminer:live-session', syncLiveSession);
  window.addEventListener('satminer:settlement-complete', () => announce('Session settled. Your WBTC is withdrawable.'));
  void mainnetAvailability().then((state) => {
    setMainnetState(state);
    if (state === 'ready' || state === 'paused') enableMainnetConsole(state);
  });
} else {
  $('practice-mode-link').setAttribute('aria-current', 'page');
}

function enableMainnetConsole(state) {
  liveMode = true;
  document.body.dataset.roundMode = 'live';
  startScene();
  text('balance-label', 'Round balance');
  $('balance-label').parentElement.title = 'WBTC available for rounds';
  text('receipts-mode', 'Live');
  $('receipts-mode').dataset.evidence = 'bitcoin';
  text('receipts-intro', 'The server records completed positions and updates your round balance. Finish the session to settle on Solana.');
  text('treasury-mode', 'Session');
  $('treasury-mode').dataset.evidence = 'bitcoin';
  text('treasury-intro', 'This reserve covers maximum payouts for your session.');
  $('panel-treasury').querySelector('h3').textContent = 'Session reserve';
  $('panel-treasury').querySelector('.detail-note').textContent = 'When you commit, the ledger reserves the maximum possible payout. Finish the session to settle on Solana.';
  const verify = $('panel-verify');
  verify.querySelector('.evidence-badge').textContent = 'Live WBTC';
  verify.querySelector('.evidence-badge').dataset.evidence = 'bitcoin';
  const mechanics = $('mechanics-input');
  mechanics.previousElementSibling.textContent = 'Checking round outcomes';
  mechanics.previousElementSibling.previousElementSibling.textContent = 'Open positions lose their stake if the round collapses. Position receipts show each stake and payout.';
  const verifyHeadings = verify.querySelectorAll('.detail-copy > h4');
  verifyHeadings[2].textContent = 'Session settlement';
  verifyHeadings[2].nextElementSibling.textContent = 'The SatMiner operator controls round timing and submits each session’s final balance to Solana. If a session expires before the operator settles it, you can recover the original allocation. Withdrawals require wallet approval.';
  const settings = $('panel-settings');
  settings.querySelector('h3').textContent = 'Console settings';
  $('settings-mode').hidden = $('reset-practice').hidden = settings.querySelector('.detail-note').hidden = true;
  text('settings-intro', 'Reconnect the same wallet in this tab to resume its live session.');
  text('practice-fallback-link', 'Open practice');
  $('practice-fallback-link').href = '/mine?mode=practice';
  $('practice-disclosure').lastChild.textContent = 'Live WBTC. A collapse loses the stake in open positions.';
  text('release-status', state === 'paused' ? 'New mainnet deposits are paused.' : 'Live WBTC is available on Solana.');
  mechanics.textContent = 'Compare the recorded layer input and payout arithmetic using a position receipt.';
  $('stage-miners').hidden = true;
  for (const button of document.querySelectorAll('[data-drawer="miners"], [data-panel="miners"]')) button.hidden = true;
  const miners = drawerPanels.indexOf('miners');
  if (miners !== -1) drawerPanels.splice(miners, 1);
  syncLiveSession();
  render();
}
