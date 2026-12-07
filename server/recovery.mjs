import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Connection, PublicKey } from '@solana/web3.js';
import { U64_MAX } from '../lib/amounts.mjs';
import { assertPublicKey, assertWbtcMint, WBTC_MINT } from '../lib/wbtc.mjs';
import { createLiveVault } from './live-vault.mjs';
import { createDeploymentVerifier } from './vault-deployment.mjs';

const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const hex = /^[a-f0-9]{64}$/;
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const planPattern = /^[A-Za-z0-9_-]{1,3800}\.[a-f0-9]{64}$/;
const maximumBody = 7_000;
const draftLifetime = 45_000;
const receiptLifetime = 2 * 86_400_000;
const operations = new Map([
  ['availability', 'GET'], ['status', 'POST'], ['prepare', 'POST'], ['submit', 'POST'], ['receipt', 'POST'],
]);
const publicErrors = new Set([400, 403, 409, 410, 413, 415, 429]);
const mint = new PublicKey(WBTC_MINT);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function fault(status, message) { return Object.assign(new Error(message), { status }); }

function blockedAddresses(value) {
  const values = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(values) || values.length > 20_000 || !values.includes(protectedDigest)
    || values.some((item) => typeof item !== 'string' || !hex.test(item))) throw new Error('Recovery exclusions are unavailable.');
  return new Set(values);
}

function validatePin(release, blocked) {
  const pin = release?.recovery;
  if (release?.network !== 'mainnet-beta' || pin?.enabled !== true) throw new Error('Recovery is not configured.');
  assertWbtcMint({ address: release.asset?.mint, decimals: release.asset?.decimals,
    owner: release.asset?.tokenProgram, initialized: true });
  const addresses = [pin.program, pin.admin, pin.upgradeAuthority, pin.settlementAuthority];
  if (addresses.some((address) => blocked.has(sha256(assertPublicKey(address))))
    || (release.programs?.vault && release.programs.vault !== pin.program)
    || !hex.test(pin.programSha256 ?? '') || !Number.isSafeInteger(pin.programBytes)
    || pin.programBytes < 1 || pin.programBytes > 1_048_576) throw new Error('Invalid recovery pins.');
  return Object.freeze({
    program: pin.program, admin: pin.admin, upgradeAuthority: pin.upgradeAuthority, settlementAuthority: pin.settlementAuthority,
    programSha256: pin.programSha256, programBytes: pin.programBytes,
  });
}

function connect(url) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || target.hash) throw new Error('Invalid recovery RPC.');
  return new Connection(target.href, {
    commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(3_500) }),
  });
}

function validAmount(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > U64_MAX) {
    throw fault(400, 'Enter a positive WBTC amount.');
  }
  return value;
}

