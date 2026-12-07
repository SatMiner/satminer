import assert from 'node:assert/strict';
import test from 'node:test';
import { SPL_TOKEN_PROGRAM_ID, WBTC_MINT } from '../lib/wbtc.mjs';
import { createFundingRouteBuilder, FundingRouteError } from '../server/funding-route.mjs';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const EVENT_AUTHORITY = 'D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const COMPUTE_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const TAKER = 'GkwFnmMDvn3HGMpJpWBg8tgJxr3NxNvg3AXxvXVPbRGJ';
const STAGING = 'SysvarRent111111111111111111111111111111111';
const SOL_ACCOUNT = 'GSFbPvFTbfcRNGs4EEZVF8tBjV6ChcTaBrTYGGsDAq8o';
const USDC_ACCOUNT = 'GWWjoZ2bZikAhhMAH5V3Mp6goHqnWAT6KqCZSHmqtoZ';
const WBTC_ACCOUNT = '2FDurbjCafZnc6KRcMCCsN4ozvWXdZop9kVx3LDrWyaE';
const LOOKUP_TABLE = 'SysvarC1ock11111111111111111111111111111111';
const NOW = 1_796_615_869_272;

function input(asset = 'SOL') {
  return {
    asset,
    taker: TAKER,
    stagingAccount: STAGING,
    inputTokenAccount: asset === 'SOL' ? SOL_ACCOUNT : USDC_ACCOUNT,
    walletWbtcAccount: WBTC_ACCOUNT,
    amount: asset === 'SOL' ? '100000000' : '10000000',
    slippageBps: 50,
    maxBytes: 800,
  };
}

function instruction(programId, data, accounts) {
  return {
    programId,
    data: Buffer.from(data).toString('base64'),
    accounts: accounts.map(([pubkey, isWritable = false, isSigner = false]) => ({ pubkey, isWritable, isSigner })),
  };
}

function buildResponse(options = input()) {
  const fromSol = options.asset === 'SOL';
  const inputMint = fromSol ? SOL_MINT : USDC_MINT;
  const outAmount = fromSol ? '13014' : '21191';
  const minimum = fromSol ? '12949' : '21086';
  const accounts = [
    [options.taker, false, true], [options.inputTokenAccount, true], [options.walletWbtcAccount, true],
    [inputMint], [WBTC_MINT], [SPL_TOKEN_PROGRAM_ID], [SPL_TOKEN_PROGRAM_ID], [options.stagingAccount, true],
    [EVENT_AUTHORITY], [JUPITER],
  ];
  const data = Buffer.from('bb64facc31c4af1400e1f50500000000d632000000000000320000000000010000001a10270001', 'hex');
  data.writeBigUInt64LE(BigInt(options.amount), 8);
  data.writeBigUInt64LE(BigInt(outAmount), 16);
  const ata = (account, mint) => instruction(ATA_PROGRAM, [1], [
    [options.taker, true, true], [account, true], [options.taker], [mint], [SYSTEM_PROGRAM], [SPL_TOKEN_PROGRAM_ID],
  ]);
  const setup = [];
  if (fromSol) {
    const transfer = Buffer.alloc(12);
    transfer.writeUInt32LE(2);
    transfer.writeBigUInt64LE(BigInt(options.amount), 4);
    setup.push(
      ata(options.inputTokenAccount, inputMint),
      instruction(SYSTEM_PROGRAM, transfer, [[options.taker, true, true], [options.inputTokenAccount, true]]),
      instruction(SPL_TOKEN_PROGRAM_ID, [17], [[options.inputTokenAccount, true]]),
    );
  }
  setup.push(ata(options.walletWbtcAccount, WBTC_MINT));
  return {
    transactionVersion: 0,
    inputMint,
    outputMint: WBTC_MINT,
    inAmount: options.amount,
    outAmount,
    otherAmountThreshold: minimum,
    slippageBps: options.slippageBps,
    swapMode: 'ExactIn',
    routePlan: [{ percent: 100, bps: 10000, swapInfo: { inputMint, outputMint: WBTC_MINT } }],
    computeBudgetInstructions: [instruction(COMPUTE_PROGRAM, [3, 178, 8, 0, 0, 0, 0, 0, 0], [])],
    setupInstructions: setup,
    swapInstruction: instruction(JUPITER, data, accounts),
    cleanupInstruction: fromSol ? instruction(SPL_TOKEN_PROGRAM_ID, [9], [
      [options.inputTokenAccount, true], [options.taker, true], [options.taker, false, true],
    ]) : null,
    otherInstructions: [],
    tipInstruction: null,
    addressesByLookupTableAddress: { [LOOKUP_TABLE]: [options.stagingAccount, options.inputTokenAccount] },
    blockhashWithMetadata: {
      blockhash: Array(32).fill(8),
      lastValidBlockHeight: 456_452_067,
      fetchedAt: { secs_since_epoch: 1_796_615_869, nanos_since_epoch: 272_210_554 },
    },
  };
}

