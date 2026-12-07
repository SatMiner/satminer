import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { assertPublicKey, MAINNET_GENESIS_HASH } from '../lib/wbtc.mjs';

const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const protectedDigest = 'bec25d2f90a17d738d4a684493e16e1fded81c07830226e8432176601ee45f85';
const hex = /^[a-f0-9]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function deploymentKey(value) {
  assertPublicKey(value);
  if (hash(value) === protectedDigest) throw new Error('Unsupported authority.');
  return new PublicKey(value);
}

export function createDeploymentVerifier({ connection, program, upgradeAuthority, artifactSha256, artifactBytes }) {
  program = deploymentKey(program);
  upgradeAuthority = deploymentKey(upgradeAuthority);
  if (!hex.test(artifactSha256) || !Number.isSafeInteger(artifactBytes) || artifactBytes < 1 || artifactBytes > 1_048_576) {
    throw new Error('A pinned production build is required.');
  }
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  return async () => {
    if (await connection.getGenesisHash() !== MAINNET_GENESIS_HASH) throw new Error('Wrong Solana network.');
    const [executable, state] = await connection.getMultipleAccountsInfo([program, programData], 'finalized');
    if (!executable?.executable || !executable.owner.equals(loader) || executable.data.length !== 36
        || executable.data.readUInt32LE(0) !== 2 || !new PublicKey(executable.data.subarray(4)).equals(programData)
        || !state?.owner.equals(loader) || state.executable || state.data.length < artifactBytes + 45
        || state.data.readUInt32LE(0) !== 3 || state.data[12] !== 1
        || !new PublicKey(state.data.subarray(13, 45)).equals(upgradeAuthority)
        || hash(state.data.subarray(45, artifactBytes + 45)) !== artifactSha256
        || state.data.subarray(artifactBytes + 45).some(Boolean)) throw new Error('Unverified SatMiner vault.');
  };
}
