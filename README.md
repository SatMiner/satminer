# SatMiner

[SatMiner](https://satminer.io) is a Bitcoin-themed mining protocol preview with two-position practice rounds. The homepage visualizes confirmed Bitcoin block hashes and shows recent unconfirmed transactions from the public mempool. Practice uses simulated WBTC.

**SATMINER contract address (CA) on Solana**

[`J64uz9kaYJc2RpN2JSKwUTx9EysrLPGwouqAGPtRbnyF`](https://explorer.solana.com/address/J64uz9kaYJc2RpN2JSKwUTx9EysrLPGwouqAGPtRbnyF)

- [Open the console](https://satminer.io/mine)
- [Track WBTC funding on Mainnet](https://satminer.io/mine?mode=mainnet)
- [Verify a practice outcome](https://satminer.io/verify)
- [Download the brand kit](https://satminer.io/brand)
- [Follow @satminer on X](https://x.com/satminer)

## Treasury funding wallet

[SATMINER trades on Meteora](https://dexscreener.com/solana/6q9vbKuAMxq2iFVzXLX68gVdyvxeGS545sW5R3Js9Y5e) generate creator fees in Portal WBTC. [Etchy’s fee router](https://api.etchy.fun/api/coins/J64uz9kaYJc2RpN2JSKwUTx9EysrLPGwouqAGPtRbnyF) allocates 100% of the creator share to the treasury wallet below. On 15 December 2026, this wallet [credited the initial **0.01 Portal WBTC** reserve](https://explorer.solana.com/tx/4EX3WeL2uVRsrJw8pgdF4HUwebiQbCt1zM4eFAMUQzJUjrj67HDHNmaTvDK9UaUmJMzCFRvsWo2ZGZSF6yPyP4Qv) to the SatMiner vault. Public deposits remain closed pending end-to-end verification.

[`FjEWMdFhFyw8PY8RCY56hfPoUj2CBrxgwL4onZy3P6Ff`](https://explorer.solana.com/address/FjEWMdFhFyw8PY8RCY56hfPoUj2CBrxgwL4onZy3P6Ff)

Do not send deposits to this wallet.

## Run locally

Requires Node.js 20 or newer.

```sh
npm start
npm test
npm run check
```

Open http://127.0.0.1:4173. The local server defaults to shared practice with a durable ledger. Add `?mode=local` to `/mine` for browser practice. `PORT` sets the local port. `SATMINER_LEDGER_FILE` can point to a different file for the single-writer practice ledger.

## Practice rounds and verification

Both positions share the same round. The server checks maximum payouts against the available simulated reserve before accepting a commit. Extraction records the receipt and credits the balance together. Retries use a request identifier to avoid charging twice.

[Round calculation](lib/round-math.mjs) includes the SHA-256 draw, collapse threshold, multiplier curve, and fixed-point cap rounding. The verifier recomputes a recorded layer from its input. This checks the calculation. Independent proof of input selection and complete round history requires additional evidence. Practice rounds never transfer or issue BTC or WBTC.

## Wallet balances and funding

The console reads the connected wallet's finalized SOL, USDC, and Portal WBTC holdings. Set `SATMINER_WALLET_RPC_URL` on the server to use a dedicated Solana mainnet RPC provider. The default public RPC is shared and rate-limited. Jupiter swaps deliver WBTC to the connected wallet. [Live funding and settlement design](docs/live-money-flow.md).

## Hosting

`node scripts/build-vercel.mjs` builds the public files. Vercel serves read-only Bitcoin and WBTC data and relays practice round requests to a single durable ledger writer. Hosted rounds use simulated WBTC. The console keeps browser practice available explicitly at `/mine?mode=local`.

Run `node server/practice-origin.mjs` on the durable host behind HTTPS with `SATMINER_LEDGER_FILE` set to an absolute path on persistent storage. Configure `SATMINER_PRACTICE_ORIGIN` and the same dedicated `SATMINER_PRACTICE_KEY` as a sensitive Vercel environment variable. Keep the key and ledger out of the source tree. Hosted practice sessions expire after 24 hours without an accepted action. Commit and Extract acknowledge a ledger write and do not wait for chain confirmations. The 2.5-second commitment window still determines when the round starts.

The Bitcoin cube and grid display the selected block hash from [mempool.space](https://mempool.space/docs/api/rest). The transaction sample and WBTC price feed have separate read-only APIs. Neither can affect commitments, extractions or practice outcomes.

## Container package

The [SatMiner container](https://github.com/SatMiner/satminer/pkgs/container/satminer) runs the web UI and practice ledger as one process. This command publishes the HTTP port only to your machine and uses a named volume for ledger state.

```sh
docker run --rm -p 127.0.0.1:4173:4173 \
  -v satminer-practice:/var/lib/satminer \
  ghcr.io/satminer/satminer:0.1.0
```

Open http://localhost:4173/mine. Use one running container per ledger volume. The container needs no wallet or provider key.

The bundled Geist fonts and Three.js retain their original notices in `app/fonts` and `app/vendor`.