function builder(fetchImpl, options = {}) {
  return createFundingRouteBuilder({ fetchImpl, now: () => NOW, apiKey: 'test-key', ...options });
}

function hasCode(code) {
  return (error) => error instanceof FundingRouteError && error.code === code;
}

test('builds exact-in SOL and USDC routes bound to the staged output and explicit quote minimum', async () => {
  for (const asset of ['SOL', 'USDC']) {
    const params = input(asset);
    const expected = buildResponse(params);
    const build = builder(async (url, request) => {
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, 'https://api.jup.ag/swap/v2/build');
      assert.deepEqual(Object.fromEntries(target.searchParams), {
        inputMint: expected.inputMint, outputMint: WBTC_MINT, amount: params.amount, taker: TAKER,
        destinationTokenAccount: STAGING, slippageBps: '50', maxBytes: '800',
        transactionVersion: '0', wrapAndUnwrapSol: 'true',
      });
      assert.equal(request.method, 'GET');
      assert.equal(request.redirect, 'error');
      assert.equal(request.cache, 'no-store');
      assert.equal(request.headers['x-api-key'], 'test-key');
      return Response.json(expected);
    });
    const route = await build({ ...params, minimumOutput: expected.otherAmountThreshold });
    assert.equal(route.minimumOutput, expected.otherAmountThreshold);
    assert.equal(route.outAmount, expected.outAmount);
    assert.equal(route.priorityFeeMicroLamports, '2226');
    assert.equal(route.blockhashWithMetadata.fetchedAtMs, NOW);
    assert.deepEqual(route.swapInstruction.accounts[7], { pubkey: STAGING, isSigner: false, isWritable: true });
    assert.equal(route.cleanupInstruction !== null, asset === 'SOL');
    assert(Object.isFrozen(route.swapInstruction.accounts[7]));
    assert(Object.isFrozen(route.addressesByLookupTableAddress[LOOKUP_TABLE]));
  }
});

test('rejects malformed requests before Jupiter receives an address', async () => {
  const build = builder(() => assert.fail('unexpected upstream request'));
  for (const fields of [
    { asset: 'WBTC' }, { asset: 'constructor' }, { amount: '0' }, { amount: '01' }, { amount: 20 },
    { amount: '18446744073709551616' }, { stagingAccount: TAKER }, { stagingAccount: WBTC_ACCOUNT },
    { inputTokenAccount: 'not-a-key' }, { slippageBps: 101 }, { slippageBps: 'rtse' },
    { maxBytes: 1232 }, { minimumOutput: '1e3' },
  ]) await assert.rejects(build({ ...input(), ...fields }), hasCode('invalid_request'));
});

test('validates the shared-account route layout and its specific destination slot', async () => {
  const params = input('USDC');
  const quote = buildResponse(params);
  const swap = quote.swapInstruction;
  const data = Buffer.from(swap.data, 'base64');
  swap.data = Buffer.concat([Buffer.from('d19853937cfed8e901', 'hex'), data.subarray(8)]).toString('base64');
  swap.accounts = [
    { pubkey: LOOKUP_TABLE, isSigner: false, isWritable: false },
    swap.accounts[0], swap.accounts[1], swap.accounts[2],
    { pubkey: SOL_ACCOUNT, isSigner: false, isWritable: true },
    swap.accounts[7], ...swap.accounts.slice(3, 7), ...swap.accounts.slice(8),
  ];
  const build = builder(async () => Response.json(quote));
  assert.equal((await build(params)).swapInstruction.accounts[5].pubkey, STAGING);
  swap.accounts[5].pubkey = WBTC_ACCOUNT;
  await assert.rejects(build(params), hasCode('unavailable'));
});

