import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mainnetState, readConsoleMode } from '../app/js/console-mode.mjs';
import { MAINNET_GENESIS_HASH, SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '../lib/wbtc.mjs';

function release() {
  return {
    status: 'live',
    network: 'mainnet-beta',
    asset: { mint: WBTC_MINT, tokenProgram: SPL_TOKEN_PROGRAM_ID, decimals: 8 },
    verification: { verified: true, genesisHash: MAINNET_GENESIS_HASH },
    features: { betting: true, settlement: true, conversion: true },
    programs: { vault: 'D3gbRA7o1r6z6HxzCwd6JEJGu3naXNAqCNA5kbjnL7Ai' },
  };
}

const ready = { liveEnabled: true, acceptingDeposits: true };

test('console defaults to practice and recognizes only an explicit mainnet mode', () => {
  for (const search of ['', '?', '?mode=practice', '?mode=server', '?mode=local', '?mode=live', '?mode=MAINNET', '?other=mainnet']) {
    assert.equal(readConsoleMode(search), 'practice', search);
  }
  assert.equal(readConsoleMode('?mode=mainnet'), 'mainnet');
  assert.equal(readConsoleMode('?source=home&mode=mainnet'), 'mainnet');
});

test('a blocked release takes precedence over health and stays in a distinct mainnet state', () => {
  assert.equal(mainnetState(ready, { status: 'blocked' }), 'blocked');
  assert.equal(mainnetState(undefined, { status: 'blocked' }), 'blocked');
  assert.equal(mainnetState(ready, null), 'offline');
  assert.equal(mainnetState(ready, { status: 'preview' }), 'offline');
});

test('only the exact verified Solana release can reach paused or ready states', () => {
  const mutations = [
    (value) => { value.network = 'devnet'; },
    (value) => { value.asset.mint = 'So11111111111111111111111111111111111111112'; },
    (value) => { value.asset.decimals = 9; },
    (value) => { value.asset.tokenProgram = '11111111111111111111111111111111'; },
    (value) => { value.verification.verified = false; },
    (value) => { value.verification.genesisHash = 'wrong'; },
    (value) => { value.features.betting = false; },
    (value) => { value.features.settlement = false; },
    (value) => { value.features.conversion = false; },
    (value) => { value.programs.vault = '<invalid>'; },
    (value) => { delete value.programs; },
  ];
  for (const mutate of mutations) {
    const invalid = release();
    mutate(invalid);
    assert.equal(mainnetState(ready, invalid), 'offline', JSON.stringify(invalid));
  }
});

test('verified release distinguishes an offline origin from paused deposits and ready funding', () => {
  assert.equal(mainnetState(undefined, release()), 'offline');
  assert.equal(mainnetState({ ...ready, liveEnabled: false }, release()), 'offline');
  assert.equal(mainnetState({ ...ready, liveEnabled: 'true' }, release()), 'offline');
  assert.equal(mainnetState({ liveEnabled: true, acceptingDeposits: false }, release()), 'paused');
  assert.equal(mainnetState({ liveEnabled: true }, release()), 'paused');
  assert.equal(mainnetState({ liveEnabled: true, acceptingDeposits: 'true' }, release()), 'paused');
  assert.equal(mainnetState(ready, release()), 'ready');
});
