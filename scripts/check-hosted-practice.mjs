import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const ledgerPath = '/api/practice/ledger';
const stake = 100n;
const timing = { commit: [], extract: [], originCommit: [], originExtract: [] };

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function receipt(snapshot, id, kind, returned) {
  const matches = snapshot.history.filter((row) => row.roundId === id && row.rigId === 'A');
  check(matches.length === 1, 'Expected exactly one receipt for the tested position.');
  const [entry] = matches;
  check(entry?.kind === kind && entry.stake === String(stake) && entry.paid === String(returned), 'Settlement receipt disagrees with the round.');
  return entry.receiptId;
}

function state(reply, status, label) {
  check(reply.status === status, `${label} returned HTTP ${reply.status}.`);
  if (status !== 200) return;
  const snapshot = reply.body?.snapshot;
  check(snapshot?.practice === true && Number.isSafeInteger(reply.body.serverTime), `${label} returned an invalid practice snapshot.`);
  check(/^\d+$/.test(snapshot.balance) && Array.isArray(snapshot.history), `${label} returned an invalid practice balance or history.`);
  snapshot.serverTime = reply.body.serverTime;
  return snapshot;
}

function summarize(samples) {
  if (!samples.length) return { n: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { n: samples.length, p50: percentile(0.50), p95: percentile(0.95), max: percentile(1) };
}

function measure(type, reply) {
  timing[type].push(reply.ms);
  const originMs = /(?:^|,\s*)practice-origin;dur=([0-9.]+)/.exec(reply.headers.get('server-timing') ?? '');
  if (originMs) timing[type === 'commit' ? 'originCommit' : 'originExtract'].push(Number(originMs[1]));
}

async function run() {
  const args = process.argv.slice(2);
  const rounds = args.length === 0 ? 0 : Number(args[1]);
  check(args.length === 0 || (args.length === 2 && args[0] === '--rounds' && /^(?:[1-9]|1[0-9]|20)$/.test(args[1])),
    'Usage: node scripts/check-hosted-practice.mjs [--rounds 1–20]');
  const site = new URL(process.env.SATMINER_PUBLIC_URL ?? 'https://satminer.io');
  check(site.protocol === 'https:' && site.href === `${site.origin}/`, 'SATMINER_PUBLIC_URL must be a bare HTTPS origin.');
  let cookie;

  async function send(path, input, origin = site.origin) {
    const started = performance.now();
    try {
      const headers = { Origin: origin, Accept: 'application/json' };
      if (cookie) headers.Cookie = cookie;
      if (input !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(new URL(path, site), {
        headers, method: input === undefined ? 'GET' : 'POST', body: input === undefined ? undefined : JSON.stringify(input),
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5500),
      });
      const body = await response.json().catch(() => null);
      return { status: response.status, headers: response.headers, body, ms: performance.now() - started };
    } catch { throw new Error(`Could not complete HTTPS request to ${path}.`); }
  }

  const health = await send('/health');
  check(health.status === 200 && health.body?.product === 'SatMiner' && health.body.practiceMode === 'server' && health.body.liveEnabled === false,
    'Hosted health does not report server practice with live assets disabled.');
  const anonymous = await send(ledgerPath);
  state(anonymous, 401, 'Cookie-free ledger read');
  check(/\bno-store\b/.test(anonymous.headers.get('cache-control') ?? '') && !anonymous.headers.has('set-cookie'),
    'Cookie-free ledger read must be uncacheable and leave the session untouched.');
  // This invalid session body cannot open an account if the origin guard regresses.
  state(await send(`${ledgerPath}/session`, { smokeCheck: true }, 'https://example.invalid'), 403, 'Cross-origin session request');
  console.log('Checks passed: server practice health, cookie-free read rejected, cross-origin session rejected.');
  if (!rounds) return;

  const opened = await send(`${ledgerPath}/session`, {});
  let snapshot = state(opened, 200, 'Open practice session');
  check(/\bno-store\b/.test(opened.headers.get('cache-control') ?? ''), 'Practice response must not be cached.');
  const cookies = opened.headers.getSetCookie();
  const attributes = new Set((cookies[0] ?? '').split(';').slice(1).map((value) => value.trim().toLowerCase()));
  check(cookies.length === 1 && /^satminer_practice=[a-f0-9]{64}(?:;|$)/.test(cookies[0]) &&
    ['secure', 'httponly', 'samesite=strict', `path=${ledgerPath}`].every((value) => attributes.has(value)) &&
    ![...attributes].some((value) => value.startsWith('domain=')), 'Invalid hosted practice cookie scope.');
  cookie = cookies[0].split(';')[0];
  let firstLayerCollapses = 0, laterCollapses = 0;
  let verifiedExtractReplay = false;
  const action = (kind, details) => {
    const expiresAt = Date.now() + 3500;
    return { action: kind, ...details, expiresAt, requestId: `${expiresAt}.${randomUUID()}` };
  };

  for (let i = 0; i < rounds; i++) {
    const before = BigInt(snapshot.balance);
    const roundId = snapshot.nextRound;
    const commit = action('commit', { roundId, positions: [{ id: 'A', stake: String(stake), requestedCapFp: '2000000' }] });
    const reserved = await send(`${ledgerPath}/actions`, commit);
    snapshot = state(reserved, 200, 'Commit');
    check(snapshot.round?.id === roundId && snapshot.round.phase === 'queued' && BigInt(snapshot.balance) === before - stake,
      'Commit did not queue the round and debit one stake.');
    measure('commit', reserved);
    if (i === 0) {
      const replay = state(await send(`${ledgerPath}/actions`, commit), 200, 'Replay commit');
      check(replay.balance === snapshot.balance && replay.round.id === roundId, 'Commit replay changed the balance or round.');
    }

    await delay(Math.min(3000, Math.max(0, snapshot.queueDeadline - snapshot.serverTime)) + 20);
    for (let poll = 0; poll < 12; poll++) {
      snapshot = state(await send(ledgerPath), 200, 'Read round');
      if (snapshot.round.phase !== 'queued') break;
      await delay(40);
    }
    if (snapshot.round.phase === 'active') {
      const extract = action('extract', { roundId, id: 'A' });
      const settled = await send(`${ledgerPath}/actions`, extract);
      if (settled.status === 409) snapshot = state(await send(ledgerPath), 200, 'Read after late extract');
      else {
        snapshot = state(settled, 200, 'Extract');
        check(/^\d+$/.test(snapshot.round?.rigs?.A?.amountDue), 'Extraction returned an invalid payout amount.');
        const paid = BigInt(snapshot.round.rigs.A.amountDue);
        check(snapshot.round.id === roundId && snapshot.round.rigs.A.phase === 'paid' && paid >= stake &&
          BigInt(snapshot.balance) === before - stake + paid, 'Extraction did not settle and credit the recorded return.');
        const id = receipt(snapshot, roundId, 'extracted', paid);
        measure('extract', settled);
        if (!verifiedExtractReplay) {
          const replay = state(await send(`${ledgerPath}/actions`, extract), 200, 'Replay extract');
          check(replay.balance === snapshot.balance && receipt(replay, roundId, 'extracted', paid) === id, 'Extract replay changed the balance or receipt.');
          verifiedExtractReplay = true;
        }
        continue;
      }
    }
    check(snapshot.round.rigs.A.phase === 'collapsed' && BigInt(snapshot.balance) === before - stake, 'Unexpected round outcome before extraction.');
    receipt(snapshot, roundId, 'collapsed', 0n);
    if (snapshot.round.rigs.A.extractionIndex === 0) firstLayerCollapses++;
    else laterCollapses++;
  }

  const resumed = await send(`${ledgerPath}/session`, {});
  const latest = state(resumed, 200, 'Resume practice');
  check(latest.balance === snapshot.balance && JSON.stringify(latest.history) === JSON.stringify(snapshot.history) &&
    !resumed.headers.has('set-cookie'), 'Session resume changed the balance, receipt history or cookie.');
  console.log(JSON.stringify({ rounds, firstLayerCollapses, laterCollapses,
    fullResponseMs: { commit: summarize(timing.commit), extract: summarize(timing.extract) },
    gatewayToOriginMs: { commit: summarize(timing.originCommit), extract: summarize(timing.originExtract) },
  }, null, 2));
}

await run().catch((error) => {
  console.error(`Hosted practice check failed: ${error.message}`);
  process.exitCode = 1;
});