test('rejects mismatched mint, mode, amount, slippage, minimum, and stale route', async () => {
  const mutateQuote = [
    (quote) => { quote.inputMint = USDC_MINT; },
    (quote) => { quote.outputMint = SOL_MINT; },
    (quote) => { quote.swapMode = 'ExactOut'; },
    (quote) => { quote.inAmount = '10'; },
    (quote) => { quote.transactionVersion = 1; },
    (quote) => { quote.slippageBps = 75; },
    (quote) => { quote.otherAmountThreshold = '12948'; },
    (quote) => { quote.otherAmountThreshold = '13100'; },
    (quote) => { quote.outAmount = '18446744073709551616'; },
    (quote) => { quote.blockhashWithMetadata.fetchedAt.secs_since_epoch -= 40; },
    (quote) => { quote.blockhashWithMetadata.blockhash[0] = 256; },
    (quote) => { quote.addressesByLookupTableAddress[LOOKUP_TABLE] = ['invalid']; },
  ];
  for (const mutate of mutateQuote) {
    const quote = buildResponse();
    mutate(quote);
    const build = builder(async () => Response.json(quote));
    await assert.rejects(build(input()), hasCode('unavailable'), mutate.toString());
  }
  const build = builder(async () => Response.json(buildResponse()));
  await assert.rejects(build({ ...input(), minimumOutput: '13000' }), hasCode('unavailable'));
});

test('validates the route wire payload and restricts setup, cleanup, and fee instructions', async () => {
  const mutateQuote = [
    (quote) => { quote.swapInstruction.accounts[7].pubkey = WBTC_ACCOUNT; },
    (quote) => { quote.swapInstruction.accounts[7].isWritable = false; },
    (quote) => { quote.swapInstruction.accounts[1].pubkey = USDC_ACCOUNT; },
    (quote) => { quote.swapInstruction.accounts[6].pubkey = SYSTEM_PROGRAM; },
    (quote) => { quote.swapInstruction.accounts[0].pubkey = WBTC_ACCOUNT; },
    (quote) => { quote.swapInstruction.data = 'YWJj'; },
    (quote) => { quote.swapInstruction.data += '='; },
    (quote) => {
      const routeData = Buffer.from(quote.swapInstruction.data, 'base64');
      routeData.writeBigUInt64LE(1n, 8);
      quote.swapInstruction.data = routeData.toString('base64');
    },
    (quote) => {
      const routeData = Buffer.from(quote.swapInstruction.data, 'base64');
      routeData.writeUInt16LE(75, 24);
      quote.swapInstruction.data = routeData.toString('base64');
    },
    (quote) => { quote.setupInstructions[1].accounts[1].pubkey = WBTC_ACCOUNT; },
    (quote) => { [quote.setupInstructions[1], quote.setupInstructions[2]] = [quote.setupInstructions[2], quote.setupInstructions[1]]; },
    (quote) => { quote.cleanupInstruction.accounts[0].pubkey = STAGING; },
    (quote) => { quote.cleanupInstruction.accounts[1].pubkey = WBTC_ACCOUNT; },
    (quote) => { quote.computeBudgetInstructions[0].data = Buffer.from([3, 255, 255, 255, 255, 0, 0, 0, 0]).toString('base64'); },
    (quote) => { quote.otherInstructions.push(quote.setupInstructions[0]); },
    (quote) => { quote.tipInstruction = quote.setupInstructions[1]; },
  ];
  for (const mutate of mutateQuote) {
    const quote = buildResponse();
    mutate(quote);
    const build = builder(async () => Response.json(quote));
    await assert.rejects(build(input()), hasCode('unavailable'), mutate.toString());
  }
});

test('rejects invalid server responses, times out and clears a bounded request slot', async () => {
  const reply = buildResponse();
  let calls = 0;
  const build = builder(async () => {
    calls++;
    if (calls === 1) return new Promise(() => {});
    if (calls === 2) return new Response('rate limit', { status: 429 });
    if (calls === 3) return new Response('x'.repeat(262_145), { headers: { 'content-type': 'application/json' } });
    return Response.json(reply);
  }, { maxConcurrent: 1, timeoutMs: 30 });
  const pending = build(input());
  await assert.rejects(build(input()), hasCode('busy'));
  await assert.rejects(pending, hasCode('unavailable'));
  await assert.rejects(build(input()), hasCode('busy'));
  await assert.rejects(build(input()), hasCode('unavailable'));
  assert.equal((await build(input())).outAmount, reply.outAmount);
});
