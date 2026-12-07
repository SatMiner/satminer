import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { assertPublicKey } from '../lib/wbtc.mjs';
import { createLiveHandler } from './live-transport.mjs';
import { createLiveMoney } from './live-money.mjs';
import { createLiveVault } from './live-vault.mjs';
import { createFundingRouteBuilder } from './funding-route.mjs';
import { createLiveAlerts } from './live-alerts.mjs';
import { createDeploymentVerifier } from './vault-deployment.mjs';

export { createDeploymentVerifier } from './vault-deployment.mjs';
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const hex = /^[a-f0-9]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function key(value) {
  assertPublicKey(value);
  if (hash(value) === protectedDigest) throw new Error('Unsupported authority.');
  return new PublicKey(value);
}

function exclusions(env) {
  const file = env.SATMINER_EXCLUSIONS_FILE;
  if (!file || !isAbsolute(file)) throw new Error('The wallet exclusion file is required.');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data.wallets)) throw new Error('Invalid wallet exclusions.');
  const addresses = new Set(data.wallets.map((record) => assertPublicKey(record.address)));
  return (address) => addresses.has(address);
}

export function openJournal(file) {
  // SQLite retains an exclusive lock for this connection. If a second worker
  // starts with the same file, it must fail before reading any ledger state.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS journals (name TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS transfer_history (id TEXT PRIMARY KEY, owner TEXT NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS transfer_history_owner_observed ON transfer_history (owner, observed_at DESC, id DESC);
      COMMIT;`);
    const read = db.prepare('SELECT payload FROM journals WHERE name = ?');
    const persist = db.prepare(`INSERT INTO journals (name, payload) VALUES (?, ?)
      ON CONFLICT(name) DO UPDATE SET payload = excluded.payload`);
    const archive = db.prepare(`INSERT INTO transfer_history (id, owner, observed_at, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`);
    const history = db.prepare('SELECT payload FROM transfer_history WHERE owner = ? ORDER BY observed_at DESC, id DESC LIMIT 51');
    function saveTransfers(value, entries = []) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of entries) {
          const { id, owner, kind, state, signature, amount, createdAt, submittedAt, finalizedAt } = entry;
          archive.run(id, owner, submittedAt ?? createdAt ?? finalizedAt ?? 0,
            JSON.stringify({ id, owner, kind, state, signature, amount, createdAt, submittedAt, finalizedAt }));
        }
        persist.run('transfers', value);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { error.commitUnknown = true; }
        throw error;
      }
    }
    return {
      store: (name) => ({ load: () => read.get(name)?.payload,
        ...(name === 'transfers' ? { persist: saveTransfers, history: (owner) => history.all(owner).map((row) => JSON.parse(row.payload)) }
          : { persist: (value) => persist.run(name, value) }) }),
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}

export async function startLiveOrigin(env = process.env) {
  if (env.SATMINER_ENABLE_LIVE !== 'true') throw new Error('Live origin has not been enabled.');
  const { SATMINER_LIVE_DB: file, SATMINER_LIVE_RPC: rpc, SATMINER_SETTLEMENT_KEY_FILE: signerFile } = env;
  if (!file || !isAbsolute(file) || !signerFile || !isAbsolute(signerFile)) {
    throw new Error('Live origin requires persistent journal and signer paths.');
  }
  const rpcUrl = new URL(rpc);
  if (rpcUrl.protocol !== 'https:' || rpcUrl.username || rpcUrl.password) throw new Error('Invalid Solana RPC URL.');
  const port = Number(env.PORT ?? 4175);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid live origin port.');
  if (!hex.test(env.SATMINER_LIVE_PROXY_KEY ?? '')) throw new Error('A dedicated live proxy key is required.');
  if (!env.SATMINER_JUPITER_API_KEY) throw new Error('A Jupiter API key is required for the live origin.');
  const isExcluded = exclusions(env);
  const settlement = key(env.SATMINER_SETTLEMENT_AUTHORITY).toBase58();
  if (isExcluded(settlement) || isExcluded(env.SATMINER_VAULT_ADMIN) || isExcluded(env.SATMINER_UPGRADE_AUTHORITY)) {
    throw new Error('Unsupported authority.');
  }
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(signerFile, 'utf8'))));
  if (signer.publicKey.toBase58() !== settlement) throw new Error('Live settlement signer is misconfigured.');
  const connection = new Connection(rpcUrl.href, { commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(6_000) }) });
  const program = key(env.SATMINER_VAULT_PROGRAM).toBase58();
  const vault = createLiveVault({ connection, program, operator: key(env.SATMINER_VAULT_ADMIN).toBase58(), settlementAuthority: settlement,
    buildFundingRoute: createFundingRouteBuilder({ apiKey: env.SATMINER_JUPITER_API_KEY }) });
  const verifyDeployment = createDeploymentVerifier({ connection, program, upgradeAuthority: env.SATMINER_UPGRADE_AUTHORITY,
    artifactSha256: env.SATMINER_VAULT_SHA256, artifactBytes: Number(env.SATMINER_VAULT_BYTES) });
  const journal = openJournal(file);
  const money = createLiveMoney({ vault, transfersStore: journal.store('transfers'), roundsStore: journal.store('rounds'), verifyDeployment, isExcluded,
    report: createLiveAlerts(),
    signSettlement(unsigned) {
      const transaction = VersionedTransaction.deserialize(Buffer.from(unsigned, 'base64'));
      transaction.sign([signer]);
      return Buffer.from(transaction.serialize()).toString('base64');
    },
  });
  let server;
  try {
    await money.ready();
    await money.health();
    const handler = createLiveHandler({ money, key: env.SATMINER_LIVE_PROXY_KEY, program });
    server = createServer({ maxHeaderSize: 4_096, requestTimeout: 9_000, headersTimeout: 7_000 },
      handler);
    await new Promise((done, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', done);
    });
  } catch (error) { journal.close(); throw error; }
  const worker = setInterval(() => { void money.tick().catch(() => {}); }, 1_000);
  server.once('close', () => {
    clearInterval(worker);
    void money.tick().catch(() => {}).finally(journal.close);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startLiveOrigin();
  console.log(`SatMiner live origin listening on 127.0.0.1:${server.address().port}`);
  const stop = () => { server.close(); server.closeIdleConnections(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
