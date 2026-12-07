import { assertPublicKey, MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_DECIMALS, WBTC_MINT } from '../../lib/wbtc.mjs';

export function readConsoleMode(search) {
  return new URLSearchParams(search).get('mode') === 'mainnet' ? 'mainnet' : 'practice';
}

export const consoleMode = readConsoleMode(globalThis.location?.search);

export function mainnetState(health, release) {
  if (release?.status === 'blocked') return 'blocked';
  if (release?.status !== 'live' || release.network !== 'mainnet-beta'
      || release.asset?.mint !== WBTC_MINT || release.asset?.tokenProgram !== SPL_TOKEN_PROGRAM_ID
      || release.asset?.decimals !== WBTC_DECIMALS || release.verification?.verified !== true
      || release.verification.genesisHash !== MAINNET_GENESIS_HASH
      || release.features?.betting !== true || release.features?.settlement !== true
      || release.features?.conversion !== true || health?.liveEnabled !== true) return 'offline';
  try { assertPublicKey(release.programs?.vault); } catch { return 'offline'; }
  return health.acceptingDeposits === true ? 'ready' : 'paused';
}
