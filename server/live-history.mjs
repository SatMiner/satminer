import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { historyChallengeText } from '../lib/history-auth.mjs';
import { U64_MAX } from '../lib/amounts.mjs';
import { assertPublicKey } from '../lib/wbtc.mjs';

const challengeTtl = 120_000;
const sessionTtl = 15 * 60_000;
const historyLimit = 50;
const maxChallenges = 1024;
const maxSessions = 4096;
const tokenPattern = /^[a-f0-9]{64}$/;
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const idPattern = /^(?:[a-f0-9-]{36}|settlement:[1-9A-HJ-NP-Za-km-z]{32,44}:[1-9][0-9]{0,19})$/;
const kinds = new Set(['deposit', 'withdraw', 'allocate', 'refund', 'settlement']);
const states = new Set(['queued', 'pending', 'finalized', 'failed', 'expired']);
const excludedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });

function timestamp(value) {
  return Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? value : undefined;
}

function project(record, owner) {
  if (record?.owner !== owner || typeof record.id !== 'string' || !idPattern.test(record.id)
      || !kinds.has(record.kind) || !states.has(record.state)) return null;
  const amount = record.credited ?? record.amount;
  return {
    id: record.id,
    kind: record.kind,
    state: record.state,
    ...(typeof record.signature === 'string' && signaturePattern.test(record.signature) ? { signature: record.signature } : {}),
    ...(typeof amount === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(amount) && BigInt(amount) <= U64_MAX ? { amount } : {}),
    createdAt: timestamp(record.createdAt),
    submittedAt: timestamp(record.submittedAt),
    finalizedAt: timestamp(record.finalizedAt),
  };
}

export function createLiveHistory({ list, now = Date.now, isExcluded = () => false } = {}) {
  if (typeof list !== 'function' || typeof now !== 'function' || typeof isExcluded !== 'function') {
    throw new TypeError('Transaction history dependencies are required.');
  }
  const challenges = new Map();
  const sessions = new Map();
  function wallet(value) {
    try { assertPublicKey(value); } catch { throw fail(400, 'A valid Solana wallet is required.'); }
    if (hash(value) === excludedDigest || isExcluded(value)) throw fail(400, 'This wallet is unavailable.');
    return value;
  }
  function prune(records, time) {
    for (const [key, record] of records) if (record.expiresAt <= time) records.delete(key);
  }
  return {
    challenge(body = {}) {
      const owner = wallet(body?.owner);
      const issuedAt = now();
      prune(challenges, issuedAt);
      if (challenges.size >= maxChallenges || [...challenges.values()].filter((item) => item.owner === owner).length >= 4) {
        throw fail(429, 'Wait a moment before requesting another wallet signature.');
      }
      const id = randomBytes(32).toString('hex');
      const expiresAt = issuedAt + challengeTtl;
      const message = historyChallengeText({ owner, id, issuedAt, expiresAt });
      challenges.set(id, { owner, expiresAt, message });
      return { id, issuedAt, expiresAt, message };
    },
    authenticate(body = {}) {
      const owner = wallet(body?.owner);
      const { id, signature } = body;
      if (typeof id !== 'string' || !tokenPattern.test(id) || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
        throw fail(400, 'A valid wallet challenge and signature are required.');
      }
      const time = now();
      prune(challenges, time);
      const challenge = challenges.get(id);
      if (challenge?.owner !== owner) throw fail(401, 'This wallet challenge expired. Try again.');
      let valid = false;
      try {
        const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.concat([spkiPrefix, new PublicKey(owner).toBuffer()]) });
        const bytes = Buffer.from(signature, 'base64');
        valid = bytes.toString('base64') === signature && verify(null, Buffer.from(challenge.message), key, bytes);
      } catch { /* All verification failures use the same response. */ }
      if (!valid) throw fail(401, 'Couldn’t verify your wallet signature. Try again.');
      challenges.delete(id);
      prune(sessions, time);
      if (sessions.size >= maxSessions || [...sessions.values()].filter((item) => item.owner === owner).length >= 16) {
        throw fail(429, 'Too many history sessions. Try again shortly.');
      }
      const token = randomBytes(32).toString('hex');
      const expiresAt = time + sessionTtl;
      sessions.set(hash(token), { owner, expiresAt });
      return { token, expiresAt };
    },
    async list(token) {
      const time = now();
      prune(sessions, time);
      const active = typeof token === 'string' && tokenPattern.test(token) ? sessions.get(hash(token)) : null;
      if (!active) throw fail(401, 'Approve access to this wallet’s history.');
      const owner = wallet(active.owner);
      const rows = await list(owner);
      if (active.expiresAt <= now()) throw fail(401, 'History access expired. Approve access to continue.');
      const timeFor = (entry) => entry.submittedAt ?? entry.createdAt ?? entry.finalizedAt ?? 0;
      const entries = rows.map((record) => project(record, owner)).filter(Boolean)
        .sort((a, b) => timeFor(b) - timeFor(a) || b.id.localeCompare(a.id));
      return { entries: entries.slice(0, historyLimit), hasMore: entries.length > historyLimit };
    },
  };
}