/** Stateless owner exits. The independent RPC receives only signed wallet transactions. */
export function createRecoveryService({
  release, env = process.env, connection, now = Date.now, exclusionHashes = env.SATMINER_RECOVERY_EXCLUSION_HASHES,
} = {}) {
  const blocked = blockedAddresses(exclusionHashes);
  const pin = validatePin(release, blocked);
  const secret = env.SATMINER_RECOVERY_PLAN_KEY;
  if (!hex.test(secret ?? '') || /^0+$/.test(secret)) throw new Error('A scoped recovery plan key is required.');
  connection ??= connect(env.SATMINER_RECOVERY_RPC_URL);
  const verifyDeployment = createDeploymentVerifier({
    connection, program: pin.program, upgradeAuthority: pin.upgradeAuthority,
    artifactSha256: pin.programSha256, artifactBytes: pin.programBytes,
  });
  const vault = createLiveVault({
    connection, program: pin.program, operator: pin.admin, settlementAuthority: pin.settlementAuthority,
    buildFundingRoute: async () => { throw new Error('Funding is unavailable in recovery.'); },
  });
  const mac = (body) => createHmac('sha256', Buffer.from(secret, 'hex')).update('SatMiner owner recovery v1\u0000').update(body).digest();
  let checking;

  async function verify() {
    checking ??= verifyDeployment().finally(() => { checking = undefined; });
    await checking;
  }

  function ownerKey(value) {
    try {
      assertPublicKey(value);
      if (blocked.has(sha256(value)) || !PublicKey.isOnCurve(new PublicKey(value).toBytes())) throw new Error();
      return value;
    } catch {
      throw fault(400, 'This wallet address is unavailable for recovery.');
    }
  }

  function tokenFor(payload) {
    const bytes = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return bytes + '.' + mac(bytes).toString('hex');
  }

  function checkedPlan(token) {
    if (typeof token !== 'string' || !planPattern.test(token)) throw fault(400, 'Invalid recovery request.');
    const [body, digest] = token.split('.');
    if (!timingSafeEqual(mac(body), Buffer.from(digest, 'hex'))) throw fault(400, 'Invalid recovery request.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    ownerKey(payload.owner);
    if (payload.program !== pin.program || payload.plan?.owner !== payload.owner
      || payload.plan.feePayer !== payload.owner || !['withdrawal', 'refund'].includes(payload.plan.kind)
      || !Number.isSafeInteger(payload.preparedAt) || payload.preparedAt > now()) {
      throw fault(400, 'Invalid recovery request.');
    }
    if (now() - payload.preparedAt >= receiptLifetime) {
      throw fault(410, 'This recovery receipt has expired. Check its signature in the explorer.');
    }
    return payload;
  }

  return Object.freeze({
    async availability() {
      await verify();
      await vault.readConfig();
      return { available: true, program: pin.program, network: 'mainnet-beta', mint: WBTC_MINT };
    },
    async status(input) {
      const owner = ownerKey(input.owner);
      await verify();
      const state = await vault.readUser(owner);
      const slot = state?.slot ?? await vault.getSlot();
      const withdrawable = state?.free ?? '0';
      const staked = state?.stake ?? '0';
      const expiry = state?.expiry ?? '0';
      return { owner, slot, withdrawable, staked, expiry, refundable: BigInt(staked) > 0n && BigInt(slot) > BigInt(expiry) };
    },
    async prepare(input) {
      const owner = ownerKey(input.owner);
      const { kind } = input;
      if (kind !== 'withdraw' && kind !== 'refund') throw fault(400, 'Unsupported recovery action.');
      const amount = kind === 'withdraw' ? validAmount(input.amount) : undefined;
      await verify();
      let built;
      if (kind === 'withdraw') {
        built = await vault.buildWithdrawal({ owner, amount });
      } else {
        const state = await vault.readUser(owner);
        if (!state || state.stake === '0' || BigInt(state.slot) <= BigInt(state.expiry)) {
          throw fault(409, 'No expired session is ready to refund.');
        }
        built = await vault.buildRefund({ owner, epoch: state.epoch });
      }
      const preparedAt = now();
      return {
        owner, kind, amount: built.plan.amount, transaction: built.transaction,
        destination: kind === 'withdraw' ? getAssociatedTokenAddressSync(mint, new PublicKey(owner)).toBase58() : null,
        feeLamports: built.feeLamports, rentLamports: built.rentLamports, expiresAt: preparedAt + draftLifetime,
        planToken: tokenFor({ owner, program: pin.program, plan: built.plan, preparedAt }),
      };
    },
    async submit(input) {
      // The signed blockhash sets the on-chain expiry. Permit an exact-byte
      // retry after the prepare countdown so a lost response is recoverable.
      const { plan } = checkedPlan(input.planToken);
      const { signature } = vault.inspectSigned({ transaction: input.transaction, plan });
      await verify();
      const existing = await vault.verifyTransaction({ signature, plan });
      if (existing.status !== 'pending') return { signature, status: existing.status, amount: existing.amount };
      try {
        await vault.sendSigned(input.transaction);
      } catch {
        // RPC may have accepted it before disconnecting. Preserve the original
        // signature and leave the definitive outcome to finalized receipt reads.
      }
      return { signature, status: 'pending' };
    },
    async receipt(input) {
      const { plan } = checkedPlan(input.planToken);
      const { signature } = input;
      if (typeof signature !== 'string' || !signaturePattern.test(signature)) throw fault(400, 'Invalid transaction signature.');
      await verify();
      const result = await vault.verifyTransaction({ signature, plan });
      return { signature, status: result.status, amount: result.amount };
    },
  });
}

async function readInput(request) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
    throw fault(415, 'Expected JSON.');
  }
  if (Number(request.headers['content-length']) > maximumBody) throw fault(413, 'Recovery request is too large.');
  let bytes;
  if (request.body !== undefined) {
    if (Buffer.isBuffer(request.body)) bytes = request.body;
    else bytes = Buffer.from(typeof request.body === 'string' ? request.body : JSON.stringify(request.body));
  } else {
    let length = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maximumBody) throw fault(413, 'Recovery request is too large.');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, length);
  }
  if (bytes.length > maximumBody) throw fault(413, 'Recovery request is too large.');
  try {
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
    return payload;
  } catch {
    throw fault(400, 'Invalid recovery request.');
  }
}

export async function serveRecovery(request, response, operation, service, { publicOrigin } = {}) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  function end(status, body) {
    request.resume();
    if (response.destroyed || response.writableEnded) return;
    response.statusCode = status;
    response.end(JSON.stringify(body));
  }
  const method = operations.get(operation);
  if (!method) return end(404, { message: 'Unknown recovery operation.' });
  if (request.method !== method) {
    response.setHeader('Allow', method);
    return end(405, { message: 'Method not allowed.' });
  }
  const site = request.headers['sec-fetch-site'];
  if (method === 'POST' && (!publicOrigin || request.headers.origin !== publicOrigin || (site && site !== 'same-origin'))) {
    return end(403, { message: 'Open SatMiner recovery to continue.' });
  }
  if (!service) return end(503, { available: false, message: 'Wallet recovery is unavailable.' });
  try {
    const body = method === 'POST' ? await readInput(request) : undefined;
    return end(200, await service[operation](body));
  } catch (error) {
    const status = publicErrors.has(error?.status) ? error.status : 503;
    return end(status, { available: false, message: status === 503 ? 'Wallet recovery is temporarily unavailable.' : error.message });
  }
}
