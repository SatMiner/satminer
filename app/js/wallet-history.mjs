import { historyChallengeText } from '/lib/history-auth.mjs';
import { formatWbtc } from '/lib/amounts.mjs';
import { liveRequest, liveUnits } from './live-client.mjs';

const tokenPattern = /^[a-f0-9]{64}$/;
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const descriptions = new Map(Object.entries({ deposit: 'Deposit', withdraw: 'Withdrawal', allocate: 'Round allocation', refund: 'Allocation refund', settlement: 'Round settlement' }));
const labels = new Map(Object.entries({ queued: 'Queued', pending: 'Confirming', finalized: 'Finalized', failed: 'Failed', expired: 'Expired' }));
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function rowFor(entry) {
  const description = descriptions.get(entry?.kind);
  const state = labels.get(entry?.state);
  if (!description || !state) return null;
  const row = document.createElement('li');
  const descriptionGroup = document.createElement('div');
  const label = document.createElement('strong');
  label.textContent = description;
  descriptionGroup.append(label);
  const timeFor = entry.submittedAt ?? entry.createdAt ?? entry.finalizedAt;
  if (Number.isSafeInteger(timeFor) && timeFor > 0 && timeFor < 8.64e15) {
    const timestamp = new Date(timeFor);
    const time = document.createElement('time');
    time.dateTime = timestamp.toISOString();
    time.textContent = formatTime.format(timestamp);
    descriptionGroup.append(time);
  }
  const details = document.createElement('div');
  details.className = 'wallet-history-values';
  if (entry.amount !== undefined) {
    const amount = document.createElement('strong');
    amount.textContent = `${formatWbtc(liveUnits(entry.amount))} WBTC`;
    details.append(amount);
  }
  const status = document.createElement('span');
  status.dataset.state = entry.state;
  status.textContent = state;
  details.append(status);
  row.append(descriptionGroup, details);
  if (typeof entry.signature === 'string' && signaturePattern.test(entry.signature)) {
    const link = document.createElement('a');
    link.href = `https://explorer.solana.com/tx/${entry.signature}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'View transaction';
    link.setAttribute('aria-label', `View ${description.toLowerCase()} transaction on Solana Explorer`);
    row.append(link);
  }
  return row;
}

export function createWalletHistory({ section, access, rows, status, refresh, scope }) {
  let account;
  let feature;
  let session;
  let request;
  let expiry;
  let visible = false;

  function showMessage(message) { status.textContent = message; status.hidden = !message; }

  function render() {
    const authorized = session?.expiresAt > Date.now();
    section.hidden = !visible || !account;
    access.hidden = Boolean(authorized) || typeof feature?.signMessage !== 'function';
    access.disabled = Boolean(request);
    refresh.hidden = !authorized;
    refresh.disabled = Boolean(request);
    section.setAttribute('aria-busy', String(Boolean(request)));
  }

  function setAccount(next, signer) {
    if (account === next && feature === signer) return;
    request?.abort();
    request = undefined;
    clearTimeout(expiry);
    account = next;
    feature = signer;
    session = undefined;
    rows.replaceChildren();
    scope.hidden = true;
    showMessage(typeof feature?.signMessage === 'function' ? 'Approve a message in your wallet to see activity.' : 'This wallet cannot approve messages. Connect a compatible wallet to view activity.');
    render();
  }

  function expireSession() {
    session = undefined;
    rows.replaceChildren();
    scope.hidden = true;
    showMessage('Activity access expired. Approve access to continue.');
    render();
  }

  async function load(authorize) {
    if (!visible || !account || request) return;
    const walletAccount = account;
    const walletFeature = feature;
    const owner = walletAccount.address;
    const controller = new AbortController();
    request = controller;
    render();
    try {
      if (authorize && !session) {
        showMessage('Approve the activity request in your wallet.');
        const challenge = await liveRequest('history-challenge', { body: { owner }, signal: controller.signal });
        const now = Date.now();
        if (typeof challenge.id !== 'string' || !tokenPattern.test(challenge.id)
            || !Number.isSafeInteger(challenge.issuedAt) || Math.abs(now - challenge.issuedAt) > 120_000
            || challenge.expiresAt !== challenge.issuedAt + 120_000 || challenge.expiresAt <= now
            || challenge.message !== historyChallengeText({ ...challenge, owner })) throw new Error('Invalid history challenge');
        if (controller.signal.aborted || !visible) return;
        const message = new TextEncoder().encode(challenge.message);
        const [signed] = await walletFeature.signMessage({ account: walletAccount, message: message.slice() });
        if (controller.signal.aborted || !visible || Date.now() >= challenge.expiresAt) {
          if (!controller.signal.aborted && visible) showMessage('The request expired. Approve access again.');
          return;
        }
        if (!(signed?.signature instanceof Uint8Array) || signed.signature.byteLength !== 64
            || !(signed.signedMessage instanceof Uint8Array) || signed.signedMessage.length !== message.length
            || !message.every((byte, index) => byte === signed.signedMessage[index])
            || (signed.signatureType != null && signed.signatureType !== 'ed25519')) throw new Error('Invalid signed message');
        const authenticated = await liveRequest('history-auth', { body: { id: challenge.id, owner,
          signature: btoa(String.fromCharCode(...signed.signature)) }, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (typeof authenticated.token !== 'string' || !tokenPattern.test(authenticated.token)
            || !Number.isSafeInteger(authenticated.expiresAt) || authenticated.expiresAt <= Date.now()
            || authenticated.expiresAt > Date.now() + 17 * 60_000) throw new Error('Invalid history authorization');
        session = authenticated;
        clearTimeout(expiry);
        expiry = setTimeout(expireSession, session.expiresAt - Date.now());
      }
      if (!session) return;
      showMessage('Loading activity…');
      const result = await liveRequest('history', { token: session.token, signal: controller.signal });
      if (controller.signal.aborted || !session) return;
      if (!Array.isArray(result.entries) || result.entries.length > 50) throw new Error('Invalid history entries');
      const entries = result.entries.map(rowFor).filter(Boolean);
      rows.replaceChildren(...entries);
      scope.hidden = result.hasMore !== true;
      showMessage(entries.length ? '' : 'No SatMiner transfers yet.');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.status === 401 && session) expireSession();
      else if (error?.code === 4001 || /reject|denied|cancel/i.test(error.message)) showMessage('Approval cancelled.');
      else showMessage('Couldn’t load activity. Try again.');
    } finally {
      if (request === controller) {
        request = undefined;
        render();
      }
    }
  }

  access.addEventListener('click', () => void load(true));
  refresh.addEventListener('click', () => void load(false));
  return {
    setAccount,
    show(active) {
      const opening = active && !visible;
      visible = active;
      if (!active && request) {
        request.abort();
        request = undefined;
        showMessage(session ? '' : 'Approve a message in your wallet to see activity.');
      }
      render();
      if (opening && session) void load(false);
    },
  };
}
